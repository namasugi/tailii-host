import type { ReviewCardsRequest, ReviewCardsResponse } from "../commands/reviewCommand.js";
import type { SessionInfo } from "../protocol.js";
import type {
  ReviewCardsAutoChanged, ReviewCardsChanged, ReviewCardsReply, ReviewCardsRequestMessage, ReviewCardsWireError,
} from "../protocol/reviewCardsMessages.js";
import {
  claudeHooksPresent, reviewAutoAvailability, reviewAutoStartContext, reviewAutoStopReason, ReviewAutoSettings, ReviewAutoTurns,
  type ReviewAutoHookReply, type ReviewAutoHookRequest, type ReviewAutoState,
} from "../reviewCards/auto.js";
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
  /** 確認カードを自動で出すスイッチの保存（省略時はストアと同じ場所の `auto.json`, review-cards 15.2）。 */
  autoSettings?: ReviewAutoSettings;
  /** タスク管理の一覧に残っているタスクの会話か（スイッチを見ない, 15.2）。 */
  taskConversation?: (conversation: string, conversationId: string | undefined) => boolean;
  /** 会話名から今の会話 ID（フックの `session_id` が無いときの補い）。 */
  conversationIdFor?: (conversation: string) => string | undefined;
  /**
   * 会話 ID から会話の記録（会話のメタデータ）。スイッチの状態をこれで決め、会話の一覧（tmux / herdr）の取得を待たない。
   * 省略時は `listSessions` を `autoLookupTimeoutMs` で打ち切って使う。
   */
  conversationRecord?: (conversationId: string) => ReviewAutoConversation | undefined;
  /** `conversationRecord` の無いときに会話の一覧を待つ上限（ms。既定 2 秒）。 */
  autoLookupTimeoutMs?: number;
  /**
   * hub がこの会話を今処理中と見ているか（読み取りだけ）。UserPromptSubmit の relay の知らせを hub が当てはめる**前**に
   * 聞き、処理中でなければ新しいターンとして、終わりを取りこぼして残った記録を消す。省略時は見分けない。
   */
  sessionProcessing?: (session: string) => boolean;
}

/** スイッチの状態を決めるのに使う会話の記録。 */
export interface ReviewAutoConversation {
  name: string;
  cwd: string;
  agent?: "claude" | "codex" | "agy";
  executionRoute?: "api";
  /** 起動時にフック付きだったか（記録の無い会話は無効化の印を見る）。 */
  claudeHooks?: boolean;
  taskId?: string;
}

/** hub が受ける処理中の知らせ（フックの relay と engine の取り消し）のうち、スイッチの判定に使う欄。 */
export interface ReviewAutoProcessingEvent {
  session: string;
  state: "active" | "done";
  event?: string;
  editedFiles?: true;
  /** `agent_id` 付きのフック（サブエージェント・CLI 内部の複製）の終わり。本体のターンを終えない。 */
  subagent?: true;
}

/** 会話の一覧が時間内に取れなかった。 */
const LOOKUP_TIMED_OUT = Symbol("lookup-timed-out");

