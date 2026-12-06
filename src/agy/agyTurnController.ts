// agyTurnController.ts
// hub が 1 会話ずつ agy を動かすための制御役。
// AgyProcessPool と AgySession、AgyChatMapper を束ね、Tailii のコールバックへ接続する。

import {
  PROTOCOL_V1,
  type ControlMessage,
  type QuestionAnswer,
  type QuestionPromptQuestion,
  type ToolDiff,
} from "../protocol.js";
import type { AgyTierRecord } from "../shared/agyTierRecord.js";
import { AcpJsonRpcError, type AcpClient } from "./acpClient.js";
import { AgyChatMapper, isAskQuestionToolEvent } from "./agyChatMapper.js";
import {
  extractAgyQuestions,
  type AgyConfigChoice,
  type AgyConfigEvent,
  type AgyConfigState,
  type AgyEvent,
  type AgyPermissionDiff,
  type AgyQuestion,
  type AgyQuestionEvent,
  type AgySlashCommand,
  type AgyToolEvent,
} from "./agyEvents.js";
import {
  AgySession,
  type AgyContentBlock,
  type AgyImageContentBlock,
  type AgyPermissionCancelledEvent,
  type AgyPermissionRequestEvent,
  type AgySessionEvent,
} from "./agySession.js";

export const DEFAULT_AGY_OUT_OF_TURN_QUIET_MS = 2_500;
export const DEFAULT_AGY_LOAD_TIMEOUT_MS = 15_000;

export class AgySessionNotFoundError extends Error {
  readonly code = "AGY_SESSION_NOT_FOUND" as const;
  readonly sessionId: string;
  readonly reason: "not_found" | "timeout";

  constructor(sessionId: string, reason: "not_found" | "timeout", cause?: unknown) {
    const message =
      reason === "timeout"
        ? `会話（${sessionId}）の読み込みがタイムアウトしました。会話が見つからないか、応答がありません。`
        : `会話（${sessionId}）が見つかりません（Session not found）。削除されたか別の環境にある可能性があります。`;
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "AgySessionNotFoundError";
    this.sessionId = sessionId;
    this.reason = reason;
  }
}

export interface AgyApprovalRequest {
  id: string;
  tool: string;
  summary: string;
  cwd: string;
  diff?: ToolDiff;
  diffs?: readonly AgyPermissionDiff[];
  signal: AbortSignal;
}

export interface AgyTurnCompleteEvent {
  status: "completed" | "failed" | "cancelled";
  stopReason?: string;
  lastAssistantText?: string;
  error?: string;
  outOfTurn?: boolean;
}

export interface AgyTurnControllerCallbacks {
  onChatItem(session: string, message: ControlMessage): void;
  onProcessing(session: string, state: "active" | "done"): void;
  onTurnComplete?(session: string, event: AgyTurnCompleteEvent): void;
  onQuestion(
    session: string,
    question: { id: string; questions: QuestionPromptQuestion[] },
  ): void;
  onQuestionDismiss(session: string, id: string): void;
  onModel?(
    session: string,
    model: { modelId: string; name?: string; thoughtLevel?: string },
  ): void;
  onTitle?(session: string, title: string): void;
  onTier?(tier: AgyTierRecord): void;
  onCommands?(session: string, commands: AgySlashCommand[]): void;
  /** 権限確認。戻り値で allow / deny（取り下げ時は null）。hub が iOS の承認カードにつなぐ */
  requestApproval(
    session: string,
    req: AgyApprovalRequest,
  ): Promise<"allow" | "deny" | null>;
  onLog?(message: string): void;
}

export interface AgyProcessLeaseLike {
  readonly client: AcpClient;
  readonly cwd?: string;
  release(): void;
}

export interface AgyProcessPoolLike {
  acquire(cwd: string): Promise<AgyProcessLeaseLike>;
}

export interface AgyTurnControllerConfig {
  /** ターン外の活動が静かになってから done / onTurnComplete を出すまでの待ち時間（ms、既定: 2500）。 */
  outOfTurnQuietMs?: number;
  /** `session/load` のタイムアウト（ms、既定: 15000）。 */
  loadTimeoutMs?: number;
}

export interface AgyTurnControllerOptions extends AgyTurnControllerCallbacks, AgyTurnControllerConfig {
  pool: AgyProcessPoolLike;
}

export interface AgyOpenSessionParams {
  session: string;
  cwd: string;
  providerSessionId?: string;
  loadTimeoutMs?: number;
}

export interface AgyOpenSessionResult {
  providerSessionId: string;
  history: ControlMessage[];
  config: AgyConfigState;
  title?: string;
  pendingQuestions?: Array<{ id: string; questions: QuestionPromptQuestion[] }>;
}

export interface AgyStartTurnParams {
  session: string;
  text: string;
  clientUserMessageId?: string;
  images?: readonly { data: string; mimeType: string }[];
}

export interface AgyModelChoice extends AgyConfigChoice {
  modelId: string;
}

export interface AgyModeChoice extends AgyConfigChoice {
  modeId: string;
}

interface PendingQuestionEntry {
  id: string;
  questions: AgyQuestion[];
}

interface ManagedSessionState {
  readonly session: string;
  readonly cwd: string;
  readonly providerSessionId: string;
  readonly mapper: AgyChatMapper;
  readonly pendingQuestions: Map<string, PendingQuestionEntry>;
  readonly pendingApprovals: Map<string, AbortController>;
  readonly runningTools: Set<string>;
  lease: AgyProcessLeaseLike | null;
  agySession: AgySession | null;
  unsubscribeClientClose: (() => void) | null;
  reconnectingPromise: Promise<AgySession> | null;
  lastConfig: AgyConfigState;
  commands: AgySlashCommand[];
  activePrompts: number;
  processing: boolean;
  outOfTurnTimer: ReturnType<typeof setTimeout> | null;
  lastAssistantStreamId: string | null;
  lastAssistantText: string;
  turnPermissionDenied: boolean;
  turnHasAssistantText: boolean;
  deniedFallbackCounter: number;
  closed: boolean;
}

