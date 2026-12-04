import type { ReviewCardsRequest, ReviewCardsResponse } from "../commands/reviewCommand.js";
import type { SessionInfo } from "../protocol.js";
import type { ReviewCardsChanged, ReviewCardsReply, ReviewCardsRequestMessage, ReviewCardsWireError } from "../protocol/reviewCardsMessages.js";
import { resolveConversation } from "../reviewCards/conversation.js";
import type { ReviewCardsStore } from "../reviewCards/store.js";
import { ReviewCardsError, ReviewDeliveryNotStarted, type ReviewConversation } from "../reviewCards/types.js";
import { encodeHubMessage } from "./hubProtocol.js";
import { clearReviewCardsCleanup, hasReviewCardsCleanup, pendingReviewCardsCleanups } from "./reviewCardsCleanup.js";
import type { SessionHub } from "./sessionHub.js";

interface ReviewCardsRelayOptions {
  store: ReviewCardsStore;
  listSessions: () => Promise<SessionInfo[]>;
  tasksReady?: Promise<void>;
  taskOwner?: (conversation: string, conversationId: string) => { taskId: string; attempt: number } | undefined;
  taskChanged?: () => void;
  reopenCompletedTask?: (taskId: string, conversationId: string, attempt: number | undefined) =>
    Promise<{ session: string; cwd: string; agent: "claude" | "codex" } | undefined>;
  titleFor: (session: string) => string | null;
  hub: Pick<SessionHub, "submitReviewAnswer">;
  log?: (message: string) => void;
}

export function decodeReviewCliRequest(raw: Record<string, unknown>): ReviewCardsRequest | null {
  const { id, op, deckId, conversation, environmentConversation, codexThreadId, cwd, add } = raw;
  if (raw.v !== 1 || typeof id !== "string" || id.length === 0 || id.length > 256) return null;
  const core = { type: "review_cards_request", v: 1, id } as const;
  if (op === "show") return typeof deckId === "string" && deckId.length > 0 ? { ...core, op, deckId } : null;
  if ((op !== "list" && op !== "put") || typeof cwd !== "string" || cwd.length === 0 ||
      (conversation !== undefined && typeof conversation !== "string") ||
      (environmentConversation !== undefined && typeof environmentConversation !== "string") ||
      (codexThreadId !== undefined && typeof codexThreadId !== "string") ||
      (add !== undefined && typeof add !== "boolean")) return null;
  const target = { conversation, environmentConversation, codexThreadId, cwd };
  return op === "list" ? { ...core, op, ...target } : { ...core, op, ...target, add, input: raw.input };
}

export class ReviewCardsRelay {
  private cleanupSweep: Promise<void> | undefined;
  private readonly cleanups = new Map<string, Promise<boolean>>();
  private readonly watchers = new Map<object, (line: string) => void>();

  constructor(private readonly options: ReviewCardsRelayOptions) {}

  connect(client: object, write: (line: string) => void): void {
    this.watchers.set(client, write);
  }

  disconnect(client: object): void {
    this.watchers.delete(client);
  }

  async handleCli(request: ReviewCardsRequest): Promise<ReviewCardsResponse> {
    const core = { type: "review_cards_response", v: 1, id: request.id } as const;
    try {
      await this.options.tasksReady;
      if (request.op === "show") {
        const deck = this.options.store.get(request.deckId);
        if (deck === undefined) throw this.deckNotFound();
        return { ...core, ok: true, deck };
      }
      const sessions = await this.options.listSessions();
      const candidates = sessions.flatMap((session): ReviewConversation[] => {
        const conversationId = session.providerSessionId ?? session.claudeSessionId;
        return conversationId === undefined ? [] : [{
          conversation: session.name, conversationId, cwd: session.cwd, active: session.alive,
          ...(session.agent === "codex" ? { codexThreadId: conversationId } : {}),
        }];
      });
      const target = resolveConversation(candidates, request);
      if (request.op === "list") return { ...core, ok: true, decks: this.options.store.list({ conversationIds: [target.conversationId] }) };
      if (hasReviewCardsCleanup(this.options.store.root, target.conversationId)) {
        throw new ReviewCardsError("conversation_unavailable", "会話が削除されました。");
      }
      const title = this.options.titleFor(target.conversation);
      const task = this.options.taskOwner?.(target.conversation, target.conversationId);
      const { deck, warnings } = await this.options.store.put({ ...target, ...task, ...(title === null ? {} : { title }) }, request.input, request.add, () => {
        const current = this.options.taskOwner?.(target.conversation, target.conversationId);
        if (task?.taskId !== current?.taskId || task?.attempt !== current?.attempt) {
          throw new ReviewCardsError("stale_deck", "タスクの試行が変わりました。");
        }
      });
      this.publish(this.change(deck, 1));
      if (deck.taskId !== undefined) this.options.taskChanged?.();
      return { ...core, ok: true, deckId: deck.deckId, cards: deck.cards.length, conversation: deck.conversation, warnings };
    } catch (error) {
      return { ...core, ok: false, error: this.wireError(error) };
    }
  }