/** 作成中の表示を下ろす終わり（念押しの後の完了・Esc の中断・API エラー・送信の取り消し）。 */
const REVIEW_AUTO_TURN_END_EVENTS: ReadonlySet<string> = new Set(["Stop", "StopFailure", "Interrupt", "prompt-cancelled"]);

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
  private readonly autoSettings: ReviewAutoSettings;
  private readonly autoTurns = new ReviewAutoTurns();

  constructor(private readonly options: ReviewCardsRelayOptions) {
    this.autoSettings = options.autoSettings ?? new ReviewAutoSettings(options.store.root);
  }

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
      // このターンの終わりの念押しは要らない（review-cards 15.3 の 3）。
      this.autoTurns.put(target.conversation);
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
        // カードの一覧を先に読む（スイッチの状態のために会話の一覧の取得を待たせない）。
        let listed: { decks: ReturnType<ReviewCardsStore["list"]>; error?: ReviewCardsWireError };
        try {
          listed = { decks: this.options.store.list(request) };
        } catch (error) {
          listed = { decks: [], error: this.wireError(error) };
        }
        const auto = await this.autoStates(request.conversationIds);
        return { type: "review_cards_list_response", v, id: request.id, ...listed, ...auto };
      }
      case "review_cards_auto_set": {
        const { requestId, conversationId, on } = request;
        const reply = { type: "review_cards_auto_result", v, requestId, conversationId } as const;
        try {
          // 会話の記録が時間内に引けなかったときは、開いていない会話と同じく押せる形で扱う（フックはオンの会話の
          // フックからしか聞かれず、対象外の会話でオンにしても何も起きない）。
          const found = await this.lookupConversations([conversationId]);
          const session = found === LOOKUP_TIMED_OUT ? undefined : found.get(conversationId);
          const before = this.autoState(conversationId, session);
          if (on && !before.available) {
            return { ...reply, ok: false, error: { code: "auto_unavailable", message: "この会話では自動で出せません。" }, auto: before };
          }
          const changed = this.autoSettings.set(conversationId, on);
          const auto = this.autoState(conversationId, session);
          if (changed) this.publishAuto(session?.name ?? conversationId, conversationId, auto, v);
          return { ...reply, ok: true, auto };
        } catch (error) {
          return { ...reply, ok: false, error: this.wireError(error) };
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
      this.autoSettings.remove(conversationId);
      await clearReviewCardsCleanup(this.options.store.root, conversationId);
      if (decks.length > 0) this.publish(this.change(decks[0]!, 1));
      if (decks.some(({ taskId }) => taskId !== undefined)) this.options.taskChanged?.();
      return true;
    } catch (error) {
      this.wireError(error);
      return false;
    }
  }

  // MARK: - 確認カードを自動で出す（review-cards 15 章）

  /**
   * フックの問い合わせ（`review_auto_hook`）。始めは指示の文、終わりは念押しの文を返す。判定に使えるものが
   * 揃わないとき・失敗したときは空の答え（フックは今と同じく無出力で通す）。
   */
  handleHook(request: ReviewAutoHookRequest): ReviewAutoHookReply {
    const reply = { type: "review_auto_hook_result", v: 1, id: request.id } as const;
    this.autoTurns.noteHook(request.session);
    // サブエージェント・CLI 内部の複製の始め・終わりは、会話のターンではない（本体のターンを動かさない）。
    if (request.subagent === true) return reply;
    try {
      const { session, promptId } = request;
      const ids = [...new Set([request.conversationId, this.options.conversationIdFor?.(session)]
        .filter((id): id is string => id !== undefined && id.length > 0))];
      const conversationId = ids[0];
      const on = ids.some((id) => this.autoSettings.isOn(id));
      const task = this.options.taskConversation?.(session, conversationId) === true ||
        ids.some((id) => this.options.taskOwner?.(session, id) !== undefined);
      if (request.event === "UserPromptSubmit") {
        this.autoTurns.begin(session, promptId, conversationId);
        const context = reviewAutoStartContext({ on, task, subagent: false, slash: request.slash === true, conversation: session });
        return context === null ? reply : { ...reply, context };
      }
      const turn = this.autoTurns.current(session, promptId);
      const block = reviewAutoStopReason({ on, task, stopHookActive: request.stopHookActive === true, turn, conversation: session });
      if (block !== null && turn !== undefined) {
        turn.nudged = true;
        turn.creating = true;
        turn.conversationId ??= conversationId;
        this.publishCreating(session, turn.conversationId);
        return { ...reply, block };
      }
      const ended = this.autoTurns.end(session);
      if (ended?.creating === true) this.publishCreating(session, ended.conversationId ?? conversationId);
      return reply;
    } catch (error) {
      this.options.log?.(`確認カードの自動の判定に失敗: ${String(error)}`);
      return reply;
    }
  }

  /**
   * 処理中の知らせ（フックの relay・engine の取り消し）を見る。ファイルを変えるツールの実行をこのターンに数え、
   * 終わり（中断・エラー終了・取り消し）で作成中の表示を下ろす。`agent_id` 付きのフックの終わりは本体のターンではない。
   */
  observeProcessing(message: ReviewAutoProcessingEvent): void {
    try {
      if (message.state === "active") {
        if (message.editedFiles === true) this.autoTurns.edit(message.session);
        // 新しいターンの始まりを、hub の処理中の状態で見分ける。前提の順番（hubDaemon で固定）:
        //   1. フックは UserPromptSubmit の relay の知らせ（処理開始）を送ってから、hub に問い合わせる。
        //   2. hubDaemon は relay の知らせを、この関数 → `hub.handleRelayMessage` の順で渡す。
        // だからここで聞く処理中の状態は、この知らせを当てはめる前のもの。処理中でなければ前のターンは終わっていて、
        // 残っている記録（Stop の答えの時間切れと完了の知らせの取りこぼしが重なったとき）は引き継がない。処理中なら
        // ターンの途中の発話なので、続く問い合わせ（`begin`）で記録を保つ。サブエージェントの始まりは使わない。
        if (message.event === "UserPromptSubmit" && message.subagent !== true &&
            this.options.sessionProcessing?.(message.session) === false) {
          this.endAutoTurn(message.session);
        }
        return;
      }
      if (message.subagent === true || message.event === undefined || !REVIEW_AUTO_TURN_END_EVENTS.has(message.event)) return;
      this.endAutoTurn(message.session);
    } catch (error) {
      this.options.log?.(`確認カードの自動の記録に失敗: ${String(error)}`);
    }
  }

  /**
   * hub が確定した処理の終わり（会話ログからの中断の確定・API エラー・Codex など）。フックの知らせで見る終わり
   * （Stop・StopFailure・Interrupt・prompt-cancelled）は `observeProcessing` が `agent_id` 付きかを見分けて扱うので、
   * ここでは二重に扱わない（hub の処理中の記録は `agent_id` 付きの Stop でも終わるため）。
   */
  hubProcessingDone(session: string, event: string | undefined): void {
    if (event !== undefined && REVIEW_AUTO_TURN_END_EVENTS.has(event)) return;
    this.endAutoTurn(session);
  }

  /** 会話の退役（終了・kill・pane の消滅）。同じ会話名で開き直しても前のターンの記録を残さない。 */
  sessionRetired(session: string): void {
    this.endAutoTurn(session);
  }

  private endAutoTurn(session: string): void {
    const ended = this.autoTurns.end(session);
    if (ended?.creating === true && ended.conversationId !== undefined) this.publishCreating(session, ended.conversationId);
  }

  /**
   * 会話 ID ごとの記録。会話のメタデータがあればそれを使い、無ければ会話の一覧を短い時間だけ待つ（間に合わなければ
   * `LOOKUP_TIMED_OUT`）。
   */
  private async lookupConversations(
    conversationIds: readonly string[],
  ): Promise<Map<string, ReviewAutoConversation> | typeof LOOKUP_TIMED_OUT> {
    const found = new Map<string, ReviewAutoConversation>();
    const record = this.options.conversationRecord;
    if (record !== undefined) {
      for (const id of conversationIds) {
        const entry = record(id);
        if (entry !== undefined) found.set(id, entry);
      }
      return found;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sessions = await Promise.race([
      this.options.listSessions(),
      new Promise<typeof LOOKUP_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(LOOKUP_TIMED_OUT), this.options.autoLookupTimeoutMs ?? 2_000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (sessions === LOOKUP_TIMED_OUT) return sessions;
    for (const id of conversationIds) {
      const matches = sessions.filter((session) => (session.providerSessionId ?? session.claudeSessionId) === id);
      const session = matches.find((entry) => entry.alive) ?? matches[0];
      if (session !== undefined) {
        found.set(id, {
          name: session.name, cwd: session.cwd,
          ...(session.agent !== undefined ? { agent: session.agent } : {}),
          ...(session.executionRoute !== undefined ? { executionRoute: session.executionRoute } : {}),
          ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
        });
      }
    }
    return found;
  }

  /**
   * 会話の状態。会話の記録が無い（Tailii で開いていない）ときは、開けばフック付きで起動するので押せる形にする。
   * フックの有無は、起動時の記録と無効化の印で決める（オフの会話ではフックの問い合わせが来ないため）。この hub が
   * フックの問い合わせを受けた会話は、それだけでフック付きとみなす。
   */
  private autoState(conversationId: string, session: ReviewAutoConversation | undefined): ReviewAutoState {
    const task = session !== undefined && (session.taskId !== undefined ||
      this.options.taskConversation?.(session.name, conversationId) === true);
    const hooks = session === undefined || (session.agent ?? "claude") !== "claude" || session.executionRoute !== undefined ||
      this.autoTurns.sawHook(session.name) || claudeHooksPresent(session.claudeHooks, session.cwd);
    const availability = reviewAutoAvailability({
      ...(session?.agent !== undefined ? { agent: session.agent } : {}),
      ...(session?.executionRoute !== undefined ? { executionRoute: session.executionRoute } : {}),
      task, hooks,
    });
    return {
      on: this.autoSettings.isOn(conversationId),
      ...availability,
      ...(this.autoTurns.creating(conversationId) ? { creating: true } : {}),
    };
  }

  private async autoStates(conversationIds: string[] | undefined): Promise<{ auto?: Record<string, ReviewAutoState> }> {
    if (conversationIds === undefined || conversationIds.length === 0) return {};
    try {
      const found = await this.lookupConversations(conversationIds);
      if (found === LOOKUP_TIMED_OUT) {
        this.options.log?.("確認カードの自動の状態: 会話の一覧が時間内に取れなかったので省きます");
        return {};
      }
      const auto: Record<string, ReviewAutoState> = {};
      for (const conversationId of conversationIds) auto[conversationId] = this.autoState(conversationId, found.get(conversationId));
      return { auto };
    } catch (error) {
      // 一覧が取れないときはスイッチの欄を省く（クライアントは前の値を保つ）。カードの一覧はそのまま返す。
      this.options.log?.(`確認カードの自動の状態を取得できませんでした: ${String(error)}`);
      return {};
    }
  }

  /** 作成中の上げ下げを知らせる。フックが呼んでいる会話なので、フック付きの Claude の会話として組み立てる。 */
  private publishCreating(session: string, conversationId: string | undefined): void {
    if (conversationId === undefined) return;
    const task = this.options.taskConversation?.(session, conversationId) === true;
    this.publishAuto(session, conversationId, {
      on: this.autoSettings.isOn(conversationId),
      ...reviewAutoAvailability({ task, hooks: true }),
      ...(this.autoTurns.creating(conversationId) ? { creating: true } : {}),
    }, 1);
  }

  private publishAuto(conversation: string, conversationId: string, auto: ReviewAutoState, v: number): void {
    const payload: ReviewCardsAutoChanged = { type: "review_cards_auto_changed", v, conversation, conversationId, auto };
    const line = encodeHubMessage({ type: "review_cards_update", payload });
    for (const write of this.watchers.values()) {
      try { write(line); } catch { /* 切断は次の一覧取得で回復する。 */ }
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