/**
 * 会話（Tailii の session 名）ごとに AgySession と AgyChatMapper を管理するコントローラ。
 */
export class AgyTurnController {
  private readonly pool: AgyProcessPoolLike;
  private readonly callbacks: AgyTurnControllerCallbacks;
  private readonly outOfTurnQuietMs: number;
  private readonly loadTimeoutMs: number;
  private readonly sessions = new Map<string, ManagedSessionState>();
  /** 同一 session に対する並行 openSession を直列化するロックキュー。 */
  private readonly openingQueues = new Map<string, Promise<unknown>>();
  /** closeSession が openSession 進行中に呼ばれたことを検知する世代番号。 */
  private readonly sessionEpochs = new Map<string, number>();

  constructor(
    pool: AgyProcessPoolLike,
    callbacks: AgyTurnControllerCallbacks,
    config?: AgyTurnControllerConfig,
  );
  constructor(options: AgyTurnControllerOptions);
  constructor(
    poolOrOptions: AgyProcessPoolLike | AgyTurnControllerOptions,
    maybeCallbacks?: AgyTurnControllerCallbacks,
    maybeConfig?: AgyTurnControllerConfig,
  ) {
    if ("acquire" in poolOrOptions && typeof poolOrOptions.acquire === "function") {
      this.pool = poolOrOptions;
      this.callbacks = maybeCallbacks!;
      this.outOfTurnQuietMs = maybeConfig?.outOfTurnQuietMs ?? DEFAULT_AGY_OUT_OF_TURN_QUIET_MS;
      this.loadTimeoutMs = maybeConfig?.loadTimeoutMs ?? DEFAULT_AGY_LOAD_TIMEOUT_MS;
    } else {
      const opts = poolOrOptions as AgyTurnControllerOptions;
      this.pool = opts.pool;
      this.callbacks = opts;
      this.outOfTurnQuietMs = opts.outOfTurnQuietMs ?? DEFAULT_AGY_OUT_OF_TURN_QUIET_MS;
      this.loadTimeoutMs = opts.loadTimeoutMs ?? DEFAULT_AGY_LOAD_TIMEOUT_MS;
    }
  }

  /**
   * セッションを開く。
   * `providerSessionId` が指定されていれば `session/load` で再開し、無ければ `session/new` で新規作成する。
   * 同一 `session` に対して並行に呼ばれた場合は直列化し、先のセッションを閉じてから次を開く。
   */
  async openSession(params: AgyOpenSessionParams): Promise<AgyOpenSessionResult> {
    const { session } = params;
    const prev = this.openingQueues.get(session) ?? Promise.resolve();
    const task = prev
      .catch(() => {
        // 先行する openSession の失敗は後続の openSession を妨げない。
      })
      .then(() => this.performOpenSession(params));

    const tracked = task
      .catch(() => {
        // tracked はキュー連結専用のため unhandled rejection を防ぐ。
      })
      .finally(() => {
        if (this.openingQueues.get(session) === tracked) {
          this.openingQueues.delete(session);
          this.sessionEpochs.delete(session);
        }
      });
    this.openingQueues.set(session, tracked);
    return task;
  }

  private async performOpenSession(
    params: AgyOpenSessionParams,
  ): Promise<AgyOpenSessionResult> {
    const { session, cwd, providerSessionId } = params;

    if (this.sessions.has(session)) {
      this.closeSession(session);
    }

    const epoch = (this.sessionEpochs.get(session) ?? 0) + 1;
    this.sessionEpochs.set(session, epoch);

    const lease = await this.pool.acquire(cwd);
    const agySession = new AgySession(lease.client);

    try {
      let resolvedSessionId: string;
      let config: AgyConfigState;
      let history: ControlMessage[] = [];
      let title: string | undefined;
      let mapper: AgyChatMapper;
      let restoredQuestions: { id: string; questions: AgyQuestion[] }[] = [];
      let restoredCommands: AgySlashCommand[] | undefined;

      if (typeof providerSessionId === "string" && providerSessionId.length > 0) {
        const loadTimeoutMs = params.loadTimeoutMs ?? this.loadTimeoutMs;
        let loaded;
        try {
          loaded = await agySession.load(providerSessionId, cwd, { timeoutMs: loadTimeoutMs });
        } catch (loadError) {
          throw wrapLoadError(providerSessionId, loadError);
        }
        resolvedSessionId = loaded.sessionId;
        config = loaded.config;
        title = extractLatestTitleFromHistory(loaded.history);
        mapper = new AgyChatMapper(resolvedSessionId);
        history = mapper.mapHistory(loaded.history);
        restoredQuestions = extractPendingQuestionsFromHistory(loaded.history);
        restoredCommands = extractLatestCommandsFromHistory(loaded.history);
      } else {
        const created = await agySession.create(cwd);
        resolvedSessionId = created.sessionId;
        config = created.config;
        mapper = new AgyChatMapper(resolvedSessionId);
      }

      // openSession 待機中に closeSession(session) が呼ばれていた場合は直ちに解放する。
      if (this.sessionEpochs.get(session) !== epoch) {
        agySession.close();
        lease.release();
        return {
          providerSessionId: resolvedSessionId,
          history,
          config,
          ...(title !== undefined ? { title } : {}),
        };
      }

      const state: ManagedSessionState = {
        session,
        cwd,
        providerSessionId: resolvedSessionId,
        mapper,
        pendingQuestions: new Map(),
        pendingApprovals: new Map(),
        runningTools: new Set(),
        lease: null,
        agySession: null,
        unsubscribeClientClose: null,
        reconnectingPromise: null,
        lastConfig: config,
        commands: restoredCommands ?? [],
        activePrompts: 0,
        processing: false,
        outOfTurnTimer: null,
        lastAssistantStreamId: null,
        lastAssistantText: "",
        turnPermissionDenied: false,
        turnHasAssistantText: false,
        deniedFallbackCounter: 0,
        closed: false,
      };

      this.bindSessionConnection(state, lease, agySession);
      this.sessions.set(session, state);
      const tier = agySession.tier;
      if (tier !== null) this.callbacks.onTier?.({ id: tier.id, name: tier.name });
      if (title !== undefined) {
        this.callbacks.onTitle?.(session, title);
      }
      if (restoredCommands !== undefined) {
        this.callbacks.onCommands?.(session, restoredCommands);
      }

      const pendingQuestionsForResult: Array<{ id: string; questions: QuestionPromptQuestion[] }> = [];
      for (const restored of restoredQuestions) {
        state.pendingQuestions.set(restored.id, {
          id: restored.id,
          questions: restored.questions,
        });
        const promptQuestions = toQuestionPromptQuestions(restored.questions);
        pendingQuestionsForResult.push({ id: restored.id, questions: promptQuestions });
        this.callbacks.onQuestion(session, { id: restored.id, questions: promptQuestions });
      }

      return {
        providerSessionId: resolvedSessionId,
        history,
        config,
        ...(title !== undefined ? { title } : {}),
        ...(pendingQuestionsForResult.length > 0
          ? { pendingQuestions: pendingQuestionsForResult }
          : {}),
      };
    } catch (error) {
      agySession.close();
      lease.release();
      throw error;
    }
  }