  async handleApp(client: object, request: ReviewCardsRequestMessage): Promise<ReviewCardsReply | ReviewCardsChanged> {
    await this.options.tasksReady;
    const { v } = request;
    switch (request.type) {
      case "review_cards_list_request": {
        try {
          return { type: "review_cards_list_response", v, id: request.id, decks: this.options.store.list(request) };
        } catch (error) {
          return { type: "review_cards_list_response", v, id: request.id, decks: [], error: this.wireError(error) };
        }
      }
      case "review_cards_get_request": {
        try {
          const deck = this.options.store.get(request.deckId);
          if (deck === undefined) throw this.deckNotFound();
          const previous = this.options.store.previous(deck);
          return { type: "review_cards_get_response", v, id: request.id, deck: { ...deck, ...(previous === undefined ? {} : { previous }) } };
        } catch (error) {
          return { type: "review_cards_get_response", v, id: request.id, deck: null, error: this.wireError(error) };
        }
      }
      case "review_cards_answer": {
        const { requestId, deckId, answers, note } = request;
        const reply = { type: "review_cards_answer_result", v, requestId, deckId } as const;
        try {
          const previous = this.options.store.get(deckId);
          if (previous === undefined) throw this.deckNotFound();
          const result = await this.options.store.answer(deckId, requestId, answers, note, async (deck, answer, retrying: boolean) => {
            const sessions = await this.options.listSessions().catch((error) => {
              this.options.log?.(`確認カードの送信先を取得できませんでした: ${String(error)}`);
              throw new ReviewDeliveryNotStarted("conversation_unavailable", "確認カードを出した会話を確認できませんでした。");
            });
            const matches = sessions.filter((session) =>
              session.alive && (session.providerSessionId ?? session.claudeSessionId) === deck.conversationId);
            const live = matches[0];
            const target = matches.length === 1 && live !== undefined ?
              { session: live.name, cwd: live.cwd, agent: live.agent ?? "claude" } :
              matches.length === 0 && deck.taskId !== undefined && !retrying ?
                await this.options.reopenCompletedTask?.(deck.taskId, deck.conversationId, deck.attempt) : undefined;
            if (target === undefined) {
              throw new ReviewDeliveryNotStarted("conversation_unavailable", "確認カードを出した会話を開いてから送ってください。");
            }
            const targetAgent = target.agent;
            if (targetAgent !== "claude" && targetAgent !== "codex") {
              throw new ReviewDeliveryNotStarted("conversation_unavailable", "この種類の会話は確認カードの結果送信に対応していません。");
            }
            await this.options.hub.submitReviewAnswer({ ...target, agent: targetAgent, conversationId: deck.conversationId },
              { deckId, ...answer, retrying });
          });
          if (previous.state === "open") this.publish(this.change(previous, v));
          if (previous.taskId !== undefined) this.options.taskChanged?.();
          return { ...reply, ok: true, result };
        } catch (error) {
          return { ...reply, ok: false, error: this.wireError(error) };
        }
      }
      case "review_cards_dismiss": {
        try {
          const deck = await this.options.store.dismiss(request.deckId);
          const change = this.change(deck, v);
          this.publish(change, client);
          if (deck.taskId !== undefined) this.options.taskChanged?.();
          return change;
        } catch (error) {
          const { code, message } = this.wireError(error);
          return { type: "error", v, id: request.deckId, code, message };
        }
      }
    }
  }

  async reconcileTasks(conversationIds?: ReadonlySet<string>): Promise<void> {
    try {
      for (const entry of await this.options.store.reconcileTasks(conversationIds)) this.publish(this.change(entry, 1));
    } catch (error) {
      this.wireError(error);
    }
  }

  removeConversation(conversationId: string): Promise<boolean> {
    const inFlight = this.cleanups.get(conversationId);
    if (inFlight !== undefined) return inFlight;
    const cleanup = this.removeConversationOnce(conversationId).finally(() => this.cleanups.delete(conversationId));
    this.cleanups.set(conversationId, cleanup);
    return cleanup;
  }

  drainCleanups(): Promise<void> {
    if (this.cleanupSweep === undefined) {
      this.cleanupSweep = (async () => {
        try {
          const ids = await pendingReviewCardsCleanups(this.options.store.root);
          for (const id of ids) await this.removeConversation(id);
        } catch (error) {
          this.wireError(error);
        }
      })().finally(() => { this.cleanupSweep = undefined; });
    }
    return this.cleanupSweep;
  }

  private async removeConversationOnce(conversationId: string): Promise<boolean> {
    try {
      const decks = this.options.store.list({ conversationIds: [conversationId] });
      await this.options.store.removeConversation(conversationId);
      await clearReviewCardsCleanup(this.options.store.root, conversationId);
      if (decks.length > 0) this.publish(this.change(decks[0]!, 1));
      if (decks.some(({ taskId }) => taskId !== undefined)) this.options.taskChanged?.();
      return true;
    } catch (error) {
      this.wireError(error);
      return false;
    }
  }

  private change(entry: { conversation: string; conversationId: string }, v: number): ReviewCardsChanged {
    const { conversation, conversationId } = entry;
    return { type: "review_cards_changed", v, conversation, conversationId, deck: this.options.store.currentOpen(conversationId) ?? null };
  }

  private publish(payload: ReviewCardsChanged, except?: object): void {
    const line = encodeHubMessage({ type: "review_cards_update", payload });
    for (const [client, write] of this.watchers) {
      if (client === except) continue;
      try { write(line); } catch { /* 切断は次の一覧取得で回復する。 */ }
    }
  }

  private deckNotFound(): ReviewCardsError {
    return new ReviewCardsError("deck_not_found", "確認カードが見つかりませんでした。");
  }

  private wireError(error: unknown): ReviewCardsWireError {
    if (error instanceof ReviewCardsError) {
      const { code, message, hint, candidates } = error;
      return { code, message, ...(hint === undefined ? {} : { hint }), ...(candidates === undefined ? {} : { candidates }) };
    }
    this.options.log?.(`確認カードの処理に失敗: ${String(error)}`);
    return { code: "internal", message: "確認カードを処理できませんでした。" };
  }
}
