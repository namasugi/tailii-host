import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeJson } from "../tailiiBot/files.js";
import { prepareReviewCards } from "./input.js";
import { formatReviewResult, normalizeReviewAnswer } from "./result.js";
import {
  ReviewCardsError, ReviewDeliveryNotStarted, summarizeReviewDeck, type ReviewCard, type ReviewCardShow, type ReviewConversation,
  type ReviewDeck, type ReviewDeckState, type ReviewDeckSummary, type ReviewResult,
} from "./types.js";

export { summarizeReviewDeck };

interface IndexEntry {
  deckId: string;
  state: ReviewDeckState;
  updatedAt: string;
}

type StoredDeck = Omit<ReviewDeck, "state" | "result">;
type ReviewIndex = Map<string, IndexEntry[]>;

interface StoreOperations {
  queue: Promise<unknown>;
  delivering: Map<string, Promise<ReviewResult>>;
}

// 永続化の書き手は hub。hub 内で同じ保存先を開いても更新順と送信中の状態を共有する。
const operations = new Map<string, StoreOperations>();
const DECK_ID = /^rc-[a-f0-9-]{36}$/;

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function shows(card: ReviewCard): ReviewCardShow[] {
  return card.before ? [...card.show, card.before] : card.show;
}

function sameAnswer(previous: ReviewResult, next: Pick<ReviewResult, "requestId" | "answers" | "note">): boolean {
  return previous.requestId === next.requestId
    && previous.note === next.note
    && JSON.stringify(previous.answers) === JSON.stringify(next.answers);
}

type SendReview = (deck: ReviewDeck, result: ReviewResult, retrying: boolean) => Promise<void>;

export class ReviewCardsStore {
  readonly root: string;
  private readonly operations: StoreOperations;

  constructor(root = join(homedir(), ".tailii", "review-cards")) {
    this.root = resolve(root);
    const current = operations.get(this.root) ?? { queue: Promise.resolve(), delivering: new Map() };
    operations.set(this.root, current);
    this.operations = current;
  }

  private serialize<T>(work: () => T | Promise<T>): Promise<T> {
    const next = this.operations.queue.then(work);
    this.operations.queue = next.catch(() => {});
    return next;
  }

  private index(): ReviewIndex {
    return new Map(Object.entries(read<Record<string, IndexEntry[]>>(join(this.root, "index.json")) ?? {}));
  }

  private writeIndex(index: ReviewIndex): void {
    writeJson(join(this.root, "index.json"), Object.fromEntries(index));
  }

  private deckDirectory(deckId: string): string {
    return join(this.root, deckId);
  }

  private resultFile(deckId: string): string {
    return join(this.deckDirectory(deckId), "result.json");
  }

  private load(entry: IndexEntry): ReviewDeck | undefined {
    if (!DECK_ID.test(entry.deckId)) return undefined;
    const deck = read<StoredDeck>(join(this.deckDirectory(entry.deckId), "deck.json"));
    if (!deck) return undefined;
    const result = entry.state === "answered" ? read<ReviewResult>(this.resultFile(entry.deckId)) : undefined;
    return { ...deck, state: entry.state, updatedAt: entry.state === "open" ? deck.updatedAt : entry.updatedAt, result };
  }

  private requireDeck(deckId: string): ReviewDeck {
    const deck = this.get(deckId);
    if (!deck) throw new ReviewCardsError("deck_not_found", "確認カードが見つかりません。");
    return deck;
  }

  private updateState(index: ReviewIndex, deck: ReviewDeck, state: ReviewDeckState, updatedAt: string): void {
    const entries = index.get(deck.conversationId);
    const entry = entries?.find((value) => value.deckId === deck.deckId);
    if (!entry) throw new ReviewCardsError("deck_not_found", "確認カードが見つかりません。");
    entry.state = state;
    entry.updatedAt = updatedAt;
  }

  get(deckId: string): ReviewDeck | undefined {
    if (!DECK_ID.test(deckId)) return undefined;
    for (const entries of this.index().values()) {
      const entry = entries.find((value) => value.deckId === deckId);
      if (entry) return this.load(entry);
    }
    return undefined;
  }