  /**
   * ターンを開始する（`AgySession.prompt` を投げて完了を待たずに `{ status: "started" }` で戻る）。
   * 処理中に呼ばれた場合は steer としてそのまま次の prompt を送る。
   * プロセス終了等で切断状態になっている場合は、同じ cwd でプールから取り直して `session/load` で
   * 開き直してから実行する（開き直しに失敗したら reject する）。
   */
  async startTurn(params: AgyStartTurnParams): Promise<{ status: "started" }> {
    const state = this.requireSession(params.session);
    const activeAgySession = await this.ensureConnected(state);

    const hasPendingQuestion = state.mapper.hasPendingQuestion;
    // 別の発言が送られたら未回答の設問を dismiss する。
    this.dismissAllQuestions(state);

    const preMessages = hasPendingQuestion
      ? state.mapper.continueQuestionTurn({
          text: params.text,
          clientUserMessageId: params.clientUserMessageId,
        })
      : state.activePrompts > 0
        ? state.mapper.queueTurn({
            text: params.text,
            clientUserMessageId: params.clientUserMessageId,
          })
        : state.mapper.startTurn({
            text: params.text,
            clientUserMessageId: params.clientUserMessageId,
          });

    for (const msg of preMessages) {
      this.callbacks.onChatItem(state.session, msg);
    }

    const blocks = buildPromptBlocks(params.text, params.images);
    return this.sendPromptForTurn(state, activeAgySession, blocks);
  }

  /** 進行中のターンを中断する（`session/cancel`）。未回答の設問も dismiss する。 */
  interruptTurn(session: string): void {
    const state = this.sessions.get(session);
    if (!state || state.closed) return;
    this.dismissAllQuestions(state);
    if (!state.agySession) return;
    try {
      state.agySession.cancel();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.callbacks.onLog?.(`[agy] cancel failed (session=${session}): ${message}`);
    }
  }

  /**
   * 設問（`ask_question`）に回答する。
   * 選ばれた選択肢の label（multiSelect は ", " 区切り、`otherText` があればそれ）を本文にして
   * 次の prompt を送り、`onQuestionDismiss` を出す。
   * 設問への回答は利用者ターンを増やさず、設問を出したターンの続きとして扱う。
   */
  async answerQuestion(
    session: string,
    id: string,
    answers: readonly QuestionAnswer[],
  ): Promise<boolean> {
    const state = this.sessions.get(session);
    if (!state || state.closed) return false;

    const pending = state.pendingQuestions.get(id);
    if (!pending) return false;

    state.pendingQuestions.delete(id);
    this.callbacks.onQuestionDismiss(session, id);

    const activeAgySession = await this.ensureConnected(state);
    const preMessages = state.mapper.continueQuestionTurn();
    for (const msg of preMessages) {
      this.callbacks.onChatItem(state.session, msg);
    }

    const replyText = formatQuestionReplyText(pending.questions, answers);
    const blocks = buildPromptBlocks(replyText);
    await this.sendPromptForTurn(state, activeAgySession, blocks);
    return true;
  }

