import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeJson } from "../tailiiBot/files.js";
import { prepareReviewCards } from "./input.js";
import { formatReviewResult, normalizeReviewAnswer } from "./result.js";
import {
  ReviewCardsError, ReviewDeliveryNotStarted, summarizeReviewDeck, type ReviewCard, type ReviewCardShow, type ReviewConversation,
  type ReviewDeck, type ReviewDeckState, type ReviewDeckSummary, type ReviewPreviousDeck, type ReviewResult, type TaskReviewDeck,
} from "./types.js";

export { summarizeReviewDeck };

interface IndexEntry {
  deckId: string;
  state: ReviewDeckState;
  updatedAt: string;
  taskId?: string;
  attempt?: number;
  carried?: number;
}

type StoredDeck = Omit<ReviewDeck, "state" | "result" | "previous">;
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

interface TaskReviewState {
  attempt: number;
  sessionId?: string;
  decisions?: string[];
  stale: boolean;
  awaitingUserDecision: boolean;
  creatingReviewCards?: boolean;
}

export class ReviewCardsStore {
  readonly root: string;
  private readonly operations: StoreOperations;
  private taskState?: (taskId: string) => TaskReviewState | undefined;

  constructor(root = join(homedir(), ".tailii", "review-cards")) {
    this.root = resolve(root);
    const current = operations.get(this.root) ?? { queue: Promise.resolve(), delivering: new Map() };
    operations.set(this.root, current);
    this.operations = current;
  }

  attachTasks(state: (taskId: string) => TaskReviewState | undefined): void {
    this.taskState = state;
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

  private taskResultFile(deckId: string): string {
    return join(this.deckDirectory(deckId), "task-result.json");
  }

  private confirmedResult(deckId: string): ReviewResult | undefined {
    return read<ReviewResult>(this.resultFile(deckId)) ?? read<ReviewResult>(this.taskResultFile(deckId));
  }

  private load(entry: IndexEntry): ReviewDeck | undefined {
    if (!DECK_ID.test(entry.deckId)) return undefined;
    const deck = read<StoredDeck>(join(this.deckDirectory(entry.deckId), "deck.json"));
    if (!deck) return undefined;
    const state = this.effectiveState(entry, deck.conversationId);
    const result = state === "answered" ? this.confirmedResult(entry.deckId) : undefined;
    return { ...deck, state, updatedAt: result?.answeredAt ?? (state === "open" ? deck.updatedAt : entry.updatedAt), result };
  }

  private effectiveState(entry: IndexEntry, conversationId: string): ReviewDeckState {
    if (entry.state !== "open" || entry.taskId === undefined || this.taskState === undefined) return entry.state;
    const task = this.taskState(entry.taskId);
    if (task?.decisions?.includes(entry.deckId)) return "answered";
    return !task || task.attempt !== entry.attempt || task.sessionId !== conversationId || task.stale ? "superseded" : "open";
  }

  private previousAnswered(entries: IndexEntry[], deck: StoredDeck): ReviewDeck | undefined {
    if (deck.taskId === undefined || deck.attempt === undefined) return undefined;
    // 同じ会話で前の試行に返したタスクの判断だけを比較対象にする。
    for (const entry of entries) {
      if (entry.taskId !== deck.taskId || entry.attempt === undefined || entry.attempt >= deck.attempt ||
          this.effectiveState(entry, deck.conversationId) !== "answered") continue;
      const previous = this.load(entry);
      if (previous?.result !== undefined) return previous;
    }
    return undefined;
  }

  previous(deck: ReviewDeck): ReviewPreviousDeck | undefined {
    if (deck.taskId === undefined) return undefined;
    const previous = this.previousAnswered(this.index().get(deck.conversationId) ?? [], deck);
    if (previous?.result === undefined) return undefined;
    const ids = new Set(deck.cards.map(({ id }) => id));
    const answers = new Map(previous.result.answers.map((answer) => [answer.cardId, answer]));
    return {
      deckId: previous.deckId,
      cards: previous.cards.filter(({ id }) => ids.has(id)).map(({ id, show }) =>
        ({ cardId: id, answer: answers.get(id), show: show.filter((item) => item.type !== "url") })),
      ok: previous.cards.filter(({ id }) => !ids.has(id) && answers.get(id)?.verdict === "ok")
        .map(({ id, title }) => ({ cardId: id, title })),
    };
  }

  taskDecks(tasks: readonly { id: string; sessionId?: string; attempt: number }[]): Map<string, TaskReviewDeck> {
    const decks = new Map<string, TaskReviewDeck>();
    if (!tasks.some(({ sessionId }) => sessionId !== undefined)) return decks;
    const index = this.index();
    for (const { id, sessionId, attempt } of tasks) {
      if (sessionId === undefined) continue;
      const entry = index.get(sessionId)?.find((value) => {
        if (value.taskId !== id || value.attempt !== attempt) return false;
        const state = this.effectiveState(value, sessionId);
        return state === "open" || state === "answered";
      });
      if (entry === undefined) continue;
      const { deckId, carried } = entry;
      const state = this.effectiveState(entry, sessionId);
      // 答え済みは全カードの答えが揃っているので、本文や写しの情報を読まずに枚数を組み立てる。
      const answers = state === "answered" ? this.confirmedResult(deckId)?.answers : undefined;
      const cards = answers?.length ?? this.load(entry)?.cards.length;
      if (cards === undefined) continue;
      decks.set(id, {
        deckId, cards, state, ...(carried === undefined ? {} : { carried }),
        ...(answers === undefined ? {} : {
          ok: answers.filter(({ verdict }) => verdict === "ok").length, fix: answers.filter(({ verdict }) => verdict === "fix").length,
        }),
      });
    }
    return decks;
  }

  /** タスクを消す前に予約を残し、タスク保存に成功したときだけ写しを消す。 */
  recordTaskRemovals(taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
      const key = createHash("sha256").update(taskId).digest("hex");
      writeJson(join(this.root, ".retired-tasks", key), taskId);
    }
  }