  list(filter: { conversationIds?: string[]; taskIds?: string[] } = {}): ReviewDeckSummary[] {
    const conversationIds = filter.conversationIds && new Set(filter.conversationIds);
    const taskIds = filter.taskIds && new Set(filter.taskIds);
    const summaries: ReviewDeckSummary[] = [];
    for (const [conversationId, entries] of this.index()) {
      if (conversationIds && !conversationIds.has(conversationId)) continue;
      for (const entry of entries) {
        const deck = this.load(entry);
        if (!deck || (taskIds && (!deck.taskId || !taskIds.has(deck.taskId)))) continue;
        summaries.push(summarizeReviewDeck(deck));
      }
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  currentOpen(conversationId: string): ReviewDeckSummary | undefined {
    const entry = this.index().get(conversationId)?.find((value) => value.state === "open");
    const deck = entry && this.load(entry);
    return deck && summarizeReviewDeck(deck);
  }

  openHtml(deckId: string, path: string): { cwd: string; file: string } | undefined {
    const deck = this.get(deckId);
    if (deck?.cards.some((card) => shows(card).some((show) => show.type === "html" && show.path === path))) {
      return { cwd: dirname(path), file: basename(path) };
    }
    return undefined;
  }

  async put(
    conversation: ReviewConversation, input: unknown, add = false,
  ): Promise<{ deck: ReviewDeck; warnings: string[] }> {
    return this.serialize(async () => {
      const index = this.index();
      const entries = index.get(conversation.conversationId) ?? [];
      const priorEntry = entries.find((entry) => entry.state === "open");
      const prior = priorEntry && this.load(priorEntry);
      if (prior && this.operations.delivering.has(prior.deckId)) throw this.busy();
      const existing = add && prior?.attempt === conversation.attempt && prior?.taskId === conversation.taskId ? prior : undefined;
      if (add && !existing) throw new ReviewCardsError("deck_not_open", "追加できる確認カードがありません。");
      if (existing && read(this.resultFile(existing.deckId))) throw this.busy();

      const deckId = existing?.deckId ?? `rc-${randomUUID()}`;
      const deckDirectory = this.deckDirectory(deckId);
      const stagingDirectory = join(this.root, `.staging-${randomUUID()}`);
      const previousCards = existing?.cards ?? [];
      const bytes = previousCards.flatMap(shows).reduce((sum, show) => sum + ("bytes" in show ? show.bytes : 0), 0);
      const warnings: string[] = [];
      const moved: string[] = [];
      let published = false;
      let committing = false;
      try {
        const payload = await prepareReviewCards(input, { cwd: conversation.cwd, deckDirectory, stagingDirectory, bytes, warnings }, previousCards);
        const now = new Date().toISOString();
        const storedDeck: StoredDeck = {
          deckId,
          conversation: conversation.conversation,
          conversationId: conversation.conversationId,
          taskId: conversation.taskId,
          attempt: conversation.attempt,
          title: payload.title ?? existing?.title ?? (conversation.title?.trim() || conversation.conversation),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          cards: [...previousCards, ...payload.cards],
        };
        await mkdir(stagingDirectory, { mode: 0o700, recursive: true });
        if (existing) {
          const destination = join(deckDirectory, "assets");
          const stagedAssets = join(stagingDirectory, "assets");
          const assets = await readdir(stagedAssets).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          });
          if (assets.length) await mkdir(destination, { mode: 0o700, recursive: true });
          for (const asset of assets) {
            const target = join(destination, asset);
            await rename(join(stagedAssets, asset), target);
            moved.push(target);
          }
          if (assets.length) await syncDirectory(destination);
          // 既存カードへの追加は、すべての写しが揃ってから同じ deck.json を入れ替える。
          committing = true;
          writeJson(join(deckDirectory, "deck.json"), storedDeck);
        } else {
          if (payload.cards.some((card) => shows(card).some((show) => "bytes" in show))) {
            await syncDirectory(join(stagingDirectory, "assets"));
          }
          writeJson(join(stagingDirectory, "deck.json"), storedDeck);
          await rename(stagingDirectory, deckDirectory);
          moved.push(deckDirectory);
          // 旧カードを閉じる操作と新カードを公開する操作を同じ索引の更新で確定する。
          if (priorEntry) {
            priorEntry.state = "superseded";
            priorEntry.updatedAt = now;
          }
          index.set(conversation.conversationId, [{ deckId, state: "open", updatedAt: now }, ...entries]);
          committing = true;
          this.writeIndex(index);
        }
        published = true;
        return { deck: { ...storedDeck, state: "open" }, warnings };
      } finally {
        if (!published && committing && moved.length) {
          // rename 後にディレクトリの同期が失敗しても、参照されている写しは消さない。
          try {
            published = existing
              ? (this.get(deckId)?.cards.length ?? 0) > previousCards.length
              : this.get(deckId) !== undefined;
          } catch {
            published = true;
          }
        }
        const cleanup = published ? [stagingDirectory] : [stagingDirectory, ...moved];
        await Promise.allSettled(cleanup.map((path) => rm(path, { force: true, recursive: true })));
      }
    });
  }