  private sendPromptForTurn(
    state: ManagedSessionState,
    activeAgySession: AgySession,
    blocks: readonly AgyContentBlock[],
  ): { status: "started" } {
    this.clearOutOfTurnTimer(state);
    if (state.activePrompts === 0) {
      state.lastAssistantStreamId = null;
      state.lastAssistantText = "";
      state.turnPermissionDenied = false;
      state.turnHasAssistantText = false;
    }

    state.activePrompts += 1;
    if (!state.processing) {
      state.processing = true;
      this.callbacks.onProcessing(state.session, "active");
    }

    let promptPromise: Promise<{ stopReason: string }>;
    try {
      promptPromise = activeAgySession.prompt(blocks);
    } catch (syncError) {
      promptPromise = Promise.reject(syncError);
    }

    let stopReason: string | undefined;
    let promptError: string | undefined;

    void promptPromise
      .then(
        (result) => {
          if (state.closed || state.agySession !== activeAgySession) return;
          stopReason = result.stopReason;
          if (result.stopReason === "cancelled") {
            this.dismissAllQuestions(state);
          }
        },
        (error) => {
          const message = error instanceof Error ? error.message : String(error);
          promptError = message;
          this.callbacks.onLog?.(
            `[agy] prompt failed (session=${state.session}): ${message}`,
          );
          if (!state.closed && state.agySession === activeAgySession) {
            this.dismissAllQuestions(state);
          }
        },
      )
      .finally(() => {
        // 切断時の handleClientDisconnect で既に片付け済みの場合は二重処理しない。
        if (state.closed || state.agySession !== activeAgySession) return;

        state.activePrompts = Math.max(0, state.activePrompts - 1);

        if (state.activePrompts > 0) {
          // steer で前のターンが先に終わった場合: done は出さず、必要なら次ターンへ境界を進める。
          const steeredMessages = state.mapper.completeSteeredTurn();
          for (const msg of steeredMessages) {
            this.callbacks.onChatItem(state.session, msg);
          }
          state.lastAssistantStreamId = null;
          state.lastAssistantText = "";
          state.turnPermissionDenied = false;
          state.turnHasAssistantText = false;
          return;
        }

        // すべての未完了 prompt が 0 になったときだけターン終了の確定と done を出す。
        const endMessages = state.mapper.endTurn();
        for (const msg of endMessages) {
          this.callbacks.onChatItem(state.session, msg);
        }

        // H10: 権限確認を拒否し、assistant 本文が 1 文字も出ずに end_turn になった場合は説明を出す。
        if (
          promptError === undefined &&
          stopReason !== "cancelled" &&
          state.turnPermissionDenied &&
          !state.turnHasAssistantText
        ) {
          const turnIdx = Math.max(0, state.mapper.turnIndex);
          const suffix = state.deniedFallbackCounter > 0 ? `-${state.deniedFallbackCounter}` : "";
          state.deniedFallbackCounter += 1;
          this.callbacks.onChatItem(state.session, {
            type: "chat_output",
            v: PROTOCOL_V1,
            streamId: `agy-${state.providerSessionId}-t${turnIdx}-denied${suffix}`,
            role: "system",
            text: "権限の確認を拒否したため、処理を中断しました。",
            eof: true,
          });
        }

        const lastAssistantText =
          state.lastAssistantText.trim().length > 0 ? state.lastAssistantText : undefined;
        state.lastAssistantStreamId = null;
        state.lastAssistantText = "";
        state.turnPermissionDenied = false;
        state.turnHasAssistantText = false;

        if (state.processing) {
          state.processing = false;
          this.callbacks.onProcessing(state.session, "done");
        }

        if (promptError !== undefined) {
          this.callbacks.onTurnComplete?.(state.session, {
            status: "failed",
            error: promptError,
            ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
          });
        } else if (stopReason === "cancelled") {
          this.callbacks.onTurnComplete?.(state.session, {
            status: "cancelled",
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
          });
        } else {
          this.callbacks.onTurnComplete?.(state.session, {
            status: "completed",
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
          });
        }
      });

    return { status: "started" };
  }

  /** セッションの config から選択可能なモデル一覧を返す。 */
  listModels(session: string): AgyModelChoice[] {
    const state = this.sessions.get(session);
    if (!state) return [];
    const config = state.agySession?.config ?? state.lastConfig;
    if (!config) return [];

    if (config.model && config.model.options.length > 0) {
      return config.model.options.map((opt) => ({
        modelId: opt.value,
        value: opt.value,
        name: opt.name,
        ...(opt.description !== undefined ? { description: opt.description } : {}),
      }));
    }

    return config.availableModels.map((m) => ({
      modelId: m.modelId,
      value: m.modelId,
      name: m.name,
    }));
  }

  /** セッションの現在選択中モデル ID を返す。 */
  currentModelId(session: string): string | undefined {
    const state = this.sessions.get(session);
    if (!state) return undefined;
    const config = state.agySession?.config ?? state.lastConfig;
    if (!config) return undefined;
    if (config.model && typeof config.model.currentValue === "string" && config.model.currentValue.length > 0) {
      return config.model.currentValue;
    }
    if (typeof config.currentModelId === "string" && config.currentModelId.length > 0) {
      return config.currentModelId;
    }
    return undefined;
  }

  /**
   * セッションのモデルを切り替える（`session/set_model`）。
   * 切断状態であれば先に `session/load` で開き直してから実行する。
   */
  async setModel(session: string, modelId: string): Promise<void> {
    const state = this.requireSession(session);
    const activeAgySession = await this.ensureConnected(state);
    await activeAgySession.setModel(modelId);
    if (activeAgySession.config) {
      state.lastConfig = activeAgySession.config;
    }
  }

  /** セッションの config から選択可能なモード一覧を返す。 */
  listModes(session: string): AgyModeChoice[] {
    const state = this.sessions.get(session);
    if (!state) return [];
    const config = state.agySession?.config ?? state.lastConfig;
    if (!config?.mode) return [];
    return config.mode.options.map((opt) => ({
      modeId: opt.value,
      value: opt.value,
      name: opt.name,
      ...(opt.description !== undefined ? { description: opt.description } : {}),
    }));
  }