  /** タスクの保存を正として索引を片付ける。途中で止まっても読む時点で同じ状態を返す。 */
  async reconcileTasks(conversationIds?: ReadonlySet<string>): Promise<{ conversation: string; conversationId: string }[]> {
    return this.serialize(async () => {
      const removalDirectory = join(this.root, ".retired-tasks");
      const removalKeys = this.taskState === undefined ? [] : await readdir(removalDirectory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const removedTasks = new Map(removalKeys.filter((key) => /^[a-f\d]{64}$/.test(key)).flatMap((key) => {
        const marker = join(removalDirectory, key);
        const taskId = read<string>(marker);
        return taskId !== undefined && this.taskState?.(taskId) === undefined ? [[taskId, marker] as const] : [];
      }));
      const index = this.index();
      const changed = new Map<string, { conversation: string; conversationId: string }>();
      let dirty = false;
      for (const [conversationId, entries] of index) {
        if (removedTasks.size === 0 && conversationIds !== undefined && !conversationIds.has(conversationId)) continue;
        const remaining: IndexEntry[] = [];
        for (const entry of entries) {
          if (entry.taskId !== undefined && removedTasks.has(entry.taskId) && DECK_ID.test(entry.deckId)) {
            if (!this.operations.delivering.has(entry.deckId)) {
              const deck = this.load(entry);
              if (deck) changed.set(conversationId, { conversation: deck.conversation, conversationId });
              await rm(this.deckDirectory(entry.deckId), { recursive: true, force: true });
              dirty = true;
              continue;
            }
          }
          remaining.push(entry);
          const state = this.effectiveState(entry, conversationId);
          if (entry.state === state || this.operations.delivering.has(entry.deckId)) continue;
          const deck = this.load(entry);
          if (deck) changed.set(conversationId, { conversation: deck.conversation, conversationId });
          dirty = true;
          entry.state = state;
          entry.updatedAt = deck?.result?.answeredAt ?? new Date().toISOString();
        }
        if (remaining.length === 0) index.delete(conversationId);
        else if (remaining.length !== entries.length) index.set(conversationId, remaining);
      }
      if (dirty) this.writeIndex(index);
      if (removedTasks.size > 0) {
        for (const entries of index.values()) {
          for (const entry of entries) if (entry.taskId !== undefined) removedTasks.delete(entry.taskId);
        }
        await Promise.all([...removedTasks.values()].map((marker) => rm(marker, { force: true })));
      }
      return [...changed.values()];
    });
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
    return deck?.state === "open" ? summarizeReviewDeck(deck) : undefined;
  }

  openHtml(deckId: string, path: string): { cwd: string; file: string } | undefined {
    const deck = this.get(deckId);
    if (deck?.cards.some((card) => shows(card).some((show) => show.type === "html" && show.path === path))) {
      return { cwd: dirname(path), file: basename(path) };
    }
    return undefined;
  }

  async put(
    conversation: ReviewConversation, input: unknown, add = false, validate?: () => void,
  ): Promise<{ deck: ReviewDeck; warnings: string[] }> {
    return this.serialize(async () => {
      const index = this.index();
      const entries = index.get(conversation.conversationId) ?? [];
      const priorEntry = entries.find((entry) => entry.state === "open");
      const prior = priorEntry && this.load(priorEntry);
      if (prior && this.operations.delivering.has(prior.deckId)) throw this.busy();
      const existing = add && prior?.state === "open" && prior.attempt === conversation.attempt && prior?.taskId === conversation.taskId ? prior : undefined;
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
        const carried = existing?.carried ?? this.previousAnswered(entries, storedDeck)?.result?.answers
          .filter(({ verdict }) => verdict === "fix").length;
        if (carried !== undefined && carried > 0) storedDeck.carried = carried;
        const indexFields = { taskId: storedDeck.taskId, attempt: storedDeck.attempt, carried: storedDeck.carried };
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
          validate?.();
          committing = true;
          writeJson(join(deckDirectory, "deck.json"), storedDeck);
        } else {
          if (payload.cards.some((card) => shows(card).some((show) => "bytes" in show))) {
            await syncDirectory(join(stagingDirectory, "assets"));
          }
          writeJson(join(stagingDirectory, "deck.json"), storedDeck);
          await rename(stagingDirectory, deckDirectory);
          moved.push(deckDirectory);
          validate?.();
          // 旧カードを閉じる操作と新カードを公開する操作を同じ索引の更新で確定する。
          if (priorEntry) {
            priorEntry.state = prior?.state === "answered" ? "answered" : "superseded";
            priorEntry.updatedAt = now;
          }
          index.set(conversation.conversationId, [{ deckId, state: "open", updatedAt: now, ...indexFields }, ...entries]);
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

  /** 通常の会話への配送を経由せず、タスクの判断と一緒に答えを保存する。 */
  async commitTaskAnswer(
    target: { id: string; sessionId?: string; attempt: number }, deckId: string, requestId: string,
    answers: unknown, note: string | undefined, action: "approve" | "reopen",
    commit: (deck: ReviewDeck, result: ReviewResult) => Promise<void>,
  ): Promise<void> {
    return this.serialize(async () => {
      const deck = this.get(deckId);
      if (deck?.state !== "open" || deck.taskId !== target.id || deck.attempt !== target.attempt || deck.conversationId !== target.sessionId) {
        throw new ReviewCardsError("stale_deck", "確認カードが古くなりました。");
      }
      if (this.operations.delivering.has(deckId) || read(this.resultFile(deckId))) throw this.busy();
      // ほかに伝えることの長さ・添付は差し戻しの既存ルールで検査済み。
      const normalized = normalizeReviewAnswer(deck, requestId, answers);
      const validDecision = action === "reopen" ? normalized.answers.some(({ verdict }) => verdict === "fix") :
        normalized.answers.every(({ verdict }) => verdict === "ok");
      if (!validDecision) throw new ReviewCardsError("invalid_answer", "タスクの判断とカードの答えを確認してください。");
      const result: ReviewResult = {
        ...normalized, ...(note ? { note } : {}), text: formatReviewResult(deck, normalized.answers, note), answeredAt: new Date().toISOString(),
      };
      // 未確定の結果はタスクの保存を読むまで公開しない。先に結果を永続化し、成功した判断に必要な写しを揃える。
      writeJson(this.taskResultFile(deckId), result);
      await commit(deck, result);
    });
  }

  async answer(
    deckId: string, requestId: string, answers: unknown, note: unknown, send: SendReview,
  ): Promise<ReviewResult> {
    const { delivery } = await this.serialize(() => {
      const deck = this.requireDeck(deckId);
      if (deck.taskId !== undefined && deck.state === "open") {
        const task = this.taskState?.(deck.taskId);
        if (task?.creatingReviewCards) throw new ReviewCardsError("deck_busy", "確認カードを作成中です。");
        if (task?.awaitingUserDecision) throw new ReviewCardsError("task_review_required", "タスクの詳細から確認カードに答えてください。");
      }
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