  private busy(): ReviewCardsError {
    return new ReviewCardsError("deck_busy", "確認カードの答えを送信中です。");
  }

  private notOpen(): ReviewCardsError {
    return new ReviewCardsError("deck_not_open", "この確認カードは閉じています。");
  }

  async answer(
    deckId: string, requestId: string, answers: unknown, note: unknown, send: SendReview,
  ): Promise<ReviewResult> {
    const { delivery } = await this.serialize(() => {
      const deck = this.requireDeck(deckId);
      const normalized = normalizeReviewAnswer(deck, requestId, answers, note);
      const previous = read<ReviewResult>(this.resultFile(deckId));
      if (previous && previous.requestId === requestId && !sameAnswer(previous, normalized)) {
        throw new ReviewCardsError("request_conflict", "同じ依頼 ID に別の答えが指定されています。");
      }
      if (deck.state === "answered" && previous?.requestId === requestId) {
        return { delivery: Promise.resolve(previous) };
      }
      if (deck.state !== "open") throw this.notOpen();
      if (previous && previous.requestId !== requestId) throw this.busy();
      const running = this.operations.delivering.get(deckId);
      if (running) return { delivery: running };

      const result: ReviewResult = previous ?? {
        ...normalized, text: formatReviewResult(deck, normalized.answers, normalized.note), answeredAt: new Date().toISOString(),
      };
      if (!previous) writeJson(this.resultFile(deckId), result);
      const completion = Promise.resolve().then(async () => {
        try {
          await send(deck, result, previous !== undefined);
        } catch (error) {
          // 以前の送信が不明なら、今回送信していないことだけでは予約を解除できない。
          if (!previous && error instanceof ReviewDeliveryNotStarted) {
            await this.serialize(async () => {
              await rm(this.resultFile(deckId));
              await syncDirectory(this.deckDirectory(deckId));
            });
          }
          throw error;
        }
      }).then(() => this.serialize(() => {
        const index = this.index();
        const confirmed = { ...result, answeredAt: new Date().toISOString() };
        writeJson(this.resultFile(deckId), confirmed);
        this.updateState(index, deck, "answered", confirmed.answeredAt);
        this.writeIndex(index);
        return confirmed;
      })).finally(() => { this.operations.delivering.delete(deckId); });
      this.operations.delivering.set(deckId, completion);
      return { delivery: completion };
    });
    return delivery;
  }

  async dismiss(deckId: string): Promise<ReviewDeck> {
    return this.serialize(() => {
      const deck = this.requireDeck(deckId);
      if (deck.state === "dismissed") return deck;
      if (deck.state !== "open") throw this.notOpen();
      if (this.operations.delivering.has(deckId)) throw this.busy();
      const index = this.index();
      const updatedAt = new Date().toISOString();
      this.updateState(index, deck, "dismissed", updatedAt);
      this.writeIndex(index);
      return { ...deck, state: "dismissed", updatedAt };
    });
  }

  async removeConversation(conversationId: string): Promise<void> {
    for (;;) {
      const deliveries = await this.serialize(async () => {
        const index = this.index();
        const entries = index.get(conversationId);
        if (!entries) return [];
        const running = entries.flatMap(({ deckId }) => {
          const delivery = this.operations.delivering.get(deckId);
          return delivery ? [delivery] : [];
        });
        if (running.length) return running;

        index.delete(conversationId);
        this.writeIndex(index);
        await Promise.all(entries.filter((entry) => DECK_ID.test(entry.deckId)).map(({ deckId }) =>
          rm(this.deckDirectory(deckId), { recursive: true, force: true })));
        return [];
      });
      if (!deliveries.length) return;
      // 送信の確定も保存の順番待ちを使うため、待つ間はロックの外に出る。
      await Promise.allSettled(deliveries);
    }
  }
}