  /** セッションの現在選択中モード ID を返す。 */
  currentModeId(session: string): string | undefined {
    const state = this.sessions.get(session);
    if (!state) return undefined;
    const config = state.agySession?.config ?? state.lastConfig;
    const value = config?.mode?.currentValue;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  /**
   * セッションのモードを切り替える（`session/set_mode`）。
   * 切断状態であれば先に `session/load` で開き直してから実行する。
   */
  async setMode(session: string, modeId: string): Promise<void> {
    const state = this.requireSession(session);
    const activeAgySession = await this.ensureConnected(state);
    await activeAgySession.setMode(modeId);
    if (activeAgySession.config) {
      state.lastConfig = activeAgySession.config;
    }
  }

  /** セッションで受信済みのスラッシュコマンド候補一覧を返す。 */
  listCommands(session: string): AgySlashCommand[] {
    const state = this.sessions.get(session);
    if (!state) return [];
    return state.commands;
  }

  /** セッションが開いており、切断されていないかを返す。 */
  hasSession(session: string): boolean {
    const state = this.sessions.get(session);
    return (
      state !== undefined &&
      !state.closed &&
      state.agySession !== null &&
      state.lease !== null &&
      !state.lease.client.isClosed
    );
  }

  /** セッションが接続中かを返す（`hasSession` と同義）。 */
  isConnected(session: string): boolean {
    return this.hasSession(session);
  }

  /**
   * 切断状態だがセッション管理情報（mapper・providerSessionId）を保持しており、
   * `startTurn` 内の `ensureConnected` で再接続可能かを返す。
   */
  canReconnect(session: string): boolean {
    const state = this.sessions.get(session);
    return state !== undefined && !state.closed && !this.hasSession(session);
  }

  /** セッションで未完了の非質問ツール（in_progress / pending）が実行中かを返す。 */
  hasRunningTools(session: string): boolean {
    const state = this.sessions.get(session);
    if (!state || state.closed) return false;
    return state.runningTools.size > 0;
  }

  /**
   * セッションが未完了の作業（進行中プロンプト・実行中ツール・未回答の権限確認・ターン外活動タイマー）を
   * 抱えているかを返す。hub のアイドル終了保護に使う。
   */
  hasActiveWork(session: string): boolean {
    const state = this.sessions.get(session);
    if (!state || state.closed) return false;
    return (
      state.activePrompts > 0 ||
      state.runningTools.size > 0 ||
      state.pendingApprovals.size > 0 ||
      state.outOfTurnTimer !== null
    );
  }

  /** セッションを閉じ、`AgySession.close()` とプールの lease 解放を行う。 */
  closeSession(session: string): void {
    const state = this.sessions.get(session);
    const isOpening = this.openingQueues.has(session);
    if (!state && !isOpening) return;

    if (isOpening) {
      // 進行中の openSession があればキャンセル扱いにするため世代を進める。
      this.sessionEpochs.set(session, (this.sessionEpochs.get(session) ?? 0) + 1);
    } else {
      this.sessionEpochs.delete(session);
    }

    if (!state) return;
    this.sessions.delete(session);
    state.closed = true;

    this.clearOutOfTurnTimer(state);
    state.runningTools.clear();
    this.abortAllApprovals(state);
    this.dismissAllQuestions(state);

    const endMessages = state.mapper.endTurn();
    for (const msg of endMessages) {
      this.callbacks.onChatItem(state.session, msg);
    }

    state.activePrompts = 0;
    const wasProcessing = state.processing;
    state.processing = false;

    if (state.unsubscribeClientClose) {
      state.unsubscribeClientClose();
      state.unsubscribeClientClose = null;
    }
    if (state.agySession) {
      state.agySession.close();
      state.agySession = null;
    }
    if (state.lease) {
      state.lease.release();
      state.lease = null;
    }

    if (wasProcessing) {
      this.callbacks.onProcessing(state.session, "done");
    }
  }

  /** 管理中の全セッションを閉じる。 */
  closeAll(): void {
    for (const session of [...this.sessions.keys()]) {
      this.closeSession(session);
    }
  }

  private bindSessionConnection(
    state: ManagedSessionState,
    lease: AgyProcessLeaseLike,
    agySession: AgySession,
  ): void {
    state.lease = lease;
    state.agySession = agySession;

    agySession.onEvent((event) => {
      if (state.agySession !== agySession) return;
      this.handleSessionEvent(state, event);
    });
    agySession.onPermissionRequest((req) => {
      if (state.agySession !== agySession) return;
      void this.handlePermissionRequest(state, agySession, req);
    });
    agySession.onPermissionCancelled((ev) => {
      if (state.agySession !== agySession) return;
      this.handlePermissionCancelled(state, ev);
    });

    state.unsubscribeClientClose = lease.client.onClose((error) => {
      this.handleClientDisconnect(state, lease, agySession, error);
    });
  }

  private handleClientDisconnect(
    state: ManagedSessionState,
    lease: AgyProcessLeaseLike,
    agySession: AgySession,
    error?: Error,
  ): void {
    if (state.closed || state.agySession !== agySession) return;

    if (state.unsubscribeClientClose) {
      state.unsubscribeClientClose();
      state.unsubscribeClientClose = null;
    }
    state.agySession = null;
    state.lease = null;

    const reason = error?.message ?? "ACP client closed";
    this.callbacks.onLog?.(
      `[agy] client disconnected (session=${state.session}): ${reason}`,
    );

    this.clearOutOfTurnTimer(state);
    state.runningTools.clear();

    // 保留中の承認要求を abort し、未回答の設問を dismiss する。
    this.abortAllApprovals(state);
    this.dismissAllQuestions(state);

    // 途中まで開いていた assistant 発言があれば eof: true で確定する。
    const endMessages = state.mapper.endTurn();
    for (const msg of endMessages) {
      this.callbacks.onChatItem(state.session, msg);
    }

    const hadActivePrompts = state.activePrompts > 0;
    const lastAssistantText =
      state.lastAssistantText.trim().length > 0 ? state.lastAssistantText : undefined;
    state.lastAssistantStreamId = null;
    state.lastAssistantText = "";
    state.turnPermissionDenied = false;
    state.turnHasAssistantText = false;

    state.activePrompts = 0;
    if (state.processing) {
      state.processing = false;
      this.callbacks.onProcessing(state.session, "done");
    }
    if (hadActivePrompts) {
      this.callbacks.onTurnComplete?.(state.session, {
        status: "failed",
        error: reason,
        ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
      });
    }

    agySession.close();
    lease.release();
  }

  /**
   * セッションが切断状態であれば、同じ cwd でプールから lease を取り直して
   * `session/load` で再開する（mapper は既存のものを引き継ぐ）。
   */
  private async ensureConnected(state: ManagedSessionState): Promise<AgySession> {
    if (state.agySession && state.lease && !state.lease.client.isClosed) {
      return state.agySession;
    }

    // client が既に閉じていたがまだ切断後始末が走っていなかった場合の安全策。
    if (state.agySession && state.lease) {
      this.handleClientDisconnect(state, state.lease, state.agySession);
    }

    if (state.reconnectingPromise) {
      return state.reconnectingPromise;
    }

    const reconnectTask = (async (): Promise<AgySession> => {
      const newLease = await this.pool.acquire(state.cwd);
      const newAgySession = new AgySession(newLease.client);
      try {
        // 配信済みの本文は再送せず、設問の残存状態とコンテキスト使用量を同期する。
        let loaded;
        try {
          loaded = await newAgySession.load(state.providerSessionId, state.cwd, {
            timeoutMs: this.loadTimeoutMs,
          });
        } catch (loadError) {
          throw wrapLoadError(state.providerSessionId, loadError);
        }
        if (state.closed) {
          throw new Error(`Session closed during reconnect (${state.session})`);
        }
        state.mapper.syncQuestionsFromHistory(loaded.history);
        state.lastConfig = loaded.config;
        this.bindSessionConnection(state, newLease, newAgySession);
        const tier = loaded.tier;
        if (tier !== null) this.callbacks.onTier?.({ id: tier.id, name: tier.name });
        for (const event of loaded.history) {
          if (event.type === "usage") this.handleSessionEvent(state, event);
        }
        const restoredTitle = extractLatestTitleFromHistory(loaded.history);
        if (restoredTitle !== undefined) {
          this.callbacks.onTitle?.(state.session, restoredTitle);
        }
        return newAgySession;
      } catch (error) {
        newAgySession.close();
        newLease.release();
        throw error;
      }
    })();

    const reconnectingPromise = reconnectTask.finally(() => {
      if (state.reconnectingPromise === reconnectingPromise) {
        state.reconnectingPromise = null;
      }
    });
    state.reconnectingPromise = reconnectingPromise;

    return reconnectingPromise;
  }

  private handleSessionEvent(state: ManagedSessionState, event: AgySessionEvent): void {
    if (state.closed) return;
    if (event.type === "permission_request" || event.type === "permission_cancelled") {
      // onPermissionRequest / onPermissionCancelled で処理するため二重処理しない。
      return;
    }

    const mapped = state.mapper.mapEvent(event);
    for (const message of mapped) {
      if (message.type === "chat_output" && message.role === "assistant" && message.text.length > 0) {
        if (state.activePrompts > 0) {
          state.turnHasAssistantText = true;
        }
        if (state.lastAssistantStreamId !== message.streamId) {
          state.lastAssistantStreamId = message.streamId;
          state.lastAssistantText = message.text;
        } else {
          state.lastAssistantText += message.text;
        }
      }
      this.callbacks.onChatItem(state.session, message);
    }

    if (event.type === "tool" && !isAskQuestionToolEvent(event)) {
      if (event.status === "in_progress" || event.status === "pending") {
        state.runningTools.add(event.toolCallId);
      } else {
        state.runningTools.delete(event.toolCallId);
      }
    }

    if (state.activePrompts === 0 && isSubstantiveOutOfTurnEvent(event, mapped)) {
      this.touchOutOfTurnActivity(state);
    }

    if (event.type === "question") {
      this.handleQuestionEvent(state, event);
      return;
    }

    if (event.type === "title") {
      this.callbacks.onTitle?.(state.session, event.title);
      return;
    }

    if (event.type === "commands") {
      state.commands = event.commands;
      this.callbacks.onCommands?.(state.session, event.commands);
      return;
    }

    if (event.type === "config") {
      if (state.agySession?.config) {
        state.lastConfig = state.agySession.config;
      }
      this.handleConfigEvent(state, event);
    }
  }

  private touchOutOfTurnActivity(state: ManagedSessionState): void {
    if (!state.processing) {
      state.processing = true;
      this.callbacks.onProcessing(state.session, "active");
    }
    this.clearOutOfTurnTimer(state);
    state.outOfTurnTimer = setTimeout(() => {
      state.outOfTurnTimer = null;
      this.finishOutOfTurnActivity(state);
    }, this.outOfTurnQuietMs);
    state.outOfTurnTimer.unref?.();
  }

  private finishOutOfTurnActivity(state: ManagedSessionState): void {
    if (state.closed || state.activePrompts > 0) return;
    const endMessages = state.mapper.endTurn();
    for (const msg of endMessages) {
      this.callbacks.onChatItem(state.session, msg);
    }
    const lastAssistantText =
      state.lastAssistantText.trim().length > 0 ? state.lastAssistantText : undefined;
    state.lastAssistantStreamId = null;
    state.lastAssistantText = "";
    if (state.processing) {
      state.processing = false;
      this.callbacks.onProcessing(state.session, "done");
    }
    this.callbacks.onTurnComplete?.(state.session, {
      status: "completed",
      outOfTurn: true,
      ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
    });
  }

  private clearOutOfTurnTimer(state: ManagedSessionState): void {
    if (state.outOfTurnTimer !== null) {
      clearTimeout(state.outOfTurnTimer);
      state.outOfTurnTimer = null;
    }
  }

  private handleQuestionEvent(
    state: ManagedSessionState,
    event: AgyQuestionEvent,
  ): void {
    // 既存の未回答設問があれば先に dismiss する。
    this.dismissAllQuestions(state);

    const id = `agy-q-${event.toolCallId}`;
    state.pendingQuestions.set(id, {
      id,
      questions: event.questions,
    });

    const questions = toQuestionPromptQuestions(event.questions);
    this.callbacks.onQuestion(state.session, { id, questions });
  }

  private handleConfigEvent(
    state: ManagedSessionState,
    event: AgyConfigEvent,
  ): void {
    if (!this.callbacks.onModel) return;
    // current_mode_update のように mode のみ変化したイベントでは onModel を発火しない。
    if (
      event.model === null &&
      event.thoughtLevel === null &&
      event.currentModelId === null
    ) {
      return;
    }

    const merged = state.agySession?.config ?? state.lastConfig ?? event;
    const modelId =
      event.model?.currentValue ??
      merged.model?.currentValue ??
      event.currentModelId ??
      merged.currentModelId;
    if (!modelId) return;

    const optionName =
      merged.model?.options.find((o) => o.value === modelId)?.name ??
      merged.availableModels.find((m) => m.modelId === modelId)?.name;
    const thoughtLevel =
      event.thoughtLevel?.currentValue ??
      merged.thoughtLevel?.currentValue ??
      undefined;

    this.callbacks.onModel(state.session, {
      modelId,
      ...(optionName !== undefined ? { name: optionName } : {}),
      ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
    });
  }

  private handlePermissionCancelled(
    state: ManagedSessionState,
    event: AgyPermissionCancelledEvent,
  ): void {
    const controller = state.pendingApprovals.get(event.requestId);
    if (!controller) return;
    state.pendingApprovals.delete(event.requestId);
    controller.abort();
  }

  private async handlePermissionRequest(
    state: ManagedSessionState,
    agySession: AgySession,
    req: AgyPermissionRequestEvent,
  ): Promise<void> {
    if (state.closed || state.agySession !== agySession) return;

    const approvalId = `agy:${state.providerSessionId}:${req.requestId}`;
    const tool = extractApprovalToolName(req.toolCall);
    const summary = extractApprovalSummary(req.toolCall);
    const diffs = req.diffs ?? req.toolCall?.diffs;
    const diff = diffs && diffs.length > 0 ? toProtocolToolDiff(diffs[0]!) : undefined;

    const abortController = new AbortController();
    state.pendingApprovals.set(req.requestId, abortController);

    let decision: "allow" | "deny" | null = "deny";
    try {
      decision = await this.callbacks.requestApproval(state.session, {
        id: approvalId,
        tool,
        summary,
        cwd: state.cwd,
        ...(diff !== undefined ? { diff } : {}),
        ...(diffs !== undefined && diffs.length > 0 ? { diffs } : {}),
        signal: abortController.signal,
      });
    } catch (error) {
      if (abortController.signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.callbacks.onLog?.(
        `[agy] requestApproval failed (session=${state.session}, id=${approvalId}): ${message}`,
      );
      decision = "deny";
    } finally {
      if (state.pendingApprovals.get(req.requestId) === abortController) {
        state.pendingApprovals.delete(req.requestId);
      }
    }

    // 取り消し後・切断後・セッション終了後に届いた決定は無視し respondPermission を呼ばない。
    if (
      state.closed ||
      abortController.signal.aborted ||
      state.agySession !== agySession
    ) {
      return;
    }

    // 中断していないのに取り下げ (null) が返ったときは、agy を待たせたままにしないため拒否として応答する。
    const resolvedDecision: "allow" | "deny" = decision ?? "deny";
    if (resolvedDecision === "deny" && state.activePrompts > 0) {
      state.turnPermissionDenied = true;
    }
    const optionId = this.selectPermissionOptionId(state.session, req, resolvedDecision);
    if (optionId !== null) {
      agySession.respondPermission(req.requestId, optionId);
    }
  }

  private selectPermissionOptionId(
    session: string,
    req: AgyPermissionRequestEvent,
    decision: "allow" | "deny",
  ): string | null {
    const targetKind = decision === "allow" ? "allow_once" : "reject_once";
    const matched = req.options.find((opt) => opt.kind === targetKind);
    if (matched) {
      return matched.optionId;
    }

    if (req.options.length > 0) {
      const fallback =
        decision === "allow"
          ? req.options[0]!
          : req.options[req.options.length - 1]!;
      this.callbacks.onLog?.(
        `[agy] permission option kind="${targetKind}" not found for requestId=${req.requestId} (session=${session}); falling back to optionId="${fallback.optionId}"`,
      );
      return fallback.optionId;
    }

    const defaultOptionId = decision === "allow" ? "allow" : "deny";
    this.callbacks.onLog?.(
      `[agy] permission options empty for requestId=${req.requestId} (session=${session}); falling back to "${defaultOptionId}"`,
    );
    return defaultOptionId;
  }

  private abortAllApprovals(state: ManagedSessionState): void {
    if (state.pendingApprovals.size === 0) return;
    const controllers = [...state.pendingApprovals.values()];
    state.pendingApprovals.clear();
    for (const controller of controllers) {
      controller.abort();
    }
  }

  private dismissAllQuestions(state: ManagedSessionState): void {
    if (state.pendingQuestions.size === 0) return;
    const ids = [...state.pendingQuestions.keys()];
    state.pendingQuestions.clear();
    for (const id of ids) {
      this.callbacks.onQuestionDismiss(state.session, id);
    }
  }

  private requireSession(session: string): ManagedSessionState {
    const state = this.sessions.get(session);
    if (!state || state.closed) {
      throw new Error(`AgyTurnController: session is not open (${session})`);
    }
    return state;
  }
}

function buildPromptBlocks(
  text: string,
  images?: readonly { data: string; mimeType: string }[],
): AgyContentBlock[] {
  const blocks: AgyContentBlock[] = [];
  if (text.length > 0 || !images || images.length === 0) {
    blocks.push({ type: "text", text });
  }
  if (images && images.length > 0) {
    for (const img of images) {
      const block: AgyImageContentBlock = {
        type: "image",
        data: img.data,
        mimeType: img.mimeType,
      };
      blocks.push(block);
    }
  }
  return blocks;
}

export function formatQuestionReplyText(
  questions: readonly AgyQuestion[],
  answers: readonly QuestionAnswer[],
): string {
  const parts: string[] = [];

  for (const answer of answers) {
    const q = questions[answer.questionIndex];
    const selectedLabels: string[] = [];
    if (q) {
      for (const idx of answer.selectedOptionIndexes) {
        const opt = q.options[idx];
        if (opt && opt.label.length > 0) {
          selectedLabels.push(opt.label);
        }
      }
    }

    const other = typeof answer.otherText === "string" ? answer.otherText.trim() : "";
    if (other.length > 0) {
      if ((answer.multiSelect || q?.multiSelect) && selectedLabels.length > 0) {
        parts.push([...selectedLabels, other].join(", "));
      } else {
        parts.push(other);
      }
    } else if (selectedLabels.length > 0) {
      parts.push(selectedLabels.join(", "));
    }
  }

  return parts.join("\n");
}

function extractApprovalToolName(toolCall: AgyToolEvent | null): string {
  if (!toolCall) return "Tool";
  switch (toolCall.kind) {
    case "execute":
      return "Bash";
    case "edit":
      return "Edit";
    case "read":
      return "Read";
    default:
      return toolCall.name && toolCall.name.length > 0
        ? toolCall.name
        : toolCall.kind || "Tool";
  }
}

function extractApprovalSummary(toolCall: AgyToolEvent | null): string {
  if (!toolCall) return "";
  const input = asRecord(toolCall.input);

  const command = pickString(input, "CommandLine", "commandLine", "command");
  if (command !== null) return command;

  const locationPath = toolCall.locations[0]?.path;
  if (typeof locationPath === "string" && locationPath.length > 0) {
    return locationPath;
  }

  const inputPath = pickString(input, "Path", "path", "file_path");
  if (inputPath !== null) return inputPath;

  if (toolCall.title.length > 0) return toolCall.title;
  return toolCall.name ?? "";
}

function pickString(
  record: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return null;
}

function extractLatestTitleFromHistory(history: readonly AgySessionEvent[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i];
    if (event?.type === "title" && event.title.length > 0) {
      return event.title;
    }
  }
  return undefined;
}

function extractLatestCommandsFromHistory(
  history: readonly AgyEvent[],
): AgySlashCommand[] | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i];
    if (event?.type === "commands") {
      return event.commands;
    }
  }
  return undefined;
}

function toQuestionPromptQuestions(questions: readonly AgyQuestion[]): QuestionPromptQuestion[] {
  return questions.map((q) => ({
    header: "質問",
    question: q.question,
    multiSelect: q.multiSelect,
    options: q.options.map((opt) => ({
      label: opt.label,
      description: opt.recommended ? "おすすめ" : "",
    })),
  }));
}

function extractPendingQuestionsFromHistory(
  history: readonly AgyEvent[],
): { id: string; questions: AgyQuestion[] }[] {
  const pendingByToolId = new Map<string, AgyQuestion[]>();
  const order: string[] = [];

  for (const event of history) {
    if (event.type === "tool" && isAskQuestionToolEvent(event)) {
      if (event.status === "in_progress" || event.status === "pending") {
        const extracted = extractAgyQuestions(event.input);
        const existing = pendingByToolId.get(event.toolCallId);
        if (extracted.length > 0) {
          pendingByToolId.set(event.toolCallId, extracted);
        } else if (existing === undefined) {
          pendingByToolId.set(event.toolCallId, []);
        }
        if (!order.includes(event.toolCallId)) {
          order.push(event.toolCallId);
        }
      } else {
        pendingByToolId.delete(event.toolCallId);
      }
      continue;
    }

    if (event.type === "question" && event.questions.length > 0) {
      pendingByToolId.set(event.toolCallId, event.questions);
      if (!order.includes(event.toolCallId)) {
        order.push(event.toolCallId);
      }
    }
  }

  const restored: { id: string; questions: AgyQuestion[] }[] = [];
  for (const toolCallId of order) {
    const questions = pendingByToolId.get(toolCallId);
    if (questions && questions.length > 0) {
      restored.push({
        id: `agy-q-${toolCallId}`,
        questions,
      });
    }
  }
  return restored;
}

function toProtocolToolDiff(diff: AgyPermissionDiff): ToolDiff {
  if (diff.oldText === undefined) {
    return {
      kind: "create",
      path: diff.path,
      newText: diff.newText ?? "",
    };
  }
  return {
    kind: "edit",
    path: diff.path,
    oldString: diff.oldText,
    newString: diff.newText ?? "",
  };
}

function isSubstantiveOutOfTurnEvent(
  event: AgySessionEvent,
  mapped: readonly ControlMessage[],
): boolean {
  if (event.type === "message" && event.role === "assistant") {
    return mapped.some(
      (msg) => msg.type === "chat_output" && msg.role === "assistant" && msg.text.length > 0,
    );
  }
  if (event.type === "tool") {
    if (isAskQuestionToolEvent(event)) {
      return event.status === "in_progress" || event.status === "pending";
    }
    return true;
  }
  return false;
}

function wrapLoadError(sessionId: string, error: unknown): unknown {
  if (
    (error instanceof AcpJsonRpcError && error.code === -32002) ||
    (typeof (error as { code?: unknown })?.code === "number" &&
      (error as { code: number }).code === -32002) ||
    (error instanceof Error && /session not found/i.test(error.message))
  ) {
    return new AgySessionNotFoundError(sessionId, "not_found", error);
  }
  if (error instanceof Error && error.message.startsWith("ACP request timed out")) {
    return new AgySessionNotFoundError(sessionId, "timeout", error);
  }
  return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
