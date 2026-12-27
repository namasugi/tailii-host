import type { CodexConfirmedPermissions } from "../protocol/codexConfirmedPermissions.js";
import type { TaskReviewCardsSubmission } from "../tasks/conversation.js";
import { approvalNotification, describeToolForApproval } from "../approval/hook.js";
import { ReviewCardsError, ReviewDeliveryNotStarted } from "../reviewCards/types.js";
import { OPS_LITERAL_REQUIRED, OPS_PERMISSION_CHANGED, opsTerminalPromptSafe } from "../ops/chatSafety.js";
import { OpsChatProgress, opsTranscriptOffset, readOpsClaudeTurn, readOpsCodexActiveTurn, readOpsCodexTurn, type OpsChatAnchor, type TurnTranscript } from "../ops/chatProgress.js";
import type { OpsResult } from "../ops/contract.js";
import { listPendingApprovals } from "../approval/approvalMailbox.js";
import { approvalViews, questionView } from "../commands/chat/chatWaiting.js";
import { findCodexRollout } from "../commands/chat/chatState.js";
import { gitMergeCheck, gitMergeSummary, runGit, tailiiWorktreeRepoRoot } from "../services/gitService.js";
import { autoMergeCheckFailure, mergeCheckError, mergeConflictFailure, mergePrompt, parseMergeIntent, removeTemporaryMergeWorktree, taskMergeCheckpoint, verifiedTaskMergeResult, verifyMerge, type MergeCheck, type MergeIntent } from "./worktreeMerge.js";
import { tailiiBots } from "../tailiiBot/store.js";
import type { TaskCodexConversationPolicy, TaskCodexSandbox, TaskMergeCheckpoint, TaskMergeFailure, TaskMergeResult } from "../tasks/types.js";
// sessionHub.ts
// tailii (TS host) — connection 非依存 Session Hub コア。

import type { ReaperTickOptions, ReaperTickResult } from "./reaper.js";
import { reaperTick } from "./reaper.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bumpHeartbeat, listHeartbeatSessions, readHeartbeat, removeHeartbeat, writeHeartbeat } from "../sessions/heartbeat.js";
import { canonicalPath, claudeProjectSlug, ensureDirectory0700, missingWorktreeFallback } from "../shared/paths.js";
import type { ClaudeModelObservation, EngineRelayMessage, SessionProcessingMessage } from "./engineRelaySocket.js";
import {
  CLAUDE_API_AUTH_UNKNOWN_GUIDANCE, CLAUDE_API_FORBIDDEN_GUIDANCE, CLAUDE_OAUTH_ORG_GUIDANCE, type ClaudeApiDenial,
} from "../shared/claudeApiDenial.js";
import type { SandboxRetryApproval } from "../protocol/messages.js";
import { encodeControlMessage } from "../protocol.js";
import {
  decodeHubClientLine,
  decodeHubServerLine,
  encodeHubMessage,
  type AgyOpenSessionSnapshot,
  type HubClientMessage,
  type HubPushEvent,
  type HubServerMessage,
  type PendingQuestionSnapshotEntry,
  WORKDIR_CHANGE_LEASE_MS,
} from "./hubProtocol.js";
import type {
  ClaudeSessionInfo,
  ControlMessage,
  QuestionPromptQuestion,
  SlashCommandInfo,
  SubagentControlStatus,
  SubagentTranscriptEntry,
} from "../protocol.js";
import {
  AUTO_COMPACT_WINDOW_STREAM_ID,
  CLAUDE_CONTEXT_WINDOW_STREAM_ID,
  EFFORT_STREAM_ID,
  HISTORY_BEGIN_STREAM_ID,
  HISTORY_DONE_STREAM_ID,
  findTrailingTurnEndMarkerMs,
  findTrailingUserPromptText,
  hasTrailingToolResult,
  type ClaudeTurnLifecycleEvent,
} from "../chat/transcriptTailer.js";
import { AgyProcessPool } from "../agy/agyProcessPool.js";
import {
  AgySessionStore,
  normalizeAgyTitle,
  type AgySessionStoreLike,
} from "../agy/agySessionStore.js";
import type { AgyConfigState, AgySlashCommand } from "../agy/agyEvents.js";
import { AgyChildAgentReader, type AgyChildAgentSource } from "../agy/agyChildAgents.js";
import type { AgySessionSettingsStoreLike } from "../agy/agySessionSettingsStore.js";
import {
  AgyTurnController,
  type AgyApprovalRequest,
  type AgyOpenSessionParams,
  type AgyStartTurnParams,
  type AgyTurnCompleteEvent,
  type AgyTurnControllerCallbacks,
} from "../agy/agyTurnController.js";
import {
  AGY_TERMINAL_PRESENCE_WARNING,
  checkAgyTerminalPresenceLock,
  type AgyTerminalPresenceLockOptions,
} from "../agy/agyPresenceLock.js";
import type { ChatAgent } from "../chat/chatTailController.js";
import type { ClaudeHistoryCursor, ClaudeHistoryWindowOptions } from "../chat/claudeHistoryWindow.js";
import type { BackgroundCommandStopResult } from "../chat/backgroundCommandStop.js";
import { HistoryPageImages } from "./historyPageImages.js";
import { LATEST_HISTORY_PAGE_TIMEOUT_MS, OLDER_HISTORY_PAGE_TIMEOUT_MS } from "./historyPageLimits.js";
import {
  measureHistoryPageResponseOverheadBytes,
  mergeCodexReasoningHistory,
  sliceHistoryPage,
  trimHistoryPageLinesToMaxBytes,
  type HistoryPageAnchor,
  type HistoryPageSlice,
} from "./historyPage.js";
import { attachmentImagePaths, readImagePath, type ImageService } from "../chat/imageService.js";
import type { PanePreviewMode } from "./panePreviewPump.js";
import { TERMINAL_DRAFT_RETRY_MS, TerminalHolds, type TypingPause } from "./terminalHolds.js";
import { sameUsageLimitWait, usageLimitResetAt, type UsageLimitWaitState } from "../shared/usageLimitWait.js";
import type { QuestionAnswer } from "../protocol.js";
import { formatQuestionAnswerText, QuestionWaitingForDraftError, type QuestionDialogPresence } from "./questionInjection.js";
import { PROTOCOL_V1, PROTOCOL_V2 } from "../protocol.js";
import {
  ChatInjectionDeferredError,
  ChatInjectionRejectedError,
  DIALOG_WAITING_FOR_DRAFT,
  LoginCodeError,
  SEND_NOW_BLOCKED_BY_DIALOG,
  SEND_NOW_BLOCKED_BY_SHUTDOWN,
  SEND_NOW_EXPIRED_IN_QUEUE,
  type SendQueuedNowOutcome,
} from "../backend/tmux.js";
import type { CodexSessionStore } from "../codex/codexSessionStore.js";
import { acquireCodexArchiveLock } from "../shared/codexArchiveLock.js";
import { CodexAppServerManager, CodexCwdChangeError } from "../codex/codexAppServer.js";
import { CodexThreadStartUncertainError } from "../codex/threadStart.js";
import { isCodexRolloutFallbackIdentity, type CodexReasoningSummaryMessage } from "../codex/codexReasoningSummary.js";
import { isCodexReasoningSummarySuppressed } from "../codex/codexReasoningSummarySettings.js";
import { readCodexUsageLimitResetAt } from "../codex/codexAccountUsage.js";
import { codexLimitMessage } from "../codex/codexTurnError.js";
import type { ApiAgentIdleCloseOutcome, ApiAgentManagerOptions, ApiAgentOpsApprovalState, ApiAgentRelocateOutcome, ApiAgentStatusMessage } from "../apiAgent/manager.js";
import { API_AGENT_ERROR_MESSAGES, ApiAgentRejectedError } from "../apiAgent/config.js";
import type { ApiAgentConfig } from "../protocol.js";
import {
  CodexNativeTurnController,
  CodexSandboxTurnActiveError,
  CodexTurnNotStartedError,
  chatContentKey,
  type CodexAppServerThreadRuntime,
  type CodexNativeTurnControllerOptions,
  type CodexTurnOutcome,
  type CodexTurnControllerRuntime,
} from "../codex/codexNativeTurnController.js";
import { requestApiAgentApproval } from "../apiAgent/approvalBridge.js";
import {
  COLLABORATION_MODE_STREAM_ID as CODEX_COLLABORATION_MODE_STREAM_ID,
  CONTEXT_STREAM_ID as CODEX_CONTEXT_STREAM_ID,
  CONTEXT_WINDOW_STREAM_ID as CODEX_CONTEXT_WINDOW_STREAM_ID,
  MODEL_STREAM_ID as CODEX_MODEL_STREAM_ID,
  type CodexTurnLifecycleEvent,
} from "../codex/codexRolloutTailer.js";
import type { SessionMeta } from "../sessions/sessionMetadataStore.js";
import { claudeTranscriptPathFor } from "../sessions/transcriptPath.js";
import { ensureClaudeMetaCwd, followMovedTranscript, locateClaudeTranscript } from "../sessions/claudeTranscriptLocator.js";
import { WorkflowJournalReader, workflowRunDirectories } from "../chat/subagentTailer.js";
import { cwdMarker } from "../shared/cwdMarker.js";
import { isNonBlockingQuestionId } from "../codex/codexAsyncQuestion.js";
import { createHash, randomUUID } from "node:crypto";
import { appendChatDelivery, utteranceDigest } from "./chatDeliveryLog.js";
import {
  codexChatTurnError, isChatEventErrorKind, type ApprovalResolution, type ChatEventInput, type ChatSessionObservation, type QuestionResolution,
  type SessionChatEvent, type SessionEndReason,
} from "./chatEventLog.js";
import { describeUsageLimitWait } from "../shared/usageLimitWait.js";
import { TURN_DONE_DELAY_MS, type PresenceState, type PushDispatcher, type PushPresenceConnection } from "../push/pushDispatcher.js";
import { isValidDeviceId, normalizeDeviceId, type PushDeviceStore } from "../push/pushDeviceStore.js";
import { handlePushRegister, handlePushUnregister } from "../push/pushRegistration.js";
import { findTrailingClaudeVersion } from "../shared/claudeVersionRecord.js";
import type { AgyTierRecorder } from "../shared/agyTierRecord.js";
import type { ApnsConfigStore } from "../push/apnsConfigStore.js";
import {
  findTrailingAssistantText,
  questionNotificationBody,
  summarizeForNotification,
  TURN_DONE_BODY_CHARS,
} from "../push/pushContent.js";

export interface HubTail {
  open(cwd: string, preferredSessionId: string | null, newerThanMs?: number | null, agent?: ChatAgent, api?: boolean): void;
  stop(): void;
  mcpSkills?(): readonly SlashCommandInfo[];
  /** ページの有限再生。本文だけを出し、fd を閉じてから完了する（画像・子 transcript は読まない）。 */
  readHistory?(cwd: string, preferredSessionId: string | null, agent: ChatAgent, signal: AbortSignal,
    window?: ClaudeHistoryWindowOptions): Promise<void>;
  subagentTranscript?(nodeId: string, before?: number): {
    entries: SubagentTranscriptEntry[];
    omitted: number;
  };
  /** バックグラウンドタスク一覧からの背景コマンドの停止（任意実装）。 */
  stopBackgroundCommand?(nodeId: string): Promise<BackgroundCommandStopResult>;
}

export interface HubPreviewPump {
  start(session: string, mode?: PanePreviewMode, opts?: { emitInitial?: boolean }): void;
  stop(): void;
  /** 前面購読者の参加時に、直近の入力待ちフレームを再送する（任意実装）。 */
  resendLastIfInteractive?(): void;
  /** 前面購読の追加時、一覧用の休止を打ち切って再取得する（任意実装）。 */
  requestRefresh?(): void;
  /** 発話を打つ前に、先に出した残留バナーを解消する（任意実装）。 */
  invalidateResidue?(): void;
  /**
   * iPhone が会話を開いた（前面購読が始まった）ときに 1 回だけ、端末側で上へスクロールされた画面を
   * 最新位置へ戻す準備をする（任意実装, jump-to-latest）。以後は次に開くまで Mac 側のスクロールを尊重する。
   */
  armJumpToLatest?(): void;
}

/**
 * chat 注入（chatInjector）へ渡す会話文脈。backend の sendTextSubmit が入力欄の残存テキストの
 * 身元判定（restored-prompt-discard）に使う。遅延評価なので残存が無ければ transcript は読まない。
 */
export interface ChatInjectContext {
  opsNormalTurn?: true;
  opsExpectedPermissionMode?: string;
  opsBeforeSubmit?: (turnId?: string) => void;
  clientMessageId?: string;
  reviewFeedback?: { taskId: string; onInputAccepted: () => void; onDeferred: () => void };
  /** transcript に記録済みの直近の発話本文（claude 会話のみ。不明は null）。 */
  recordedPromptText: () => string | null;
  /**
   * 選択ダイアログが開いていたら Esc で閉じてから送る（chat-cancel-choice）。利用者が
   * 「この設問に答えずに送る」と決めた送信（`chat_send.cancelQuestionId`）が、いま未回答の
   * 設問を指しているときだけ true。hub が設問を持っていない送信では決して true にしない
   * （回答キーの注入中や、無関係な確認ダイアログを Esc で潰さないため）。
   */
  cancelChoice: boolean;
  /** backend が選択ダイアログを実際に閉じたときに呼ぶ（hub は未回答の設問を片付ける）。 */
  onChoiceCancelled: () => void;
  /** backend が入力欄に残っていた文字を送らずに消したときに呼ぶ（residue-clear。hub は会話内に出す）。 */
  onResidueDiscarded?: (text: string) => void;
  /**
   * 本文を打ち始めてよいか（graceful shutdown）。hub が終了の準備に入ると false になり、backend は打ち始める
   * 前に `ChatInjectionDeferredError` で抜ける（hub は発話を queued へ戻し、次の hub が届ける）。
   */
  mayStartTyping?: () => boolean;
  /** 送信を始めた会話が退役していないか。本来のペインと同名で開き直したペインを区別する。 */
  isSessionCurrent?: () => boolean;
  /** backend が入力欄に触る直前に呼んで待つ（`SendTextSubmitOptions.beforeTyping`）。 */
  beforeTyping?: () => Promise<void>;
}

export type HubTailFactory = (
  write: (payload: ControlMessage) => void,
  onCodexTurnLifecycle?: (event: CodexTurnLifecycleEvent) => void,
  onClaudeTurnLifecycle?: (event: ClaudeTurnLifecycleEvent) => void,
) => HubTail;
export type HubPreviewPumpFactory = (
  write: (payload: ControlMessage) => void,
  onPermissionMode?: (mode: string) => void,
  /** 毎周期評価するポーリング間隔（ms）。前面購読あり=高頻度 / 一覧 watch のみ=低頻度。 */
  pollIntervalMs?: () => number,
  /** 使用量制限の自動再開待ち（pane フッター）の遷移通知（usage-limit-wait）。 */
  onUsageLimitWait?: (state: UsageLimitWaitState | null) => void,
  /** 会話が待機中（処理中でない）か。入力欄に残った文字の通知（input-residue）の条件。 */
  isIdle?: () => boolean,
  /** 前面購読の有無（取得の順番待ち中にも評価する）。 */
  isForeground?: () => boolean,
) => HubPreviewPump;

const SESSION_END_REASONS = new Map<string, SessionEndReason>([
  ["Session was killed", "killed"],
  ["Agent process ended", "agent_exited"],
  ["Session disappeared", "disappeared"],
]);

/** 放置で自動終了した会話（`SessionHubOptions.onSessionsIdleClosed`）。 */
export interface IdleClosedSession {
  session: string;
  cwd: string;
}

export type SessionHubOptions = Omit<ReaperTickOptions, "now"> & {
  onMergeLockChanged?: () => void;
  onMergeState?: (session: string, messageId: string, state: "queued" | "running") => Promise<void>;
  isAutoMerge?: (session: string, messageId: string) => boolean;
  onAutoMergeCheckpoint?: (session: string, messageId: string, check: TaskMergeCheckpoint) => Promise<void>;
  onMergeFinished?: (session: string, messageId: string, result?: TaskMergeResult) => Promise<void>;
  onMergeCleaned?: (session: string, messageId: string, mergedAtMs: number, endedAtMs: number) => Promise<void>;
  endMergedConversation?: (session: string, conversationId: string, cwd: string) => Promise<boolean | void>;
  /** Unix 秒。テストでは固定時計を注入する。 */
  now?: () => number;
  /**
   * Unix ms。処理開始時刻と transcript 行 timestamp の比較用（既定 Date.now）。`now`（秒）から
   * 派生させると境界が最大 999ms 早まり、中断直後の再送信でマーカーが新ターンを落とす。
   */
  nowMs?: () => number;
  /**
   * 復元時に照合する claude transcript の場所（テスト注入用）。既定は
   * `~/.claude/projects/<slug>/<claudeSessionId>.jsonl`。null は照合しない。
   */
  transcriptPathFor?: (meta: SessionMeta) => string | null;
  tailFactory?: HubTailFactory;
  /** Codex live/fallback 本文の添付サムネ。履歴 tail と同じ原本 index を共有する。 */
  imageService?: ImageService;
  previewPumpFactory?: HubPreviewPumpFactory;
  replayLimit?: number;
  questionInjector?: (answers: QuestionAnswer[], session: string,
    options?: { questions: QuestionPromptQuestion[]; isCurrent: () => boolean }) => Promise<void>;
  /**
   * TUI に AskUserQuestion の設問ダイアログが出ているか（回答キーを打つ前の確認, question-stale）。
   * false = 出ていない（キーを打たず `stale` で返す）。null = 判定できない（従来どおり打つ）。
   * "hidden" = 上へスクロールされて画面外にあり戻せない（回答キーは打たず、設問を Esc で閉じて
   * 回答を文字で送る, scrolled-hiding-bottom）。省略時は確認しない。
   */
  questionDialogVisible?: (session: string) => Promise<QuestionDialogPresence>;
  /** `stale` の後、設問ダイアログを確かめ直す最初の待ち（ms, 既定 1500。以後 2 倍・4 倍で計 3 回。テスト注入用）。 */
  staleQuestionRecheckMs?: number;
  /**
   * 使用量制限の自動再開待ちの遷移を利用者へ知らせる（APNs push, usage-limit-wait）。制限到達
   * （`api_error` の `rate_limit`）後は購読者が居なくても pane を低頻度で見張り、待機表示の出現・
   * Enter 待ち・停止・再開を 1 回ずつ通知する。省略時は通知しない（テスト / push 未設定）。
   */
  usageLimitNotify?: (session: string, state: UsageLimitWaitState | { kind: "resumed" }) => void;
  /**
   * プッシュ通知の送信判断（push v1, docs/push-notifications.md §5・§6）。指定すると完了・設問・エラー・
   * 使用量制限・hook からの承認をここへ渡し、在席判定（接続ごとの `client_presence` と presence_ping）も
   * この hub の接続一覧から行う。使用量制限は `usageLimitNotify`（購読者ゼロでだけ送る旧経路）より優先する。
   */
  pushDispatcher?: PushDispatcher;
  chatEvents?: { append(event: ChatEventInput): void };
  opsChatDirectory?: string;
  opsTerminalInterrupt?: (session: string, stillActive: () => boolean) => Promise<void>;
  onChatObservation?: (observation: ChatSessionObservation) => void;
  onConversationCwd?: (session: string, conversationId: string, cwd: string) => Promise<void>;
  /**
   * 放置で自動終了した会話（reaper の 30 分・API 作業の 30 分）。巡回ごとにまとめて渡す（hub は worktree の
   * 後片付けに使う）。cwd は終了時点の作業フォルダの記録。待たない（巡回を止めない）。
   */
  onSessionsIdleClosed?: (closed: IdleClosedSession[]) => void;
  turnEndedDelayMs?: number;
  /**
   * 端末記録（push v1）。書き手は hub だけで、engine から中継された登録・解除をここへ保存する。
   * dispatcher と同じインスタンスを渡す（メモリ上の一覧を共有する）。省略時は登録を failed で返す。
   */
  pushDevices?: PushDeviceStore;
  /** 登録の結果に返す経路の判断に使う APNs 設定（テスト注入用。既定は `~/.tailii/apns/config.json`）。 */
  pushApnsConfigStore?: ApnsConfigStore;
  /**
   * host が起動した Claude の版の記録（transcript の `version` をターンの終わりに観測して渡す。launch が
   * StopFailure hook の登録の出し分けに読む）。省略時は観測しない。
   */
  claudeVersionRecorder?: { observe(version: string): void };
  /** presence_ping の応答待ちのタイマー（テスト注入用。既定は setTimeout）。 */
  pushPingTimers?: { set: (callback: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
  chatInjector?: (text: string, session: string, context: ChatInjectContext) => Promise<void>;
  /** 終了したペインの入力記録を破棄する（同名で開き直したペインに持ち越さない）。 */
  onSessionRetired?: (session: string) => void;
  /** 処理中の記録が終わった（hook・会話ログ・中断の確定のどれからでも）。`event` は終わりの種類。 */
  onProcessingDone?: (session: string, event: string | undefined) => void;
  /** 元の会話で利用者の確認を待っているタスクだけを対象にする。 */
  reviewFeedbackTask?: (session: string, conversationId: string) => { taskId: string; generation: string } | undefined;
  taskCodexConversationPolicy?: (conversationId: string) => TaskCodexConversationPolicy | undefined | Promise<TaskCodexConversationPolicy | undefined>;
  recordTaskCodexSandbox?: (conversationId: string, sandbox: TaskCodexSandbox) => void | Promise<void>;
  /**
   * CLI のキューに溜まっている発話を今すぐ届ける（chat-send-now）。backend の `sendQueuedNow`。
   * hub は chat の注入・設問の回答キーと重ならないように直列化してから呼ぶ。
   */
  sendNowInjector?: (session: string, onSent: () => void) => Promise<SendQueuedNowOutcome>;
  /** Claude の入力欄が見えていて、何も書かれていないか（ターミナルでの書きかけを消さないため, web-terminal 8.7）。 */
  terminalComposerEmpty?: (session: string) => Promise<boolean>;
  /** 会話の端末を、ホストの画面での大きさに戻す（web-terminal 8.8）。 */
  restoreTerminalSize?: (session: string) => Promise<void>;
  /**
   * Claude の背景エージェントを全部止めるキー（`chat:killAgents` = ctrl+x ctrl+k を 2 回, subagent-control）を送る。
   * 割り当てが既定から変えられていて送れないときは false。未設定（テスト等）は unsupported として答える。
   */
  killAllAgents?: (session: string) => Promise<boolean>;
  /** 実運用の Codex 保存先。履歴を持たないランタイムのテストでは省略できる。 */
  codexArchiveStore?: CodexSessionStore;
  codexAppServerFactory?: () => CodexAppServerThreadRuntime & Partial<Pick<CodexAppServerManager, "connectIfRunning" | "startThread" | "hasBootstrapThread">>;
  taskCodexUsageResumeSince?: (session: string, threadId: string, clientMessageId: string) => number | undefined;
  onTailiiBotTool?: CodexNativeTurnControllerOptions["onTailiiBotTool"];
  codexTurnControllerFactory?: (options: CodexNativeTurnControllerOptions) => CodexTurnControllerRuntime;
  /** API 作業（api-agent）の制御を作る。省略時は API 作業を受け付けない（not_open）。 */
  apiAgentFactory?: (callbacks: ApiAgentHubCallbacks) => ApiAgentHubRuntime;
  agyTurnControllerFactory?: (callbacks: AgyTurnControllerCallbacks) => AgyTurnControllerRuntime;
  /** ACP の会話応答で観測したプランの保存。未指定なら記録しない。 */
  agyTierRecorder?: Pick<AgyTierRecorder, "observe">;
  /** agy 会話一覧取得（`session/list`）の差し替え（テスト注入用）。 */
  agySessionStore?: AgySessionStoreLike;
  /** agy の会話ごとのモード・モデルの記録（読み込み直したときに戻すため）。省略すると覚えない。 */
  agySessionSettingsStore?: AgySessionSettingsStoreLike;
  /** agy の子のエージェントの読み取り口（テスト注入用）。null で読まない。省略時は agy の手元の記録を読む。 */
  agyChildAgents?: AgyChildAgentSource | null;
  /** approval_request を送る per-session serve socket パスの解決（テスト注入用。省略時は resolveSocketPath）。 */
  approvalSocketPathResolver?: (session: string) => string;
  /** agy 承認待ち（approvalBridge）のタイミング上書き（テスト注入用）。 */
  agyApprovalBridgeOptions?: {
    deadlineMs?: number;
    retryIntervalMs?: number;
    connectTimeoutMs?: number;
    now?: () => number;
  };
  /** agy ターミナルロック確認（`presence/<id>.lock`）のテスト注入口。 */
  agyPresenceLockOptions?: AgyTerminalPresenceLockOptions;
  /** agy 会話の未購読アイドル自動終了までの時間（ms。テスト注入用。既定 AGY_IDLE_CLOSE_MS）。 */
  agyIdleCloseMs?: number;
  /** 未購読・非稼働のアイドル agy 会話を hub に保持する LRU 上限（1 以上の整数。0 以下は 1 扱い。既定 DEFAULT_AGY_MAX_IDLE_SESSIONS）。 */
  agyMaxIdleSessions?: number;
  /** API 作業の会話の自動終了までの時間（ms。テスト注入用。既定 API_AGENT_IDLE_CLOSE_MS）。 */
  apiAgentIdleCloseMs?: number;
  /** 未回答設問の永続化先。省略時は永続化しない（daemon は既定パスを明示する）。 */
  pendingQuestionsPath?: string;
  /** chat_send の durable queue / 配送済み receipt。daemon は既定パスを明示する。 */
  chatReceiptsPath?: string;
  /** receipt 永続化のテスト注入口。省略時は atomic rename を使う。 */
  chatReceiptsWriter?: (target: string, contents: string) => void;
  /**
   * 届けた発話の記録（追記だけで消さない, chatDeliveryLog.ts）。`tailii-host chat read` が発話の出所を確かめるのに使う。
   * 省略時は記録しない（daemon は既定パスを明示する）。
   */
  chatDeliveryLogPath?: string;
};

type PendingQuestion = NonNullable<SessionActor["pendingQuestion"]>;

/**
 * API 作業（api-agent）の hub 側の面。実体は ApiAgentManager（テストは差し替える）。
 * hub はこの会話の発話（chatInjector 経由の submit）・中断・設定・廃棄・設問の回答を橋渡しする。
 */
export interface ApiAgentHubRuntime {
  restore(): string[];
  open(session: string, request: { conversationId: string; cwd: string; config: ApiAgentConfig; resume: boolean; title?: string }): void;
  configure(session: string, config: ApiAgentConfig): void;
  submit(session: string, text: string, taskId?: string, feedback?: ChatInjectContext["reviewFeedback"], requireNewTurn?: boolean, normalTurn?: true, expectedMode?: string, onStart?: (turnId?: string) => void): Promise<"started" | "queued">;
  opsApprovalState?(session: string, conversationId: string): ApiAgentOpsApprovalState | undefined;
  submitApprovedTurn?(session: string, conversationId: string, text: string, revision: string,
    beforeStart: (turnId?: string) => void): Promise<void>;
  sendQueuedNow?(session: string): Promise<SendQueuedNowOutcome>;
  activeTurnId?(session: string): string | undefined;
  interrupt(session: string, expectedTurnId?: string): boolean;
  dispose(session: string): void;
  close(session: string): "closed" | "running" | "not_open";
  answerQuestion(id: string, answers: QuestionAnswer[]): boolean;
  has(session: string): boolean;
  status(session: string): ApiAgentStatusMessage | null;
  readonly hasTurnsInFlight: boolean;
  /** 開いている会話と最後に使われていた時刻（自動終了。無い実装は自動終了しない）。 */
  openSessions?(): { session: string; lastActiveAt: number }[];
  recordActivity?(session: string, atMs: number): void;
  closeIdle?(session: string): ApiAgentIdleCloseOutcome;
  /** 自動で閉じた会話を閉じたときの設定で開き直す（閉じた後に届いた送信）。 */
  reopenIdleClosed?(session: string, request: { conversationId: string; cwd: string }): boolean;
  /** 作業フォルダの変更（session-workdir-change）。無い実装は変更を断る。 */
  relocate?(session: string, request: { conversationId: string; fromCwd: string; toCwd: string }): ApiAgentRelocateOutcome;
  /** 記録の cwd が別の経路で変わったのに合わせる（会話ログは動かさない）。 */
  followCwd?(session: string, cwd: string): boolean;
}
export type ApiAgentHubCallbacks = Required<Pick<ApiAgentManagerOptions,
  "onProcessing" | "onStatus" | "onQuestion" | "onQuestionDismiss" | "onCwdChange">>;

interface SubscriberState {
  preview: boolean;
  agyTerminalWarningSent?: boolean;
  backfilling: boolean;
  cancelBackfill?: () => void;
}
interface ReplayEvent { serverSeq: number; payload: ControlMessage }

class ReplayBuffer {
  private readonly events: ReplayEvent[] = [];
  private head = 0;

  constructor(private readonly capacity: number) {}

  get first(): ReplayEvent | undefined {
    return this.events[this.head];
  }

  clear(): void {
    this.events.length = 0;
    this.head = 0;
  }

  push(event: ReplayEvent): void {
    if (this.capacity <= 0) return;
    if (this.events.length === this.capacity) {
      // 最古の枠を上書きし、次の枠を replay の先頭にする。
      this.events[this.head] = event;
      this.head = (this.head + 1) % this.capacity;
    } else {
      this.events.push(event);
    }
  }

  *[Symbol.iterator](): IterableIterator<ReplayEvent> {
    for (let offset = 0; offset < this.events.length; offset += 1) {
      yield this.events[(this.head + offset) % this.events.length]!;
    }
  }
}
interface PendingSend<Message> {
  message: Message;
  waiters: Array<{ client: object; id: string }>;
  /** 保留を知らせた waiter と、復元時の照会で通知を申し込んだ client。journal には保存しない。 */
  stateClients?: Set<object>;
}
interface ReviewFeedbackReceipt {
  conversationId: string;
  taskId: string;
  generation: string;
  clientMessageId: string;
  text: string;
  digest: string;
  inputAtMs: number;
  transport: "terminal" | "api" | "codex";
  received: boolean;
  started: boolean;
}

const MAX_FAILED_MERGE_RECEIPTS = 2048;

type MergeSubmission = Extract<HubClientMessage, { type: "chat_send" | "codex_turn_submit" | "agy_turn_submit" }>;
type MergeReservation = {
  messageId: string;
  conversationId: string;
  cwd: string;
  intent: MergeIntent;
  digest: string;
  originalDigest: string;
  submissionType: MergeSubmission["type"];
  repoRoot: string;
  check?: MergeCheck;
  queued?: { check: MergeCheck; message: MergeSubmission; canStart: () => boolean };
  wasQueued?: boolean;
  waiting: Array<{ client: object; message: MergeSubmission }>;
  /**
   * 依頼を届ける前（確認の途中）に届いた、この会話へのふつうの送信。依頼の後ろに並ぶよう、依頼を届けた直後
   * （取り込みをやめたときは押さえを外した後）に届ける。届けた後は送信待ちのまま取り込みが終わるのを待つ。
   */
  held: Array<{ client: object; message: MergeSubmission }>;
  /** 依頼を会話へ届けた（送信の列に入れた）。 */
  dispatched?: boolean;
  injected: boolean;
  startedAt?: number;
  codexTurnId?: string;
  verifying?: boolean;
  auto: boolean;
  startTimer?: ReturnType<typeof setTimeout>;
};

type PendingChatSend = PendingSend<Extract<HubClientMessage, { type: "chat_send" }>>;
type PendingCodexTurn = PendingSend<Extract<HubClientMessage, { type: "codex_turn_submit" }>>;
type PendingMessageState = Extract<HubServerMessage, { type: "pending_message_state" }>["state"];
/** 履歴ページの読取結果を覚えておく会話・窓の数。 */
const HISTORY_PAGE_CACHE_LIMIT = 3;
const HISTORY_WINDOWS_PER_SESSION = 4;
const HISTORY_EMPTY_WINDOWS_PER_REQUEST = 4;
const HISTORY_UNKNOWN_ANCHOR_WINDOWS = 2;
const HISTORY_ANCHORS_PER_SESSION = 1_024;
/** 遡り中の連続要求だけを速くし、メモリに長く残さない。 */
const HISTORY_PAGE_CACHE_TTL_MS = 10 * 60_000;
interface HistoryWindow {
  events: ControlMessage[];
  hostNowMs: number;
  images: HistoryPageImages;
  end: ClaudeHistoryCursor | null;
  older: ClaudeHistoryCursor | null;
}

interface HistoryPageCache {
  windows: Map<string, HistoryWindow>;
  anchors: Map<string, { end: ClaudeHistoryCursor; lastSentMs: number }>;
}

function historyCursorKey(cursor: ClaudeHistoryCursor): string {
  // 前後照合に使う原本の断片は、キーやログに残さない。
  const fingerprint = createHash("sha256").update(cursor.anchor).digest("hex");
  return `${cursor.dev}:${cursor.ino}:${cursor.offset}:${Number(cursor.lineBoundary)}:${cursor.contextEnd ?? ""}:${Number(cursor.canonicalAfter === true)}:${Number(cursor.latest === true)}:${fingerprint}`;
}
/**
 * backfilling 中の購読者は publishConversationEvent が丸ごと飛ばす。旗が立ちっぱなしになると
 * 「接続は健全なのに会話だけ永久に更新されない」実障害になるため、履歴が一定時間 1 行も進まな
 * ければ強制的に live へ切り替える。進捗があるうちは延長するので、巨大な transcript の再生を
 * 途中で打ち切ることはない。
 */
const BACKFILL_STALL_TIMEOUT_MS = 15_000;
const DELIVERED_RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_DELIVERED_RECEIPTS_PER_SESSION = 10_000;
/**
 * Codex が受け取った発話の streamId の頭（`codex-user-<clientUserMessageId>`）。rollout / App Server の item の
 * `client_id` から作られる（codexRolloutTailer・codexItemToChatOutput）。
 */
const CODEX_USER_ECHO_PREFIX = "codex-user-";
interface CodexBufferedItem { itemId: string; payload: ControlMessage }
interface CodexLiveState {
  threadId: string;
  confirmedPermissions: CodexConfirmedPermissions | null;
  permissionsFromBootstrap: boolean;
  rolloutStarted: boolean;
  phase: "backfill" | "live" | "fallback-scan" | "fallback-live";
  /**
   * App Server 購読（thread/resume + 履歴スナップショット）が確定したか。rollout の backfill は
   * 購読の完了を待たずに始めるため、`pc:history-done` と snapshot の到着順は不定。両方が揃った
   * 時点で live へ切り替える（片方だけでは backfill のまま rollout を一次ソースにし続ける）。
   */
  snapshotReady: boolean;
  /** rollout backfill が `pc:history-done` まで到達したか（snapshot 待ちの間だけ意味を持つ）。 */
  historyDone: boolean;
  initialItemIds: ReadonlySet<string>;
  initialContentCounts: ReadonlyMap<string, number>;
  reasoningHistory: readonly CodexReasoningSummaryMessage[];
  legacyReasoningTurnIds: ReadonlySet<string>;
  reasoningCompletedAt: ReadonlyMap<string, number>;
  reasoningRows: Map<string, CodexReasoningSummaryMessage>;
  rolloutReasoningTurnIds: Set<string>;
  rolloutReasoningIds: Set<string>;
  rolloutUnstableReasoningTurnIds: Set<string>;
  activeReasoningTurnId?: string | null;
  buffered: CodexBufferedItem[];
  /** live へ切り替わるまでに App Server 側で終わっていたカードの id。rollout から読むのが後になったら、そこで配る。 */
  toolIdsBeforeLive: Set<string>;
  seenItemIds: Set<string>;
  /** backfill と fallback の同文複数回を occurrence 単位で照合する。 */
  publishedContentCounts: Map<string, number>;
  /** サムネは発話順で処理し、添付の生成中に同じ画像を開いた場合も二重挿入しない。本文は待たせない。 */
  imageQueue: Promise<void>;
  attachedImagePaths: Set<string>;
  scanContentCounts: Map<string, number>;
  fallbackBaselineCounts: Map<string, number>;
  /**
   * 共有 rollout tail を開いた起点（差分購読の newerThanMs。全履歴なら null）。切断後の再走査も同じ起点から
   * 読む: publishedContentCounts はこの起点より後に配った分しか数えていないので、頭から読み直すと起点より
   * 前の行（端末のキャッシュに無い注記など）を新着として配ってしまう（2026-10-23 レビューで再現）。
   */
  newerThanMs: number | null;
  disconnected: boolean;
  /**
   * この会話へ最後に配信した `pc:model` の値。App Server 通知（onModel）と rollout の
   * turn_context は同じ「実際に使うモデル」を別経路で伝えるため、同値は 1 回に畳む。
   */
  lastModel: string | null;
  /** 購読時点の thread のモデル（thread/resume 応答）。初回 backfill 完了後に配信する。 */
  subscribedModel: string | null;
  /**
   * fallback-scan（切断後の rollout 再走査）で最後に見た `pc:model`。再走査は共有 tail と同じ起点から
   * 履歴を読み直すため、途中の旧モデルを配信せず走査完了時に最新値だけを配る。
   */
  scanLastModel: string | null;
  /**
   * 購読時点で controller が把握している collaboration mode（codex-plan-mode）。backfill 完了後に
   * `pc:collab` として配り、履歴の最後の turn ではなく thread の現在値へ iOS のトグルを揃える。
   */
  subscribedCollaborationMode: "plan" | "default" | null;
  /** この会話へ最後に配った live の collaboration mode（後から加わった client の backfill 完了時に添える）。 */
  lastCollaborationMode: "plan" | "default" | null;
}
export interface AgyOpenedSession {
  providerSessionId: string;
  history: ControlMessage[];
  config?: Partial<AgyConfigState>;
  title?: string;
  pendingQuestions?: Array<{ id: string; questions: QuestionPromptQuestion[] }>;
}

export interface AgyTurnControllerRuntime {
  openSession(params: AgyOpenSessionParams): Promise<AgyOpenedSession>;
  startTurn(params: AgyStartTurnParams): Promise<{ status: "started" }>;
  interruptTurn(session: string): void | Promise<void>;
  answerQuestion(session: string, id: string, answers: readonly QuestionAnswer[]): Promise<boolean>;
  listModels(session: string): Array<{ modelId: string; name: string; value?: string; description?: string; supportedEfforts?: string[] }>;
  currentModelId?(session: string): string | undefined;
  setModel(session: string, modelId: string): Promise<void>;
  listEfforts?(session: string): string[];
  currentEffort?(session: string): string | undefined;
  setThoughtLevel?(session: string, effort: string): Promise<void>;
  listModes?(session: string): Array<{ modeId: string; name: string; value?: string; description?: string }>;
  currentModeId?(session: string): string | undefined;
  setMode?(session: string, modeId: string): Promise<void>;
  listCommands?(session: string): AgySlashCommand[];
  /** バックグラウンドタスクの中身（子のエージェントの会話・終わった背景コマンドの出力）。 */
  subagentTranscript?(
    session: string, nodeId: string, before?: number,
  ): { entries: SubagentTranscriptEntry[]; omitted: number };
  closeSession(session: string): void;
  closeAll(): void;
  hasSession(session: string): boolean;
  isConnected?(session: string): boolean;
  canReconnect?(session: string): boolean;
  providerSessionId?(session: string): string | undefined;
  hasActiveWork?(session: string): boolean;
  hasRunningTools?(session: string): boolean;
}

/** agy 会話の未購読アイドル自動終了までの時間（ms。API 作業・reaper と同じ 30 分）。 */
export const AGY_IDLE_CLOSE_MS = 30 * 60_000;
/** 未購読・非稼働のアイドル agy 会話を hub に保持する既定の LRU 上限。 */
export const DEFAULT_AGY_MAX_IDLE_SESSIONS = 16;

interface AgyLiveState {
  phase: "opening" | "live";
  providerSessionId: string | null;
  history: ControlMessage[];
  buffered: ControlMessage[];
  lastModel: string | null;
  lastEffort: string | null;
  commands: SlashCommandInfo[];
  title: string | null;
  updatedAt: number | null;
  /** 最終アクティビティ時刻（Unix ms。アイドル自動終了と LRU 退去の基準）。 */
  lastActivityMs: number;
  /** 同一ミリ秒内のアクティビティ順序（LRU 退去のタイブレーク用単調増加シーケンス）。 */
  lastActivitySeq: number;
  /** `agy_session_open` で開かれた直後で、最初の購読者がまだ backfill を受け取っていないか。 */
  freshlyOpened: boolean;
  openPromise: Promise<unknown> | null;
  unsubscribedCloseTimer: ReturnType<typeof setTimeout> | null;
  imageQueue: Promise<void>;
  attachedImagePaths: Set<string>;
}

interface SessionActor {
  agent: "claude" | "codex" | "agy" | null;
  pendingQuestion: {
    id: string;
    questions: QuestionPromptQuestion[];
    answerRoute: "tui" | "codex_native" | "api_agent" | "agy";
    /** 注入失敗の自己修復で復元済みか。復元は毎回だが prompt 再配信は1回まで（再提示ループ防止）。 */
    restoredAfterInjectionFailure?: boolean;
  } | null;
  processingSince: number | null;
  /** 取得中の回復時刻を使った通知は、次のターンが始まったら送らない。 */
  codexUsageLimitPush?: symbol;
  codexActivityAtMs?: number;
  /**
   * 現ターンの開始時刻（Unix ms）= UserPromptSubmit（または復元時刻）を hub が受けた時刻。
   * Pre/PostToolUse の継続 active では進めない（マーカーより後に遅着した継続 hook で境界が
   * マーカーを追い越すと、中断が棄却されて停止ボタンが残る）。
   */
  processingSinceMs: number | null;
  /** 中断マーカーで done にした時刻（Unix ms）。直後に遅着する継続 hook の active を残響として無視する。 */
  lastInterruptDoneMs: number | null;
  /**
   * transcript で観測した最新のターン終端行（中断確定 / API エラー）の timestamp（Unix ms）。処理中で
   * なくても更新する。発火時刻（`atMs`）付きの hook がこれより前（かつ LATE_HOOK_MAX_AGE_MS 以内）に
   * 発火していれば、既に終わったターンの遅着 hook として無視する（late-hook-before-turn-end）。
   */
  lastTurnEndMs: number | null;
  /**
   * 現ターンを開始した UserPromptSubmit hook の発火時刻（Unix ms。旧 hook は null）。これより前に
   * 発火した Stop（前ターンの遅着 done）で現ターンを落とさない（late-stop-before-turn-start）。
   */
  turnStartFiredAtMs: number | null;
  claudePromptId?: string;
  /** 終端が開始より先に届く場合や、別経路で同じ終端が届く場合に備える。 */
  endedClaudePromptIds?: Set<string>;
  /**
   * transcript で観測した最新の発話行（type=user の本文行）の timestamp（Unix ms）。終端マーカーより
   * 後に発話が現れていれば、終端より前に発火した UserPromptSubmit でも新ターン（queued 発話の
   * dequeue）として採用する（transcript を権威にして生きたターンを idle に固定しない）。
   */
  lastTurnStartMs: number | null;
  /**
   * この会話の購読者へ最後に配った作業フォルダ（`pc:cwd`, session-workdir-change）。同じ値を続けて配らない。
   * 購読の開始時（履歴の後）は値に関わらず配る。
   */
  lastPublishedCwd: string | null;
  focusedBy: Set<object>;
  subscribers: Map<object, SubscriberState>;
  nextServerSeq: number;
  replayBuffer: ReplayBuffer;
  /**
   * 共有 tail が配ったサブエージェント / 背景コマンドの最新状態（nodeId → subagent_node）。
   * tail は状態が変わったときしか配らないので、後から会話を開いた client には履歴の読み直し
   * （backfill）で届くはずだが、backfill tail は本文の `pc:history-done` で止まり、その時点で
   * まだ流していないノードは捨てられる（読み直し中の共有配信も backfilling の client へは送らない）。
   * そのまま次の状態変化までピルが出なかった（「会話を開いてからピルが出るまでとても時間がかかる」）ので、
   * 購読の開始時と backfill の終わりにこの最新状態を添える。
   */
  latestSubagentNodes: Map<string, ControlMessage>;
  /**
   * 動いているサブエージェント（agentId → 最後に開始 / 実行中を見た時刻 ms, session-agent-count）。hook の
   * SubagentStart / SubagentStop と、tail している会話では subagent_node で揃える。会話一覧の「エージェント N」。
   */
  runningAgents: Map<string, RunningAgent>;
  workflowJournal?: { transcript: string; reader: WorkflowJournalReader; lastMoveCheckMs: number };
  tail: HubTail | null;
  /**
   * 直近の claude 共有 tail が既存内容の再生を完走した（`pc:history-done` を配った）か。購読者 0 人で
   * tail が止まった後も保持し、再開購読（afterSeq + newerThanMs）の時刻境界を信用してよいかの判定に使う。
   * 再生の途中で止まった tail は、まだ配っていない古い行を境界より前として落としうるので信用しない。
   */
  sharedTailCaughtUp: boolean;
  tailRetryTimer: ReturnType<typeof setTimeout> | null;
  previewPump: HubPreviewPump | null;
  /**
   * 使用量制限の自動再開待ちの見張り（usage-limit-wait）。制限到達で武装し、待機表示が消える
   * （再開 / キャンセル）か期限で解除する。武装中は購読者が居なくても pump を低頻度で回す。
   */
  usageLimitWatch: {
    state: UsageLimitWaitState | null;
    resetAtMs?: number;
    timer: ReturnType<typeof setTimeout> | null;
    /** 待機表示が消えたフレームからの猶予（再描画の過渡で 1 フレーム写らないだけの消失で畳まない）。 */
    missingTimer: ReturnType<typeof setTimeout> | null;
  } | null;
  backfillTails: Map<object, HubTail>;
  seenClientMessageIds: Set<string>;
  deliveredChatMessageIds: ReceiptTimestamps;
  deliveredCodexMessageIds: ReceiptTimestamps;
  deletedChatMessageIds: ReceiptTimestamps;
  deletedCodexMessageIds: ReceiptTimestamps;
  pendingChatMessages: Map<string, PendingChatSend>;
  injectingChatMessageIds: Set<string>;
  reviewGenerations: Map<string, string>;
  uncertainChatMessages: Map<string, Extract<HubClientMessage, { type: "chat_send" }>>;
  uncertainCodexMessages: Map<string, Extract<HubClientMessage, { type: "codex_turn_submit" }>>;
  pendingCodexTurns: Map<string, PendingCodexTurn>;
  startingCodexMessageIds: Set<string>;
  /**
   * 開始の結果を待つ間に、Codex が受け取った印（`codex-user-<送信 ID>` の発話）を見た送信（codex-echo-settle）。
   * 結果が失敗で返っても、届いたか不明にせず配送済みにする。
   */
  echoedCodexMessageIds: Set<string>;
  /** 届いたか不明になった Codex の送信を渡し始めた時刻（この hub が不明にしたものだけ。復元したものには無い）。 */
  uncertainCodexSubmittedAtMs: Map<string, number>;
  runtimeClaim: { client: object; expiresAt: number } | null;
  codexLive: CodexLiveState | null;
  agyLive: AgyLiveState | null;
  deliveredAgyMessageIds: Set<string>;
  pendingAgyTurns: Map<string, Array<{ client: object; id: string }>>;
  chatQueue: PendingChatSend[];
  chatOrder: string[];
  chatDrainRunning: boolean;
  chatDrainBlocked: boolean;
  /**
   * 設問の回答キーを TUI へ注入している最中の件数。この間は chat を注入しない: 回答キーと本文が
   * 同じ pane で混ざると、回答途中の設問を Esc で潰したり、残りの回答キーが入力欄へ落ちて
   * 独立メッセージとして送信されたりする（chat-cancel-choice のレビュー指摘）。
   */
  questionAnswerInjections: number;
  /**
   * chat の注入が Esc で閉じようとしている設問の id（閉じ終わるか、諦めるまで）。この間に届いた
   * 同じ設問への回答は受理しない（回答キーが、閉じた後の入力欄へ落ちる）。
   */
  cancellingQuestionId: string | null;
  /**
   * Esc で閉じられなかった設問と、そのとき失敗させた発話。同じ設問に対して、保留していた発話ごとに
   * Esc を撃ち直して全部を送信失敗にしない（閉じられなかったら残りは保留へ戻す）。
   * 解くのは、利用者が**新しい発話**で改めて「答えずに送る」を送ったときだけ。失敗させた発話の
   * 再送（アプリの自動再送は flush のたびに起きる）では解かない = そのたびに Esc を撃ち直さない。
   */
  choiceCancelFailed: { questionId: string; clientMessageIds: Set<string> } | null;
  /**
   * 「今すぐ送信」の chord を pane へ送っている最中か（chat-send-now）。この間は chat を注入しない:
   * 本文を打ち終えて Enter を撃つ前に chord が届くと、打ちかけの本文がその場で送信され、
   * 実行中のターンまで打ち切られる（入力欄に文字がある状態の chord の挙動。実測 2.1.283）。
   */
  sendNowRunning: boolean;
  /** 先行する chat の注入が終わるのを待っている「今すぐ送信」の応答先（受け付けた時刻つき）。 */
  sendNowWaiters: Array<{ client: object; id: string; receivedAtMs: number; expectedApiConversationId?: string }>;
  /** ターミナルで書きかけの文があるので、送信を待たせている（次に確かめるタイマー）。 */
  terminalDraftTimer: ReturnType<typeof setTimeout> | null;
  /** 待たせていることを記録した送信（1 通に 1 回だけ記録する）。 */
  terminalDraftWaiting: string | null;
  codexQueue: PendingCodexTurn[];
  codexOrder: string[];
  codexArchiveRetry?: ReturnType<typeof setTimeout>;
  codexDrainRunning: boolean;
  codexDrainBlocked: boolean;
  /** 作業フォルダを適用するまで操作用の App Server 接続を保つ。 */
  codexCwdChanging: boolean;
  /**
   * 作業フォルダの変更でこの会話を押さえている（session-workdir-change）。押さえている間は送信の注入・今すぐ送信・
   * Codex のターンの開始を待たせる（Claude 端末では `/cd` と発話が入力欄で混ざる、Codex では始まりかけのターンが
   * 古いフォルダで動く）。期限（lease）か、押さえた接続の切断で放す。
   */
  workdirChange: {
    token: string; client: object; timer: ReturnType<typeof setTimeout>; routeSwitch: boolean;
    /** ターミナルの打鍵を止めている。 */
    terminals: TypingPause;
  } | null;
}

/**
 * 「今すぐ送信」が順番（先行する chat の注入）を待てる上限（ms）。engine は hub の応答を 30 秒で
 * 諦める。それより後に chord を送ると、アプリに失敗と出した後で実行中のターンが打ち切られる。
 * chord の後の確認（約 6 秒）と撮り直し（約 1.5 秒）を引いた残りより短くする。
 */
export const SEND_NOW_QUEUE_WAIT_LIMIT_MS = 20_000;

/**
 * API 作業の会話の自動終了（docs/api-agent.md 14 節）。どの端末でも会話を開いておらず、ターン・送信待ち・承認や設問の
 * 回答待ちのどれも無い状態がこれだけ続いたら、hub は会話を閉じる（一覧の「稼働中」が外れる）。
 */
export const API_AGENT_IDLE_CLOSE_MS = 30 * 60_000;
/** hub の起動直後は、記録上の期限を過ぎていてもこれだけ待つ（再接続した端末が会話を開き直すのを待つ）。 */
export const API_AGENT_IDLE_CLOSE_RESTORE_GRACE_MS = 2 * 60_000;

/** 中断マーカーで done にした後、継続 hook（Pre/PostToolUse）の遅着 active を残響として無視する窓（ms）。 */
const LATE_HOOK_AFTER_INTERRUPT_MS = 3_000;
/**
 * 発火時刻付き hook を「既に終わったターンの遅着」とみなす古さの上限（ms）。hook は発火から
 * 100〜300ms（高負荷でも数秒）で relay に届くので、終端マーカーよりそれ以上前に発火した hook が
 * マーカーの後に届くことは無い。上限を切らないと、queued 発話の UserPromptSubmit が enqueue 時に
 * 発火する版が現れた場合に、数秒後の dequeue で始まる生きたターンを idle に固定してしまう。
 */
const LATE_HOOK_MAX_AGE_MS = 3_000;

/** ターンを始めない継続 hook か（新ターンの権威は UserPromptSubmit のみ）。 */
function isContinuationHookEvent(event: string | undefined): boolean {
  return event === "PreToolUse" || event === "PostToolUse";
}

/** 既定の claude transcript 解決（sessions/transcriptPath.ts と同一規則）。 */
function defaultTranscriptPathFor(meta: SessionMeta): string | null {
  return claudeTranscriptPathFor(meta);
}

/** 設問の回答時に TUI へ設問ダイアログが出ていなかった（question-stale）。キーは 1 つも打っていない。 */
/** 入力欄から消した残り文字を会話内に見せる長さ（文字数。超えたら先頭だけ + …）。 */
const RESIDUE_EXCERPT_CHARS = 60;

/** hub の終了の準備中（graceful shutdown）に届いた、外部の操作を伴う要求への答え（もう一度試せる）。 */
/** 動いているエージェント 1 体（session-agent-count）。 */
interface RunningAgent {
  /** 最後に開始 / 実行中を見た時刻（ms）。 */
  seenAt: number;
  /** hook（購読に関係なく終わりが届く）で知ったか。false = tail でしか知らない。 */
  fromHook: boolean;
  /** Workflow の終了は SubagentStop の代わりに journal からも確認する。 */
  workflow?: boolean;
}

/** SubagentStop を取りこぼしたエージェントを数えなくなるまでの時間（session-agent-count）。 */
const RUNNING_AGENT_STALE_MS = 6 * 60 * 60 * 1000;
const WORKFLOW_AGENT_CHECK_MS = 1_000;

const STOP_BLOCKED_BY_SHUTDOWN = "ホスト側の再起動中のため止められませんでした。少し待ってもう一度試してください。";
const CWD_BLOCKED_BY_SHUTDOWN = "ホスト側の再起動中のため作業フォルダを変更できませんでした。少し待ってもう一度試してください。";
const GOAL_BLOCKED_BY_SHUTDOWN = "ホスト側の再起動中のため目標を変更できませんでした。少し待ってもう一度試してください。";

class StaleQuestionError extends Error {
  constructor() {
    super("AskUserQuestion dialog is not on screen");
    this.name = "StaleQuestionError";
  }
}

/** 通知済みの Codex の turn の保持上限と保持期間。 */
const NOTIFIED_CODEX_TURNS_MAX = 1_000;
const NOTIFIED_CODEX_TURN_TTL_MS = 6 * 60 * 60 * 1000;

/** 承認の保留・解決の記録の上限（push の前の照合用）。 */
const APPROVAL_STATES_MAX = 1_000;

/** Claude の API エラー終端の通知本文（transcript の error 種別から。不明は汎用の文言）。 */
export function claudeApiErrorNotificationBody(
  errorKind: string | null | undefined, apiDenial?: ClaudeApiDenial,
): string {
  switch (errorKind) {
    case "server_error":
    case "overloaded":
      return "API が混み合っているため作業が止まりました";
    case "authentication_failed":
      if (apiDenial === "authentication") return "認証エラーで作業が止まりました。ログインし直してください";
      if (apiDenial === "forbidden") return CLAUDE_API_FORBIDDEN_GUIDANCE;
      return CLAUDE_API_AUTH_UNKNOWN_GUIDANCE;
    case "oauth_org_not_allowed":
      return CLAUDE_OAUTH_ORG_GUIDANCE;
    case "billing_error":
      return "支払い・利用枠の問題で作業が止まりました";
    case "max_output_tokens":
      return "出力の上限に達して作業が止まりました";
    case "model_not_found":
      return "モデルが見つからず作業が止まりました";
    default:
      return "API エラーで作業が止まりました";
  }
}

/**
 * API 作業のターンが成功以外で終わったときの通知本文（api-agent）。上限での停止は「何を上げれば続くか」が
 * 分かる文言にする。API のエラー本文・キーは載せない。
 */
export function apiAgentTurnEndNotificationBody(status: Pick<ApiAgentStatusMessage, "outcome" | "error">): string {
  switch (status.error) {
    case "unexpected_auth":
      return "API キーの認証が想定と違うため、API 作業を止めました";
    case "sdk_unavailable":
      return "API 作業の準備（Agent SDK）が見つからず、作業を始められませんでした";
    case "worker_failed":
      return "API 作業が途中で止まりました";
    case "account_switch_required":
      return API_AGENT_ERROR_MESSAGES.account_switch_required;
    case "auto_mode_unchecked":
      return API_AGENT_ERROR_MESSAGES.auto_mode_unchecked;
    default:
      break;
  }
  switch (status.outcome) {
    case "turn_budget_reached":
      return "1 回の送信の上限額に達して、API 作業が止まりました";
    case "max_turns_reached":
      return "往復の上限に達して、API 作業が止まりました";
    case "result_unknown":
      return "API 作業の結果を受け取れませんでした（利用額は未確認です）";
    default:
      return "API エラーで作業が止まりました";
  }
}

export class SessionHub {
  private readonly merges = new Map<string, MergeReservation>();
  private readonly failedMergeReceipts = new Map<string, string>();
  private readonly clients = new Map<object, (line: string) => void>();
  private readonly codexBootstrapPermissions = new Map<string, {
    client: object | null;
    threadId: string;
    snapshot: CodexConfirmedPermissions;
  }>();
  /** 一覧 Mission Control の watcher（処理中会話全体の pane_preview 配信先）。 */
  private readonly previewWatchers = new Set<object>();
  /** `stale` で捨てた設問の再確認タイマー（会話ごとに 1 本, question-stale）。 */
  private readonly staleQuestionRechecks = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>();
  readonly actors = new Map<string, SessionActor>();
  private readonly reviewFeedback = new WeakMap<SessionActor, Map<string, ReviewFeedbackReceipt>>();
  private readonly now: () => number;
  private readonly nowMs: () => number;
  private readonly replayLimit: number;
  private injectionsInFlight = 0;
  private codexStartsInFlight = 0;
  /** 終了の準備中（`drainForShutdown`）。新しい注入（chat・今すぐ送信・Codex の turn 開始）を始めない。 */
  private shuttingDown = false;
  /** 注入以外で外部の操作を伴う要求（背景コマンドの停止・Codex の目標）の実行中の件数。終了の前に待つ。 */
  private opsInFlight = 0;
  private readonly opsModelReservations = new Set<string>();
  private modePushSeq = 0;
  private chatReceiptsDirty = false;
  private savedChatReceipts?: { sessions: Map<string, readonly string[]>; retired: string | undefined };
  private readonly opsChatProgress: OpsChatProgress;
  /**
   * 片付け（retire）・世代不一致で actor ごと消えた会話の Claude 配送済み receipt（clientMessageId →
   * 配送時刻）。clientMessageId は UUID で会話をまたいで一意なので、actor が消えても「配送済み」の
   * 事実は変わらない。`chat_receipt_query` がこれを見て、ACK を取りこぼした iOS の Outbox を
   * 安全に解決できるようにする（restored-receipt-probe）。保持は通常の receipt と同じ 30 日。
   */
  private readonly retiredChatDeliveries = new ReceiptTimestamps(MAX_RETIRED_CHAT_DELIVERIES);
  private readonly activeCodexTurns = new Set<string>();
  private codexTurnController: CodexTurnControllerRuntime | null = null;
  private readonly freshCodexThreads = new Map<string, {
    threadId: string; generation: number; expires: number; deliveryId?: string;
  }>();
  private codexAppServer: ReturnType<NonNullable<SessionHubOptions["codexAppServerFactory"]>> | null = null;
  private loadCodexUsageLimitResetAt = (): Promise<string | undefined> => Promise.resolve(undefined);
  /** 接続ごとの在席の申告（push v1 §6。engine が iOS の `client_presence` を中継する）。 */
  private readonly clientPresence = new Map<object, { deviceId: string; state: PresenceState }>();
  /** 応答待ちの presence_ping（id → 送った接続と待ち手）。 */
  private readonly presencePings = new Map<string, { client: object; settle: (alive: boolean) => void }>();
  /** 会話ごとに最後に push した設問 id（同じ設問の再提示・復元で二重に送らない）。 */
  private readonly pushedQuestionIds = new Map<string, string>();
  /** 会話ごとに終端を通知した最後の Codex の turn id。 */
  /** 終端を通知した Codex の turn（`session\0turnId` → 通知時刻 ms）。上限と保持期間つき。 */
  private readonly notifiedCodexTurns = new Map<string, number>();
  /** 会話ごとの世代（retire で進める）。承認の push は依頼を受けた時点の世代のままのときだけ送る。 */
  private readonly sessionGenerations = new Map<string, number>();
  /** push の送信待ちの承認 id（記録の上限による追い出しから守る）。 */
  private readonly approvalPushesInFlight = new Set<string>();
  /** hub の終了（close）後は push の受付・登録をしない。 */
  private closed = false;
  /** 承認の保留・解決（remote_pending / remote_pending_cleared から）。push の前に解決済みでないか照合する。 */
  private readonly approvalStates = new Map<string, SandboxRetryApproval & { session: string; resolved: boolean; generation: number; tool?: string; summary?: string }>();
  /** Codex の現在のターンの最後の回答（購読者の有無に関係なく持つ。ターンの開始で捨てる）。 */
  private readonly codexTurnAnswers = new Map<string, string>();
  private readonly pushDispatcher: PushDispatcher | null;
  private readonly chatTurnDoneTimers = new Map<string, NodeJS.Timeout>();
  private workflowAgentTimer: NodeJS.Timeout | null = null;
  private readonly chatApprovals = new Map<string, { session: string; resolved: boolean }>();
  private readonly retiringActors = new WeakSet<SessionActor>();
  private chatEventWriteFailed = false;
  private apiAgentRuntime: ApiAgentHubRuntime | null = null;
  /** 終わりを push へまだ写していない API 作業のターン（会話名）。 */
  private readonly apiAgentTurnsAwaitingPush = new Set<string>();
  private readonly activeAgyTurns = new Set<string>();
  private readonly openAgySessions = new Set<string>();
  /** 同一ミリ秒内の agy アクティビティ順序を決める単調増加カウンタ（LRU 退去のタイブレーク用）。 */
  private agyActivitySeq = 0;
  /** agy の現在のターンの最後の回答（完了通知の本文用。ターン開始で捨てる）。 */
  private readonly agyTurnAnswers = new Map<string, string>();
  /** 応答待ちの agy 承認要求（approvalId → session。自然終了・アイドル close 保護用）。 */
  private readonly pendingAgyApprovals = new Map<string, string>();
  private agyTurnController: AgyTurnControllerRuntime | null = null;
  private agyProcessPool: AgyProcessPool | null = null;
  private agySessionStoreInstance: AgySessionStoreLike | null = null;
  /**
   * API 作業の会話が最後に使われていた時刻（ms。会話名 → 時刻）。開いている端末・ターン・送信待ち・回答待ちのどれかが
   * あった最後の時刻で、ここから 30 分続けて使われなければ閉じる（自動終了）。
   */
  private readonly apiAgentLastActivity = new Map<string, number>();
  /**
   * hub の起動直後の猶予の終わり（ms）。これより前は期限を過ぎた会話も閉じない。記録の最後の使用時刻は書き換えない
   * （書き換えると、再起動のたびに閉じる時刻が先へずれ続ける）。
   */
  private apiAgentIdleGraceUntilMs = 0;
  /** 会話の端末を Web クライアントのターミナルで開いている間の調停。 */
  private readonly terminals: TerminalHolds;

  constructor(private readonly options: SessionHubOptions) {
    this.opsChatProgress = new OpsChatProgress(options.opsChatDirectory);
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.replayLimit = Math.ceil(options.replayLimit ?? 500);
    this.pushDispatcher = options.pushDispatcher ?? null;
    this.pushDispatcher?.setPresence({ connections: (session) => this.pushConnections(session) });
    this.terminals = new TerminalHolds({
      nowMs: this.nowMs,
      send: (client, message) => this.sendTo(client, message),
      composerEmpty: (session) => options.terminalComposerEmpty?.(session) ?? Promise.resolve(true),
      restoreSize: (session) => options.restoreTerminalSize?.(session) ?? Promise.resolve(),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
  }

  get clientCount(): number { return this.clients.size; }
  get hasPendingQuestions(): boolean {
    return [...this.actors.values()].some((actor) => actor.pendingQuestion !== null);
  }
  get hasInjectionsInFlight(): boolean { return this.injectionsInFlight > 0; }
  /**
   * 取り残された herdr サーバーを止めてはいけない理由（stale-herdr-server）。注入の途中、または渡された会話の
   * どれかが処理中・設問の回答待ち・使用量制限の待ち・送信待ち・取り込みの予約中なら理由を返す。止めてよければ null。
   */
  herdrServerStopBlocker(sessions: string[]): string | null {
    if (this.injectionsInFlight + this.codexStartsInFlight + this.opsInFlight > 0) return "会話への送信の途中の";
    for (const session of sessions) {
      if (this.merges.has(session)) return `会話 ${session} が取り込みの途中の`;
      const actor = this.actors.get(session);
      if (actor === undefined) continue;
      if (actor.processingSince !== null) return `会話 ${session} が処理中の`;
      if (actor.pendingQuestion !== null) return `会話 ${session} が回答待ちの`;
      const limit = actor.usageLimitWatch?.state?.kind;
      if (limit !== undefined && limit !== "stopped") return `会話 ${session} が制限の解除待ちの`;
      // Codex の送信待ち・開始中・実行中の turn も含めて、ほかの操作と同じ「使用中」で見る。
      if (this.conversationOccupied(session, actor) || actor.pendingChatMessages.size > 0 ||
          actor.uncertainChatMessages.size > 0) {
        return `会話 ${session} に送信待ちがある`;
      }
    }
    return null;
  }
  get hasWorktreeMergesInFlight(): boolean { return this.merges.size > 0; }
  get hasCodexTurnsInFlight(): boolean {
    return this.codexStartsInFlight > 0 || this.activeCodexTurns.size > 0;
  }
  /** API 作業のターンが動いているか（hub の自然終了を止める）。 */
  get hasApiAgentTurnsInFlight(): boolean { return this.apiAgentRuntime?.hasTurnsInFlight === true; }

  /** API 作業の制御（初回に作る）。factory が無ければ null。 */
  private ensureApiAgent(): ApiAgentHubRuntime | null {
    if (this.apiAgentRuntime !== null) return this.apiAgentRuntime;
    const factory = this.options.apiAgentFactory;
    if (factory === undefined) return null;
    this.apiAgentRuntime = factory({
      onProcessing: (session, state) => {
        this.touchApiAgent(session);
        if (state === "active") {
          this.apiAgentTurnsAwaitingPush.add(session);
          const merge = this.merges.get(session);
          if (merge?.injected === true) merge.startedAt ??= this.nowMs();
        }
        if (!this.applyProcessing(session, state)) return;
        this.broadcast(this.processingBroadcast(session, state));
      },
      onStatus: (session, status, failureKind) => {
        this.touchApiAgent(session);
        const actor = this.actor(session);
        this.publishConversationEvent(session, actor, status);
        // 一覧の進捗には状態だけを使う。入力欄へ戻す発話は会話の購読者に限る。
        this.sendToMany(this.previewWatchers, {
          type: "conversation_pane_preview", session, payload: { ...status, restoredTexts: undefined },
        }, client => !actor.subscribers.has(client));
        // ターンの終わり（idle へ戻った最初の状態）を push へ写す。状態の再送・設定の変更では送らない。
        if (status.state === "idle" && this.apiAgentTurnsAwaitingPush.delete(session)) {
          this.finishOpsChat(session, status.outcome === "success" ? "completed" :
            status.outcome === "interrupted" ? "interrupted" : status.outcome === "result_unknown" ? "unknown" : "failed",
            this.nowMs(), undefined, status.error ?? status.outcome);
          this.handleApiAgentTurnEndPush(session, actor, status, failureKind);
        }
      },
      onQuestion: ({ session, id, questions }) => {
        this.touchApiAgent(session);
        const actor = this.actor(session);
        this.setPendingQuestion(session, actor, { id, questions, answerRoute: "api_agent" });
        this.broadcast({ type: "question_event", session, event: "prompt", id, questions });
      },
      onQuestionDismiss: (session, id) => {
        this.touchApiAgent(session);
        const actor = this.actors.get(session);
        if (actor?.pendingQuestion?.id !== id) return;
        this.setPendingQuestion(session, actor, null);
        this.broadcast({ type: "question_event", session, event: "dismiss", id });
        // API 作業は次の設問を同じ通知処理で提示できる。送信の保留は提示後に判定する。
        queueMicrotask(() => void this.drainChatQueue(session, actor));
      },
      // ターンの前に会話ログの今の場所へ合わせた（前のターンで Claude がワークツリーへ移った等, session-workdir-change）。
      onCwdChange: (session, cwd) => { this.applyConversationCwd(session, cwd, "api-agent-transcript"); },
    });
    return this.apiAgentRuntime;
  }

  /** hub 起動時: 開いていた API 作業の会話を待機状態で戻す。 */
  restoreApiAgents(): string[] {
    const runtime = this.ensureApiAgent();
    if (runtime === null) return [];
    const restored = runtime.restore();
    // 記録に残る最後の使用時刻から数え続ける（hub が止まっていた間も数える）。ただし起動直後は、再接続した端末が
    // 会話を開き直す前に閉じないよう、少しだけ待つ。
    this.apiAgentIdleGraceUntilMs = this.nowMs() + API_AGENT_IDLE_CLOSE_RESTORE_GRACE_MS;
    for (const { session, lastActiveAt } of runtime.openSessions?.() ?? []) {
      this.apiAgentLastActivity.set(session, lastActiveAt);
    }
    return restored;
  }

  /**
   * 自動で閉じた API 作業の会話を、閉じたときの設定で開き直す（閉じた後に届いた送信・設定の変更）。同じセッション名で
   * 自動で閉じた会話だけ。開けない理由（別の名前で開いている等）は ApiAgentRejectedError のまま返す。
   */
  private reopenIdleClosedApiAgent(runtime: ApiAgentHubRuntime, session: string, trigger: string): void {
    if (runtime.has(session) || runtime.reopenIdleClosed === undefined) return;
    const meta = this.options.metadataStore.get(session);
    const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
    if (meta?.executionRoute !== "api" || conversationId === undefined) return;
    if (runtime.reopenIdleClosed(session, { conversationId, cwd: meta.cwd })) {
      this.options.log?.(`api-agent 自動終了した会話を開き直す session=${session} trigger=${trigger}`);
    }
  }

  private get apiAgentIdleCloseMs(): number { return this.options.apiAgentIdleCloseMs ?? API_AGENT_IDLE_CLOSE_MS; }

  private get agyIdleCloseMs(): number {
    const configured = this.options.agyIdleCloseMs;
    return configured !== undefined && Number.isFinite(configured) && configured >= 0
      ? configured
      : AGY_IDLE_CLOSE_MS;
  }

  private get agyMaxIdleSessions(): number {
    const configured = this.options.agyMaxIdleSessions;
    if (configured === undefined || !Number.isFinite(configured)) return DEFAULT_AGY_MAX_IDLE_SESSIONS;
    return Math.max(1, Math.floor(configured));
  }

  /** API 作業の会話が使われた（自動終了の時計を今から数え直す）。開いていない会話は何もしない。 */
  private touchApiAgent(session: string): void {
    if (this.apiAgentRuntime?.has(session) === true) this.apiAgentLastActivity.set(session, this.nowMs());
  }

  /**
   * この会話を自動で閉じてはいけない理由があるか（hub が持つ分）。端末で会話を開いている（前面の購読）・処理中・設問の
   * 回答待ち・送信待ち（受け付けて未配送・配送中・配送不明・今すぐ送信）・作業フォルダの変更の押さえ。ターン・承認・
   * 作業プロセスの側の送信待ちは runtime の closeIdle が確かめる。
   */
  private apiAgentInUse(actor: SessionActor | undefined): boolean {
    if (actor === undefined) return false;
    return actor.focusedBy.size > 0 || actor.processingSince !== null || actor.pendingQuestion !== null ||
      actor.chatQueue.length > 0 || actor.pendingChatMessages.size > 0 || actor.injectingChatMessageIds.size > 0 ||
      actor.uncertainChatMessages.size > 0 || actor.chatDrainRunning || actor.questionAnswerInjections > 0 ||
      actor.sendNowRunning || actor.sendNowWaiters.length > 0 || actor.workdirChange !== null;
  }

  /**
   * 30 分使われていない API 作業の会話を閉じる（tick から。docs/api-agent.md 14 節）。判断と閉じる操作は 1 回の同期処理の
   * 中で行うので、送信の受け付け・会話を開く操作と入れ違わない。閉じても actor（受理記録・購読）は残し、会話の終了
   * （session_ended）は出さない（タスクの失敗にしない・同じ発話の再送を配送済みとして見分け続ける）。
   * 閉じた会話の名前を返す（worktree の後片付けへ渡す）。
   */
  private closeIdleApiAgents(): string[] {
    const closed: string[] = [];
    const runtime = this.apiAgentRuntime;
    if (runtime?.openSessions === undefined || runtime.closeIdle === undefined) return closed;
    const now = this.nowMs();
    for (const { session, lastActiveAt } of runtime.openSessions()) {
      const actor = this.actors.get(session);
      if (this.merges.has(session) || this.apiAgentInUse(actor)) {
        this.apiAgentLastActivity.set(session, now);
        runtime.recordActivity?.(session, now);
        continue;
      }
      let since = this.apiAgentLastActivity.get(session);
      if (since === undefined) {
        since = lastActiveAt;
        this.apiAgentLastActivity.set(session, since);
      }
      runtime.recordActivity?.(session, since);
      if (now - since < this.apiAgentIdleCloseMs || now < this.apiAgentIdleGraceUntilMs) continue;
      let outcome: ApiAgentIdleCloseOutcome;
      try {
        outcome = runtime.closeIdle(session);
      } catch (error) {
        this.options.log?.(`api-agent 自動終了に失敗 session=${session}: ${String(error)}`);
        outcome = "failed";
      }
      if (outcome === "busy" || outcome === "failed") {
        // 作業プロセスの側で使われている・設定を残せなかった。今から数え直す（毎分試し直さない）。
        this.apiAgentLastActivity.set(session, now);
        runtime.recordActivity?.(session, now);
        continue;
      }
      this.apiAgentLastActivity.delete(session);
      if (outcome !== "closed") continue;
      this.options.log?.(`api-agent 自動終了 session=${session} idleMs=${now - since}`);
      closed.push(session);
      // 閉じた会話の heartbeat も消す（api_agent_close と同じ。reaper が「消滅」として retire しない）。
      removeHeartbeat(this.options.heartbeatDir, session);
      // 一覧の「稼働中」を外す（iOS は一覧を取り直す）。
      this.sendToMany(this.previewWatchers, { type: "conversation_liveness", session, alive: false });
    }
    return closed;
  }

  private notifyIdleClosed(sessions: readonly string[]): void {
    const notify = this.options.onSessionsIdleClosed;
    if (notify === undefined || sessions.length === 0) return;
    const closed: IdleClosedSession[] = [];
    for (const session of new Set(sessions)) {
      const meta = this.options.metadataStore.get(session);
      if (meta === null || meta.cwd.length === 0) continue;
      closed.push({ session, cwd: meta.cwd });
    }
    if (closed.length === 0) return;
    try {
      notify(closed);
    } catch (error) {
      this.options.log?.(`自動終了の通知に失敗(継続): ${String(error)}`);
    }
  }

  /**
   * API 作業の会話への発話（hubDaemon の chatInjector から呼ぶ）。始められない（キー無し・予算到達・
   * 使用中）ときは ApiAgentRejectedError（何も送っていない = 配送されていないことが確か）。
   */
  async apiAgentSubmit(session: string, text: string, taskId?: string,
    feedback?: ChatInjectContext["reviewFeedback"], normalTurn?: true, expectedMode?: string, onStart?: (turnId?: string) => void): Promise<"started" | "queued"> {
    const runtime = this.ensureApiAgent();
    if (runtime === null) throw new ApiAgentRejectedError("not_open");
    // 自動で閉じた会話へ届いた送信（閉じる直前に一覧・会話を開いていた端末から）は、閉じたときの設定で開き直して届ける。
    this.reopenIdleClosedApiAgent(runtime, session, "送信");
    this.touchApiAgent(session);
    if (normalTurn === true) {
      if (!opsTerminalPromptSafe(text)) throw new ChatInjectionRejectedError(OPS_LITERAL_REQUIRED);
      return runtime.submit(session, text, taskId, feedback, true, true, expectedMode, onStart);
    }
    if (parseMergeIntent(text) !== undefined) return runtime.submit(session, text, taskId, feedback, true);
    if (feedback !== undefined) return runtime.submit(session, text, taskId, feedback);
    return taskId === undefined ? runtime.submit(session, text) : runtime.submit(session, text, taskId);
  }

  get hasAgyTurnsInFlight(): boolean {
    if (this.activeAgyTurns.size > 0 || this.pendingAgyApprovals.size > 0) return true;
    for (const session of this.openAgySessions) {
      if (this.hasAgyActiveWork(session)) return true;
    }
    for (const [session, actor] of this.actors) {
      if (actor.agent === "agy" && this.hasAgyActiveWork(session)) return true;
    }
    return false;
  }
  get openAgySessionCount(): number {
    return this.openAgySessions.size;
  }

  /**
   * 終了の前に、実行中の注入が終わるのを待つ（graceful shutdown, 2026-10-26）。呼んだ後は新しい注入を
   * 始めない（queue に残った発話は queued のまま受理記録に残り、次の hub が復元して届ける）。
   *
   * 注入の途中（本文を打った後・Enter の後、配送済みの保存の前）で終わると、その発話は再起動後に配送不明
   * （uncertain）になり、アプリが同じ ID で明示再送する。Enter が効いていれば二重に届き、打っただけなら
   * 入力欄に本文が残る。完了まで待てば配送済みが保存され、明示再送は `duplicate` で片付く。
   * 待つのは chat / 今すぐ送信 / 設問の回答キーの注入、Codex の turn 開始の要求、背景コマンドの停止と Codex の
   * 目標の操作まで（始まった Codex の turn そのものは App Server 側で続くので待たない）。打ち始める前の注入は
   * `mayStartTyping` が false になって backend が見送り、queued へ戻る（待たずに終わる）。
   * 待つ間も client の接続は開いたまま（終わった発話の ACK がそのまま届く）。届いた要求は、chat / Codex の
   * turn は queued のまま次の hub へ、今すぐ送信・背景コマンドの停止・Codex の目標は断り、TUI の設問への回答は
   * unknown（アプリが自動再送）で返す。上限を過ぎたら待つのをやめる（従来どおり配送不明として残る）。
   */
  async drainForShutdown(timeoutMs: number, pollMs = 50): Promise<{ inFlight: number; drained: boolean; waitedMs: number }> {
    this.shuttingDown = true;
    const startedAt = Date.now();
    const pending = (): number => this.injectionsInFlight + this.codexStartsInFlight + this.opsInFlight;
    const inFlight = pending();
    while (pending() > 0 && Date.now() - startedAt < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    // 注入の完了で書けなかった受理記録（ふだんは tick が書き直す）を、終わる前に書き直す。
    if (this.chatReceiptsDirty) this.persistChatReceipts();
    return { inFlight, drained: pending() === 0, waitedMs: Date.now() - startedAt };
  }

  /** 外部の操作を伴う要求の実行中を数える（終了の前に待つ, `drainForShutdown`）。 */
  private trackOp<T>(work: Promise<T>): Promise<T> {
    this.opsInFlight += 1;
    return work.finally(() => { this.opsInFlight -= 1; });
  }
  /** 新しく接続した engine が処理中会話を直ちに購読するための軽量スナップショット。 */
  processingSince(session: string): number | undefined {
    const actor = this.actors.get(session);
    return actor?.processingSince !== null ? actor?.processingSinceMs ?? undefined : undefined;
  }

  codexUsageLimitResetAt(): Promise<string | undefined> {
    this.ensureCodexTurnController();
    return this.loadCodexUsageLimitResetAt();
  }

  get processingSessionNames(): string[] {
    return [...this.actors]
      .filter(([, actor]) => actor.processingSince !== null)
      .map(([session]) => session);
  }

  get processingSinceMsBySession(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [session, actor] of this.actors) {
      if (actor.processingSince !== null && actor.processingSinceMs !== null) {
        out[session] = actor.processingSinceMs;
      }
    }
    return out;
  }

  private processingBroadcast(
    session: string,
    state: "active" | "done",
    extra: Partial<SessionProcessingMessage> = {},
  ): SessionProcessingMessage {
    const sinceMs = state === "active" ? this.processingSince(session) : undefined;
    return {
      ...extra,
      type: "session_processing",
      session,
      state,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
    };
  }

  /** タスク管理が、手動で処理中の会話を枠に数えるための読み取り口。 */
  processingSessionFolders(): { name: string; cwd?: string }[] {
    return this.processingSessionNames.map((name) => ({ name, cwd: this.options.metadataStore.get(name)?.cwd }));
  }

  claudePlanWaits(): (number | undefined)[] {
    return [...this.actors.values()].flatMap(({ usageLimitWatch: watch }) =>
      watch?.state?.kind === "waiting" ? [watch.resetAtMs] : []);
  }

  taskConversationState(session: string) {
    const actor = this.actors.get(session);
    const api = this.apiAgentRuntime?.status(session);
    return {
      running: api == null ? actor?.processingSince != null : api.state !== "idle",
      questionId: actor?.pendingQuestion?.id, apiError: api?.error, apiOutcome: api?.outcome,
      apiUnconfirmed: api?.usage.unconfirmedTurns,
    };
  }

  /** 手動完了の前に、同じ会話を別名で開いた場合と送信途中も確かめる。 */
  taskCompletionOccupied(name: string | undefined, id: string | undefined): boolean {
    const sessions = new Set<string>();
    if (name !== undefined) sessions.add(name);
    if (id !== undefined) {
      const candidates = new Set([...this.actors.keys(), ...this.activeCodexTurns,
        ...this.apiAgentRuntime?.openSessions?.().map(({ session }) => session) ?? []]);
      for (const session of candidates) {
        if (sessions.has(session)) continue;
        const meta = this.options.metadataStore.get(session);
        if ((meta?.providerSessionId ?? meta?.claudeSessionId) === id) sessions.add(session);
      }
    }
    for (const session of sessions) {
      const actor = this.actors.get(session);
      if (this.taskConversationState(session).running || (actor !== undefined &&
          (actor.workdirChange !== null || this.conversationOccupied(session, actor))) ||
          this.codexTurnController?.activeTurnId?.(session) !== undefined || this.opsChatWaiting(session) !== undefined) return true;
    }
    return false;
  }

  async interruptCodexConversation(session: string): Promise<void> {
    await this.codexTurnController?.interruptTurn?.(session);
  }

  /**
   * 新しく接続した engine へ渡す、会話ごとの未回答の設問（pending-question-snapshot）。engine はこれで
   * iOS の一覧の「回答待ち」ピルを揃え直す。設問の解決は接続中の engine へ流すだけなので、iOS が
   * 切断している間に片付いた設問のピルは、この snapshot が無いと永久に残る（実機 2026-10-27）。
   */
  get pendingQuestionSnapshot(): PendingQuestionSnapshotEntry[] {
    const entries: PendingQuestionSnapshotEntry[] = [];
    for (const [session, actor] of this.actors) {
      if (actor.pendingQuestion === null) continue;
      entries.push({ session, id: actor.pendingQuestion.id, questions: actor.pendingQuestion.questions });
    }
    return entries;
  }

  /** Hub 再起動前から active の heartbeat を actor の処理中状態へ戻す。 */
  restoreFromHeartbeats(): void {
    for (const session of listHeartbeatSessions(this.options.heartbeatDir)) {
      const heartbeat = readHeartbeat(this.options.heartbeatDir, session);
      if (heartbeat?.state !== "active") continue;
      // codex の turn は hub 内 controller と運命共同体で、再起動を越えた active は駆動者を
      // 失った死んだ turn。復元して bump すると「bump 停止=ターン死亡」の reaper シグナルが
      // 壊れて kill されなくなるため復元しない(reaper.ts 冒頭の設計原則)。
      const meta = this.options.metadataStore.get(session);
      if (meta?.agent === "agy") {
        try {
          writeHeartbeat(this.options.heartbeatDir, session, {
            ts: this.now(),
            state: "idle",
            event: "hub-restart-agy-reset",
          });
        } catch (error) {
          this.options.log?.(`heartbeat 書込失敗: ${String(error)}`);
        }
        continue;
      }
      if (meta?.agent === "codex") continue;
      // API 作業（api-agent）のターンも作業プロセス（hub の子）と運命共同体。再起動を越えた active は
      // 死んだターン（台帳は manager.restore が利用額未確認へ移す）なので処理中に戻さない。
      if (meta?.executionRoute === "api") continue;
      // 鮮度切れの active はクラッシュ残骸。復元すると tick の bump で計時が止まるため捨てる
      // (稼働中の hub は毎 tick bump しているので、直前まで生きていた heartbeat は必ず新しい)。
      if (this.now() - heartbeat.ts >= this.options.timeoutSeconds) continue;
      // 再起動前に利用者が中断して放置した会話は Stop hook が無く active のまま残る。engine の
      // 再接続購読は newerThanMs 付きで履歴のマーカーを流さないため、tail 経由では二度と
      // 観測できない。transcript 末尾を直接照合し、最後の発話が開始以降の中断マーカーなら
      // 処理中に戻さず idle へ確定する。
      const trailingInterruptMs = this.trailingInterruptMarkerMs(session);
      if (trailingInterruptMs !== null && (heartbeat.sinceMs === undefined || trailingInterruptMs >= heartbeat.sinceMs)) {
        // 再起動中に hook が新ターンの active を書いた直後なら上書きしない（読んだ内容と同じときだけ倒す）。
        const latest = readHeartbeat(this.options.heartbeatDir, session);
        const unchanged = latest !== null && latest.ts === heartbeat.ts && latest.state === heartbeat.state &&
          latest.event === heartbeat.event && latest.sinceMs === heartbeat.sinceMs;
        if (!unchanged) {
          // 消えていた（kill 後の掃除）場合も再生成しない。
          this.options.log?.(`restore: heartbeat が更新されたため中断判定を見送る session=${session}`);
        } else {
          try {
            writeHeartbeat(this.options.heartbeatDir, session,
              { ts: this.now(), state: "idle", event: "restore-interrupted" });
          } catch (error) { this.options.log?.(`heartbeat 書込失敗: ${String(error)}`); }
          this.options.log?.(`restore: 中断済みのため処理中を復元しない session=${session}`);
          continue;
        }
      }
      const actor = this.actor(session);
      actor.processingSince = heartbeat.ts;
      // 真の開始時刻は heartbeat の sinceMs（applyProcessing が書き、bump が保持する）。ts は
      // 毎 tick bump されるので使えない。無ければ（hook 直書きの heartbeat・旧形式）復元時刻を
      // 境界にする: 再起動前の中断は上の transcript 照合が担い、再起動後の中断は必ずこれより
      // 新しい。null（全採用）にすると、開き直しの全履歴再生で流れる過去ターンのマーカーが
      // 進行中ターンを落とす。
      actor.processingSinceMs = heartbeat.sinceMs ?? this.nowMs();
    }
  }

  /**
   * 復元時の照合用: transcript 末尾のターン終端マーカー（中断確定 / API エラー終端）の timestamp
   * （claude 会話のみ。不明は null）。
   */
  private trailingInterruptMarkerMs(session: string): number | null {
    const meta = this.options.metadataStore.get(session);
    if (meta === null || meta.agent === "codex" || meta.agent === "agy") return null;
    const transcriptPath = (this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta);
    if (transcriptPath === null) return null;
    return findTrailingTurnEndMarkerMs(transcriptPath);
  }

  /**
   * chat 注入前の残存テキスト照合用: transcript 末尾に記録済みの直近の発話本文（claude 会話のみ。
   * 不明は null）。中断で入力欄へ書き戻された配送済み発話を Enter で送り直さないための材料
   * （restored-prompt-discard。詳細は `findTrailingUserPromptText`）。
   */
  private trailingUserPromptText(session: string, atMs?: number): string | null {
    const meta = this.options.metadataStore.get(session);
    if (meta === null || meta.agent === "codex" || meta.agent === "agy") return null;
    const transcriptPath = (this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta);
    if (transcriptPath === null) return null;
    return findTrailingUserPromptText(transcriptPath, undefined, atMs);
  }

  /** 永続化済み設問を復元する。App Server・API 作業・agy の要求は再起動を越せないため TUI のみ対象。 */
  restorePendingQuestions(): void {
    const restored = this.readPendingQuestions();
    let changed = false;
    for (const [session, pending] of Object.entries(restored)) {
      if (pending.answerRoute !== "tui" || this.questionHasTerminalResult(session, pending)) {
        changed = true;
        this.broadcast({ type: "question_event", session, event: "dismiss", id: pending.id });
        continue;
      }
      this.actor(session).pendingQuestion = pending;
    }
    if (changed) this.persistPendingQuestions();
  }

  private questionHasTerminalResult(session: string, pending: PendingQuestion): boolean {
    if (pending.answerRoute !== "tui") return false;
    const meta = this.options.metadataStore.get(session);
    if (meta === null) return false;
    const transcript = (this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta);
    return transcript !== null && hasTrailingToolResult(transcript, pending.id);
  }

  private reconcileTerminalQuestion(session: string, actor: SessionActor): void {
    const pending = actor.pendingQuestion;
    if (pending === null || !this.questionHasTerminalResult(session, pending)) return;
    this.setPendingQuestion(session, actor, null, { reason: "dismissed", by: "terminal" });
    this.broadcast({ type: "question_event", session, event: "dismiss", id: pending.id });
    void this.drainChatQueue(session, actor);
  }

  /**
   * daemon 再起動前に durable enqueue 済みだった chat_send と receipt を復元する。
   * `startDrains: false` は復元だけして、queue の注入はまだ始めない（daemon は socket を勝ち取ってから
   * `startRestoredDrains` を呼ぶ。起動競合で負けた hub が、勝った hub と同じ発話を注入しないように）。
   */
  restoreChatReceipts(options: { startDrains?: boolean } = {}): void {
    const persisted = this.readChatReceipts();
    const restoredLedgerAt = Date.now();
    for (const [clientMessageId, deliveredAt] of Object.entries(this.readRetiredChatDeliveries())) {
      this.retiredChatDeliveries.set(clientMessageId, deliveredAt);
    }
    this.retiredChatDeliveries.compact(restoredLedgerAt);
    let discardedStaleSession = false;
    for (const [session, state] of Object.entries(persisted)) {
      const currentSessionIdentity = receiptSessionIdentity(this.options.metadataStore.get(session));
      if (state.sessionIdentity !== undefined && state.sessionIdentity !== currentSessionIdentity) {
        // session 名は再利用される。旧世代の durable queue を同名の新 pane へ注入しない。
        // metadata が消失・破損した場合も identity を証明できないため安全側で破棄する。
        // 配送済みの事実（UUID の clientMessageId）だけは照会用の台帳へ残す。
        adoptRetiredChatDeliveries(this.retiredChatDeliveries, new Map(
          state.delivered.map((id) => [id, restoredReceiptTimestamp(state.deliveredAtMs, id, restoredLedgerAt)] as const),
        ), restoredLedgerAt);
        // Codex の配送済みも（片付けの経路とそろえる。Fable レビュー 低7）。
        adoptRetiredChatDeliveries(this.retiredChatDeliveries, new Map(
          (state.deliveredCodex ?? []).map((id) =>
            [id, restoredReceiptTimestamp(state.deliveredCodexAtMs, id, restoredLedgerAt)] as const),
        ), restoredLedgerAt);
        discardedStaleSession = true;
        this.options.log?.(`stale chat receipt 破棄 session=${session}`);
        continue;
      }
      const actor = this.actor(session);
      const restoredAt = Date.now();
      actor.reviewGenerations = new Map(Object.entries(state.reviewGenerations ?? {}));
      for (const clientMessageId of state.delivered) {
        actor.deliveredChatMessageIds.set(
          clientMessageId, restoredReceiptTimestamp(state.deliveredAtMs, clientMessageId, restoredAt),
        );
      }
      for (const clientMessageId of state.deliveredCodex) {
        actor.deliveredCodexMessageIds.set(
          clientMessageId, restoredReceiptTimestamp(state.deliveredCodexAtMs, clientMessageId, restoredAt),
        );
      }
      for (const clientMessageId of state.deleted ?? []) {
        actor.deletedChatMessageIds.set(
          clientMessageId, restoredReceiptTimestamp(state.deletedAtMs, clientMessageId, restoredAt),
        );
      }
      for (const clientMessageId of state.deletedCodex ?? []) {
        actor.deletedCodexMessageIds.set(
          clientMessageId, restoredReceiptTimestamp(state.deletedCodexAtMs, clientMessageId, restoredAt),
        );
      }
      actor.deliveredChatMessageIds.compact(restoredAt);
      actor.deliveredCodexMessageIds.compact(restoredAt);
      actor.deletedChatMessageIds.compact(restoredAt);
      actor.deletedCodexMessageIds.compact(restoredAt);
      for (const message of state.queued) {
        if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientMessageId)) {
          discardedStaleSession = true;
          continue;
        }
        if (hasDeliveredReceipt(actor.deliveredChatMessageIds, message.clientMessageId, restoredAt) ||
          hasDeliveredReceipt(actor.deletedChatMessageIds, message.clientMessageId, restoredAt) ||
          actor.pendingChatMessages.has(message.clientMessageId)) continue;
        const entry: PendingChatSend = { message, waiters: [] };
        actor.pendingChatMessages.set(message.clientMessageId, entry);
        actor.chatQueue.push(entry);
      }
      for (const message of state.injecting) {
        if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientMessageId)) {
          discardedStaleSession = true;
          continue;
        }
        if (!hasDeliveredReceipt(actor.deliveredChatMessageIds, message.clientMessageId, restoredAt) &&
          !hasDeliveredReceipt(actor.deletedChatMessageIds, message.clientMessageId, restoredAt)) {
          // crash 時点で tmux 注入の前後を判定できない。自動再注入は二重実行を生むため、
          // 同じ ID を uncertain として保持し、利用者起点の明示的な新規送信に委ねる。
          actor.uncertainChatMessages.set(message.clientMessageId, message);
        }
      }
      const chatIds = new Set([
        ...actor.uncertainChatMessages.keys(), ...actor.pendingChatMessages.keys(),
      ]);
      actor.chatOrder = restoreOrder(
        state.chatOrder,
        [...state.injecting.map((message) => message.clientMessageId),
          ...state.queued.map((message) => message.clientMessageId)],
        chatIds,
      );
      actor.chatQueue.sort((left, right) => actor.chatOrder.indexOf(left.message.clientMessageId) -
        actor.chatOrder.indexOf(right.message.clientMessageId));
      for (const message of state.queuedCodex ?? []) {
        if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientUserMessageId)) {
          discardedStaleSession = true;
          continue;
        }
        if (hasDeliveredReceipt(actor.deliveredCodexMessageIds, message.clientUserMessageId, restoredAt) ||
          hasDeliveredReceipt(actor.deletedCodexMessageIds, message.clientUserMessageId, restoredAt) ||
          actor.pendingCodexTurns.has(message.clientUserMessageId)) continue;
        // 旧 hub は工数の検査フラグを保存しなかった。会話 ID に束縛されたタスクの配送 ID を復元する。
        const entry: PendingCodexTurn = { message: message.effort !== null && message.expectedConversationId === message.threadId &&
          /^(?:tsk-[0-9a-f]{24}|(?:tsk-review|merge)-[0-9a-f]{64})$/.test(message.clientUserMessageId)
          ? { ...message, validateTaskEffort: true } : message, waiters: [] };
        actor.pendingCodexTurns.set(message.clientUserMessageId, entry);
        actor.codexQueue.push(entry);
      }
      for (const message of state.startingCodex) {
        if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientUserMessageId)) {
          discardedStaleSession = true;
          continue;
        }
        if (!hasDeliveredReceipt(actor.deliveredCodexMessageIds, message.clientUserMessageId, restoredAt) &&
          !hasDeliveredReceipt(actor.deletedCodexMessageIds, message.clientUserMessageId, restoredAt)) {
          actor.uncertainCodexMessages.set(message.clientUserMessageId, message);
        }
      }
      const codexIds = new Set([
        ...actor.uncertainCodexMessages.keys(), ...actor.pendingCodexTurns.keys(),
      ]);
      actor.codexOrder = restoreOrder(
        state.codexOrder,
        [...state.startingCodex.map((message) => message.clientUserMessageId),
          ...(state.queuedCodex ?? []).map((message) => message.clientUserMessageId)],
        codexIds,
      );
      actor.codexQueue.sort((left, right) => actor.codexOrder.indexOf(left.message.clientUserMessageId) -
        actor.codexOrder.indexOf(right.message.clientUserMessageId));
      if (options.startDrains !== false) {
        void this.drainChatQueue(session, actor);
        void this.drainCodexQueue(session, actor);
      }
    }
    if (discardedStaleSession) this.persistChatReceipts();
  }

  /** 復元した queue の注入を始める（`restoreChatReceipts({ startDrains: false })` の続き）。 */
  startRestoredDrains(): void {
    for (const [session, actor] of this.actors) {
      void this.drainChatQueue(session, actor);
      void this.drainCodexQueue(session, actor);
    }
  }

  registerClient(client: object, write: (line: string) => void): void { this.clients.set(client, write); }

  unregisterClient(client: object): void {
    this.cancelHistoryPageRequests(client);
    this.clients.delete(client);
    this.clientPresence.delete(client);
    this.settlePresencePings(client, false);
    this.terminals.dropClient(client);
    const wasWatcher = this.previewWatchers.delete(client);
    for (const [session, bootstrap] of this.codexBootstrapPermissions) {
      if (bootstrap.client !== client) continue;
      if (this.actors.get(session)?.codexLive == null) {
        this.codexBootstrapPermissions.delete(session);
        continue;
      }
      this.codexBootstrapPermissions.set(session, {
        client: null, threadId: bootstrap.threadId, snapshot: { state: "disconnected" },
      });
      this.publishCodexConfirmedPermissions(session);
    }
    for (const [session, actor] of this.actors) {
      actor.focusedBy.delete(client);
      for (const entry of actor.pendingChatMessages.values()) entry.stateClients?.delete(client);
      for (const entry of actor.pendingCodexTurns.values()) entry.stateClients?.delete(client);
      if (actor.runtimeClaim?.client === client) actor.runtimeClaim = null;
      // 作業フォルダの変更の途中で切れた engine の押さえは放す（送信待ちを止めたままにしない）。
      if (actor.workdirChange?.client === client) this.endWorkdirChange(session, actor);
      if (actor.subscribers.has(client)) this.unsubscribe(client, session, actor);
    }
    // 最後の watcher の切断で、watch 起因の pump を止める。
    if (wasWatcher) this.syncAllPreviews();
  }

  broadcast(message: HubServerMessage): void {
    if (this.clients.size === 0) return;
    const line = encodeHubMessage(message);
    for (const write of this.clients.values()) {
      this.sendEncoded(write, line);
    }
  }

  sendTo(client: object, message: HubServerMessage): void {
    const write = this.clients.get(client);
    if (write === undefined) return;
    try { this.sendEncoded(write, encodeHubMessage(message)); } catch { /* エンコード失敗時は送れない。 */ }
  }

  private sendEncoded(write: (line: string) => void, line: string): void {
    try { write(line); } catch { /* 切断検知は transport に任せる。 */ }
  }

  private sendToMany(clients: Iterable<object>, message: HubServerMessage, include?: (client: object) => boolean): void {
    // 配送中に登録や購読が変わっても、次の配送先はその時点の状態で決める。
    const connections = this.clients;
    function* writers(): Generator<(line: string) => void, void> {
      for (const client of clients) {
        if (include !== undefined && !include(client)) continue;
        const write = connections.get(client);
        if (write !== undefined) yield write;
      }
    }
    const recipients = writers();
    const first = recipients.next();
    if (first.done) return;
    let line: string | undefined;
    try { line = encodeHubMessage(message); } catch { /* エンコード失敗時は送れない。 */ }
    if (line !== undefined) this.sendEncoded(first.value, line);
    for (const write of recipients) {
      if (line !== undefined) this.sendEncoded(write, line);
    }
  }

  /** 会話ごとの動いているエージェント数（0 は載せない, session-agent-count）。 */
  get runningAgentCounts(): { session: string; running: number }[] {
    const items: { session: string; running: number }[] = [];
    const now = Date.now();
    for (const [session, actor] of this.actors) {
      this.pruneStaleAgents(actor, now);
      if (actor.runningAgents.size > 0) items.push({ session, running: actor.runningAgents.size });
    }
    return items;
  }

  /**
   * 1 体の実行中 / 終了を反映し、数が変わったら全 engine へ配る。`source` は知った経路: hook（SubagentStart /
   * SubagentStop。購読に関係なく届く）か tail（購読している間だけ届く subagent_node）。
   */
  private setAgentRunning(
    session: string, actor: SessionActor, agentId: string, running: boolean, source: "hook" | "tail", workflow = false,
  ): void {
    const before = actor.runningAgents.size;
    if (running) {
      const existing = actor.runningAgents.get(agentId);
      actor.runningAgents.set(agentId, { seenAt: Date.now(), fromHook: source === "hook" || existing?.fromHook === true,
        workflow: workflow || existing?.workflow === true });
    } else {
      actor.runningAgents.delete(agentId);
    }
    this.broadcastAgentCountIfChanged(session, actor, before);
  }

  /** 購読を止めても、workflow の開始 hook で知った各エージェントの終端を見届ける。 */
  private scheduleWorkflowAgentCheck(): void {
    if (this.closed || this.workflowAgentTimer !== null) return;
    this.workflowAgentTimer = setTimeout(() => {
      this.workflowAgentTimer = null;
      const now = Date.now();
      let running = false;
      for (const [session, actor] of this.actors) {
        const watch = actor.workflowJournal;
        if (watch === undefined) continue;
        const before = actor.runningAgents.size;
        this.pruneStaleAgents(actor, now);
        const agents = [...actor.runningAgents].filter(([, agent]) => agent.workflow === true);
        if (agents.length > 0 && actor.tail === null) {
          if (!fs.existsSync(watch.transcript) && now - watch.lastMoveCheckMs >= 30_000) {
            watch.lastMoveCheckMs = now;
            const moved = followMovedTranscript(watch.transcript);
            if (moved !== null) {
              watch.reader.relocate(watch.transcript.slice(0, -".jsonl".length), moved.slice(0, -".jsonl".length));
              watch.transcript = moved;
            }
          }
          const dirs = workflowRunDirectories(path.join(watch.transcript.slice(0, -".jsonl".length), "subagents"));
          for (const dir of dirs) {
            // 1 回の検査で読む量を制限し、続きは次の周期に回す。
            if (watch.reader.readRun(dir)) continue;
            for (const [agentId] of agents) {
              if (watch.reader.event(dir, agentId) !== undefined) actor.runningAgents.delete(agentId);
            }
          }
        }
        this.broadcastAgentCountIfChanged(session, actor, before);
        if ([...actor.runningAgents.values()].some((agent) => agent.workflow === true)) running = true;
        else delete actor.workflowJournal;
      }
      if (running) this.scheduleWorkflowAgentCheck();
    }, WORKFLOW_AGENT_CHECK_MS);
    this.workflowAgentTimer.unref();
  }

  private broadcastAgentCountIfChanged(session: string, actor: SessionActor, before: number): void {
    if (actor.runningAgents.size !== before) {
      this.broadcast({ type: "session_agents", items: [{ session, running: actor.runningAgents.size }] });
    }
  }

  /**
   * 購読が切れたら、tail でしか知らない（hook の届かない Codex・hook 導入前から動いている Claude の）エージェントを
   * 外す。購読していない間は終わりを知る手段が無く、残すと一覧に長く「エージェント N」が残る。
   */
  private dropTailOnlyAgents(session: string, actor: SessionActor): void {
    const before = actor.runningAgents.size;
    for (const [agentId, agent] of actor.runningAgents) {
      if (!agent.fromHook) actor.runningAgents.delete(agentId);
    }
    this.broadcastAgentCountIfChanged(session, actor, before);
  }

  /**
   * SubagentStop を取りこぼした（CLI が落ちた・止められた等）エージェントがいつまでも数えられないよう、
   * 最後に見てから長く経ったものは外す（背景エージェントは長く走りうるので余裕を持たせる）。
   */
  private pruneStaleAgents(actor: SessionActor, now: number): void {
    for (const [agentId, agent] of actor.runningAgents) {
      if (now - agent.seenAt > RUNNING_AGENT_STALE_MS) actor.runningAgents.delete(agentId);
    }
  }

  // transcript 作成前の hook も会話 ID で受け取る。購読の有無や端末スロットの再利用に依存しない。
  private readonly claudeModelObservations = new Map<string, ClaudeModelObservation & { atMs: number }>();

  claudeModelObservation(sessionId: string): (ClaudeModelObservation & { atMs: number }) | undefined {
    return this.claudeModelObservations.get(sessionId);
  }

  private noteClaudeModelObservation(
    session: string, atMs: number, observation: ClaudeModelObservation, promptId?: string, acceptedDone = false,
  ): void {
    const meta = this.options.metadataStore.get(session);
    if (meta?.agent === "codex" || meta?.agent === "agy" || meta?.executionRoute === "api") return;
    const actor = this.actors.get(session);
    if (actor !== undefined && (meta?.providerSessionId ?? meta?.claudeSessionId) === observation.sessionId &&
      ((actor.turnStartFiredAtMs !== null && atMs < actor.turnStartFiredAtMs) ||
        (promptId !== undefined && ((actor.claudePromptId !== undefined && promptId !== actor.claudePromptId) ||
          (!acceptedDone && actor.endedClaudePromptIds?.has(promptId) === true))))) return;
    const prior = this.claudeModelObservations.get(observation.sessionId);
    if (prior !== undefined && atMs < prior.atMs) return;
    this.claudeModelObservations.delete(observation.sessionId);
    this.claudeModelObservations.set(observation.sessionId, { ...observation, atMs });
    if (this.claudeModelObservations.size > 1_024) {
      const oldest = this.claudeModelObservations.keys().next().value;
      if (oldest !== undefined) this.claudeModelObservations.delete(oldest);
    }
  }

  handleRelayMessage(message: EngineRelayMessage<true>): void {
    if (message.type === "claude_model_observed") {
      this.noteClaudeModelObservation(message.session, message.atMs, message.modelObservation, message.promptId);
      return;
    }
    if (message.type === "tailii_bot_session_changed") {
      const { session, sessionId, previousId } = message;
      const meta = this.options.metadataStore.get(session);
      const prior = tailiiBots.conversation(previousId);
      const next = tailiiBots.conversation(sessionId);
      if (!meta || meta.agent === "agy" || (meta.providerSessionId ?? meta.claudeSessionId) !== previousId ||
        !prior || prior.botId !== next?.botId || next.provider !== "claude") return;
      this.rebindClaudeTail({ ...meta, claudeSessionId: sessionId, providerSessionId: sessionId, claudeCopiedFromSessionId: undefined });
      return;
    }
    if (message.type === "approval_event") {
      if (message.event === "request") this.trackApproval(message.id, message.session, false, message.tool);
      this.recordChatApproval(message.session, message.id, message.event, message.tool, message);
      // 通知の送信待ちの承認が片付いた（プランの承認は remote_pending を出さないので、ここが唯一の決着の知らせ,
      // plan-approval-wait）。在席確認の間に答えられた承認を「承認待ち」として送らない。
      if (message.event === "resolved" && this.approvalStates.has(message.id)) {
        this.trackApproval(message.id, message.session, true);
      }
      return;
    }
    if ((message.type === "remote_pending" || message.type === "remote_pending_cleared") && message.kind === "approval") {
      this.trackApproval(message.id, message.session, message.type === "remote_pending_cleared",
        message.type === "remote_pending" ? message.tool : undefined,
        message.type === "remote_pending" ? message.summary : undefined);
      this.recordChatApproval(message.session, message.id, message.type === "remote_pending" ? "request" : "resolved",
        message.type === "remote_pending" ? message.tool : undefined);
    }
    if (message.type === "subagent_lifecycle") {
      const actor = this.actor(message.session);
      const transcript = message.workflowTranscriptPath;
      const workflow = message.event === "start" && transcript !== undefined
        && path.isAbsolute(transcript) && path.extname(transcript) === ".jsonl";
      this.setAgentRunning(message.session, actor, message.agentId, message.event === "start", "hook", workflow);
      if (workflow && transcript !== undefined) {
        if (actor.workflowJournal?.transcript !== transcript) {
          actor.workflowJournal = { transcript, reader: new WorkflowJournalReader(), lastMoveCheckMs: 0 };
        }
        this.scheduleWorkflowAgentCheck();
      }
      return;
    }
    if (message.type === "question_event") {
      // 新しい設問が来た / CLI 側でその設問が片付いた（PostToolUse）なら、捨てた設問の再確認は要らない。
      if (message.event === "prompt" || this.staleQuestionRechecks.get(message.session)?.id === message.id) {
        this.cancelStaleQuestionRecheck(message.session);
      }
      const actor = this.actor(message.session);
      if (message.event === "dismiss" && actor.pendingQuestion?.id !== message.id) return;
      const replaced = message.event === "prompt" && actor.pendingQuestion?.answerRoute === "tui" &&
        actor.pendingQuestion.id !== message.id ? actor.pendingQuestion.id : undefined;
      this.setPendingQuestion(message.session, actor, message.event === "prompt"
        ? { id: message.id, questions: message.questions ?? [], answerRoute: "tui" } : null,
        message.event === "dismiss" ? { reason: "dismissed", by: "terminal" } : undefined);
      if (replaced !== undefined) {
        this.broadcast({ type: "question_event", session: message.session, event: "dismiss", id: replaced });
      }
      if (message.event === "dismiss") void this.drainChatQueue(message.session, actor);
    } else if (message.type === "session_processing") {
      const { modelObservation, apiDenial, ...processing } = message;
      // サブエージェントのツール呼び出し: 数えているエージェントの「最後に見た時刻」を更新する（数は変えない）。
      if (message.agentId !== undefined) {
        const agent = this.actors.get(message.session)?.runningAgents.get(message.agentId);
        if (agent !== undefined) agent.seenAt = Date.now();
      }
      if ((message.event === "Interrupt" && message.agentId !== undefined) ||
        !this.applyProcessing(message.session, message.state, message.event, message.atMs, message.error, message.promptDigest,
          message.promptId, apiDenial)) return;
      if (message.agentId === undefined && modelObservation !== undefined && message.atMs !== undefined) {
        this.noteClaudeModelObservation(message.session, message.atMs, modelObservation, message.promptId, message.state === "done");
      }
      this.broadcast(this.processingBroadcast(message.session, message.state, processing));
      return;
    }
    this.broadcast(message);
  }

  handleClientMessage(client: object, line: string): void {
    const message = decodeHubClientLine(line);
    if (message === null) return;
    if (message.type === "git_merge_busy") {
      const root = tailiiWorktreeRepoRoot(canonicalPath(message.path));
      const busy = this.mergeOwner(root ?? message.path, message.target);
      const mergeState = this.mergeState(message.path);
      this.sendTo(client, { type: "git_merge_busy_result", id: message.id, ...(busy === undefined ? {} : { busy, canQueue: true }),
        ...(mergeState === undefined ? {} : { mergeState }) });
      return;
    }
    if (message.type === "git_merge_check") {
      void this.trackOp(gitMergeCheck(message.path, message.target, (root, target) => this.mergeOwner(root, target)))
        .then((result) => {
          const mergeState = "error" in result ? undefined : this.mergeState(result.sourcePath);
          this.sendTo(client, { type: "git_merge_check_result", id: message.id,
            result: mergeState === undefined ? result : { ...result, mergeState } });
        },
          () => this.sendTo(client, { type: "git_merge_check_result", id: message.id, result: { error: "merge_check_failed" } }));
      return;
    }
    // 取り込みの依頼（worktree-merge）は hub が押さえて確かめてから届ける。hub 自身がやり直す dispatch
    // （確認後の送信・待っていた再送・予約からの開始）はここを通らない。
    if (message.type === "codex_turn_submit" && this.options.codexArchiveStore !== undefined) {
      const actor = this.actor(message.session);
      if (hasDeliveredReceipt(actor.deliveredCodexMessageIds, message.clientUserMessageId) ||
          hasDeliveredReceipt(actor.deletedCodexMessageIds, message.clientUserMessageId)) {
        this.dispatchClientMessage(client, message);
        return;
      }
      const lock = acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
      try {
        const error = lock === null ? "codex_archive_busy" : this.codexArchiveWriteError(message.threadId, message.session, message.clientUserMessageId);
        if (error !== undefined) {
          this.sendTo(client, { type: "codex_turn_result", id: message.id, status: "failed", error });
          return;
        }
        if (!this.admitMergeSubmission(client, message)) this.dispatchClientMessage(client, message);
      } finally {
        lock?.release();
      }
      return;
    }
    if (message.type === "chat_send" || message.type === "codex_turn_submit" || message.type === "agy_turn_submit") {
      if (this.admitMergeSubmission(client, message)) return;
    }
    if (message.type === "chat_send_now") {
      const merge = this.merges.get(message.session);
      if (merge !== undefined && merge.queued === undefined) {
        this.sendTo(client, { type: "chat_send_now_result", id: message.id, status: "blocked", error: "merge_session_busy" });
        return;
      }
    }
    this.dispatchClientMessage(client, message);
  }

  isMergeActive(session: string, messageId: string): boolean {
    return this.merges.get(session)?.messageId === messageId;
  }

  /** 取り込みの途中で、この送信（依頼そのもの以外）を会話へ届けずに待たせるか。予約中（順番待ち）は待たせない。 */
  private mergeHoldsDelivery(session: string, messageId: string): boolean {
    const merge = this.merges.get(session);
    return merge !== undefined && merge.queued === undefined && merge.messageId !== messageId;
  }

  mergeOwner(repoRoot: string, target: string): string | undefined {
    if (this.merges.size === 0) return undefined;
    const root = canonicalPath(repoRoot);
    for (const [session, reservation] of this.merges) {
      if (reservation.check?.repoRoot === root && reservation.check.target === target) return session;
    }
    return undefined;
  }

  private mergeState(worktreePath: string): "queued" | "running" | undefined {
    const source = canonicalPath(worktreePath);
    for (const reservation of this.merges.values()) {
      const check = reservation.check ?? reservation.queued?.check;
      if (check === undefined) continue;
      const mergeSource = canonicalPath(check.sourcePath);
      if (source === mergeSource || source.startsWith(mergeSource + path.sep)) {
        return reservation.queued !== undefined ? "queued" : "running";
      }
    }
    return undefined;
  }

  mergeUsesWorktree(worktreePath: string): boolean {
    if (this.merges.size === 0) return false;
    const root = canonicalPath(worktreePath);
    for (const reservation of this.merges.values()) {
      const check = reservation.check ?? reservation.queued?.check;
      const source = canonicalPath(check?.sourcePath ?? reservation.cwd);
      const target = check?.targetLocation.path ?? reservation.intent.targetPath;
      if (source === root || source.startsWith(root + path.sep) ||
        (target != null && canonicalPath(target) === root)) return true;
    }
    return false;
  }

  private earlierMerge(reservation: MergeReservation): string | undefined {
    for (const [session, other] of this.merges) {
      if (other === reservation) return undefined;
      if (other.repoRoot === reservation.repoRoot && other.intent.target === reservation.intent.target) return session;
    }
    return undefined;
  }

  private admitMergeSubmission(client: object, message: MergeSubmission): boolean {
    const { session, text } = message;
    const isChat = message.type === "chat_send";
    const isAgy = message.type === "agy_turn_submit";
    const messageId = message.type === "chat_send" ? message.clientMessageId : message.clientUserMessageId;
    const failureType = isChat ? "chat_send_result" : isAgy ? "agy_turn_result" : "codex_turn_result";
    const fail = (error: string): void => this.sendTo(client, { type: failureType, id: message.id, status: "failed", error });
    // agy は送信 id を省略できる（engine はいつも埋める）。id の無い送信は届いたかを照合できないので、取り込みの依頼にも、
    // 取り込み中の会話への送信にもしない（予約に回って待っている間のふつうの送信は、Claude・Codex と同じく通す）。
    if (messageId === undefined) {
      const reserved = this.merges.get(session);
      if (reserved !== undefined && reserved.queued === undefined) fail("merge_session_busy");
      else if (parseMergeIntent(text) !== undefined) fail("merge_invalid_request");
      else return false;
      return true;
    }
    const actor = this.actor(session);
    if (this.mergeMessageDelivered(actor, message.type, messageId)) return false;
    const earlierFailure = this.failedMergeReceipts.get(JSON.stringify([session, messageId]));
    if (earlierFailure !== undefined) {
      fail(earlierFailure);
      return true;
    }
    const acknowledgeQueue = (client: object, id: string): void => {
      this.sendTo(client, isChat
        ? { type: "chat_send_result", id, status: "accepted", mergeQueued: true }
        // agy の結果には予約の印が無い。受け付けたことだけを返す（予約中の表示は取り込みの状態の印で出る）。
        : isAgy ? { type: "agy_turn_result", id, status: "started" }
        : { type: "codex_turn_result", id, status: "started", mergeQueued: true });
    };
    const existing = this.merges.get(session);
    const intent = parseMergeIntent(text);
    if (existing !== undefined) {
      if (existing.queued !== undefined && intent === undefined && existing.messageId !== messageId) return false;
      if (existing.messageId !== messageId) {
        // 取り込みの途中に届いたふつうの送信は断らずに預かり、取り込みが終わってから届ける（送信の列は
        // drainChatQueue / drainCodexQueue が取り込みの間だけ止める）。依頼を届ける前に届いた分は、依頼の後ろに
        // 並ぶようここで持つ。agy は hub に送信の列が無い（応答を長く待たせると届いたか分からなくなる）ので断る。
        if (intent === undefined && !isAgy) {
          if (existing.dispatched !== true) {
            existing.held.push({ client, message });
            return true;
          }
          return false;
        }
        fail("merge_session_busy");
        return true;
      }
      if (existing.originalDigest !== utteranceDigest(text)) {
        fail("merge_session_busy");
        return true;
      }
      if (existing.wasQueued === true) {
        acknowledgeQueue(client, message.id);
        return true;
      }
      if (existing.verifying === true) {
        fail("merge_session_busy");
        return true;
      }
      if (existing.check === undefined) {
        existing.waiting.push({ client, message });
        return true;
      }
      return false;
    }
    if (intent === undefined) return false;
    if (intent === null) {
      fail("merge_invalid_request");
      return true;
    }
    const oldOrder = isChat ? actor.chatOrder : actor.codexOrder;
    const explicitUncertainRetry = !isAgy && message.explicitRetry === true && oldOrder[0] === messageId &&
      (isChat ? actor.uncertainChatMessages : actor.uncertainCodexMessages).has(messageId);
    const idle = (): boolean => !this.shuttingDown && this.actors.get(session) === actor &&
      !this.taskConversationState(session).running && !this.conversationOccupied(session, actor) &&
      (actor.chatOrder.length + actor.codexOrder.length === (explicitUncertainRetry ? 1 : 0)) &&
      !actor.codexDrainRunning && actor.workdirChange === null &&
      actor.pendingAgyTurns.size === 0 && !this.activeAgyTurns.has(session);
    const meta = this.options.metadataStore.get(session);
    const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
    if (meta === null || conversationId === undefined || !this.matchesDeliveryTarget(message) || !idle()) {
      fail("merge_session_busy");
      return true;
    }
    const repoRoot = tailiiWorktreeRepoRoot(canonicalPath(meta.cwd));
    if (repoRoot === null) {
      fail("merge_check_stale");
      return true;
    }
    const digest = utteranceDigest(text);
    const reservation: MergeReservation = {
      auto: this.options.isAutoMerge?.(session, messageId) === true, messageId, conversationId, cwd: meta.cwd, repoRoot, intent, digest, originalDigest: digest, submissionType: message.type, waiting: [], held: [], injected: false,
    };
    const boundMessage = { ...message, expectedConversationId: conversationId, expectedCwd: meta.cwd };
    const failAll = (error: string): void => {
      fail(error);
      for (const waiter of reservation.waiting.splice(0)) {
        this.sendTo(waiter.client, { type: failureType, id: waiter.message.id, status: "failed", error });
      }
    };
    this.merges.set(session, reservation);
    if (meta.executionRoute !== "api") this.bumpSafe(session, "hub-merge");
    let failure: TaskMergeFailure | undefined;
    void this.trackOp((async () => {
      const check = await gitMergeCheck(meta.cwd, intent.target, (root, target) =>
        this.mergeOwner(root, target) ?? this.earlierMerge(reservation));
      if (this.merges.get(session) !== reservation) return failAll("merge_session_changed");
      failure = reservation.auto ? autoMergeCheckFailure(check, intent.onConflict) : undefined;
      if (failure !== undefined) throw new Error(failure.error);
      if ("error" in check) throw new Error(check.error);
      // 登録済みの同じワークツリーを複数の会話から取り込ませない。
      if (this.mergeState(check.sourcePath) !== undefined) throw new Error("merge_session_busy");
      const queued = check.busy !== undefined || this.earlierMerge(reservation) !== undefined ||
        (intent.allowTargetAdvance === true && check.targetHead !== intent.targetHead);
      const problem = check.busy === undefined ? mergeCheckError(check)
        : check.aheadCount === 0 && check.uncommittedCount === 0 ? "merge_nothing_to_do" : undefined;
      if (problem !== undefined) throw new Error(problem);
      if (check.repoRoot !== repoRoot || check.sourceHead !== intent.sourceHead ||
        (!queued && check.targetHead !== intent.targetHead) ||
        (intent.sourcePath !== undefined && canonicalPath(intent.sourcePath) !== canonicalPath(check.sourcePath)) ||
        ((intent.targetPath !== undefined || intent.sourcePath !== undefined) &&
          (intent.targetPath ?? null) !== (check.targetLocation.path ?? null))) {
        throw new Error("merge_check_stale");
      }
      const canStart = (): boolean => idle() && this.matchesDeliveryTarget(boundMessage);
      if (!canStart()) throw new Error("merge_session_changed");
      if (queued) {
        reservation.queued = { check, message: boundMessage, canStart };
        reservation.wasQueued = true;
        this.publishMergeState(session, reservation, check, "queued");
        acknowledgeQueue(client, message.id);
        for (const waiter of reservation.waiting.splice(0)) acknowledgeQueue(waiter.client, waiter.message.id);
        this.startNextMerge(repoRoot, check.target);
        return;
      }
      reservation.check = check;
      this.options.onMergeLockChanged?.();
      if (reservation.auto) {
        await this.options.onAutoMergeCheckpoint?.(session, messageId, taskMergeCheckpoint(check, intent.onConflict === "resolve"));
        if (this.merges.get(session) !== reservation || !canStart()) throw new Error("merge_session_changed");
      }
      reservation.dispatched = true;
      this.dispatchClientMessage(client, boundMessage);
      for (const waiter of reservation.waiting.splice(0)) {
        const repeated = { ...boundMessage, id: waiter.message.id };
        if (this.merges.get(session) === reservation) this.dispatchClientMessage(waiter.client, repeated);
        else this.sendTo(waiter.client, { type: failureType, id: repeated.id, status: "failed", error: "merge_delivery_failed" });
      }
      this.flushHeldSubmissions(reservation);
      this.watchMergeStart(session, reservation, actor, message.type);
    })()).catch((error: unknown) => {
      const code = error instanceof Error ? error.message : "merge_check_failed";
      this.releaseMerge(session, reservation, undefined, reservation.auto, code, failure);
      failAll(code);
    });
    return true;
  }

  /** 取り込みの依頼が届いた（送信を確定した）か。 */
  private mergeMessageDelivered(actor: SessionActor, type: MergeSubmission["type"], messageId: string): boolean {
    if (type === "agy_turn_submit") return actor.deliveredAgyMessageIds.has(messageId);
    return hasDeliveredReceipt(type === "chat_send" ? actor.deliveredChatMessageIds : actor.deliveredCodexMessageIds, messageId);
  }

  private watchMergeStart(session: string, reservation: MergeReservation, actor: SessionActor, type: MergeSubmission["type"]): void {
    const pending = type === "chat_send" ? actor.pendingChatMessages
      : type === "agy_turn_submit" ? actor.pendingAgyTurns : actor.pendingCodexTurns;
    if (!pending.has(reservation.messageId) && !this.mergeMessageDelivered(actor, type, reservation.messageId)) {
      this.releaseMerge(session, reservation, undefined, reservation.auto);
      return;
    }
    if (this.merges.get(session) !== reservation || reservation.startedAt !== undefined) return;
    // A terminal can accept input without starting a turn, for example when it opens a dialog.
    reservation.startTimer = setInterval(() => {
      if (reservation.startedAt !== undefined || this.merges.get(session) !== reservation) clearTimeout(reservation.startTimer);
      // agy は開き終えるまで（大きな会話の読み込み・プロセスの起動）ターンを始めない。送信が進んでいる間と、
      // ターミナルで書き終わるのを待っている間は外さない。
      else if (!this.taskConversationState(session).running && !actor.chatDrainRunning && !actor.codexDrainRunning &&
        actor.terminalDraftTimer === null && !actor.pendingAgyTurns.has(reservation.messageId)) {
        this.releaseMerge(session, reservation);
      }
    }, 120_000);
    reservation.startTimer.unref();
  }

  private publishMergeState(session: string, reservation: MergeReservation, check: MergeCheck,
    state: "queued" | "running" | "failed", error?: string): void {
    this.publishCodexMarker(session, `worktree-merge-queue-${reservation.messageId}-${state}`,
      JSON.stringify({ target: check.target, sourcePath: check.sourcePath, sourceHead: check.sourceHead, state, error }));
    if (state !== "failed") void this.options.onMergeState?.(session, reservation.messageId, state)
      .catch((reason: unknown) => this.options.log?.(`取り込み状況の更新失敗 session=${session}: ${String(reason)}`));
  }

  private startNextMerge(repoRoot: string, target: string): void {
    if (this.closed || this.shuttingDown || this.mergeOwner(repoRoot, target) !== undefined) return;
    for (const [session, reservation] of this.merges) {
      if (reservation.repoRoot !== repoRoot || reservation.intent.target !== target) continue;
      const queued = reservation.queued;
      // The first submitted request for this destination may still be validating.
      if (queued === undefined) return;
      reservation.queued = undefined;
      reservation.check = queued.check;
      this.options.onMergeLockChanged?.();
      void this.trackOp(this.startQueuedMerge(session, reservation, queued)).catch((reason: unknown) => {
        this.releaseMerge(session, reservation, undefined, true, reason instanceof Error ? reason.message : "merge_check_failed");
      });
      return;
    }
  }

  private async startQueuedMerge(session: string, reservation: MergeReservation, queued: NonNullable<MergeReservation["queued"]>): Promise<void> {
    const actor = this.actors.get(session);
    const before = queued.check;
    const isCurrent = (): boolean => this.merges.get(session) === reservation && queued.canStart();
    if (actor === undefined || !isCurrent()) throw new Error("merge_session_changed");
    const check = await gitMergeCheck(reservation.cwd, before.target);
    if (reservation.auto) {
      const failure = autoMergeCheckFailure(check, reservation.intent.onConflict);
      if (failure !== undefined) {
        this.releaseMerge(session, reservation, undefined, true, failure.error, failure);
        return;
      }
    }
    if ("error" in check) {
      this.options.log?.(`取り込み予約の再確認に失敗 session=${session}: ${check.error}`);
      throw new Error("merge_check_failed");
    }
    if (check.repoRoot !== before.repoRoot || check.sourcePath !== before.sourcePath ||
        check.branch !== before.branch || check.sourceHead !== before.sourceHead ||
        (before.uncommittedCount === 0 && check.uncommittedCount > 0) ||
        (check.targetLocation.path ?? null) !== (before.targetLocation.path ?? null)) throw new Error("merge_check_stale");
    const baseHeads = new Set([reservation.intent.targetHead, before.targetHead]);
    baseHeads.delete(check.targetHead);
    for (const previousHead of baseHeads) {
      if (!(await runGit(check.repoRoot, ["merge-base", "--is-ancestor", previousHead, check.targetHead])).ok) {
        throw new Error("merge_check_stale");
      }
    }
    const problem = mergeCheckError(check);
    if (problem !== undefined) throw new Error(problem);
    if (!isCurrent()) throw new Error("merge_session_changed");
    reservation.check = check;
    if (reservation.auto) {
      await this.options.onAutoMergeCheckpoint?.(session, reservation.messageId, taskMergeCheckpoint(check, reservation.intent.onConflict === "resolve"));
      if (!isCurrent()) throw new Error("merge_session_changed");
    }
    const { target, method, onConflict, endAfter, commitTemplate } = reservation.intent;
    const text = mergePrompt(check, { target, method, onConflict, endAfter }, commitTemplate);
    reservation.digest = utteranceDigest(text);
    this.publishMergeState(session, reservation, check, "running");
    // Dispatch no longer depends on the initial RPC or on its engine staying connected.
    reservation.dispatched = true;
    this.dispatchClientMessage({}, { ...queued.message, text });
    this.flushHeldSubmissions(reservation);
    this.watchMergeStart(session, reservation, actor, queued.message.type);
  }

  /** 依頼を届ける前に預かったふつうの送信を、届いた順に送信の列へ入れる。 */
  private flushHeldSubmissions(reservation: MergeReservation): void {
    for (const held of reservation.held.splice(0)) this.dispatchClientMessage(held.client, held.message);
  }

  private releaseMerge(session: string, reservation: MergeReservation, result?: Parameters<NonNullable<SessionHubOptions["onMergeFinished"]>>[2],
    notify = true, error = "merge_delivery_failed", failure?: TaskMergeFailure): void {
    if (this.merges.get(session) !== reservation) return;
    this.merges.delete(session);
    clearTimeout(reservation.startTimer);
    // 取り込みの間に預かった送信を流す（依頼を届ける前にやめた分も、ここで送信の列へ入れる）。
    this.flushHeldSubmissions(reservation);
    const heldActor = this.actors.get(session);
    if (heldActor !== undefined) {
      void this.drainChatQueue(session, heldActor);
      void this.drainCodexQueue(session, heldActor);
    }
    const check = reservation.check ?? reservation.queued?.check;
    if (reservation.wasQueued === true && check !== undefined && result?.state !== "merged") {
      if (reservation.startedAt === undefined) {
        this.failedMergeReceipts.set(JSON.stringify([session, reservation.messageId]), error);
        if (this.failedMergeReceipts.size > MAX_FAILED_MERGE_RECEIPTS) {
          const oldest = this.failedMergeReceipts.keys().next().value;
          if (oldest !== undefined) this.failedMergeReceipts.delete(oldest);
        }
      }
      this.publishMergeState(session, reservation, check, "failed", error);
      result = { target: check.target, aheadCount: result?.aheadCount ?? check.aheadCount, error };
      notify = true;
    }
    if (reservation.auto && result?.state !== "merged") result = {
      target: reservation.intent.target, aheadCount: result?.aheadCount ?? check?.aheadCount ?? 0,
      error, ...failure,
    };
    if (notify) void this.options.onMergeFinished?.(session, reservation.messageId, result)
      .catch((reason: unknown) => this.options.log?.(`取り込み結果の更新失敗 session=${session}: ${String(reason)}`));
    this.startNextMerge(reservation.repoRoot, reservation.intent.target);
    if (check !== undefined) this.options.onMergeLockChanged?.();
  }

  private finishMerge(session: string, atMs = this.nowMs(), codexTurnId?: string): void {
    const reservation = this.merges.get(session);
    if (reservation?.codexTurnId !== codexTurnId) return;
    if (reservation?.check === undefined || reservation.startedAt === undefined ||
      atMs < reservation.startedAt || reservation.verifying === true) return;
    const check = reservation.check;
    const actor = this.actors.get(session);
    reservation.verifying = true;
    clearTimeout(reservation.startTimer);
    void this.trackOp((async () => {
      const result = await verifyMerge(reservation.cwd, check, reservation.intent.method);
      if (this.merges.get(session) !== reservation) return;
      await removeTemporaryMergeWorktree(check);
      if (this.merges.get(session) !== reservation) return;
      if (result === undefined) {
        const remaining = await gitMergeSummary(reservation.cwd, check.target);
        let failure: TaskMergeFailure | undefined;
        if (reservation.auto) {
          const directory = check.targetLocation.path;
          const directories = [
            ...(reservation.intent.onConflict === "resolve" ? [check.sourcePath] : []),
            ...(directory === undefined ? [] : [directory]),
          ];
          const unresolved = await Promise.all(directories.map((cwd) =>
            runGit(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])));
          const paths = [...new Set(unresolved.flatMap(({ ok, stdout }) => ok ? stdout.split("\0").filter(Boolean) : []))];
          const current = paths.length === 0 && check.conflictPaths === undefined
            ? await gitMergeCheck(reservation.cwd, check.target) : undefined;
          failure = mergeConflictFailure(check, paths.length > 0 ? paths
            : check.conflictPaths ?? (current === undefined || "error" in current ? undefined : current.conflictPaths));
        }
        this.releaseMerge(session, reservation, remaining, true, "merge_not_completed", failure);
        return;
      }
      const mergedAtMs = this.nowMs();
      const checkpoint = taskMergeCheckpoint(check, reservation.intent.onConflict === "resolve");
      const merged = await verifiedTaskMergeResult(checkpoint, result, mergedAtMs);
      if (this.merges.get(session) !== reservation) return;
      // 先に記録を確定してから片付ける。worktree が消えれば再起動後の Git 照合はできない。
      await this.options.onMergeFinished?.(session, reservation.messageId, merged);
      if (this.merges.get(session) !== reservation) return;
      if (this.actors.get(session) !== actor) {
        this.releaseMerge(session, reservation, merged, false);
        return;
      }
      this.publishCodexMarker(session, `worktree-merged-${reservation.messageId}`,
        JSON.stringify({ target: result.target, sourcePath: result.sourcePath, sourceHead: result.sourceHead }));
      // 取り込みの間に利用者が送った発話が待っていれば、会話を終えない（終えると届かずに消える）。
      const heldSends = actor !== undefined && (actor.chatOrder.length > 0 || actor.codexOrder.length > 0);
      if (heldSends) this.options.log?.(`取り込み後の会話の終了を見送り（送信待ちあり） session=${session}`);
      if (reservation.intent.endAfter && !heldSends && this.matchesDeliveryTarget({
        session, expectedConversationId: reservation.conversationId, expectedCwd: reservation.cwd,
      })) {
        try {
          if (await this.options.endMergedConversation?.(session, reservation.conversationId, reservation.cwd)) {
            await this.options.onMergeCleaned?.(session, reservation.messageId, mergedAtMs, this.nowMs());
          }
        }
        catch (error) { this.options.log?.(`取り込み済み会話の終了に失敗 session=${session}: ${String(error)}`); }
      }
      this.releaseMerge(session, reservation, merged, false);
    })()).catch((error: unknown) => {
      this.releaseMerge(session, reservation, undefined, true, "merge_not_completed");
      this.options.log?.(`取り込みの確認に失敗 session=${session}: ${String(error)}`);
    });
  }

  private codexArchiveWriteError(threadId: string, session?: string, deliveryId?: string): string | undefined {
    const store = this.options.codexArchiveStore;
    if (store === undefined) return undefined;
    const presence = store.archivePresence(threadId);
    const launch = session === undefined ? undefined : this.freshCodexThreads.get(session);
    if (session !== undefined && launch?.threadId === threadId && presence !== "missing" && presence !== "unknown") {
      this.freshCodexThreads.delete(session);
    }
    if (presence === "active") return undefined;
    if (presence === "archived") return "codex_archived";
    if (presence === "missing" && session !== undefined && launch?.threadId === threadId &&
        launch.generation === this.sessionGeneration(session) &&
        (launch.deliveryId === undefined || launch.deliveryId === deliveryId) &&
        this.codexSessionMatchesThread(session, threadId)) return undefined;
    return "codex_archive_state_unknown";
  }

  private dispatchClientMessage(client: object, message: HubClientMessage): void {
    if (message.type === "hub_hello") {
      // 接続した engine へ、会話ごとの動いているエージェント数を全件で送る（載っていない会話は 0）。
      this.sendTo(client, { type: "session_agents", items: this.runningAgentCounts, replace: true });
      return;
    }
    if (message.type === "codex_archive_group_check") {
      const ids = new Set(message.threadIds);
      let busy = false;
      let open = false;
      for (const [session, actor] of this.actors) {
        const meta = this.options.metadataStore.get(session);
        const id = actor.codexLive?.threadId ?? (meta?.agent === "codex" ? meta.providerSessionId ?? meta.claudeSessionId : undefined);
        const queued = actor.codexQueue.some((entry) => ids.has(entry.message.threadId)) ||
          [...actor.pendingCodexTurns.values()].some((entry) => ids.has(entry.message.threadId)) ||
          [...actor.uncertainCodexMessages.values()].some((entry) => ids.has(entry.threadId));
        if (queued) busy = true;
        if (id === undefined || !ids.has(id)) continue;
        busy ||= this.conversationOccupied(session, actor) || actor.codexOrder.length > 0 ||
          this.merges.has(session) || listPendingApprovals(session).length > 0 ||
          [...this.approvalStates.values()].some((state) => state.session === session && !state.resolved);
        open ||= actor.subscribers.size > 0;
      }
      this.sendTo(client, { type: "codex_archive_group_check_result", id: message.id, open, busy });
      return;
    }
    if (message.type === "codex_thread_start_recover") {
      const { id, session, threadId } = message;
      const launch = this.freshCodexThreads.get(session);
      if (launch?.threadId === threadId && launch.generation === this.sessionGeneration(session) &&
          this.ensureCodexAppServer().hasBootstrapThread?.(threadId) === true) {
        this.sendTo(client, { type: "codex_thread_start_result", id, threadId });
      } else {
        this.sendTo(client, { type: "codex_thread_start_result", id, error: "Codex の作成元接続がありません。" });
      }
      return;
    }
    if (message.type === "codex_thread_start") {
      const appServer = this.ensureCodexAppServer();
      const start = appServer.startThread;
      const { session } = message;
      const generation = session === undefined ? undefined : this.sessionGeneration(session);
      const lock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
      if (this.shuttingDown || start === undefined || lock === null) {
        lock?.release();
        this.sendTo(client, { type: "codex_thread_start_result", id: message.id, error: "Codex の会話を始められません。", rejected: true });
      } else {
        void start.call(appServer, message.options).then(
          (threadId) => {
            const now = this.nowMs();
            for (const [name, launch] of this.freshCodexThreads) {
              if (launch.expires <= now && !this.codexSessionMatchesThread(name, launch.threadId)) {
                this.freshCodexThreads.delete(name);
              }
            }
            if (session !== undefined && generation !== undefined && generation === this.sessionGeneration(session)) {
              this.freshCodexThreads.set(session, { threadId, generation, expires: now + 15 * 60_000 });
            }
            this.sendTo(client, { type: "codex_thread_start_result", id: message.id, threadId });
          },
          (error) => this.sendTo(client, { type: "codex_thread_start_result", id: message.id, error: String(error),
            ...(error instanceof CodexThreadStartUncertainError ? {} : { rejected: true }) }),
        ).finally(() => lock?.release());
      }
      return;
    }
    if (message.type === "codex_bootstrap_permissions") {
      if (!this.codexSessionMatchesThread(message.session, message.threadId)) return;
      const previous = this.codexBootstrapPermissions.get(message.session);
      if (previous?.threadId === message.threadId && previous.client != null && previous.client !== client) return;
      if (this.actors.get(message.session)?.codexLive?.confirmedPermissions != null) return;
      this.codexBootstrapPermissions.set(message.session, {
        client, threadId: message.threadId, snapshot: message.snapshot,
      });
      this.publishCodexConfirmedPermissions(message.session);
      return;
    }
    if (message.type === "conversation_subscribe") {
      const meta = this.options.metadataStore.get(message.session);
      if (message.preview !== false && meta?.claudeCopiedFromSessionId && meta.claudeSessionId) {
        this.sendTo(client, {
          type: "conversation_event", session: message.session, serverSeq: 0,
          payload: {
            type: "claude_session_copied", v: PROTOCOL_V1, session: message.session,
            previousId: meta.claudeCopiedFromSessionId, sessionId: meta.claudeSessionId,
          },
        });
      }
      // preview は後から加わった内部フラグ。省略する旧 engine は従来どおり前面購読として扱う。
      // iOS がページを諦めて購読へ進んだときも、元の読取を先に取り消す。
      if (message.preview !== false) this.cancelHistoryPageRequests(client);
      else if (this.actors.get(message.session)?.subscribers.get(client)?.preview === true) {
        this.cancelHistoryPageRequests(client, message.session);
      }
      this.subscribe(client, message.session, message.afterSeq, message.newerThanMs, message.preview ?? true);
      const codexActor = this.actors.get(message.session);
      if (codexActor !== undefined) this.sendCodexConfirmedPermissions(client, message.session, codexActor);
      if (message.taskForeground === true && message.preview !== false) {
        this.emitChatObservation(message.session, { type: "conversation_opened" });
      }
      // API 作業の会話は現在の状態（予算・利用額・止めた理由）を添える。replay buffer に無くても
      // （hub の再起動後・状態が変わっていない会話）、開いた端末が最新値を持てるように。
      const apiStatus = this.ensureApiAgent()?.status(message.session) ?? null;
      if (apiStatus !== null) {
        this.sendTo(client, { type: "conversation_event", session: message.session, serverSeq: 0, payload: apiStatus });
      }
      return;
    }
    if (message.type === "conversation_unsubscribe") {
      const actor = this.actor(message.session);
      this.unsubscribe(client, message.session, actor);
      return;
    }
    if (message.type === "claude_session_copied") {
      const { session, previousId, sessionId, createdAt } = message;
      const meta = this.options.metadataStore.get(session);
      if (!meta || (meta.agent ?? "claude") !== "claude" || meta.executionRoute === "api" ||
        meta.createdAt !== createdAt || (meta.providerSessionId ?? meta.claudeSessionId) !== previousId) return;
      this.rebindClaudeTail({
        ...meta, claudeCopiedFromSessionId: previousId, providerSessionId: sessionId, claudeSessionId: sessionId,
      });
      return;
    }
    if (message.type === "session_retire") {
      this.retireSession(message.session);
      return;
    }
    if (message.type === "session_preview_watch") {
      // 一覧 Mission Control: watch 中は処理中会話すべての pane_preview をこの client へ流す。
      const changed = message.enabled
        ? !this.previewWatchers.has(client) && (this.previewWatchers.add(client), true)
        : this.previewWatchers.delete(client);
      if (changed) {
        this.options.log?.(
          `audit preview-watch ${message.enabled ? "start" : "stop"} watchers=${this.previewWatchers.size}`,
        );
        this.syncAllPreviews();
        // 静止した画面（制限待ちフッター / 入力待ちダイアログ）は変化フレームが出ないため、watch 開始時に
        // 稼働中 pump の直近フレームを再送する（usage-limit-wait の一覧ピル）。
        if (message.enabled) {
          for (const actor of this.actors.values()) actor.previewPump?.resendLastIfInteractive?.();
          for (const { session } of this.apiAgentRuntime?.openSessions?.() ?? []) {
            if (this.actors.get(session)?.subscribers.has(client)) continue;
            const status = this.apiAgentRuntime?.status(session);
            if (status) this.sendTo(client, { type: "conversation_pane_preview", session, payload: { ...status, restoredTexts: undefined } });
          }
        }
      }
      return;
    }
    if (message.type === "conversation_history_page_request") {
      void this.answerHistoryPage(client, message);
      return;
    }
    if (message.type === "conversation_subagent_transcript_request") {
      const actor = this.actors.get(message.session);
      // agy は tail を持たない。中身は制御役が、手元の記録と終わったコマンドの出力から返す。
      const transcript = (actor?.agent === "agy"
        ? this.agyTurnController?.subagentTranscript?.(message.session, message.nodeId, message.before)
        : actor?.tail?.subagentTranscript?.(message.nodeId, message.before)) ?? {
        entries: [],
        omitted: 0,
      };
      this.sendTo(client, {
        type: "conversation_subagent_transcript_response",
        id: message.id,
        session: message.session,
        payload: {
          type: "subagent_transcript_response",
          v: PROTOCOL_V2,
          id: message.id,
          nodeId: message.nodeId,
          entries: transcript.entries,
          omitted: transcript.omitted,
        },
      });
      return;
    }
    if (message.type === "hub_state_request") {
      const actor = this.actor(message.session);
      this.reconcileTerminalQuestion(message.session, actor);
      const processing = actor.processingSince !== null;
      const processingSinceMs = processing ? actor.processingSinceMs ?? undefined : undefined;
      this.sendTo(client, { type: "hub_state_response", id: message.id, session: message.session,
        pendingQuestion: actor.pendingQuestion === null ? null : {
          id: actor.pendingQuestion.id, questions: actor.pendingQuestion.questions,
        }, processing,
        ...(processingSinceMs !== undefined ? { processingSinceMs } : {}),
        ...(actor.workdirChange !== null ? { workdirChangeHeld: true } : {}) });
      return;
    }
    if (message.type === "conversation_mcp_skills_request") {
      const actor = this.actors.get(message.session);
      const meta = this.options.metadataStore.get(message.session);
      const commands = actor?.subscribers.get(client)?.preview === true && meta != null &&
        (meta.agent ?? "claude") === "claude" && meta.executionRoute !== "api"
        ? actor.tail?.mcpSkills?.() ?? [] : [];
      this.sendTo(client, { type: "conversation_mcp_skills_response", id: message.id,
        payload: { type: "slash_list_response", v: PROTOCOL_V1, id: message.id, commands: [...commands] } });
      return;
    }
    if (message.type === "presence_request") {
      const subscriberCount = this.actors.get(message.session)?.subscribers.size ?? 0;
      this.sendTo(client, {
        type: "presence_response",
        id: message.id,
        session: message.session,
        subscriberCount,
      });
      return;
    }
    if (message.type === "client_presence") {
      // 在席の申告（push v1 §6）。deviceId は UUID の形だけ受け付ける（端末の記録と照合するため正規化する）。
      if (isValidDeviceId(message.deviceId)) {
        this.clientPresence.set(client, { deviceId: normalizeDeviceId(message.deviceId), state: message.state });
        // 背景へ移った接続への応答待ちは、もう前面の証拠にならない（不在として解く）。
        if (message.state === "background") this.settlePresencePings(client, false);
      }
      return;
    }
    if (message.type === "presence_pong") {
      const ping = this.presencePings.get(message.id);
      if (ping !== undefined && ping.client === client) {
        this.presencePings.delete(message.id);
        // pong を受けた時点の最新の申告で判断する（ping の後に背景を申告した接続の pong は在席にしない）。
        ping.settle(this.clientPresence.get(client)?.state === "foreground");
      }
      return;
    }
    if (message.type === "push_device_register") {
      // 端末登録（engine から中継）。書き手は hub だけなので、プロセス間の排他は要らない。
      const devices = this.options.pushDevices;
      if (devices === undefined || this.closed) {
        this.sendTo(client, { type: "push_device_register_result", id: message.id, status: "failed", transport: "none",
          error: "ホスト側の通知の受付が使えません" });
        return;
      }
      const result = handlePushRegister(message.payload, {
        store: devices,
        ...(this.options.pushApnsConfigStore !== undefined ? { apnsConfigStore: this.options.pushApnsConfigStore } : {}),
        nowSeconds: this.now(),
      });
      this.sendTo(client, {
        type: "push_device_register_result", id: message.id, status: result.status, transport: result.transport,
        ...(result.capabilityInvalid === true ? { capabilityInvalid: true } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
      return;
    }
    if (message.type === "push_device_unregister") {
      const devices = this.options.pushDevices;
      const status = devices === undefined || this.closed ? "failed" : handlePushUnregister(message.deviceId, devices);
      this.sendTo(client, { type: "push_device_unregister_result", id: message.id, status });
      return;
    }
    if (message.type === "push_request") {
      // hook からの送信依頼（承認）。受理だけ即答し、在席判定と送信は dispatcher に任せる（hook を待たせない）。
      if (this.pushDispatcher === null) {
        this.sendTo(client, { type: "push_request_result", id: message.id, status: "unavailable" });
        return;
      }
      if (this.closed) {
        this.sendTo(client, { type: "push_request_result", id: message.id, status: "unavailable" });
        return;
      }
      this.sendTo(client, { type: "push_request_result", id: message.id, status: "accepted" });
      this.requestPush(message.event);
      return;
    }
    if (message.type === "question_answer_submit") {
      const actor = this.actors.get(message.session);
      if (actor?.pendingQuestion?.id === message.questionId) this.reconcileTerminalQuestion(message.session, actor);
      if (actor === undefined) {
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
      } else if (actor.pendingQuestion?.id !== message.questionId) {
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "already_resolved" });
      } else if (message.answers.some((answer) => answer?.skip === true) &&
        (actor.pendingQuestion.answerRoute !== "codex_native" || !isNonBlockingQuestionId(message.questionId))) {
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
      } else if ((actor.pendingQuestion.answerRoute !== "api_agent")
        && actor.questionAnswerInjections > 0) {
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
      } else if (actor.cancellingQuestionId === message.questionId) {
        // chat の注入がこの設問を Esc で閉じている最中（chat-cancel-choice）。いま回答キーを流すと、
        // 閉じた後の入力欄へ落ちる。「回答済み」とは返さない: 閉じるのを諦めた場合、設問は未回答の
        // まま残るのに、アプリは回答を捨ててしまう（設問シートも再表示ピルも無く、答える手段が消える）。
        // 再試行できる失敗で返す（`unknown` → engine が `question_answer_failed` → アプリが 1s / 3s で
        // 自動再送）。再送が届く頃には決着している: 閉じていれば `already_resolved`、諦めていれば受理。
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
      } else if (this.shuttingDown && actor.pendingQuestion?.answerRoute === "tui") {
        // hub の終了の準備中（graceful shutdown）。回答キーの注入を新しく始めない。設問は残したまま、再試行
        // できる失敗で返す（アプリが 1s / 3s で自動再送し、設問を復元した次の hub が受ける）。Codex の設問は
        // App Server の要求が再起動を越せないので、下の分岐で今すぐ答える。
        this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
      } else {
        // 非同期の回答は注入中フラグで排他し、完了時は受け付けた設問と照合する。
        const answerRoute = actor.pendingQuestion.answerRoute;
        // 注入失敗時の復元用スナップショット（clear 前に取る）。
        const restoreSnapshot: PendingQuestion = actor.pendingQuestion;
        const isCurrent = (): boolean => this.actors.get(message.session) === actor &&
          actor.pendingQuestion === restoreSnapshot;
        const resolvePending = (): void => {
          if (!isCurrent()) return;
          this.setPendingQuestion(message.session, actor, null, { reason: "answered" });
          this.broadcast({ type: "question_event", session: message.session, event: "dismiss", id: message.questionId });
        };
        const dialogVisible = this.options.questionDialogVisible;
        const verifyTui = answerRoute === "tui" && dialogVisible !== undefined;
        if (!verifyTui && answerRoute === "tui") resolvePending();
        if (answerRoute === "api_agent") {
          let accepted = false;
          try {
            accepted = this.apiAgentRuntime?.answerQuestion(message.questionId, message.answers) === true;
          } catch (error) {
            this.options.log?.(`api-agent 設問回答失敗: ${String(error)}`);
          }
          if (accepted) {
            if (isCurrent()) resolvePending();
            else if (this.actors.get(message.session) === actor &&
                actor.pendingQuestion !== null && actor.pendingQuestion.id !== message.questionId) {
              // worker が次の設問を同期提示した場合は、回答した ID だけを閉じる。
              this.broadcast({ type: "question_event", session: message.session, event: "dismiss", id: message.questionId });
            }
          }
          this.sendTo(client, { type: "question_answer_result", id: message.id,
            status: accepted ? "accepted" : "unknown" });
          void this.drainChatQueue(message.session, actor);
        } else if (answerRoute === "codex_native" && message.questionId.startsWith("codex-question:")
          && this.codexTurnController?.answerQuestionWithReceipt !== undefined) {
          // ここでは同じ native 要求への回答を預ける。最終配送側がアーカイブ排他を待って所属を再照合する。
          actor.questionAnswerInjections += 1;
          void this.codexTurnController.answerQuestionWithReceipt(message.questionId, message.answers)
            .then((sent) => {
              if (sent) resolvePending();
              this.sendTo(client, { type: "question_answer_result", id: message.id, status: sent ? "accepted" : "unknown" });
            })
            .catch((error) => {
              this.options.log?.(`Codex native 設問回答失敗: ${String(error)}`);
              this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
            })
            .finally(() => {
              actor.questionAnswerInjections -= 1;
              void this.drainChatQueue(message.session, actor);
            });
        } else if (answerRoute === "codex_native") {
          const lock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
          let accepted = false;
          try {
            const meta = this.options.metadataStore.get(message.session);
            const threadId = meta?.agent === "codex" ? meta.providerSessionId ?? meta.claudeSessionId : undefined;
            const safe = this.options.codexArchiveStore === undefined || (lock !== null && threadId !== undefined &&
              this.codexArchiveWriteError(threadId, message.session) === undefined);
            accepted = safe && this.codexTurnController?.answerQuestion?.(message.questionId, message.answers) === true;
            if (accepted) resolvePending();
            this.sendTo(client, { type: "question_answer_result", id: message.id, status: accepted ? "accepted" : "unknown" });
          } catch (error) {
            this.options.log?.(`Codex native 設問回答失敗: ${String(error)}`);
            this.sendTo(client, { type: "question_answer_result", id: message.id, status: "unknown" });
          } finally {
            // native の Promise 連鎖が App Server の応答を送るまで共有ロックを保持する。
            if (accepted && lock != null) setImmediate(() => lock.release());
            else lock?.release();
          }
          void this.drainChatQueue(message.session, actor);
        } else if (answerRoute === "agy") {
          this.touchAgyActivity(message.session);
          actor.questionAnswerInjections += 1;
          void (async () => {
            try {
              this.warnAgyTerminalPresence(message.session, actor);
              const accepted = await this.agyTurnController?.answerQuestion(message.session, message.questionId, message.answers);
              if (accepted === true) resolvePending();
              this.sendTo(client, { type: "question_answer_result", id: message.id,
                status: accepted === true ? "accepted" : isCurrent() ? "unknown" : "already_resolved" });
            } catch (error) {
              this.options.log?.(`Agy 設問回答失敗: ${String(error)}`);
              this.sendTo(client, { type: "question_answer_result", id: message.id,
                status: isCurrent() ? "unknown" : "already_resolved" });
            } finally {
              actor.questionAnswerInjections -= 1;
              this.scheduleAgyIdleClose(message.session);
              void this.drainChatQueue(message.session, actor);
            }
          })();
        } else {
          this.injectionsInFlight += 1;
          // 回答キーの注入が終わるまで chat を注入しない（`chatDrainHeldByQuestion`）。
          actor.questionAnswerInjections += 1;
          // 同期 throw でも `.finally` を必ず通す（通らないと回答注入中の件数が戻らず、chat が
          // 永久に保留される）。
          // 回答キーは TUI に設問ダイアログが出ているときだけ打つ（question-stale）。出ていなければ
          // 数字キーは入力欄へ落ち、Enter の無い単一選択では「1」が入ったまま会話が止まる
          // （実機 2026-10-05: 設問カードに答えたら CLI の入力欄に 1 が残り、アプリは処理中のまま）。
          // 判定できない（pane を読めない）ときは従来どおり打つ。確認しない構成では従来どおり即受理。
          const accept = (): void => {
            this.sendTo(client, { type: "question_answer_result", id: message.id, status: "accepted" });
          };
          if (dialogVisible === undefined) accept();
          const terminals = this.terminals.pause(message.session);
          let injection: Promise<void>;
          try {
            injection = (async () => {
              if (terminals.ready !== null) await terminals.ready;
              if (dialogVisible !== undefined) {
                const presence = await dialogVisible(message.session);
                if (isCurrent()) this.reconcileTerminalQuestion(message.session, actor);
                if (!isCurrent()) throw new StaleQuestionError();
                if (presence === "waiting-for-draft") throw new QuestionWaitingForDraftError();
                if (presence === false) throw new StaleQuestionError();
                if (presence === "hidden") {
                  await this.answerHiddenQuestionAsText(message.session, restoreSnapshot, message.answers);
                } else {
                  await this.options.questionInjector?.(message.answers, message.session,
                    { questions: restoreSnapshot.questions, isCurrent });
                }
                resolvePending();
                accept();
              } else {
                await this.options.questionInjector?.(message.answers, message.session);
              }
            })();
          } catch (error) {
            injection = Promise.reject(error);
          }
          void injection
            .catch((error) => {
              if (error instanceof QuestionWaitingForDraftError ||
                (error instanceof ChatInjectionRejectedError && error.message === DIALOG_WAITING_FOR_DRAFT)) {
                this.sendTo(client, { type: "question_answer_result", id: message.id, status: "dialog_waiting_for_draft" });
                return;
              }
              if (error instanceof StaleQuestionError) {
                const wasCurrent = isCurrent();
                resolvePending();
                // 設問はもう TUI に無い（回答済み・取り消し済み・表示されなかった）。復元も再提示もしない。
                this.sendTo(client, { type: "question_answer_result", id: message.id, status: "stale" });
                this.options.log?.(
                  `audit question-stale session=${auditValue(message.session)} question=${auditValue(message.questionId)}`,
                );
                if (wasCurrent) this.recheckStaleQuestion(message.session, actor, restoreSnapshot);
                return;
              }
              this.options.log?.(`設問回答注入失敗: ${String(error)}`);
              // 1 キーも打たずに諦めた理由（画面が戻らない等）は利用者向けの文言を持つ。会話内に出す。
              if (error instanceof ChatInjectionRejectedError) {
                this.publishCodexMarker(
                  message.session,
                  `question-answer-rejected-${restoreSnapshot.id}`,
                  `⚠️ 設問の回答を送れませんでした: ${error.message}`,
                );
              }
              // 自己修復（question-answer-retry）: pendingQuestion を失ったまま TUI ダイアログが
              // 残ると、アプリから再回答する手段が無く会話が詰む。失敗の度に必ず復元し、
              // 「host が設問で止まっている」の権威を保つ（会話を開き直せば emitPendingQuestion が
              // question_prompt を再送し、設問シートが再提示される）。新しい設問が既に来ていれば触らない。
              // prompt の再配信（能動的な再提示）は設問ごとに1回まで: 構造的に注入が通らない
              // ダイアログで「再提示→失敗」を無限に繰り返さない。2回目以降は会話内に
              // system メッセージで状況を伝え、TUI/Mac 側での解消へ倒す。
              if (verifyTui) {
                this.sendTo(client, { type: "question_answer_result", id: message.id,
                  status: isCurrent() ? "unknown" : "already_resolved" });
              }
              if ((verifyTui && isCurrent()) ||
                (!verifyTui && this.actors.get(message.session) === actor && actor.pendingQuestion === null)) {
                const firstFailure = restoreSnapshot.restoredAfterInjectionFailure !== true;
                this.setPendingQuestion(message.session, actor,
                  { ...restoreSnapshot, restoredAfterInjectionFailure: true });
                if (firstFailure) {
                  this.broadcast({
                    type: "question_event", session: message.session, event: "prompt",
                    id: restoreSnapshot.id, questions: restoreSnapshot.questions,
                  });
                } else {
                  // publishCodexMarker は名前こそ codex 由来だが、実体は汎用の
                  // chat_output(system) マーカー発行なのでそのまま使う。
                  this.publishCodexMarker(
                    message.session,
                    `question-inject-error-${restoreSnapshot.id}`,
                    "⚠️ 設問回答の反映に失敗しました。会話を開き直して再回答するか、ホスト側の画面で回答してください。",
                  );
                }
              }
            })
            .finally(() => {
              terminals.resume();
              this.injectionsInFlight -= 1;
              actor.questionAnswerInjections -= 1;
              void this.drainChatQueue(message.session, actor);
            });
        }
      }
      return;
    }
    if (message.type === "codex_turn_submit") {
      const actor = this.actor(message.session);
      if (hasDeliveredReceipt(actor.deletedCodexMessageIds, message.clientUserMessageId)) {
        this.sendTo(client, {
          type: "codex_turn_result", id: message.id, status: "failed",
          error: "pending_message_deleted",
        });
        return;
      }
      if (hasDeliveredReceipt(actor.deliveredCodexMessageIds, message.clientUserMessageId)) {
        this.sendTo(client, { type: "codex_turn_result", id: message.id, status: "duplicate" });
        return;
      }
      if (!this.matchesDeliveryTarget(message) ||
          (message.expectedConversationId !== undefined && message.threadId !== message.expectedConversationId)) {
        this.sendTo(client, { type: "codex_turn_result", id: message.id, status: "failed", error: "task_delivery_target_changed" });
        return;
      }
      const archiveLock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
      try {
        const archiveError = this.codexArchiveWriteError(message.threadId, message.session, message.clientUserMessageId);
        if (archiveLock === null || archiveError !== undefined) {
          this.sendTo(client, { type: "codex_turn_result", id: message.id, status: "failed",
            error: archiveError ?? "codex_archive_busy" });
          return;
        }
        const uncertain = actor.uncertainCodexMessages.get(message.clientUserMessageId);
        if (uncertain !== undefined) {
          if (message.explicitRetry !== true) {
            this.sendTo(client, {
              type: "codex_turn_result", id: message.id, status: "failed",
              error: "Previous Codex turn/start outcome is uncertain; explicit retry is required",
            });
            return;
          }
          if (actor.codexOrder[0] !== message.clientUserMessageId) {
            this.sendTo(client, {
              type: "codex_turn_result", id: message.id, status: "failed",
              error: "An earlier uncertain turn must be resolved first",
            });
            return;
          }
          if (!sameCodexRetry(uncertain, message)) {
            this.sendTo(client, {
              type: "codex_turn_result", id: message.id, status: "failed",
              error: "Explicit retry payload does not match the original turn",
            });
            return;
          }
          if (!this.matchesDeliveryTarget(uncertain)) {
            this.sendTo(client, { type: "codex_turn_result", id: message.id, status: "failed", error: "task_delivery_target_changed" });
            return;
          }
          actor.uncertainCodexMessages.delete(message.clientUserMessageId);
          const retryEntry: PendingCodexTurn = {
            message: { ...message, expectedConversationId: uncertain.expectedConversationId ?? message.expectedConversationId,
              expectedCwd: uncertain.expectedCwd ?? message.expectedCwd },
            waiters: [{ client, id: message.id }],
          };
          actor.pendingCodexTurns.set(message.clientUserMessageId, retryEntry);
          actor.codexQueue.unshift(retryEntry);
          if (!this.persistChatReceipts()) {
            actor.codexQueue.shift();
            actor.pendingCodexTurns.delete(message.clientUserMessageId);
            actor.uncertainCodexMessages.set(message.clientUserMessageId, uncertain);
            this.sendTo(client, {
              type: "codex_turn_result", id: message.id, status: "failed",
              error: "Session Hub explicit Codex retry receipt write failed",
            });
            return;
          }
          this.drainAndReportHeld(actor, retryEntry, client);
          return;
        }
        const pending = actor.pendingCodexTurns.get(message.clientUserMessageId);
        if (pending !== undefined) {
          if (message.validateTaskEffort === true && pending.message.effort !== null) pending.message.validateTaskEffort = true;
          pending.waiters.push({ client, id: message.id });
          this.drainAndReportHeld(actor, pending, client);
          return;
        }
        // 以前の不確実な配送は上で照合済み。既知の非配達後の再送は新規と同じ理由で確定できる。
        const entry: PendingCodexTurn = { message: message.explicitRetry === true ? { ...message, explicitRetry: undefined } : message,
          waiters: [{ client, id: message.id }] };
        this.rememberReviewGeneration(message.session, actor, message.clientUserMessageId, message.reviewFeedback);
        actor.pendingCodexTurns.set(message.clientUserMessageId, entry);
        actor.codexQueue.push(entry);
        actor.codexOrder.push(message.clientUserMessageId);
        if (!this.persistChatReceipts()) {
          actor.pendingCodexTurns.delete(message.clientUserMessageId);
          actor.codexQueue.pop();
          actor.codexOrder.pop();
          this.sendTo(client, {
            type: "codex_turn_result", id: message.id, status: "failed",
            error: "Session Hub Codex starting receipt write failed",
          });
          return;
        }
        const launch = this.freshCodexThreads.get(message.session);
        if (launch?.threadId === message.threadId) launch.deliveryId = message.clientUserMessageId;
        this.drainAndReportHeld(actor, entry, client);
        return;
      } finally {
        archiveLock?.release();
      }
    }
    if (message.type === "codex_cwd_submit") {
      this.handleCodexCwdSubmit(client, message);
      return;
    }
    if (message.type === "codex_goal_submit") {
      if (message.action !== "get" && this.merges.has(message.session)) {
        this.sendTo(client, { type: "codex_goal_result", id: message.id, status: "failed", error: "merge_session_busy" });
        return;
      }
      // 終了の準備中は始めない（App Server の接続を新しく開いても、閉じる hub が RPC の途中で畳む）。
      if (this.shuttingDown) {
        this.sendTo(client, { type: "codex_goal_result", id: message.id, status: "failed", error: GOAL_BLOCKED_BY_SHUTDOWN });
        return;
      }
      // 目標操作（codex-goal）。turn と同じ hub 所有の thread 接続で実行し、結果と通知を会話 stream へ返す。
      const controller = this.ensureCodexTurnController();
      const goal = controller.goal;
      if (goal === undefined) {
        this.sendTo(client, {
          type: "codex_goal_result", id: message.id, status: "failed",
          error: "この host の Codex 連携は目標（goal）に対応していません。",
        });
        return;
      }
      const archiveLock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
      const archiveError = archiveLock === null ? "codex_archive_busy" : this.codexArchiveWriteError(message.threadId);
      if (archiveError !== undefined) {
        archiveLock?.release();
        this.sendTo(client, { type: "codex_goal_result", id: message.id, status: "failed", error: archiveError });
        return;
      }
      void this.trackOp(goal.call(controller, {
        session: message.session, threadId: message.threadId, cwd: message.cwd, action: message.action,
        ...(message.objective !== undefined ? { objective: message.objective } : {}),
        ...(message.status !== undefined ? { status: message.status } : {}),
        ...(message.tokenBudget !== undefined ? { tokenBudget: message.tokenBudget } : {}),
      })).finally(() => archiveLock?.release()).then(
        (result) => {
          this.sendTo(client, {
            type: "codex_goal_result", id: message.id, status: "ok",
            ...(result.goal !== null ? { goal: result.goal } : {}),
            ...(result.cleared !== undefined ? { cleared: result.cleared } : {}),
          });
          // 解除 / 完了後に購読者も turn も無ければ、目標のために保持していた thread 接続を畳む。
          this.maybeCloseIdleCodexSession(message.session);
        },
        (error) => {
          this.options.log?.(`codex goal ${message.action} 失敗 session=${message.session}: ${String(error)}`);
          this.sendTo(client, {
            type: "codex_goal_result", id: message.id, status: "failed", error: String(error),
          });
          // 失敗でも、この操作のために開いただけの thread 接続は残さない。
          this.maybeCloseIdleCodexSession(message.session);
        },
      );
      return;
    }
    if (message.type === "api_agent_open" || message.type === "api_agent_configure" || message.type === "api_agent_interrupt" ||
      message.type === "api_agent_close") {
      this.handleApiAgentMessage(client, message);
      return;
    }
    if (message.type === "api_agent_relocate") {
      this.handleApiAgentRelocate(client, message);
      return;
    }
    if (message.type === "codex_turn_interrupt") {
      void this.interruptCodexConversation(message.session).catch((error) => {
        this.publishCodexMarker(
          message.session,
          `codex-interrupt-error-${message.id}`,
          `⚠️ Codex turn 中断失敗: ${String(error)}`,
        );
        this.options.log?.(`codex turn 中断失敗 session=${message.session}: ${String(error)}`);
      });
      return;
    }
    if (message.type === "agy_session_open") {
      if (this.shuttingDown) {
        this.sendTo(client, {
          type: "agy_session_open_result",
          id: message.id,
          error: "Session Hub is shutting down",
        });
        return;
      }
      const actor = this.actor(message.session);
      actor.agent = "agy";
      const controller = this.ensureAgyTurnController();
      if (
        actor.agyLive !== null &&
        actor.agyLive.openPromise === null &&
        actor.agyLive.providerSessionId !== null &&
        (message.providerSessionId === undefined || message.providerSessionId === actor.agyLive.providerSessionId) &&
        this.openAgySessions.has(message.session) &&
        // agy プロセスが落ちただけなら開き直さない（次の送信で controller が mapper を引き継いで再接続する）。
        (controller.hasSession(message.session) || controller.canReconnect?.(message.session) === true)
      ) {
        const providerSessionId = actor.agyLive.providerSessionId;
        const fastState = actor.agyLive;
        this.markAgyActivity(fastState);
        this.clearAgyUnsubscribedTimer(fastState);
        const finishFastOpen = (): void => {
          if (this.actors.get(message.session) === actor && actor.agyLive === fastState) {
            this.warnAgyTerminalPresence(message.session, actor);
            this.markAgyActivity(fastState);
            if (actor.subscribers.size === 0) {
              this.scheduleAgyIdleClose(message.session);
            }
          }
          this.sendTo(client, {
            type: "agy_session_open_result",
            id: message.id,
            providerSessionId,
          });
        };
        // 切り替えるものが無ければ、今までどおりその場で開いた応答を返す。
        if (this.agyLaunchSettingsDiffer(controller, message, fastState)) {
          void this.applyAgyLaunchSettings(controller, message, () => actor.agyLive).finally(finishFastOpen);
        } else {
          finishFastOpen();
        }
        return;
      }
      this.clearAgyUnsubscribedTimer(actor.agyLive);
      const state: AgyLiveState = {
        phase: "opening",
        providerSessionId: message.providerSessionId ?? null,
        history: [],
        buffered: [],
        lastModel: null,
        lastEffort: null,
        commands: [],
        title: this.options.metadataStore.get(message.session)?.title ?? null,
        updatedAt: this.now(),
        lastActivityMs: 0,
        lastActivitySeq: 0,
        freshlyOpened: true,
        openPromise: null,
        unsubscribedCloseTimer: null,
        imageQueue: Promise.resolve(),
        attachedImagePaths: new Set(),
      };
      this.markAgyActivity(state);
      actor.agyLive = state;
      const openPromise = controller
        .openSession({
          session: message.session,
          cwd: this.agyOpenCwd(message.session, message.cwd),
          ...(message.providerSessionId !== undefined ? { providerSessionId: message.providerSessionId } : {}),
        })
        .then(
          async (opened) => {
            try {
              if (this.actors.get(message.session) !== actor || actor.agyLive !== state) {
                if (this.actors.get(message.session) !== actor) {
                  this.openAgySessions.delete(message.session);
                  controller.closeSession(message.session);
                }
                this.sendTo(client, {
                  type: "agy_session_open_result",
                  id: message.id,
                  error: "Session was retired",
                });
                return;
              }
              this.openAgySessions.add(message.session);
              state.providerSessionId = opened.providerSessionId;
              state.updatedAt = this.now();
              this.markAgyActivity(state);
              if (opened.title !== undefined) {
                const normalized = normalizeAgyTitle(opened.title);
                if (normalized.length > 0) state.title = normalized;
              }
              this.recordAgyMetaUpdate(message.session, {
                ...(state.title !== null ? { title: state.title } : {}),
                updatedAt: state.updatedAt,
              });
              this.setAgyLoadedHistory(state, opened.history);
              if (this.options.imageService !== undefined && this.hasAgyImageCandidates(state.history)) {
                await this.enrichAgyLoadedHistory(message.session, actor, state);
                if (this.actors.get(message.session) !== actor || actor.agyLive !== state) {
                  this.sendTo(client, {
                    type: "agy_session_open_result",
                    id: message.id,
                    error: "Session was retired",
                  });
                  return;
                }
              }
              const model =
                opened.config?.model?.currentValue ??
                opened.config?.currentModelId ??
                controller.currentModelId?.(message.session) ??
                null;
              if (typeof model === "string" && model.length > 0) state.lastModel = model;
              const effort =
                opened.config?.thoughtLevel?.currentValue ??
                controller.currentEffort?.(message.session) ??
                null;
              if (typeof effort === "string" && effort.length > 0) state.lastEffort = effort;
              await this.applyAgyLaunchSettings(
                controller,
                message,
                () => (this.actors.get(message.session) === actor && actor.agyLive === state ? state : null),
              );
              if (this.actors.get(message.session) !== actor || actor.agyLive !== state) {
                this.sendTo(client, {
                  type: "agy_session_open_result",
                  id: message.id,
                  error: "Session was retired",
                });
                return;
              }
              if (state.openPromise === openPromise) state.openPromise = null;
              state.phase = "live";
              this.markAgyActivity(state);
              this.restoreAgyPendingQuestions(message.session, actor, opened.pendingQuestions);
              if (!state.freshlyOpened && actor.subscribers.size > 0) {
                this.finishAgyBackfill(message.session, actor, state);
              } else {
                // まだ誰も読んでいない。開いている間に溜めたものを、ここで履歴へ入れる。溜めたままにすると、
                // この後に届いた新しい状態の後から配られて、古い状態で上書きする（子のエージェントが実行中へ戻る）。
                this.flushAgyBufferedIntoHistory(message.session, actor, state);
                this.warnAgyTerminalPresence(message.session, actor);
                if (actor.subscribers.size === 0) this.scheduleAgyIdleClose(message.session);
              }
              this.sendTo(client, {
                type: "agy_session_open_result",
                id: message.id,
                providerSessionId: opened.providerSessionId,
              });
            } finally {
              if (state.openPromise === openPromise) state.openPromise = null;
            }
          },
          (error) => {
            if (state.openPromise === openPromise) state.openPromise = null;
            if (actor.agyLive === state) {
              this.clearAgyUnsubscribedTimer(state);
              actor.agyLive = null;
            }
            const errText = error instanceof Error ? error.message : String(error);
            this.options.log?.(`agy_session_open 失敗 session=${message.session}: ${errText}`);
            this.sendTo(client, {
              type: "agy_session_open_result",
              id: message.id,
              error: errText,
            });
          },
        );
      state.openPromise = openPromise;
      return;
    }
    if (message.type === "agy_turn_submit") {
      if (this.shuttingDown) {
        this.sendTo(client, {
          type: "agy_turn_result",
          id: message.id,
          status: "failed",
          error: "Session Hub is shutting down",
        });
        return;
      }
      const actor = this.actor(message.session);
      actor.agent = "agy";
      const clientMsgId = message.clientUserMessageId;
      if (!this.matchesDeliveryTarget(message)) {
        this.sendTo(client, { type: "agy_turn_result", id: message.id, status: "failed", error: "merge_session_changed" });
        return;
      }
      let waiters: Array<{ client: object; id: string }>;
      if (clientMsgId !== undefined && clientMsgId.length > 0) {
        if (actor.deliveredAgyMessageIds.has(clientMsgId)) {
          this.sendTo(client, { type: "agy_turn_result", id: message.id, status: "duplicate" });
          return;
        }
        const inFlightWaiters = actor.pendingAgyTurns.get(clientMsgId);
        if (inFlightWaiters !== undefined) {
          inFlightWaiters.push({ client, id: message.id });
          return;
        }
        waiters = [{ client, id: message.id }];
        actor.pendingAgyTurns.set(clientMsgId, waiters);
      } else {
        waiters = [{ client, id: message.id }];
      }
      const controller = this.ensureAgyTurnController();
      void (async () => {
        while (actor.agyLive?.openPromise !== null && actor.agyLive?.openPromise !== undefined) {
          await actor.agyLive.openPromise;
        }
        if (this.actors.get(message.session) !== actor) {
          throw new Error("Session was retired before turn start completed");
        }
        this.closeAgySessionInMissingWorktree(message.session);
        const isOpenOrReconnectable =
          this.openAgySessions.has(message.session) &&
          (controller.hasSession(message.session) || controller.canReconnect?.(message.session) === true);
        if (!isOpenOrReconnectable) {
          const meta = this.options.metadataStore?.get(message.session) ?? null;
          if (meta !== null) {
            let state = actor.agyLive;
            if (state === null) {
              state = {
                phase: "opening",
                providerSessionId: meta.providerSessionId ?? null,
                history: [],
                buffered: [],
                lastModel: null,
                lastEffort: null,
                commands: [],
                title: meta.title ?? null,
                updatedAt: this.now(),
                lastActivityMs: 0,
                lastActivitySeq: 0,
                freshlyOpened: false,
                openPromise: null,
                unsubscribedCloseTimer: null,
                imageQueue: Promise.resolve(),
                attachedImagePaths: new Set(),
              };
              this.markAgyActivity(state);
              actor.agyLive = state;
            } else {
              state.phase = "opening";
              state.freshlyOpened = false;
              this.markAgyActivity(state);
              this.clearAgyUnsubscribedTimer(state);
            }
            const targetState = state;
            const openPromise = controller
              .openSession({
                session: message.session,
                cwd: this.agyOpenCwd(message.session, meta.cwd),
                ...(meta.providerSessionId !== undefined ? { providerSessionId: meta.providerSessionId } : {}),
              })
              .then(
                async (opened) => {
                  try {
                    if (this.actors.get(message.session) !== actor || actor.agyLive !== targetState) {
                      if (this.actors.get(message.session) !== actor) {
                        this.openAgySessions.delete(message.session);
                        controller.closeSession(message.session);
                      }
                      throw new Error("Session was retired before turn start completed");
                    }
                    this.openAgySessions.add(message.session);
                    targetState.providerSessionId = opened.providerSessionId;
                    targetState.updatedAt = this.now();
                    this.markAgyActivity(targetState);
                    if (opened.title !== undefined) {
                      const normalized = normalizeAgyTitle(opened.title);
                      if (normalized.length > 0) targetState.title = normalized;
                    }
                    this.recordAgyMetaUpdate(message.session, {
                      ...(targetState.title !== null ? { title: targetState.title } : {}),
                      updatedAt: targetState.updatedAt,
                    });
                    this.setAgyLoadedHistory(targetState, opened.history);
                    if (this.options.imageService !== undefined && this.hasAgyImageCandidates(targetState.history)) {
                      await this.enrichAgyLoadedHistory(message.session, actor, targetState);
                      if (this.actors.get(message.session) !== actor || actor.agyLive !== targetState) {
                        throw new Error("Session was retired before turn start completed");
                      }
                    }
                    const model =
                      opened.config?.model?.currentValue ??
                      opened.config?.currentModelId ??
                      controller.currentModelId?.(message.session) ??
                      null;
                    if (typeof model === "string" && model.length > 0) targetState.lastModel = model;
                    const effort =
                      opened.config?.thoughtLevel?.currentValue ??
                      controller.currentEffort?.(message.session) ??
                      null;
                    if (typeof effort === "string" && effort.length > 0) targetState.lastEffort = effort;
                    if (targetState.openPromise === openPromise) {
                      targetState.openPromise = null;
                    }
                    this.restoreAgyPendingQuestions(message.session, actor, opened.pendingQuestions);
                    if (actor.subscribers.size > 0) {
                      this.finishAgyBackfill(message.session, actor, targetState);
                    } else {
                      targetState.phase = "live";
                      this.flushAgyBufferedIntoHistory(message.session, actor, targetState);
                    }
                    return opened;
                  } finally {
                    if (targetState.openPromise === openPromise) {
                      targetState.openPromise = null;
                    }
                  }
                },
                (err) => {
                  if (targetState.openPromise === openPromise) {
                    targetState.openPromise = null;
                  }
                  if (actor.agyLive === targetState) {
                    this.clearAgyUnsubscribedTimer(targetState);
                    actor.agyLive = null;
                  }
                  throw err;
                },
              );
            targetState.openPromise = openPromise;
            await openPromise;
          }
        }
        if (actor.agyLive !== null) {
          actor.agyLive.freshlyOpened = false;
          this.markAgyActivity(actor.agyLive);
          this.clearAgyUnsubscribedTimer(actor.agyLive);
        }
        this.warnAgyTerminalPresence(message.session, actor);
        // agy には会話ログの turn_start も turn id も無い。取り込みの依頼は、ターンを始める時点を開始として記録する
        // （終わりはターンの完了 → turn_ended で確かめる）。
        const merge = this.merges.get(message.session);
        if (merge !== undefined && clientMsgId !== undefined && merge.messageId === clientMsgId && merge.startedAt === undefined) {
          merge.injected = true;
          merge.startedAt = this.nowMs();
        }
        return await controller.startTurn({
          session: message.session,
          text: message.text,
          ...(clientMsgId !== undefined ? { clientUserMessageId: clientMsgId } : {}),
          ...(message.images !== undefined ? { images: message.images } : {}),
        });
      })().then(
        () => {
          if (clientMsgId !== undefined && clientMsgId.length > 0) {
            actor.pendingAgyTurns.delete(clientMsgId);
            if (this.actors.get(message.session) === actor) {
              actor.deliveredAgyMessageIds.add(clientMsgId);
            }
          }
          if (this.actors.get(message.session) !== actor) return;
          for (const waiter of waiters) {
            this.sendTo(waiter.client, { type: "agy_turn_result", id: waiter.id, status: "started" });
          }
          if (actor.agyLive !== null) {
            this.markAgyActivity(actor.agyLive);
          }
          if (actor.subscribers.size === 0 && !this.activeAgyTurns.has(message.session) && actor.agyLive !== null) {
            this.scheduleAgyIdleClose(message.session);
          }
        },
        (error) => {
          if (clientMsgId !== undefined && clientMsgId.length > 0) {
            actor.pendingAgyTurns.delete(clientMsgId);
            const merge = this.merges.get(message.session);
            if (merge !== undefined && merge.messageId === clientMsgId && merge.verifying !== true) {
              this.releaseMerge(message.session, merge, undefined, true, "merge_delivery_failed");
            }
          }
          if (this.actors.get(message.session) !== actor) return;
          const errText = error instanceof Error ? error.message : String(error);
          this.options.log?.(`agy turn 開始失敗 session=${message.session}: ${errText}`);
          for (const waiter of waiters) {
            this.sendTo(waiter.client, {
              type: "agy_turn_result",
              id: waiter.id,
              status: "failed",
              error: errText,
            });
          }
          if (actor.subscribers.size === 0 && !this.activeAgyTurns.has(message.session)) {
            this.scheduleAgyIdleClose(message.session);
          }
        },
      );
      return;
    }
    if (message.type === "agy_turn_interrupt") {
      this.touchAgyActivity(message.session);
      try {
        void Promise.resolve(this.agyTurnController?.interruptTurn(message.session)).catch((error) => {
          this.publishCodexMarker(
            message.session,
            `agy-interrupt-error-${message.id ?? Date.now()}`,
            `⚠️ Agy turn 中断失敗: ${String(error)}`,
          );
          this.options.log?.(`agy turn 中断失敗 session=${message.session}: ${String(error)}`);
        });
      } catch (error) {
        this.options.log?.(`agy turn 中断失敗 session=${message.session}: ${String(error)}`);
      }
      return;
    }
    if (message.type === "agy_model_list") {
      try {
        const controller = this.ensureAgyTurnController();
        const rawModels = controller.listModels(message.session);
        const models = rawModels.map((m) => ({
          modelId: m.modelId,
          name: m.name,
          ...(m.supportedEfforts !== undefined && m.supportedEfforts.length > 0
            ? { supportedEfforts: m.supportedEfforts }
            : {}),
        }));
        const currentModelId =
          controller.currentModelId?.(message.session) ??
          this.actors.get(message.session)?.agyLive?.lastModel ??
          undefined;
        const hasModelEffortCatalog = models.some((m) => (m.supportedEfforts?.length ?? 0) > 0);
        const efforts = controller.listEfforts?.(message.session) ?? [];
        const includeEfforts = efforts.length > 0 || hasModelEffortCatalog;
        const currentEffort =
          controller.currentEffort !== undefined
            ? controller.currentEffort(message.session)
            : (this.actors.get(message.session)?.agyLive?.lastEffort ?? undefined);
        const rawModes = controller.listModes?.(message.session) ?? [];
        const modes = rawModes.map((m) => ({ modeId: m.modeId, name: m.name }));
        const currentModeId = controller.currentModeId?.(message.session);
        const controllerCommands = controller.listCommands?.(message.session);
        const commands =
          controllerCommands !== undefined && controllerCommands.length > 0
            ? normalizeAgySlashCommands(controllerCommands)
            : (this.actors.get(message.session)?.agyLive?.commands ?? []);
        this.sendTo(client, {
          type: "agy_model_list_result",
          id: message.id,
          models,
          ...(currentModelId !== undefined ? { currentModelId } : {}),
          ...(includeEfforts ? { efforts } : {}),
          ...(currentEffort !== undefined ? { currentEffort } : {}),
          ...(modes.length > 0 ? { modes } : {}),
          ...(currentModeId !== undefined ? { currentModeId } : {}),
          ...(commands.length > 0 ? { commands } : {}),
        });
      } catch (error) {
        this.sendTo(client, {
          type: "agy_model_list_result",
          id: message.id,
          models: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (message.type === "agy_model_set") {
      const controller = this.ensureAgyTurnController();
      void controller.setModel(message.session, message.modelId).then(
        () => {
          const actor = this.actors.get(message.session);
          if (actor?.agyLive) {
            actor.agyLive.lastModel = message.modelId;
            actor.agyLive.lastEffort = controller.currentEffort?.(message.session) ?? null;
            this.touchAgyActivity(message.session);
          }
          this.sendTo(client, { type: "agy_model_set_result", id: message.id, ok: true });
        },
        (error) => {
          const errText = error instanceof Error ? error.message : String(error);
          this.options.log?.(`agy model_set 失敗 session=${message.session}: ${errText}`);
          this.sendTo(client, { type: "agy_model_set_result", id: message.id, ok: false, error: errText });
        },
      );
      return;
    }
    if (message.type === "agy_mode_set") {
      const controller = this.ensureAgyTurnController();
      if (controller.setMode === undefined) {
        this.sendTo(client, {
          type: "agy_mode_set_result",
          id: message.id,
          ok: false,
          error: "agy mode switching is not supported",
        });
        return;
      }
      void controller.setMode(message.session, message.modeId).then(
        () => {
          this.touchAgyActivity(message.session);
          this.sendTo(client, { type: "agy_mode_set_result", id: message.id, ok: true });
        },
        (error) => {
          const errText = error instanceof Error ? error.message : String(error);
          this.options.log?.(`agy mode_set 失敗 session=${message.session}: ${errText}`);
          this.sendTo(client, { type: "agy_mode_set_result", id: message.id, ok: false, error: errText });
        },
      );
      return;
    }
    if (message.type === "agy_effort_set") {
      const controller = this.ensureAgyTurnController();
      if (controller.setThoughtLevel === undefined) {
        this.sendTo(client, {
          type: "agy_effort_set_result",
          id: message.id,
          ok: false,
          error: "agy effort switching is not supported",
        });
        return;
      }
      void controller.setThoughtLevel(message.session, message.effort).then(
        () => {
          const resolvedEffort = controller.currentEffort?.(message.session) ?? message.effort;
          const actor = this.actors.get(message.session);
          if (actor?.agyLive) {
            actor.agyLive.lastEffort = resolvedEffort;
            this.touchAgyActivity(message.session);
          }
          this.publishCodexMarker(message.session, EFFORT_STREAM_ID, resolvedEffort);
          this.sendTo(client, { type: "agy_effort_set_result", id: message.id, ok: true });
        },
        (error) => {
          const errText = error instanceof Error ? error.message : String(error);
          this.options.log?.(`agy effort_set 失敗 session=${message.session}: ${errText}`);
          this.sendTo(client, { type: "agy_effort_set_result", id: message.id, ok: false, error: errText });
        },
      );
      return;
    }
    if (message.type === "agy_open_sessions") {
      this.sendTo(client, {
        type: "agy_open_sessions_result",
        id: message.id,
        sessions: this.openAgySessionSnapshots(),
      });
      return;
    }
    if (message.type === "agy_session_list") {
      void this.listAgySessionsWithLiveOverrides().then(
        (sessions) => {
          this.sendTo(client, { type: "agy_session_list_result", id: message.id, sessions });
        },
        () => {
          this.sendTo(client, { type: "agy_session_list_result", id: message.id, sessions: [] });
        },
      );
      return;
    }
    if (message.type === "chat_send") {
      if (this.options.metadataStore.get(message.session)?.agent === "agy") {
        this.sendTo(client, { type: "chat_send_result", id: message.id, status: "failed", error: "agy_turn_submit_required" });
        return;
      }
      const actor = this.actor(message.session);
      if (actor.workdirChange?.routeSwitch) {
        this.sendTo(client, { type: "chat_send_result", id: message.id, status: "failed", error: "execution_route_changing" });
        return;
      }
      // 利用者が新しい発話で改めて「この設問に答えずに送る」を送った。閉じられなかった設問を
      // もう一度だけ試す（失敗させた発話そのものの再送では試さない）。
      if (message.cancelQuestionId !== undefined &&
        actor.choiceCancelFailed?.questionId === message.cancelQuestionId &&
        !actor.choiceCancelFailed.clientMessageIds.has(message.clientMessageId)) {
        actor.choiceCancelFailed = null;
      }
      if (hasDeliveredReceipt(actor.deletedChatMessageIds, message.clientMessageId)) {
        this.sendTo(client, {
          type: "chat_send_result", id: message.id, status: "failed",
          error: "pending_message_deleted",
        });
        return;
      }
      if (hasDeliveredReceipt(actor.deliveredChatMessageIds, message.clientMessageId)) {
        this.sendTo(client, { type: "chat_send_result", id: message.id, status: "duplicate" });
        return;
      }
      if (!this.matchesDeliveryTarget(message)) {
        this.sendTo(client, { type: "chat_send_result", id: message.id, status: "failed",
          error: message.expectedExecutionRoute !== undefined ? "execution_route_changed" : "task_delivery_target_changed" });
        return;
      }
      const uncertain = actor.uncertainChatMessages.get(message.clientMessageId);
      if (uncertain !== undefined) {
        if (message.explicitRetry !== true) {
          this.sendTo(client, {
            type: "chat_send_result", id: message.id, status: "failed",
            error: "Previous tmux injection outcome is uncertain; explicit retry is required",
          });
          return;
        }
        // 送信順で前にあるのが uncertain だけなら、先頭でなくても再送を受け付ける（send-past-uncertain。後ろの送信は
        // uncertain を飛ばして流れるので、uncertain の後ろで結果不明になった送信も再送で解けるようにする）。
        const orderIndex = actor.chatOrder.indexOf(message.clientMessageId);
        if (orderIndex < 0 || actor.chatOrder.slice(0, orderIndex).some((id) => !actor.uncertainChatMessages.has(id))) {
          this.sendTo(client, {
            type: "chat_send_result", id: message.id, status: "failed",
            error: "An earlier uncertain message must be resolved first",
          });
          return;
        }
        if (uncertain.text !== message.text) {
          this.sendTo(client, {
            type: "chat_send_result", id: message.id, status: "failed",
            error: "Explicit retry text does not match the original message",
          });
          return;
        }
        if (!this.matchesDeliveryTarget(uncertain)) {
          this.sendTo(client, { type: "chat_send_result", id: message.id, status: "failed",
            error: uncertain.expectedExecutionRoute !== undefined ? "execution_route_changed" : "task_delivery_target_changed" });
          return;
        }
        actor.uncertainChatMessages.delete(message.clientMessageId);
        const retryEntry: PendingChatSend = {
          message: { ...message, expectedConversationId: uncertain.expectedConversationId ?? message.expectedConversationId,
            expectedCwd: uncertain.expectedCwd ?? message.expectedCwd,
            expectedExecutionRoute: uncertain.expectedExecutionRoute ?? message.expectedExecutionRoute },
          waiters: [{ client, id: message.id }],
        };
        actor.pendingChatMessages.set(message.clientMessageId, retryEntry);
        actor.chatQueue.unshift(retryEntry);
        if (!this.persistChatReceipts()) {
          actor.chatQueue.shift();
          actor.pendingChatMessages.delete(message.clientMessageId);
          actor.uncertainChatMessages.set(message.clientMessageId, uncertain);
          this.sendTo(client, {
            type: "chat_send_result", id: message.id, status: "failed",
            error: "Session Hub explicit retry receipt write failed",
          });
          return;
        }
        this.drainAndReportHeld(actor, retryEntry, client);
        return;
      }
      const pending = actor.pendingChatMessages.get(message.clientMessageId);
      if (pending !== undefined) {
        if (pending.message.text !== message.text) {
          this.sendTo(client, {
            type: "chat_send_result", id: message.id, status: "failed",
            error: "Queued message payload does not match the original message",
          });
          return;
        }
        // durable queue 内の同一入力。まだ注入完了ではないため duplicate と確定せず、
        // 完了 ACK を待つ RPC waiter として合流させる。
        pending.waiters.push({ client, id: message.id });
        this.drainAndReportHeld(actor, pending, client);
        return;
      }
      const entry: PendingChatSend = { message, waiters: [{ client, id: message.id }] };
      this.rememberReviewGeneration(message.session, actor, message.clientMessageId, message.reviewFeedback, message.cancelQuestionId);
      actor.pendingChatMessages.set(message.clientMessageId, entry);
      actor.chatQueue.push(entry);
      actor.chatOrder.push(message.clientMessageId);
      if (!this.persistChatReceipts()) {
        actor.pendingChatMessages.delete(message.clientMessageId);
        actor.chatQueue.pop();
        actor.chatOrder.pop();
        this.sendTo(client, {
          type: "chat_send_result", id: message.id, status: "failed",
          error: "Session Hub durable queue write failed",
          });
          return;
        }
      this.drainAndReportHeld(actor, entry, client);
      return;
    }
    if (message.type === "chat_send_now") {
      if (this.options.metadataStore.get(message.session)?.agent === "agy") {
        this.sendTo(client, { type: "chat_send_now_result", id: message.id, status: "failed", error: "agy_turn_submit_required" });
        return;
      }
      const actor = this.actor(message.session);
      actor.sendNowWaiters.push({ client, id: message.id, receivedAtMs: this.nowMs(), expectedApiConversationId: message.expectedApiConversationId });
      void this.runSendNow(message.session, actor);
      return;
    }
    if (message.type === "subagent_control") {
      void this.trackOp(this.controlSubagents(message)).then(
        (result) => {
          this.options.log?.(
            `audit subagent_control session=${auditValue(message.session)} action=${message.action} status=${result.status}`,
          );
          this.sendTo(client, { type: "subagent_control_result", id: message.id, ...result });
        },
        (error: unknown) => {
          this.options.log?.(
            `audit subagent_control session=${auditValue(message.session)} action=${message.action} status=failed error=${auditValue(String(error))}`,
          );
          this.sendTo(client, {
            type: "subagent_control_result", id: message.id, status: "failed",
            error: "操作の途中でエラーが起きました。一覧で状態を確かめてください。",
          });
        },
      );
      return;
    }
    if (message.type === "background_command_stop") {
      // 背景コマンドの停止は出力ファイルを持つ tail（この会話の actor）にしかできない。
      // 会話を tail していなければ not_found（iPhone は一覧を開いている前面会話からしか送らない）。
      const tail = this.actors.get(message.session)?.tail;
      if (tail?.stopBackgroundCommand === undefined) {
        this.sendTo(client, { type: "background_command_stop_result", id: message.id, status: "not_found" });
        return;
      }
      // 終了の準備中は始めない（TERM → 待ち → KILL の途中で終わると、KILL を送れず結果も届かない）。
      // 始まっていた停止は、終了の前に最後まで待つ（`trackOp`）。
      if (this.shuttingDown) {
        this.sendTo(client, {
          type: "background_command_stop_result", id: message.id, status: "failed", error: STOP_BLOCKED_BY_SHUTDOWN,
        });
        return;
      }
      void this.trackOp(tail.stopBackgroundCommand(message.nodeId)).then(
        (result) => {
          this.options.log?.(
            `audit background_command_stop session=${auditValue(message.session)} status=${result.status}`,
          );
          this.sendTo(client, {
            type: "background_command_stop_result", id: message.id, status: result.status,
            ...(result.error !== undefined ? { error: result.error } : {}),
          });
        },
        (error: unknown) => {
          this.options.log?.(
            `audit background_command_stop session=${auditValue(message.session)} status=failed error=${auditValue(String(error))}`,
          );
          this.sendTo(client, {
            type: "background_command_stop_result", id: message.id, status: "failed",
            error: "停止の途中でエラーが起きました。一覧で状態を確かめてください。",
          });
        },
      );
      return;
    }
    if (message.type === "chat_receipt_query") {
      if (message.watchPendingMessage === true) {
        this.watchPendingMessage(message.session, message.clientMessageId, client);
      }
      this.sendTo(client, {
        type: "chat_receipt_query_result", id: message.id,
        status: this.chatReceiptStatus(message.session, message.clientMessageId),
        ...(this.chatReceiptBlocked(message.session, message.clientMessageId) ? { blocked: true } : {}),
      });
      return;
    }
    if (message.type === "pending_message_delete") {
      // 対象不在も成功だが、client 保存前 crash で同じ Outbox が復元されても実行しないよう
      // 削除 tombstone は durable に残す。actor 不在でもここだけは軽量 actor を作る。
      const actor = this.actor(message.session);
      const reservation = this.merges.get(message.session);
      if (message.kind === "chat") {
        this.deletePendingChatMessage(client, message.id, message.session, message.clientMessageId, actor);
      } else {
        this.deletePendingCodexTurn(client, message.id, message.session, message.clientMessageId, actor);
      }
      const kind = reservation?.submissionType === "chat_send" ? "chat" : "codex";
      if (reservation?.messageId === message.clientMessageId && kind === message.kind &&
        reservation.wasQueued === true && !reservation.injected &&
        this.chatReceiptStatus(message.session, message.clientMessageId) === "deleted") {
        this.releaseMerge(message.session, reservation, undefined, true, "pending_message_deleted");
      }
      return;
    }
    if (message.type === "input_claim") {
      const actor = this.actor(message.session);
      const duplicate = this.claimInput(actor, message.clientMessageId);
      this.sendTo(client, { type: "input_claim_result", id: message.id,
        status: duplicate ? "duplicate" : "granted" });
      return;
    }
    if (message.type === "runtime_claim") {
      const actor = this.actor(message.session);
      if (actor.runtimeClaim !== null && actor.runtimeClaim.expiresAt <= this.now()) actor.runtimeClaim = null;
      const granted = actor.runtimeClaim === null || actor.runtimeClaim.client === client;
      if (granted) actor.runtimeClaim = { client, expiresAt: this.now() + 15 };
      else this.options.log?.(
        `audit runtime_claim_held session=${auditValue(message.session)} holder_present=true`,
      );
      this.sendTo(client, { type: "runtime_claim_result", id: message.id, status: granted ? "granted" : "held" });
      return;
    }
    if (message.type === "runtime_claim_release") {
      const actor = this.actors.get(message.session);
      if (actor?.runtimeClaim?.client === client) actor.runtimeClaim = null;
      return;
    }
    if (message.type === "workdir_change_begin") {
      const begun = this.beginWorkdirChange(client, message.session, message.token, message.routeSwitch === true);
      const reply = (): void => this.sendTo(client, { type: "workdir_change_begin_result", id: message.id, ...begun });
      // ターミナルで打っている手が止まってから、engine に端末へ打たせる。
      const paused = begun.status === "granted" ? this.actors.get(message.session)?.workdirChange?.terminals.ready : null;
      if (paused) void paused.then(reply);
      else reply();
      return;
    }
    if (message.type === "workdir_change_end") {
      const actor = this.actors.get(message.session);
      if (actor?.workdirChange?.token === message.token) this.endWorkdirChange(message.session, actor);
      // まだ与えていない token の end（engine 側で begin が時間切れになった）。後から begin が届いても与えない。
      else this.rememberEndedWorkdirToken(message.token);
      return;
    }
    if (message.type === "terminal_hold_begin") {
      this.terminals.begin(client, message.session, message.idleMs);
      this.bumpSafe(message.session, "terminal-open");
      return;
    }
    if (message.type === "pane_control_begin") {
      const meta = this.options.metadataStore.get(message.session);
      const hasAgyProviderId = meta?.agent !== "agy" || Boolean(meta.providerSessionId?.trim());
      const leaseUntil = this.shuttingDown || meta?.name !== message.session || meta.executionRoute === "api" || !hasAgyProviderId
        ? undefined : this.terminals.beginManualInput(client, message.session, message.id, message.capturedAt);
      this.sendTo(client, { type: "pane_control_begin_result", id: message.id, ...(leaseUntil !== undefined ? { leaseUntil } : {}) });
      return;
    }
    if (message.type === "pane_control_end") {
      this.terminals.endManualInput(client, message.session, message.id);
      return;
    }
    if (message.type === "terminal_hold_input") {
      this.terminals.input(client, message.session);
      return;
    }
    if (message.type === "terminal_hold_paused") {
      this.terminals.paused(client, message.session, message.id, message.idleMs);
      return;
    }
    if (message.type === "session_cwd_set") {
      const meta = this.options.metadataStore.get(message.session);
      const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
      const applied = (message.expectedConversationId === undefined || message.expectedConversationId === conversationId) &&
        this.applyConversationCwd(message.session, message.cwd, "workdir-change");
      this.sendTo(client, { type: "session_cwd_set_result", id: message.id, status: applied ? "ok" : "not_found" });
      return;
    }
    if (message.type !== "session_processing" || !this.applyProcessing(message.session, message.state, message.event, message.atMs, message.error, message.promptDigest)) return;
    this.broadcast(this.processingBroadcast(message.session, message.state, message));
  }

  async tick(): Promise<ReaperTickResult> {
    // 取りこぼしたエージェントの間引き（session-agent-count）。外したら一覧へ配り直す。
    const pruneNow = Date.now();
    for (const [session, actor] of this.actors) {
      const before = actor.runningAgents.size;
      this.pruneStaleAgents(actor, pruneNow);
      this.broadcastAgentCountIfChanged(session, actor, before);
    }
    for (const [session, actor] of this.actors) {
      this.reconcileTerminalQuestion(session, actor);
      if (actor.focusedBy.size > 0) this.bumpSafe(session, "hub-tick");
      if (actor.processingSince !== null) this.bumpSafe(session, "hub-processing", "active");
      if (actor.pendingQuestion !== null) this.bumpSafe(session, "hub-question", "active");
      if (this.merges.has(session) && this.options.metadataStore.get(session)?.executionRoute !== "api") {
        this.bumpSafe(session, "hub-merge");
      }
      // 使用量制限の自動再開待ち（usage-limit-wait）: Claude Code は入力待ちで静止したまま数時間待つ。
      // 放置すると reaper が 30 分で pane ごと kill して自動再開が永久に起きないため、見張り中は
      // 利用中とみなして heartbeat を進める。
      if (actor.usageLimitWatch !== null) this.bumpSafe(session, "hub-usage-limit-wait");
    }
    for (const session of this.terminals.openSessions()) this.bumpSafe(session, "hub-terminal");
    // 端末で打たれた `/cd`・EnterWorktree / ExitWorktree で、tail していない会話の会話ログが別の slug へ移っていたら
    // 記録を直す（session-workdir-change。tail 中の会話は relocated 行を追尾で拾う）。
    for (const [session, actor] of this.actors) {
      if (actor.tail !== null) continue;
      try {
        this.reconciledMeta(session);
      } catch (error) {
        this.options.log?.(`作業フォルダの照合に失敗 session=${session}: ${String(error)}`);
      }
    }
    // 30 分使われていない API 作業の会話を閉じる（reaper より前: 閉じた会話の heartbeat を先に消す）。
    const apiIdleClosed = this.closeIdleApiAgents();
    // 未購読・非稼働の agy 会話について、端末版ロック検知時の手放しと 30 分アイドル超過を点検する。
    this.reapIdleAgySessions();
    const result = await reaperTick({ ...this.options, now: this.now() });
    // 放置で閉じた会話を知らせる（worktree の後片付け。作業フォルダの記録は retire でも消えない）。
    this.notifyIdleClosed([...apiIdleClosed, ...result.idleClosed]);
    // reaper の判定と actor の処理中フラグを同期する。demote(プロセス死亡)や kill 後も
    // processingSince が残ると、tick の bump が ts を更新し続けて計時が永遠に進まない
    // (=ゾンビ tmux の不死化 / 死んだセッションの heartbeat 再生成)。
    for (const session of result.killed) this.retireSession(session, "Session was killed");
    // demote は agent process 消滅、reclaim は tmux session 消滅を表す。どちらも現在の
    // pane へ安全に配送できず、同名再作成後へ旧 queue を持ち越してはならない。
    for (const session of result.demoted) this.retireSession(session, "Agent process ended");
    for (const session of result.reclaimed) this.retireSession(session, "Session disappeared");
    if (!this.chatReceiptsDirty || this.persistChatReceipts()) {
      // queued→injecting の保存だけが一時失敗した actor を、disk 回復後に自動再開する。
      // 別の会話の保存が先に成功して dirty が落ちていても、止まった会話はここで再開する。
      for (const [session, actor] of this.actors) {
        if (actor.chatDrainBlocked) {
          actor.chatDrainBlocked = false;
          void this.drainChatQueue(session, actor);
        }
        if (actor.codexDrainBlocked) {
          actor.codexDrainBlocked = false;
          void this.drainCodexQueue(session, actor);
        }
      }
    }
    return result;
  }

  close(): void {
    // push の受付を止め、予約・保留を解く（終了後にタイマーが発火して通知を送らない）。
    this.closed = true;
    this.codexBootstrapPermissions.clear();
    this.freshCodexThreads.clear();
    if (this.workflowAgentTimer !== null) clearTimeout(this.workflowAgentTimer);
    this.workflowAgentTimer = null;
    for (const reservation of this.merges.values()) clearTimeout(reservation.startTimer);
    this.merges.clear();
    for (const client of this.historyPageRequests.keys()) this.cancelHistoryPageRequests(client);
    this.historyPageCache.clear();
    this.pushDispatcher?.dispose();
    for (const session of this.chatTurnDoneTimers.keys()) this.cancelChatTurnDone(session);
    for (const client of [...this.clientPresence.keys()]) this.settlePresencePings(client, false);
    this.terminals.close();
    for (const recheck of this.staleQuestionRechecks.values()) clearTimeout(recheck.timer);
    this.staleQuestionRechecks.clear();
    for (const actor of this.actors.values()) {
      clearTimeout(actor.codexArchiveRetry);
      actor.codexArchiveRetry = undefined;
      if (actor.tailRetryTimer !== null) clearTimeout(actor.tailRetryTimer);
      actor.tailRetryTimer = null;
      if (actor.terminalDraftTimer !== null) clearTimeout(actor.terminalDraftTimer);
      actor.terminalDraftTimer = null;
      this.clearAgyUnsubscribedTimer(actor.agyLive);
      actor.agyLive = null;
    }
    this.codexTurnController?.close();
    this.codexTurnController = null;
    this.activeCodexTurns.clear();
    this.agyTurnController?.closeAll();
    this.agyTurnController = null;
    this.agyProcessPool?.closeAll();
    this.agyProcessPool = null;
    this.activeAgyTurns.clear();
    this.openAgySessions.clear();
    this.agyTurnAnswers.clear();
    this.pendingAgyApprovals.clear();
  }

  /** tmux セッションの確定 kill に追従し、同名で将来作られる会話へ状態を持ち越さない。 */
  private handleApiAgentMessage(
    client: object,
    message: Extract<HubClientMessage, { type: "api_agent_open" | "api_agent_configure" | "api_agent_interrupt" | "api_agent_close" }>,
  ): void {
    const runtime = this.ensureApiAgent();
    if (runtime === null) {
      this.sendTo(client, { type: "api_agent_result", id: message.id, status: "failed", error: "not_open" });
      return;
    }
    if ((message.type === "api_agent_configure" || message.type === "api_agent_interrupt") && message.expectedConversationId !== undefined
      && !this.matchesDeliveryTarget({ session: message.session, expectedConversationId: message.expectedConversationId, expectedExecutionRoute: "api" })) {
      this.sendTo(client, { type: "api_agent_result", id: message.id, status: "failed", error: "not_open" });
      return;
    }
    try {
      // 開く・設定・中断は会話が使われた印（自動終了の時計を数え直す。閉じる操作は数えない）。
      if (message.type !== "api_agent_close") this.touchApiAgent(message.session);
      if (message.type === "api_agent_open") {
        runtime.open(message.session, {
          conversationId: message.conversationId, cwd: message.cwd, config: message.config, resume: message.resume,
          ...(message.title === undefined ? {} : { title: message.title }),
        });
        this.touchApiAgent(message.session);
        this.sendTo(client, { type: "api_agent_result", id: message.id, status: "ok" });
      } else if (message.type === "api_agent_configure") {
        if (this.actors.get(message.session)?.workdirChange?.routeSwitch) {
          this.sendTo(client, { type: "api_agent_result", id: message.id, status: "failed", error: "turn_running" });
          return;
        }
        // 自動で閉じた会話の設定の変更（止めた理由の案内の「上限を上げて続ける」等）は、開き直してから反映する。
        this.reopenIdleClosedApiAgent(runtime, message.session, "設定");
        runtime.configure(message.session, message.config);
        this.sendTo(client, { type: "api_agent_result", id: message.id, status: "ok" });
      } else if (message.type === "api_agent_close") {
        if (message.expectedConversationId !== undefined) {
          const meta = this.options.metadataStore.get(message.session);
          const guard = this.actors.get(message.session)?.workdirChange;
          if (meta?.executionRoute !== "api" || (meta.providerSessionId ?? meta.claudeSessionId) !== message.expectedConversationId ||
              guard?.routeSwitch !== true || guard.client !== client) {
            this.sendTo(client, { type: "api_agent_result", id: message.id, status: "failed", error: "invalid_config" });
            return;
          }
        }
        const closed = runtime.close(message.session);
        if (closed === "closed") {
          // 閉じた会話の heartbeat も消す（retire と同じ。reaper は開いていない API 会話の残りを回収する）。
          removeHeartbeat(this.options.heartbeatDir, message.session);
          this.sendTo(client, { type: "api_agent_result", id: message.id, status: "ok" });
        } else {
          this.sendTo(client, { type: "api_agent_result", id: message.id, status: "failed",
            error: closed === "running" ? "turn_running" : "not_open" });
        }
      } else {
        const interrupted = runtime.interrupt(message.session);
        this.sendTo(client, { type: "api_agent_result", id: message.id, status: "ok", interrupted });
      }
    } catch (error) {
      this.sendTo(client, {
        type: "api_agent_result", id: message.id, status: "failed",
        error: error instanceof ApiAgentRejectedError ? error.code : "worker_failed",
      });
    }
  }

  /**
   * API 作業の作業フォルダの変更（session-workdir-change）。hub の 1 回の処理の中で、ターンの実行中・設問の保留・送信待ち
   * （hub の chat queue と注入中）を確かめてから会話ログを移す（ターンの開始と入れ違わない）。記録と `pc:cwd` は engine が
   * 成功の後に session_cwd_set で頼む。
   */
  private handleApiAgentRelocate(client: object, message: Extract<HubClientMessage, { type: "api_agent_relocate" }>): void {
    const reply = (status: Extract<HubServerMessage, { type: "api_agent_relocate_result" }>["status"], cwd?: string): void => {
      this.sendTo(client, { type: "api_agent_relocate_result", id: message.id, status, ...(cwd !== undefined ? { cwd } : {}) });
    };
    const runtime = this.ensureApiAgent();
    if (runtime?.relocate === undefined) {
      reply("failed");
      return;
    }
    const actor = this.actors.get(message.session);
    // 枠の押さえ（workdir_change_begin）の間に届いた送信は queue で待たせているだけ（押さえを放した後、新しいフォルダの
    // 会話へ流れる）なので断らない。押さえの無い呼び出しだけ、送信待ち・注入中も確かめる。
    const held = actor?.workdirChange != null;
    if (actor !== undefined && (actor.processingSince !== null || actor.pendingQuestion !== null ||
      (!held && (actor.chatQueue.length > 0 || actor.injectingChatMessageIds.size > 0)))) {
      reply("busy");
      return;
    }
    try {
      const outcome = runtime.relocate(message.session, {
        conversationId: message.conversationId, fromCwd: message.fromCwd, toCwd: message.cwd,
      });
      reply(outcome.status, outcome.status === "ok" ? outcome.cwd : undefined);
    } catch (error) {
      this.options.log?.(`api-agent 作業フォルダの変更に失敗 session=${message.session}: ${String(error)}`);
      reply("failed");
    }
  }

  private retireSession(session: string, reason = "Session was retired"): void {
    this.codexBootstrapPermissions.delete(session);
    this.finishOpsChat(session, "unknown", this.nowMs());
    this.options.onSessionRetired?.(session);
    const merge = this.merges.get(session);
    if (merge !== undefined && merge.verifying !== true) this.releaseMerge(session, merge, undefined, true, "merge_session_changed");
    this.emitChatEvent(session, { type: "session_ended", reason: SESSION_END_REASONS.get(reason) ?? "retired" });
    this.retireChatEvents(session);
    for (const client of this.historyPageRequests.keys()) this.cancelHistoryPageRequests(client, session);
    this.historyPageCache.delete(session);

    // API 作業の会話は actor が無くても作業プロセスを止めて記録を消す（下の early return より前）。
    // heartbeat も消す: pane が無いので reaper は「消滅」として回収しない（reaper.ts）。残すと
    // 終わった会話の heartbeat が溜まり続ける。
    this.apiAgentRuntime?.dispose(session);
    this.apiAgentTurnsAwaitingPush.delete(session);
    this.apiAgentLastActivity.delete(session);
    if (this.options.metadataStore.get(session)?.executionRoute === "api") {
      removeHeartbeat(this.options.heartbeatDir, session);
    }
    // live-pill Phase 2: 一覧 watcher へ死亡を push する（iOS は「一覧を取り直せ」の合図として使う）。
    // ここは tick の killed/demoted/reclaimed と engine 発 kill が集まる全死亡経路の合流点。
    // actor 不在（購読も処理もされないまま外部で死んだ会話）でも一覧の表示は古くなるため、
    // 下の early return より前で送る。誕生イベントは出さない（一覧は起動時に自分で取り直す）。
    this.sendToMany(this.previewWatchers, { type: "conversation_liveness", session, alive: false });
    // 終わった会話の完了通知の予約・設問の送信記録は持ち越さない。保留中の承認は解決済みにする（push v1）。
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    this.pushedQuestionIds.delete(session);
    this.codexTurnAnswers.delete(session);
    for (const state of this.approvalStates.values()) {
      if (state.session === session) state.resolved = true;
    }
    this.freshCodexThreads.delete(session);
    this.sessionGenerations.set(session, this.sessionGeneration(session) + 1);
    for (const key of this.notifiedCodexTurns.keys()) {
      if (key.startsWith(`${session}\0`)) this.notifiedCodexTurns.delete(key);
    }
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    // 会話が終わったら、そこで動いていたエージェントも数えない。
    if (actor.runningAgents.size > 0) {
      actor.runningAgents.clear();
      this.broadcast({ type: "session_agents", items: [{ session, running: 0 }] });
    }

    clearTimeout(actor.codexArchiveRetry);
    actor.codexArchiveRetry = undefined;
    if (actor.tailRetryTimer !== null) clearTimeout(actor.tailRetryTimer);
    actor.tailRetryTimer = null;
    if (actor.terminalDraftTimer !== null) clearTimeout(actor.terminalDraftTimer);
    actor.terminalDraftTimer = null;
    actor.tail?.stop();
    actor.tail = null;
    actor.previewPump?.stop();
    actor.previewPump = null;
    if (actor.usageLimitWatch !== null) {
      if (actor.usageLimitWatch.timer !== null) clearTimeout(actor.usageLimitWatch.timer);
      if (actor.usageLimitWatch.missingTimer !== null) clearTimeout(actor.usageLimitWatch.missingTimer);
      actor.usageLimitWatch = null;
    }
    for (const tail of actor.backfillTails.values()) tail.stop();
    actor.backfillTails.clear();
    this.activeCodexTurns.delete(session);
    this.codexTurnController?.closeSession(session);
    this.activeAgyTurns.delete(session);
    this.agyTurnAnswers.delete(session);
    for (const [approvalId, approvalSession] of this.pendingAgyApprovals) {
      if (approvalSession === session) this.pendingAgyApprovals.delete(approvalId);
    }
    this.closeAgySession(session, { notifyWatchers: false });

    if (actor.pendingQuestion !== null) {
      this.broadcast({ type: "question_event", session, event: "dismiss", id: actor.pendingQuestion.id });
    }
    for (const entry of actor.pendingChatMessages.values()) {
      this.publishPendingMessageState(entry, "finished");
      for (const waiter of entry.waiters) {
        this.sendTo(waiter.client, {
          type: "chat_send_result", id: waiter.id, status: "failed",
          error: `${reason} before delivery completed`,
        });
      }
      entry.waiters.length = 0;
    }
    for (const entry of actor.pendingCodexTurns.values()) {
      this.publishPendingMessageState(entry, "finished");
      for (const waiter of entry.waiters) {
        this.sendTo(waiter.client, {
          type: "codex_turn_result", id: waiter.id, status: "failed",
          error: `${reason} before turn start completed`,
        });
      }
      entry.waiters.length = 0;
    }
    for (const waiters of actor.pendingAgyTurns.values()) {
      for (const waiter of waiters) {
        this.sendTo(waiter.client, {
          type: "agy_turn_result", id: waiter.id, status: "failed",
          error: `${reason} before turn start completed`,
        });
      }
      waiters.length = 0;
    }
    actor.pendingAgyTurns.clear();
    for (const waiter of actor.sendNowWaiters.splice(0)) {
      this.sendTo(waiter.client, { type: "chat_send_now_result", id: waiter.id, status: "failed", error: reason });
    }

    // drain が injector / App Server の await 中でも、復帰後に同じ actor 参照から次の旧入力へ
    // 進めないよう durable queue の実体も空にする。現在実行中の1件は復帰時のidentity検査で捨てる。
    adoptRetiredChatDeliveries(this.retiredChatDeliveries, actor.deliveredChatMessageIds);
    // Codex の配送済みも台帳へ（`tailii-host chat` の受領の照会が、片付けた会話の Codex の送信も答えられるように）。
    adoptRetiredChatDeliveries(this.retiredChatDeliveries, actor.deliveredCodexMessageIds);
    actor.chatQueue.length = 0;
    actor.chatOrder.length = 0;
    actor.pendingChatMessages.clear();
    actor.injectingChatMessageIds.clear();
    actor.uncertainChatMessages.clear();
    actor.deletedChatMessageIds.clear();
    actor.codexQueue.length = 0;
    actor.codexOrder.length = 0;
    actor.pendingCodexTurns.clear();
    actor.startingCodexMessageIds.clear();
    actor.echoedCodexMessageIds.clear();
    actor.uncertainCodexMessages.clear();
    actor.uncertainCodexSubmittedAtMs.clear();
    actor.deletedCodexMessageIds.clear();
    this.recordChatQuestionChange(session, actor, actor.pendingQuestion?.id ?? null, null, { reason: "session_ended" });
    actor.pendingQuestion = null;
    const retiredSubscribers = [...actor.subscribers.keys()];
    actor.focusedBy.clear();
    actor.subscribers.clear();

    this.actors.delete(session);
    this.persistPendingQuestions();
    this.persistChatReceipts();
    // 購読者（engine）へ購読消滅を知らせる（背景購読の台帳同期。一覧向け liveness とは別経路）。
    // actor を消した後に送る: 受け手が同期的に再購読（前面会話の張り直し）しても、消える直前の
    // 古い actor に付いて一緒に捨てられないように（新しい actor が生成される）。
    this.sendToMany(retiredSubscribers, { type: "conversation_retired", session });
  }

  private subscribe(client: object, session: string, afterSeq: number | undefined,
    newerThanMs: number | undefined, preview: boolean): void {
    const actor = this.actor(session);
    // afterSeq と newerThanMs の両方付きは engine の再接続の「再開のヒント」（newerThanMs = engine が
    // 最後に届けた時刻 − 5 秒）。時刻境界で省いてよいのは、Hub 側で欠けなく続きを渡せると確かめられる
    // ときだけ: この client の新規購読で、止まっている共有 tail が再生を完走しており、afterSeq 以降が
    // replay buffer に揃っていること。それ以外（再生途中で止まった tail・buffer から溢れた未配送・
    // 既存購読）で境界を使うと、まだ届けていない古い行が境界より前として落ちるので afterSeq だけで扱う。
    let resume = "";
    if (afterSeq !== undefined && newerThanMs !== undefined) {
      const trusted = !actor.subscribers.has(client) && actor.subscribers.size === 0 &&
        actor.tail === null && actor.codexLive === null && actor.agyLive === null &&
        actor.sharedTailCaughtUp && this.canReplay(actor, afterSeq);
      resume = ` resume=${trusted ? "boundary" : "full"}`;
      if (!trusted) newerThanMs = undefined;
    }
    // 会話を開くときの明示的な起点 0 は、キャッシュ修復などで transcript の先頭から読み直す要求。
    // tail 側には null を渡し、履歴の開始・完了マーカーで囲んで送る。
    const fullHistoryRequested = preview && newerThanMs === 0 && afterSeq === undefined;
    const historyBoundary = fullHistoryRequested ? null : newerThanMs ?? null;
    // ライブビュー消灯（preview 購読者不在）の事後解析用: 誰がどのフラグで購読したかを残す。
    this.options.log?.(
      `audit subscribe session=${session} preview=${preview}` +
        ` afterSeq=${afterSeq ?? "-"} newerThanMs=${newerThanMs ?? "-"}` +
        ` existing=${actor.subscribers.has(client)} subscribers=${actor.subscribers.size}${resume}`,
    );
    const existing = actor.subscribers.get(client);
    const previewWasRunning = actor.previewPump !== null;
    // 会話を開いた（前面の購読）。API 作業・agy の自動終了の時計を数え直す。
    if (preview) this.touchApiAgent(session);
    if (actor.agyLive !== null) {
      this.markAgyActivity(actor.agyLive);
      this.clearAgyUnsubscribedTimer(actor.agyLive);
    }
    if (existing !== undefined) {
      const wasPreview = existing.preview;
      existing.preview = preview;
      if (preview) {
        actor.focusedBy.add(client);
        if (!wasPreview) this.bumpSafe(session, "chat-open");
      } else {
        actor.focusedBy.delete(client);
      }
      // 初回購読が session_start/resume の metadata 保存より先に届くと、startSharedTail は
      // metadata=null で開始できない。一覧へ戻るまで購読自体は残るため、同一 client の
      // 再購読を単なる no-op にせず、共有 tail がまだ無い場合は開始を再試行する。
      // Codex の App Server live は actor.tail が null でも codexLive を持つため重複起動しない。
      let startedSharedInThisCall = false;
      if (actor.tail === null && actor.codexLive === null && (actor.agyLive === null || actor.agyLive.freshlyOpened)) {
        // preview pump を履歴再生より先に起動する。socket writer 側の優先配送と組み合わせ、
        // pane capture の初回フレームが大量の履歴行の後ろへ並ぶのを防ぐ。
        this.syncPreview(session, actor);
        this.startSharedTail(session, actor, historyBoundary);
        startedSharedInThisCall = true;
      } else {
        this.syncPreview(session, actor);
      }
      // 会話を開き直したとき（pump は一覧 watch で稼働中）、静止した入力待ちダイアログの
      // フレームは変化しないので再送しないと転写カードが出ない。
      if (preview && !wasPreview) {
        if (previewWasRunning) actor.previewPump?.requestRefresh?.();
        actor.previewPump?.resendLastIfInteractive?.();
        if (!this.terminals.isOpen(session)) actor.previewPump?.armJumpToLatest?.();
      }
      if (startedSharedInThisCall && actor.agyLive !== null) {
        return;
      }
      // 開き直し（reattach-since）は iOS のキャッシュが追いついていた時刻以降を transcript から
      // 読み直す。背景購読の replay buffer だけでは履歴完了マーカーが届かず、iOS の
      // 「最新分を取り込み中」が解けない。
      if ((!existing.backfilling || fullHistoryRequested) && newerThanMs !== undefined) {
        const meta = this.options.metadataStore.get(session);
        if ((this.options.tailFactory === undefined && meta?.agent !== "agy") || meta === null) {
          // 読み直せない会話でも完了を知らせる（iOS の「最新分を取り込み中」と遡りの待ちを解く）。
          this.sendTo(client, {
            type: "conversation_event", session, serverSeq: 0,
            payload: { type: "chat_output", v: PROTOCOL_V1, streamId: "pc:history-cancelled",
              role: "system", text: "", eof: true },
          });
          return;
        }
        if (existing.backfilling) {
          // 背景で始まった差分では足りない。購読の識別子を差し替え、旧 tail の遅着を無視する。
          actor.subscribers.set(client, { preview, backfilling: false });
          existing.cancelBackfill?.();
        }
        this.startBackfill(client, session, actor, historyBoundary);
        return;
      }
      // preview=false 中に engine が route できなかった image/subagent event を、同じ
      // subscriber の前面昇格時にも afterSeq から回収する。既存購読だからと no-op にしない。
      if (!existing.backfilling && afterSeq !== undefined) {
        if (this.canReplay(actor, afterSeq)) {
          for (const event of actor.replayBuffer) {
            if (event.serverSeq > afterSeq) {
              this.sendTo(client, { type: "conversation_event", session, ...event });
            }
          }
        } else {
          this.startBackfill(client, session, actor, newerThanMs ?? null);
        }
      }
      if (actor.agent === "agy") this.warnAgyTerminalPresence(session, actor);
      return;
    }
    const first = actor.subscribers.size === 0;
    actor.subscribers.set(client, { preview, backfilling: false });
    if (preview) {
      actor.focusedBy.add(client);
      this.bumpSafe(session, "chat-open");
    }
    // 初回 backfill が同期的に多数の行を生成する前に pane capture を開始する。
    this.syncPreview(session, actor);
    if (preview) {
      if (previewWasRunning) actor.previewPump?.requestRefresh?.();
      actor.previewPump?.resendLastIfInteractive?.();
      if (!this.terminals.isOpen(session)) actor.previewPump?.armJumpToLatest?.();
    }
    if (first) {
      this.startSharedTail(session, actor, historyBoundary);
      // processing 完了で一度 unsubscribe された後も、actor の replay buffer が残る間は
      // foreground の afterSeq から ephemeral image/subagent event を回収する。
      // agy は openSession（session/load）の履歴 backfill を流すため replayBuffer の二重再生は行わない。
      if (afterSeq !== undefined && this.canReplay(actor, afterSeq) && actor.agyLive === null) {
        for (const event of actor.replayBuffer) {
          if (event.serverSeq > afterSeq) {
            this.sendTo(client, { type: "conversation_event", session, ...event });
          }
        }
      }
    }
    else if (afterSeq !== undefined && this.canReplay(actor, afterSeq)) {
      for (const event of actor.replayBuffer) {
        if (event.serverSeq > afterSeq) this.sendTo(client, { type: "conversation_event", session, ...event });
      }
    } else {
      this.startBackfill(client, session, actor, historyBoundary);
    }
    if (actor.agent === "agy") this.warnAgyTerminalPresence(session, actor);
  }

  private unsubscribe(client: object, session: string, actor: SessionActor): void {
    this.cancelHistoryPageRequests(client, session);

    // 離脱は購読の有無に関わらず計時リセット（旧 touchHeartbeat の chat-leave 相当）。
    // session_idle_hint は同一接続で open していない会話にも届きうる。bump は既存 state を
    // 保持するため、処理中(active)を idle へ降格させない。
    // preview=false はフォーカス外ログ同期。ユーザーの open/leave ではなく、処理中状態の
    // heartbeat を上書きして reaper のアイドル時計を動かしてはならない。
    if (actor.subscribers.get(client)?.preview !== false) {
      this.bumpSafe(session, "chat-leave");
      // 会話から離れた。API 作業の自動終了はここから 30 分を数える。
      this.touchApiAgent(session);
    }
    if (!actor.subscribers.delete(client)) return;
    actor.focusedBy.delete(client);
    actor.backfillTails.get(client)?.stop();
    actor.backfillTails.delete(client);
    this.syncPreview(session, actor);
    if (actor.subscribers.size === 0) {
      if (actor.tailRetryTimer !== null) clearTimeout(actor.tailRetryTimer);
      actor.tailRetryTimer = null;
      actor.tail?.stop();
      actor.tail = null;
      actor.codexLive = null;
      this.maybeCloseIdleCodexSession(session);
      this.dropTailOnlyAgents(session, actor);
      this.scheduleAgyIdleClose(session);
    }
  }

  /**
   * 購読者ゼロ・turn なし・active な目標なし、のときだけ Codex thread 接続を畳む。
   * 目標が active な間は購読者がいなくても保持する（継続 turn を観測するため, codex-goal）。
   */
  private maybeCloseIdleCodexSession(session: string): void {
    const actor = this.actors.get(session);
    if ((actor?.subscribers.size ?? 0) > 0) return;
    if (this.activeCodexTurns.has(session)) return;
    if (actor?.codexCwdChanging) return;
    // turn を始める途中・待っている turn がある会話は畳まない。始めるための接続（startTurn → threadFor）を開く途中で
    // 目標の読み取り（onGoal null）がここへ来て畳むと、threadFor が開き直し、また畳まれるのを際限なく繰り返して turn が
    // 始まらない（購読しない `tailii-host chat` の送信で再現。アプリは購読者が居るので当たらなかった）。
    if ((actor?.startingCodexMessageIds.size ?? 0) > 0 || (actor?.pendingCodexTurns.size ?? 0) > 0) return;
    if (this.codexTurnController?.hasActiveGoal?.(session) === true) return;
    this.codexTurnController?.closeSession(session);
  }

  private warnAgyTerminalPresence(session: string, actor: SessionActor): void {
    if (actor.subscribers.size === 0) return;
    const providerSessionId =
      actor.agyLive?.providerSessionId ??
      this.agyTurnController?.providerSessionId?.(session) ??
      this.options.metadataStore.get(session)?.providerSessionId;
    const locked = providerSessionId !== undefined &&
      checkAgyTerminalPresenceLock(providerSessionId, this.options.agyPresenceLockOptions).locked;
    for (const [client, subscriber] of actor.subscribers) {
      if (!locked) {
        delete subscriber.agyTerminalWarningSent;
        continue;
      }
      if (subscriber.backfilling || subscriber.agyTerminalWarningSent) continue;
      subscriber.agyTerminalWarningSent = true;
      // ACP の履歴にも再送バッファにも入れず、現在の購読者へだけ知らせる。
      this.sendTo(client, {
        type: "conversation_event",
        session,
        serverSeq: actor.nextServerSeq++,
        payload: {
          type: "chat_output", v: PROTOCOL_V1, streamId: "agy-terminal-presence-warning",
          role: "system", text: AGY_TERMINAL_PRESENCE_WARNING, eof: true,
        },
      });
    }
  }

  private hasPendingAgyApproval(session: string): boolean {
    for (const approvalSession of this.pendingAgyApprovals.values()) {
      if (approvalSession === session) return true;
    }
    return false;
  }

  private hasAgyActiveWork(session: string): boolean {
    if (this.hasPendingAgyApproval(session)) return true;
    if (this.agyTurnController?.hasActiveWork?.(session) === true) return true;
    if (this.agyTurnController?.hasRunningTools?.(session) === true) return true;
    return false;
  }

  private hasAgyIdleBlockers(session: string, actor: SessionActor | undefined): boolean {
    if (this.activeAgyTurns.has(session)) return true;
    if (actor?.pendingQuestion?.answerRoute === "agy") return true;
    if (this.hasAgyActiveWork(session)) return true;
    return false;
  }

  private markAgyActivity(state: AgyLiveState, atMs = this.nowMs()): void {
    state.lastActivityMs = atMs;
    state.lastActivitySeq = ++this.agyActivitySeq;
  }

  /**
   * agy 会話のアクティビティ時刻を更新する。未購読アイドルタイマーが動いていれば最新時刻から張り直す。
   */
  private touchAgyActivity(session: string): void {
    const actor = this.actors.get(session);
    const state = actor?.agyLive ?? null;
    if (actor === undefined || state === null) return;
    this.markAgyActivity(state);
    if (
      state.unsubscribedCloseTimer !== null &&
      actor.subscribers.size === 0 &&
      state.openPromise === null &&
      this.openAgySessions.has(session)
    ) {
      this.armAgyIdleCloseTimer(session, actor, state);
    }
  }

  /**
   * 購読者ゼロ・非オープン中・非ブロッカーになった agy 会話を即座には閉じず、
   * `agyIdleCloseMs`（既定 30 分）のアイドル自動終了タイマーを設定して LRU 上限超過分を回収する。
   */
  private scheduleAgyIdleClose(session: string): void {
    const actor = this.actors.get(session);
    const state = actor?.agyLive ?? null;
    if (actor === undefined || state === null) return;
    if (this.closed) {
      this.clearAgyUnsubscribedTimer(state);
      return;
    }
    this.markAgyActivity(state);
    if (state.openPromise !== null || actor.subscribers.size > 0 || !this.openAgySessions.has(session)) {
      this.clearAgyUnsubscribedTimer(state);
      return;
    }
    if (this.hasAgyIdleBlockers(session, actor)) {
      // 作業継続中・設問待ち・承認待ちの間は閉じず、LRU 退去の対象にもしない。
      // 念のため安全確認タイマーだけ張り直す（作業完了時に改めてここから計時し直す）。
      this.armAgyIdleCloseTimer(session, actor, state, Math.max(100, this.agyIdleCloseMs));
      return;
    }
    this.armAgyIdleCloseTimer(session, actor, state);
    this.evictExcessIdleAgySessions();
  }

  /**
   * 未購読・非稼働のアイドル agy 会話が `agyMaxIdleSessions` を超えている場合、
   * `lastActivityMs` 昇順 → `lastActivitySeq` 昇順（同一 ms 内の更新順）→ セッション名昇順で超過分を閉じる。
   * 購読中・open 中・ターン実行中・設問待ち・承認待ち・実行中ツール/サブエージェントがある会話は対象外。
   */
  private evictExcessIdleAgySessions(): void {
    const maxIdle = this.agyMaxIdleSessions;
    const candidates: Array<{ session: string; lastActivityMs: number; lastActivitySeq: number }> = [];
    for (const session of this.openAgySessions) {
      const actor = this.actors.get(session);
      const state = actor?.agyLive ?? null;
      if (actor === undefined || state === null) continue;
      if (state.openPromise !== null || actor.subscribers.size > 0 || this.hasAgyIdleBlockers(session, actor)) {
        continue;
      }
      candidates.push({ session, lastActivityMs: state.lastActivityMs, lastActivitySeq: state.lastActivitySeq });
    }
    if (candidates.length <= maxIdle) return;
    candidates.sort((lhs, rhs) => {
      if (lhs.lastActivityMs !== rhs.lastActivityMs) return lhs.lastActivityMs - rhs.lastActivityMs;
      if (lhs.lastActivitySeq !== rhs.lastActivitySeq) return lhs.lastActivitySeq - rhs.lastActivitySeq;
      return lhs.session < rhs.session ? -1 : lhs.session > rhs.session ? 1 : 0;
    });
    const excess = candidates.length - maxIdle;
    for (let i = 0; i < excess; i += 1) {
      const victim = candidates[i]!;
      this.options.log?.(`agy アイドル上限超過のため退去 session=${victim.session} maxIdle=${maxIdle}`);
      this.closeAgySession(victim.session);
    }
  }

  /**
   * 未購読・非稼働の agy 会話を点検する（tick から）。
   * - 最終アクティビティから `agyIdleCloseMs` 以上経っていれば閉じる（タイマー遅延・フェイク時計への二重安全策）。
   */
  private reapIdleAgySessions(): void {
    const now = this.nowMs();
    for (const session of [...this.openAgySessions]) {
      const actor = this.actors.get(session);
      const state = actor?.agyLive ?? null;
      if (actor === undefined || state === null) continue;
      if (state.openPromise !== null || actor.subscribers.size > 0 || this.hasAgyIdleBlockers(session, actor)) {
        this.markAgyActivity(state, now);
        continue;
      }
      if (now - state.lastActivityMs >= this.agyIdleCloseMs) {
        this.options.log?.(`agy アイドル自動終了（tick） session=${session} idleMs=${now - state.lastActivityMs}`);
        this.closeAgySession(session);
      }
    }
    this.evictExcessIdleAgySessions();
  }

  private restoreAgyPendingQuestions(
    session: string,
    actor: SessionActor,
    pendingQuestions: readonly { id: string; questions: QuestionPromptQuestion[] }[] | undefined,
  ): void {
    if (pendingQuestions === undefined || pendingQuestions.length === 0) return;
    const latest = pendingQuestions[pendingQuestions.length - 1]!;
    if (actor.pendingQuestion?.id === latest.id && actor.pendingQuestion.answerRoute === "agy") {
      return;
    }
    this.setPendingQuestion(session, actor, {
      id: latest.id,
      questions: latest.questions,
      answerRoute: "agy",
    });
    this.broadcast({
      type: "question_event",
      session,
      event: "prompt",
      id: latest.id,
      questions: latest.questions,
    });
  }

  private closeAgySession(session: string, options?: { notifyWatchers?: boolean }): void {
    const actor = this.actors.get(session);
    if (actor !== undefined) {
      this.clearAgyUnsubscribedTimer(actor.agyLive);
      actor.agyLive = null;
    }
    const wasOpen = this.openAgySessions.delete(session);
    const wasActive = this.activeAgyTurns.delete(session);
    this.agyTurnController?.closeSession(session);
    if (wasActive && actor !== undefined && actor.processingSince !== null) {
      this.applyProcessing(session, "done");
      this.broadcast({ type: "session_processing", session, state: "done" });
    }
    if (wasOpen && options?.notifyWatchers !== false) {
      this.sendToMany(this.previewWatchers, { type: "conversation_liveness", session, alive: false });
    }
  }

  private clearAgyUnsubscribedTimer(state: AgyLiveState | null): void {
    if (state === null || state.unsubscribedCloseTimer === null) return;
    clearTimeout(state.unsubscribedCloseTimer);
    state.unsubscribedCloseTimer = null;
  }

  /** 起動時に指定されたモデル・工数・モードが、いまの会話のものと違うか。 */
  private agyLaunchSettingsDiffer(
    controller: AgyTurnControllerRuntime,
    message: { session: string; model?: string; mode?: string; effort?: string },
    state: AgyLiveState | null,
  ): boolean {
    const { session, model, mode, effort } = message;
    const modelDiffers = model !== undefined && model.length > 0 && state?.lastModel !== model;
    const effortDiffers = effort !== undefined && effort.length > 0 && controller.setThoughtLevel !== undefined &&
      (controller.currentEffort?.(session) ?? state?.lastEffort ?? undefined) !== effort;
    const modeDiffers = mode !== undefined && mode.length > 0 && controller.setMode !== undefined &&
      controller.currentModeId?.(session) !== mode;
    return modelDiffers || effortDiffers || modeDiffers;
  }

  /**
   * 起動時に指定されたモデル・工数・モード（session_start の `model` / `agyEffort` / `agyMode`）へ切り替える。
   * 最初の発言より前に効かせるため、開いた応答を返す前に済ませる。失敗しても会話は開いたままにする。
   */
  private async applyAgyLaunchSettings(
    controller: AgyTurnControllerRuntime,
    message: { session: string; model?: string; mode?: string; effort?: string },
    liveState: () => AgyLiveState | null,
  ): Promise<void> {
    const { session, model, mode, effort } = message;
    let modelSwitched = false;
    if (model !== undefined && model.length > 0 && liveState()?.lastModel !== model) {
      try {
        await controller.setModel(session, model);
        modelSwitched = true;
        const state = liveState();
        if (state !== null) {
          state.lastModel = model;
          state.lastEffort = controller.currentEffort?.(session) ?? null;
        }
      } catch (modelError) {
        this.options.log?.(`agy_session_open 起動時モデル設定失敗 session=${session} model=${model}: ${String(modelError)}`);
      }
    }
    const effectiveCurrentEffort = modelSwitched
      ? controller.currentEffort?.(session)
      : (controller.currentEffort?.(session) ?? liveState()?.lastEffort ?? undefined);
    if (effort !== undefined && effort.length > 0 && controller.setThoughtLevel !== undefined &&
        liveState() !== null && effectiveCurrentEffort !== effort) {
      try {
        await controller.setThoughtLevel(session, effort);
        const state = liveState();
        if (state !== null) state.lastEffort = controller.currentEffort?.(session) ?? effort;
      } catch (effortError) {
        this.options.log?.(`agy_session_open 起動時工数設定失敗 session=${session} effort=${effort}: ${String(effortError)}`);
      }
    }
    if (mode !== undefined && mode.length > 0 && controller.setMode !== undefined &&
        liveState() !== null && controller.currentModeId?.(session) !== mode) {
      try {
        await controller.setMode(session, mode);
      } catch (modeError) {
        this.options.log?.(`agy_session_open 起動時モード設定失敗 session=${session} mode=${mode}: ${String(modeError)}`);
      }
    }
  }

  private armAgyIdleCloseTimer(
    session: string,
    actor: SessionActor,
    state: AgyLiveState,
    delayMs = this.agyIdleCloseMs,
  ): void {
    this.clearAgyUnsubscribedTimer(state);
    if (this.closed) return;
    const timer = setTimeout(() => {
      if (state.unsubscribedCloseTimer === timer) state.unsubscribedCloseTimer = null;
      if (this.closed) return;
      if (this.actors.get(session) !== actor || actor.agyLive !== state) return;
      if (state.openPromise !== null) return;
      if (actor.subscribers.size > 0) return;
      if (this.hasAgyIdleBlockers(session, actor)) {
        // 実行中ツール・保留承認・設問待ち・ターン実行中が残る間は閉じず、タイマーを張り直す。
        this.markAgyActivity(state);
        this.armAgyIdleCloseTimer(session, actor, state, Math.max(100, this.agyIdleCloseMs));
        return;
      }
      this.closeAgySession(session);
    }, delayMs);
    timer.unref?.();
    state.unsubscribedCloseTimer = timer;
  }

  private setAgyLoadedHistory(state: AgyLiveState, items: readonly ControlMessage[]): void {
    state.history = [];
    state.attachedImagePaths.clear();
    for (const item of items) {
      this.appendAgyHistory(state, item);
    }
  }

  private hasAgyImageCandidates(items: readonly ControlMessage[]): boolean {
    for (const item of items) {
      if (item.type === "chat_output" && item.role === "user" && attachmentImagePaths(item.text).length > 0) {
        return true;
      }
      if (item.type === "tool_activity" && readImagePath(item.activity) !== null) {
        return true;
      }
    }
    return false;
  }

  private async enrichAgyLoadedHistory(
    session: string,
    actor: SessionActor,
    state: AgyLiveState,
  ): Promise<void> {
    const imageService = this.options.imageService;
    if (imageService === undefined) return;
    const base = state.history.slice();
    const enriched: ControlMessage[] = [];
    const attachedPaths = new Set<string>();
    const existingImageIds = new Set<string>();
    for (const item of base) {
      if (item.type === "image_available") {
        existingImageIds.add(item.id);
        if (item.id.startsWith("att-") && item.path.length > 0) attachedPaths.add(item.path);
      }
    }
    for (const item of base) {
      if (this.actors.get(session) !== actor || actor.agyLive !== state) return;
      enriched.push(item);
      if (item.type === "chat_output" && item.role === "user") {
        if (attachmentImagePaths(item.text).length === 0) continue;
        try {
          const images = await imageService.makeAttachmentsAvailable(item.text, item.streamId);
          for (const image of images) {
            if (image.path.length > 0) attachedPaths.add(image.path);
            if (!existingImageIds.has(image.id)) {
              existingImageIds.add(image.id);
              enriched.push(image);
            }
          }
        } catch (error) {
          this.options.log?.(`Agy 履歴画像サムネ生成失敗 session=${session}: ${String(error)}`);
        }
        continue;
      }
      if (item.type === "tool_activity") {
        const imagePath = readImagePath(item.activity);
        if (imagePath === null || attachedPaths.has(imagePath)) continue;
        const imageId = `read-${item.activity.id}`;
        if (existingImageIds.has(imageId)) continue;
        try {
          const image = await imageService.makeAvailable(imagePath, imageId);
          if (image !== null) {
            existingImageIds.add(image.id);
            enriched.push(image);
          }
        } catch (error) {
          this.options.log?.(`Agy 履歴画像サムネ生成失敗 session=${session}: ${String(error)}`);
        }
      }
    }
    if (this.actors.get(session) !== actor || actor.agyLive !== state) return;
    this.setAgyLoadedHistory(state, enriched);
  }

  private enqueueAgyImages(
    session: string,
    actor: SessionActor,
    state: AgyLiveState,
    payload: ControlMessage,
  ): void {
    const imageService = this.options.imageService;
    if (imageService === undefined) return;
    const attachment =
      payload.type === "chat_output" && payload.role === "user" && attachmentImagePaths(payload.text).length > 0
        ? payload
        : null;
    const imagePath =
      payload.type === "tool_activity" && payload.activity.denial === undefined
        ? readImagePath(payload.activity)
        : null;
    if (attachment === null && imagePath === null) return;
    const isCurrent = () => this.actors.get(session) === actor && actor.agyLive === state;
    state.imageQueue = state.imageQueue.then(async () => {
      if (!isCurrent()) return;
      let images: Extract<ControlMessage, { type: "image_available" }>[];
      if (attachment !== null) {
        images = await imageService.makeAttachmentsAvailable(attachment.text, attachment.streamId);
      } else if (imagePath !== null && payload.type === "tool_activity") {
        if (state.attachedImagePaths.has(imagePath)) return;
        const imageId = `read-${payload.activity.id}`;
        if (state.history.some((m) => m.type === "image_available" && m.id === imageId)) return;
        const image = await imageService.makeAvailable(imagePath, imageId);
        images = image === null ? [] : [image];
      } else {
        return;
      }
      if (!isCurrent()) return;
      for (const image of images) {
        if (image.id.startsWith("att-") && image.path.length > 0) {
          state.attachedImagePaths.add(image.path);
        }
        this.appendAgyHistory(state, image);
        this.publishConversationEvent(session, actor, image);
      }
    }).catch((error) => this.options.log?.(`Agy 画像サムネ生成失敗 session=${session}: ${String(error)}`));
  }

  private appendAgyHistory(state: AgyLiveState, item: ControlMessage): void {
    if (item.type === "chat_output") {
      for (let i = state.history.length - 1; i >= 0; i--) {
        const prev = state.history[i];
        if (prev !== undefined && prev.type === "chat_output" && prev.streamId === item.streamId) {
          // コンテキストのマーカーは最新の測定値で上書きする。
          if (item.streamId === CODEX_CONTEXT_STREAM_ID || item.streamId === CODEX_CONTEXT_WINDOW_STREAM_ID) {
            state.history[i] = item;
            return;
          }
          // 書いている途中（eof 未達）の発言は eof:false のまま持つ。eof:true で渡すと、
          // 途中から購読した iOS が streamId を確定済みとみなし、続きのチャンクを捨てる。
          state.history[i] = {
            ...prev,
            text: prev.text + item.text,
            eof: prev.eof || item.eof,
          };
          return;
        }
      }
      state.history.push(item);
      return;
    }
    if (item.type === "tool_activity") {
      for (let i = state.history.length - 1; i >= 0; i--) {
        const prev = state.history[i];
        if (prev !== undefined && prev.type === "tool_activity" && prev.activity.id === item.activity.id) {
          state.history[i] = item;
          return;
        }
      }
      state.history.push(item);
      return;
    }
    if (item.type === "chat_stream_alias") {
      for (let i = state.history.length - 1; i >= 0; i--) {
        const prev = state.history[i];
        if (prev !== undefined && prev.type === "chat_stream_alias" && prev.streamId === item.streamId) {
          state.history[i] = item;
          return;
        }
      }
      state.history.push(item);
      return;
    }
    if (item.type === "subagent_node") {
      // 背景コマンド・子のエージェントは最新の状態だけを持つ（後から開いた端末へ、状態の変化を全部は送らない）。
      for (let i = state.history.length - 1; i >= 0; i--) {
        const prev = state.history[i];
        if (prev !== undefined && prev.type === "subagent_node" && prev.node.nodeId === item.node.nodeId) {
          state.history[i] = item;
          return;
        }
      }
      state.history.push(item);
      return;
    }
    if (item.type === "image_available") {
      if (item.id.startsWith("att-") && item.path.length > 0) {
        state.attachedImagePaths.add(item.path);
      }
      for (let i = state.history.length - 1; i >= 0; i--) {
        const prev = state.history[i];
        if (prev !== undefined && prev.type === "image_available" && prev.id === item.id) {
          state.history[i] = item;
          return;
        }
      }
      state.history.push(item);
      return;
    }
    state.history.push(item);
  }

  /** 同じ端末で新しい Claude の transcript が開かれたとき、古い履歴の購読を停止する。 */
  private rebindClaudeTail(meta: SessionMeta): void {
    const session = meta.name;
    this.options.metadataStore.put(meta);
    this.historyPageCache.delete(session);
    const actor = this.actors.get(session);
    if (!actor) return;
    for (const client of this.historyPageRequests.keys()) this.cancelHistoryPageRequests(client, session);
    for (const [client, state] of actor.subscribers) {
      actor.subscribers.set(client, { preview: state.preview, backfilling: false });
      state.cancelBackfill?.();
    }
    for (const tail of actor.backfillTails.values()) tail.stop();
    actor.backfillTails.clear();
    actor.tail?.stop();
    actor.tail = null;
    actor.replayBuffer.clear();
    if (meta.claudeCopiedFromSessionId && meta.claudeSessionId) {
      this.sendToMany(actor.subscribers.keys(), {
        type: "conversation_event", session, serverSeq: 0,
        payload: {
          type: "claude_session_copied", v: PROTOCOL_V1, session,
          previousId: meta.claudeCopiedFromSessionId, sessionId: meta.claudeSessionId,
        },
      });
    }
    if (actor.subscribers.size > 0) this.startSharedTail(session, actor, null);
  }

  private startSharedTail(session: string, actor: SessionActor, newerThanMs: number | null): void {
    const meta = this.reconciledMeta(session);
    if (meta === null) {
      // VS Code 等の外部クライアント由来会話を初めて resume すると、Hub 購読が
      // launchCore の metadata 永続化よりわずかに先行し得る。購読を保持したまま
      // metadata の出現を待ち、一覧へ戻らなくても初回表示を開始できるようにする。
      if (actor.tailRetryTimer === null && actor.subscribers.size > 0) {
        actor.tailRetryTimer = setTimeout(() => {
          actor.tailRetryTimer = null;
          if (actor.subscribers.size > 0 && actor.tail === null && actor.codexLive === null &&
            (actor.agyLive === null || actor.agyLive.freshlyOpened)) {
            this.startSharedTail(session, actor, newerThanMs);
          }
        }, 100);
        actor.tailRetryTimer.unref();
      }
      return;
    }
    actor.agent = meta.agent ?? "claude";
    if (actor.tailRetryTimer !== null) clearTimeout(actor.tailRetryTimer);
    actor.tailRetryTimer = null;
    // 新しい tail は再生を始め直す（Codex は App Server 通知と合流するため完走を信用しない）。
    actor.sharedTailCaughtUp = false;
    if (meta.agent === "agy") {
      this.startAgySharedStream(session, actor, meta.cwd, meta.providerSessionId ?? null);
      return;
    }
    if (meta.agent === "codex" && meta.providerSessionId) {
      this.startCodexSharedStream(session, actor, meta.cwd, meta.providerSessionId, newerThanMs);
      return;
    }
    if (this.options.tailFactory === undefined) return;
    // 新しい共有 tail は既存ノードを頭から配り直す（別の transcript へ切り替わった場合の古い状態も捨てる）。
    actor.latestSubagentNodes.clear();
    let current: HubTail | null = null;
    const tail = this.options.tailFactory(
      (payload) => {
        this.publishConversationEvent(session, actor, payload);
        if (current !== null && actor.tail === current &&
          payload.type === "chat_output" && payload.streamId === HISTORY_DONE_STREAM_ID) {
          actor.sharedTailCaughtUp = true;
          // 履歴の後に今の作業フォルダを 1 回配る（session-workdir-change）。
          this.publishCurrentCwd(session, actor);
        }
      },
      undefined,
      (event) => this.handleClaudeTurnLifecycle(session, actor, event),
    );
    actor.tail = tail;
    current = tail;
    tail.open(
      meta.cwd, meta.providerSessionId ?? meta.claudeSessionId ?? null,
      newerThanMs, meta.agent ?? "claude", meta.executionRoute === "api",
    );
  }

  private startAgySharedStream(
    session: string,
    actor: SessionActor,
    cwd: string,
    providerSessionId: string | null,
  ): void {
    actor.agent = "agy";
    for (const subState of actor.subscribers.values()) {
      subState.backfilling = true;
    }
    const controller = this.ensureAgyTurnController();
    this.closeAgySessionInMissingWorktree(session);
    const existing = actor.agyLive;
    if (existing !== null && existing.openPromise !== null) {
      existing.freshlyOpened = false;
      this.markAgyActivity(existing);
      this.clearAgyUnsubscribedTimer(existing);
      return;
    }
    if (existing !== null && existing.freshlyOpened) {
      existing.freshlyOpened = false;
      this.markAgyActivity(existing);
      this.clearAgyUnsubscribedTimer(existing);
      if (
        this.openAgySessions.has(session) &&
        (controller.hasSession(session) || controller.canReconnect?.(session) === true)
      ) {
        this.finishAgyBackfill(session, actor, existing);
        return;
      }
    }
    if (
      existing !== null &&
      existing.phase === "live" &&
      this.openAgySessions.has(session) &&
      (controller.hasSession(session) || controller.canReconnect?.(session) === true)
    ) {
      this.markAgyActivity(existing);
      this.clearAgyUnsubscribedTimer(existing);
      this.finishAgyBackfill(session, actor, existing);
      return;
    }
    this.clearAgyUnsubscribedTimer(existing);
    const state: AgyLiveState = {
      phase: "opening",
      providerSessionId,
      history: [],
      buffered: [],
      lastModel: null,
      lastEffort: null,
      commands: [],
      title: this.options.metadataStore.get(session)?.title ?? null,
      updatedAt: this.now(),
      lastActivityMs: 0,
      lastActivitySeq: 0,
      freshlyOpened: false,
      openPromise: null,
      unsubscribedCloseTimer: null,
      imageQueue: Promise.resolve(),
      attachedImagePaths: new Set(),
    };
    this.markAgyActivity(state);
    actor.agyLive = state;
    const openPromise = controller
      .openSession({
        session,
        cwd: this.agyOpenCwd(session, cwd),
        ...(providerSessionId !== null && providerSessionId.length > 0
          ? { providerSessionId }
          : {}),
      })
      .then(
        async (opened) => {
          try {
            if (this.actors.get(session) !== actor || actor.agyLive !== state) {
              if (this.actors.get(session) !== actor) {
                this.openAgySessions.delete(session);
                controller.closeSession(session);
              }
              return;
            }
            this.openAgySessions.add(session);
            state.providerSessionId = opened.providerSessionId;
            state.updatedAt = this.now();
            this.markAgyActivity(state);
            if (opened.title !== undefined) {
              const normalized = normalizeAgyTitle(opened.title);
              if (normalized.length > 0) state.title = normalized;
            }
            this.recordAgyMetaUpdate(session, {
              ...(state.title !== null ? { title: state.title } : {}),
              updatedAt: state.updatedAt,
            });
            this.setAgyLoadedHistory(state, opened.history);
            if (this.options.imageService !== undefined && this.hasAgyImageCandidates(state.history)) {
              await this.enrichAgyLoadedHistory(session, actor, state);
              if (this.actors.get(session) !== actor || actor.agyLive !== state) return;
            }
            const model =
              opened.config?.model?.currentValue ??
              opened.config?.currentModelId ??
              controller.currentModelId?.(session) ??
              null;
            if (typeof model === "string" && model.length > 0) state.lastModel = model;
            const effort =
              opened.config?.thoughtLevel?.currentValue ??
              controller.currentEffort?.(session) ??
              null;
            if (typeof effort === "string" && effort.length > 0) state.lastEffort = effort;
            if (state.openPromise === openPromise) state.openPromise = null;
            this.markAgyActivity(state);
            if (actor.subscribers.size === 0) {
              state.phase = "live";
              this.flushAgyBufferedIntoHistory(session, actor, state);
              this.restoreAgyPendingQuestions(session, actor, opened.pendingQuestions);
              this.scheduleAgyIdleClose(session);
              return;
            }
            this.finishAgyBackfill(session, actor, state);
            this.restoreAgyPendingQuestions(session, actor, opened.pendingQuestions);
          } finally {
            if (state.openPromise === openPromise) state.openPromise = null;
          }
        },
        (error) => {
          if (state.openPromise === openPromise) state.openPromise = null;
          if (this.actors.get(session) !== actor || actor.agyLive !== state) return;
          this.options.log?.(`Agy openSession 失敗 session=${session}: ${String(error)}`);
          this.clearAgyUnsubscribedTimer(state);
          actor.agyLive = null;
          function* recipients(): IterableIterator<object> {
            for (const [subscriber, subState] of actor.subscribers) {
              subState.backfilling = false;
              yield subscriber;
            }
          }
          this.sendToMany(recipients(), {
            type: "conversation_event",
            session,
            serverSeq: 0,
            payload: {
              type: "chat_output",
              v: PROTOCOL_V1,
              streamId: "pc:history-cancelled",
              role: "system",
              text: "",
              eof: true,
            },
          });
        },
      );
    state.openPromise = openPromise;
  }

  private finishAgyBackfill(session: string, actor: SessionActor, state: AgyLiveState): void {
    for (const [subscriber, subState] of actor.subscribers) {
      delete subState.agyTerminalWarningSent;
      this.sendAgyHistoryToClient(subscriber, session, state);
      subState.backfilling = false;
    }
    state.phase = "live";
    const buffered = state.buffered.splice(0);
    for (const item of buffered) {
      this.appendAgyHistory(state, item);
      this.publishConversationEvent(session, actor, item);
      this.enqueueAgyImages(session, actor, state, item);
    }
    this.warnAgyTerminalPresence(session, actor);
  }

  /**
   * 開いている間に溜めたものを、配らずに履歴へ入れる（読む人がまだ居ないとき）。
   * 子のエージェント・背景コマンドの状態は、数（会話一覧の「エージェント N」）にも反映する。
   */
  private flushAgyBufferedIntoHistory(session: string, actor: SessionActor, state: AgyLiveState): void {
    for (const item of state.buffered.splice(0)) {
      this.appendAgyHistory(state, item);
      this.noteSubagentNode(session, actor, item);
      this.enqueueAgyImages(session, actor, state, item);
    }
  }

  private sendAgyHistoryToClient(client: object, session: string, state: AgyLiveState): void {
    this.sendTo(client, {
      type: "conversation_event",
      session,
      serverSeq: 0,
      payload: {
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: HISTORY_BEGIN_STREAM_ID,
        role: "system",
        text: "",
        eof: true,
      },
    });
    // iOS はモデル変更時に上限を消すため、モデルをコンテキストのマーカーより先に送る。
    if (state.lastModel !== null && state.lastModel.length > 0) {
      this.sendTo(client, {
        type: "conversation_event",
        session,
        serverSeq: 0,
        payload: codexModelMarker(state.lastModel),
      });
    }
    if (state.lastEffort !== null && state.lastEffort.length > 0) {
      this.sendTo(client, {
        type: "conversation_event",
        session,
        serverSeq: 0,
        payload: {
          type: "chat_output",
          v: PROTOCOL_V1,
          streamId: EFFORT_STREAM_ID,
          role: "system",
          text: state.lastEffort,
          eof: true,
        },
      });
    }
    for (const item of state.history) {
      this.sendTo(client, {
        type: "conversation_event",
        session,
        serverSeq: 0,
        payload: item,
      });
    }
    this.sendTo(client, {
      type: "conversation_event",
      session,
      serverSeq: 0,
      payload: {
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: HISTORY_DONE_STREAM_ID,
        role: "system",
        text: "",
        eof: true,
      },
    });
  }

  private handleAgyChatItem(session: string, payload: ControlMessage): void {
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    const state = actor.agyLive;
    if (state !== null && state.phase === "opening") {
      this.markAgyActivity(state);
      state.buffered.push(payload);
      return;
    }
    if (state !== null) {
      state.updatedAt = this.now();
      this.markAgyActivity(state);
      this.appendAgyHistory(state, payload);
    }
    this.publishConversationEvent(session, actor, payload);
    if (state !== null) {
      this.enqueueAgyImages(session, actor, state, payload);
    }
    if (state === null || state.phase !== "live" || actor.subscribers.size > 0) return;
    if (this.hasAgyIdleBlockers(session, actor)) return;
    // ツール完了・子エージェント完了・ターン外活動など、未購読ライブ会話でのアクティビティを受けたら
    // アイドル自動終了タイマーを最新時刻から張り直す（ブロッカーが無ければ agyIdleCloseMs 後に閉じる）。
    if (
      payload.type === "tool_activity" ||
      (payload.type === "subagent_node" && payload.node.status !== "running") ||
      state.unsubscribedCloseTimer !== null
    ) {
      this.scheduleAgyIdleClose(session);
    }
  }

  private startCodexSharedStream(
    session: string,
    actor: SessionActor,
    cwd: string,
    threadId: string,
    newerThanMs: number | null,
  ): void {
    const archiveLock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
    if (archiveLock === null) {
      actor.tailRetryTimer = setTimeout(() => {
        actor.tailRetryTimer = null;
        if (!this.shuttingDown && actor.subscribers.size > 0 && actor.codexLive === null) {
          this.startSharedTail(session, actor, newerThanMs);
        }
      }, 250);
      actor.tailRetryTimer.unref();
      return;
    }
    if (this.codexArchiveWriteError(threadId, session) !== undefined) {
      archiveLock?.release();
      return;
    }
    const attachedImagePaths = new Set<string>();
    for (const { payload } of actor.replayBuffer) {
      if (payload.type === "image_available" && payload.id.startsWith("att-")) {
        attachedImagePaths.add(payload.path);
      }
    }
    const state: CodexLiveState = {
      threadId,
      confirmedPermissions: null,
      permissionsFromBootstrap: false,
      rolloutStarted: false,
      phase: "backfill",
      snapshotReady: false,
      historyDone: false,
      initialItemIds: new Set(),
      initialContentCounts: new Map(),
      reasoningHistory: [],
      legacyReasoningTurnIds: new Set(),
      reasoningCompletedAt: new Map(),
      reasoningRows: new Map(),
      rolloutReasoningTurnIds: new Set(),
      rolloutReasoningIds: new Set(),
      rolloutUnstableReasoningTurnIds: new Set(),
      buffered: [],
      toolIdsBeforeLive: new Set(),
      seenItemIds: new Set(),
      publishedContentCounts: new Map(),
      imageQueue: Promise.resolve(),
      attachedImagePaths,
      scanContentCounts: new Map(),
      fallbackBaselineCounts: new Map(),
      newerThanMs,
      disconnected: false,
      lastModel: null,
      subscribedModel: null,
      scanLastModel: null,
      subscribedCollaborationMode: null,
      lastCollaborationMode: null,
    };
    actor.codexLive = state;
    // 履歴表示は rollout だけで完結する。App Server の購読（daemon 起動・接続・thread/resume・
    // 履歴スナップショット。巨大 thread では items/list が 3 秒で timeout してから復旧接続へ進む）
    // の完了を待ってから rollout を開くと、その間 iOS は「会話を読み込み中…」のまま止まって
    // 見える。rollout の backfill を先に始め、購読は並行して確立する。境界照合（flushCodexBuffer）
    // は history-done と snapshot の両方が揃った時点で行う（順序不定）。
    this.openCodexRollout(session, actor, cwd, threadId, newerThanMs);
    const controller = this.ensureCodexTurnController();
    const subscribe = controller.subscribeSession;
    if (subscribe === undefined) {
      archiveLock?.release();
      this.degradeCodexToFallback(session, actor, state, null);
      return;
    }
    void subscribe.call(controller, { session, threadId, cwd }).then(
      (snapshot) => {
        archiveLock?.release();
        if (actor.codexLive !== state || actor.subscribers.size === 0) return;
        state.initialItemIds = snapshot.itemIds;
        state.initialContentCounts = snapshot.contentCounts;
        for (const id of snapshot.toolIds ?? []) state.toolIdsBeforeLive.add(id);
        state.reasoningHistory = snapshot.reasoningHistory ?? [];
        state.legacyReasoningTurnIds = snapshot.legacyReasoningTurnIds ?? new Set();
        state.reasoningCompletedAt = snapshot.reasoningCompletedAt ?? new Map();
        state.activeReasoningTurnId = snapshot.activeTurnId;
        // 会話を開いていない間の /model や設定変更は thread/settings/updated が誰にも届かない。
        // resume 応答の現在モデルを backfill 完了後に配信し、開き直しで表示を実体へ揃える。
        state.subscribedModel = snapshot.model ?? null;
        state.subscribedCollaborationMode = snapshot.collaborationMode ?? null;
        if (!snapshot.liveSubscribed) {
          this.options.log?.(
            `Codex App Server の履歴スナップショットが読めない（turn 前の未materialize か履歴読み取り失敗）ため、rollout fallbackへ移行 session=${session} thread=${threadId}` +
            (snapshot.liveSubscriptionError ? `（理由: ${snapshot.liveSubscriptionError}）` : ""),
          );
          this.degradeCodexToFallback(session, actor, state, null);
          return;
        }
        state.snapshotReady = true;
        if (state.historyDone) this.finishCodexBackfill(session, actor, state);
      },
      (error) => {
        archiveLock?.release();
        if (actor.codexLive !== state || actor.subscribers.size === 0) return;
        this.degradeCodexToFallback(
          session, actor, state, `Codex App Server 購読失敗、rollout fallback へ移行: ${String(error)}`,
        );
      },
    );
  }

  /**
   * 購読が成立しない（未materialize・履歴読み取り失敗・購読エラー）と分かった時点で、既に開いて
   * いる rollout tail をそのまま一次ソースに降格する。tail を開き直すと履歴を頭から二重再生する
   * ため再利用する（接続断と同じ扱い: history-done で fallback-live へ、到達済みなら即座に）。
   */
  private degradeCodexToFallback(
    session: string,
    actor: SessionActor,
    state: CodexLiveState,
    logMessage: string | null,
  ): void {
    if (logMessage !== null) this.options.log?.(logMessage);
    state.disconnected = true;
    state.buffered = state.buffered.filter((item) => item.payload.type === "codex_reasoning_summary");
    if (state.phase === "backfill" && state.historyDone) this.finishCodexBackfill(session, actor, state);
    else if (!state.rolloutStarted && state.confirmedPermissions === null && !this.codexBootstrapPermissions.has(session)) {
      this.publishCodexConfirmedPermissions(session);
    }
  }

  /** backfill 完了（history-done）と購読の確定（snapshot または fallback）が揃った時点の切り替え。 */
  private finishCodexBackfill(session: string, actor: SessionActor, state: CodexLiveState): void {
    // 履歴末尾の turn_context より新しい設定変更（turn 未実行）は rollout に無い。
    // 購読時の thread モデルで上書きする（同値なら畳む）。fallback でも resume が
    // 成立していれば同じ。
    const subscribedModel = state.subscribedModel;
    state.subscribedModel = null;
    if (state.disconnected) {
      // fallback 確定前に届いた App Server item は、この継続 rollout と同じ内容を
      // 別 streamId で持ち得る。rollout を唯一の一次ソースにした時点で破棄し、
      // history 完了時に flush して会話全体を二重表示しない。
      for (const item of state.buffered) {
        if (item.payload.type === "codex_reasoning_summary") this.publishCodexReasoning(session, actor, state, item.payload);
      }
      state.buffered.length = 0;
      state.phase = "fallback-live"; // この tail は既に同じ EOF 境界にいるので継続利用する。
    } else {
      this.applyCodexReasoningHistory(session, actor, state);
      this.flushCodexBuffer(session, actor, state);
      state.phase = "live";
      // 本文は以後 App Server のみを採用するが、rollout tail 自体は lifecycle の
      // 副監視として残す。ここで止めると、後続 turn の App Server `turn/completed`
      // 欠落時に terminal event（task_complete / turn_aborted）を観測できず、
      // 処理中状態を自己修復できない。
    }
    state.reasoningHistory = [];
    state.reasoningCompletedAt = new Map();
    state.legacyReasoningTurnIds = new Set();
    state.rolloutReasoningIds.clear();
    state.rolloutReasoningTurnIds.clear();
    state.rolloutUnstableReasoningTurnIds.clear();
    this.publishCodexConfirmedPermissions(session);
    this.publishCodexModelMarker(session, actor, state, subscribedModel);
    // 履歴の後に今の作業フォルダを 1 回配る（session-workdir-change）。
    this.publishCurrentCwd(session, actor);
    // thread の現在の collaboration mode（controller が把握している場合）。履歴（task_started）由来の値は
    // iOS が採用しないので、実体はここで 1 回配る（codex-plan-mode）。
    const subscribedCollaborationMode = state.subscribedCollaborationMode;
    state.subscribedCollaborationMode = null;
    if (subscribedCollaborationMode !== null) {
      state.lastCollaborationMode = subscribedCollaborationMode;
      this.publishCodexMarker(session, CODEX_COLLABORATION_MODE_STREAM_ID, subscribedCollaborationMode);
    }
  }

  private openCodexRollout(
    session: string,
    actor: SessionActor,
    cwd: string,
    threadId: string | null,
    newerThanMs: number | null,
  ): void {
    if (this.options.tailFactory === undefined) return;
    const state = actor.codexLive;
    if (state === null) return;
    let tail: HubTail | null = null;
    tail = this.options.tailFactory(
      (payload) => {
        if (actor.codexLive !== state) return;
        // 配る・配らない（phase）に関係なく、rollout に書かれた発話の印は見る（codex-echo-settle）。
        this.noteCodexUserEcho(session, actor, payload);
        if (payload.type === "codex_reasoning_summary") {
          if (state.phase === "backfill") {
            state.rolloutReasoningTurnIds.add(payload.turnId);
            state.rolloutReasoningIds.add(payload.id);
            if (isCodexRolloutFallbackIdentity(payload)) state.rolloutUnstableReasoningTurnIds.add(payload.turnId);
          } else if (isCodexRolloutFallbackIdentity(payload) && [...state.reasoningRows.values()].some((row) =>
            row.turnId === payload.turnId && row.state !== "remove" && !isCodexRolloutFallbackIdentity(row))) {
            return;
          }
          this.publishCodexReasoning(session, actor, state, payload);
          return;
        }
        state.rolloutStarted = true;
        const isHistoryDone = payload.type === "chat_output" && payload.streamId === HISTORY_DONE_STREAM_ID;
        const contentKey = chatContentKey(payload);
        const isModelMarker = payload.type === "chat_output" && payload.streamId === CODEX_MODEL_STREAM_ID;

        // rollout の turn_context は「その turn で実際に使ったモデル」の唯一の記録。live 中も
        // fallback 中も本文とは独立に通し、App Server 通知（onModel）と同値なら畳む。
        // token 系 marker は App Server の tokenUsage と意味が異なるため従来どおり混ぜない。
        if (isModelMarker && state.phase !== "backfill") {
          if (state.phase === "fallback-scan") {
            // 再走査は履歴を頭から読み直す。旧 turn のモデルを一度配って戻すのではなく、
            // 走査完了時に最後の値だけを配る。
            state.scanLastModel = payload.text;
            return;
          }
          this.publishCodexModelMarker(session, actor, state, payload.text);
          return;
        }

        if (state.phase === "live") {
          // 正常時の live 本文は App Server のみ。ただし、切り替わるまでに終わっていたカードの行をいま読んだなら、ここで補う。
          if (payload.type === "tool_activity" && state.toolIdsBeforeLive.has(payload.activity.id)) {
            this.publishCodexContent(session, actor, state, payload);
          }
          return;
        }

        if (state.phase === "fallback-scan") {
          if (isHistoryDone) {
            state.phase = "fallback-live";
            this.publishCodexModelMarker(session, actor, state, state.scanLastModel);
            state.scanLastModel = null;
            return; // 通常 backfill の pc:history-done を再送しない。
          }
          if (contentKey === null) return; // fallback の model/token marker は controller 系統と混ぜない。
          const occurrence = (state.scanContentCounts.get(contentKey) ?? 0) + 1;
          state.scanContentCounts.set(contentKey, occurrence);
          if (occurrence <= (state.fallbackBaselineCounts.get(contentKey) ?? 0)) return;
          this.publishCodexContent(session, actor, state, payload);
          return;
        }

        if (state.phase === "fallback-live") {
          if (contentKey !== null) this.publishCodexContent(session, actor, state, payload);
          return;
        }

        // rollout を EOF まで読みつつ、App Server 購読は並行して確立し通知を buffer する。
        // resume 応答の item ID / content occurrence を境界スナップショットとして使い、
        // 両方が揃った時点で rollout にまだ無い buffered item だけを flush する。event_msg
        // 自体には item ID が無いため、同文は Set ではなく occurrence count で照合する。
        // snapshot がまだなら backfill のまま留まり、EOF 以降に rollout へ追記された行も
        // この経路で配信する（snapshot 側の occurrence と後で照合されるので重複しない）。
        this.publishConversationEvent(session, actor, payload);
        if (contentKey !== null) incrementCount(state.publishedContentCounts, contentKey);
        if (isModelMarker) state.lastModel = payload.text;
        if (!isHistoryDone) return;
        state.historyDone = true;
        if (state.snapshotReady || state.disconnected) this.finishCodexBackfill(session, actor, state);
      },
      (event) => {
        if (actor.codexLive !== state || event.state !== "done") return;
        if (state.disconnected) {
          for (const previous of state.reasoningRows.values()) {
            if (previous.turnId === event.turnId && previous.state !== "complete") {
              this.publishCodexReasoning(session, actor, state, { ...previous, state: "remove", paragraphs: [] });
            }
          }
        }
        if (this.codexTurnController?.reconcileCompletedTurn?.(session, event.turnId) === true) {
          this.options.log?.(
            `Codex rollout terminal event で処理完了を補完 session=${session} turn=${event.turnId}`,
          );
          // 補完した turn の終わり方も rollout から回収して知らせる（この後で最後の購読者が離れて thread が閉じると、
          // App Server の turn/completed は届かない）。後から turn/completed が届いても turn id で 1 回にまとまる。
          const { outcome, turnId, errorKind, spendScope, errorMessage } = event;
          if (outcome !== undefined) {
            this.handleCodexTurnOutcomePush(session, { status: outcome, turnId, errorKind, spendScope, errorMessage }, true);
          }
        }
      },
    );
    actor.tail = tail;
    tail.open(cwd, threadId, newerThanMs, "codex");
  }

  private handleCodexChatItem(session: string, itemId: string, payload: ControlMessage): void {
    const actor = this.actors.get(session);
    const state = actor?.codexLive;
    if (actor === undefined || state == null || actor.subscribers.size === 0) return;
    if (payload.type === "codex_reasoning_summary") {
      if (state.phase === "backfill") state.buffered.push({ itemId, payload });
      else this.publishCodexReasoning(session, actor, state, payload);
      return;
    }
    if (state.seenItemIds.has(itemId)) return;
    state.seenItemIds.add(itemId);
    // subscribe 自体は接続を保持していても、未materialize thread は thread/resume が
    // 成立しておらず live 通知の完全性を保証できない。fallback 選択後は rollout だけを
    // 一次ソースにし、運良く届いた App Server item を backfill buffer へ混ぜて重複させない。
    if (state.disconnected) return;
    if (state.phase === "backfill") {
      // 画像以外の tool_activity は buffer せず捨てる。履歴は rollout（backfill）側が同じカードを
      // 供給するのが正で、旧形式の会話では live 由来と rollout 由来のカードの id が一致しないため
      // snapshot occurrence 照合に混ぜると開くたびに重複しうる。live へ切り替わるまでに rollout から
      // 読めなかったカードは、後から届いた同じ id の行で補う（openCodexRollout）。
      // 画像の id は両系統で同じなので、境界での欠落を buffer + occurrence 照合で補完できる。
      // 実行されなかった操作も捨てない。rollout ではスクリプト全体のカードになり、番号が合わないことがある（codex-auto-review）。
      if (payload.type === "tool_activity" && payload.activity.name !== "Read") {
        state.toolIdsBeforeLive.add(payload.activity.id);
        if (payload.activity.denial === undefined) return;
      }
      state.buffered.push({ itemId, payload });
      return;
    }
    if (state.phase === "live") this.publishCodexContent(session, actor, state, payload);
    // fallback 中は上の disconnected guard で、遅着した旧接続通知を破棄する。
  }

  private flushCodexBuffer(session: string, actor: SessionActor, state: CodexLiveState): void {
    const remainingSnapshotCounts = new Map(state.initialContentCounts);
    const rolloutPostSnapshotCounts = new Map<string, number>();
    for (const [key, rolloutCount] of state.publishedContentCounts) {
      const snapshotCount = remainingSnapshotCounts.get(key) ?? 0;
      const remaining = Math.max(0, snapshotCount - rolloutCount);
      if (remaining === 0) remainingSnapshotCounts.delete(key);
      else remainingSnapshotCounts.set(key, remaining);
      const postSnapshotCount = Math.max(0, rolloutCount - snapshotCount);
      if (postSnapshotCount > 0) rolloutPostSnapshotCounts.set(key, postSnapshotCount);
    }
    for (const item of state.buffered) {
      if (item.payload.type === "codex_reasoning_summary") {
        const row = item.payload;
        if ((state.rolloutUnstableReasoningTurnIds.has(row.turnId) || state.legacyReasoningTurnIds.has(row.turnId)) &&
          row.turnId !== state.activeReasoningTurnId && !state.reasoningRows.has(row.id)) continue;
        this.publishCodexReasoning(session, actor, state, item.payload);
        continue;
      }
      const key = chatContentKey(item.payload);
      const isSnapshotItem = state.initialItemIds.has(item.itemId);
      // snapshot item は rollout がその content occurrence まで含んでいれば重複。含まなければ
      // resume と rollout flush の時間差なので App Server item で欠落を補完する。
      if (isSnapshotItem && key !== null && (remainingSnapshotCounts.get(key) ?? 0) === 0) continue;
      if (isSnapshotItem && key !== null) {
        const remaining = (remainingSnapshotCounts.get(key) ?? 0) - 1;
        if (remaining <= 0) remainingSnapshotCounts.delete(key);
        else remainingSnapshotCounts.set(key, remaining);
      }
      // resume snapshot の後に App Server から届いた item も、rollout が EOF までに
      // 同じ occurrence を取り込んでいれば既に配信済み。snapshot 以前の同文だけでは
      // 新着を消さないよう、rolloutCount - snapshotCount の超過分だけを消費する。
      if (!isSnapshotItem && key !== null) {
        const covered = rolloutPostSnapshotCounts.get(key) ?? 0;
        if (covered > 0) {
          if (covered === 1) rolloutPostSnapshotCounts.delete(key);
          else rolloutPostSnapshotCounts.set(key, covered - 1);
          continue;
        }
      }
      this.publishCodexContent(session, actor, state, item.payload);
    }
    state.buffered.length = 0;
  }

  private applyCodexReasoningHistory(session: string, actor: SessionActor, state: CodexLiveState): void {
    // 差分購読に以前の接続の暫定要約が残っていれば、現在のターンだけを保留して履歴で照合する。
    const preceding = new Map<string, CodexReasoningSummaryMessage>();
    for (const event of actor.replayBuffer) {
      if (event.payload.type === "codex_reasoning_summary") preceding.set(event.payload.id, event.payload);
    }
    const activeTurnId = state.activeReasoningTurnId;
    const terminalTurnIds = new Set(state.rolloutReasoningTurnIds);
    const comparedTurnIds = new Set([...preceding.values()].filter((row) => row.state !== "complete").map((row) => row.turnId));
    // 両方の ID を照合できないターンは、一方の履歴に揃える。
    for (const row of state.reasoningHistory) {
      if (state.rolloutUnstableReasoningTurnIds.has(row.turnId) ||
        (state.legacyReasoningTurnIds.has(row.turnId) && state.rolloutReasoningTurnIds.has(row.turnId))) continue;
      const at = state.reasoningCompletedAt.get(row.id);
      if (!state.reasoningRows.has(row.id) && state.newerThanMs !== null && row.turnId !== activeTurnId &&
        !comparedTurnIds.has(row.turnId) && (at === undefined || at <= state.newerThanMs)) continue;
      terminalTurnIds.add(row.turnId);
      const rollout = state.reasoningRows.get(row.id);
      if (rollout === undefined && state.rolloutReasoningIds.has(row.id)) continue;
      this.publishCodexReasoning(session, actor, state, rollout === undefined ? row : { ...row, beforeStreamId: rollout.beforeStreamId });
    }
    for (const row of preceding.values()) {
      if (state.reasoningRows.has(row.id) || state.rolloutReasoningIds.has(row.id) || row.state === "remove") continue;
      if (row.turnId === activeTurnId) continue;
      if (row.state === "complete" && !terminalTurnIds.has(row.turnId)) continue;
      this.publishCodexReasoning(session, actor, state, { ...row, paragraphs: [], state: "remove" });
    }
    state.reasoningHistory = [];
  }

  private publishCodexReasoning(
    session: string, actor: SessionActor, state: CodexLiveState, row: CodexReasoningSummaryMessage,
  ): void {
    const previous = state.reasoningRows.get(row.id);
    if (row.state !== "remove" && isCodexReasoningSummarySuppressed(state.threadId, row.turnId)) return;
    if (previous?.state === "complete" && (row.state === "receiving" || row.state === "paused")) return;
    if (previous?.state === row.state && previous.beforeStreamId === row.beforeStreamId &&
      previous.paragraphs.length === row.paragraphs.length &&
      previous.paragraphs.every((text, index) => text === row.paragraphs[index])) return;
    if (state.reasoningRows.size >= this.replayLimit && previous === undefined) {
      for (const [id, oldest] of state.reasoningRows) {
        if (oldest.state !== "complete" && oldest.state !== "remove") continue;
        state.reasoningRows.delete(id);
        break;
      }
    }
    state.reasoningRows.set(row.id, row);
    this.publishConversationEvent(session, actor, row);
  }

  private codexSessionMatchesThread(session: string, threadId: string): boolean {
    const meta = this.options.metadataStore.get(session);
    return meta?.agent === "codex" && (meta.providerSessionId ?? meta.claudeSessionId) === threadId;
  }

  private sendCodexConfirmedPermissions(client: object, session: string, actor: SessionActor): void {
    const state = actor.codexLive;
    const subscription = actor.subscribers.get(client);
    if (state === null || subscription?.preview !== true ||
        !this.codexSessionMatchesThread(session, state.threadId)) return;
    const candidate = this.codexBootstrapPermissions.get(session);
    const bootstrap = candidate?.threadId === state.threadId ? candidate.snapshot : undefined;
    // 最初のターンまでは rollout が無く、共有 tail と途中参加の tail のどちらにも EOF が来ない。
    // 共有履歴が流れ始める前は、作成元購読の現在値か、制御接続で未確認と分かった結果を先に添える。
    const beforeFirstRollout = !state.rolloutStarted &&
      (state.permissionsFromBootstrap || bootstrap !== undefined || (state.disconnected && state.confirmedPermissions === null));
    const snapshot = state.confirmedPermissions ?? bootstrap ?? { state: "unconfirmed" as const };
    // 履歴取り込み中でも、既に配った表示値は切断時に直ちに消す。
    if (snapshot.state !== "disconnected" &&
        (state.phase === "backfill" || subscription.backfilling) && !beforeFirstRollout) return;
    this.sendTo(client, {
      type: "conversation_event", session, serverSeq: 0,
      payload: { type: "codex_confirmed_permissions", v: PROTOCOL_V1, session, ...snapshot },
    });
  }

  private publishCodexConfirmedPermissions(session: string): void {
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    for (const client of actor.subscribers.keys()) this.sendCodexConfirmedPermissions(client, session, actor);
  }

  private recordCodexConfirmedPermissions(
    session: string,
    threadId: string,
    snapshot: CodexConfirmedPermissions,
    fromBootstrap = false,
  ): void {
    const state = this.actors.get(session)?.codexLive;
    if (state?.threadId !== threadId || !this.codexSessionMatchesThread(session, threadId) ||
        (state.permissionsFromBootstrap === fromBootstrap &&
          JSON.stringify(state.confirmedPermissions) === JSON.stringify(snapshot))) return;
    state.permissionsFromBootstrap = fromBootstrap;
    state.confirmedPermissions = snapshot;
    this.codexBootstrapPermissions.delete(session);
    this.publishCodexConfirmedPermissions(session);
  }

  private handleCodexDisconnect(session: string, error: Error): void {
    const actor = this.actors.get(session);
    const state = actor?.codexLive;
    if (actor === undefined || state == null || actor.subscribers.size === 0) return;
    if (state.confirmedPermissions !== null) {
      this.recordCodexConfirmedPermissions(session, state.threadId, { state: "disconnected" });
    }
    const logMessage = `Codex App Server 接続断、rollout fallback へ移行: ${String(error)}`;
    if (state.phase === "backfill") {
      // backfill 中（snapshot 待ちを含む）の切断は、開いている rollout tail をそのまま一次ソースにする。
      this.degradeCodexToFallback(session, actor, state, logMessage);
      return;
    }
    this.options.log?.(logMessage);
    state.disconnected = true;
    if (state.phase !== "live") return;
    const meta = this.options.metadataStore.get(session);
    if (meta === null) return;
    this.startCodexFallbackRescan(
      session, actor, meta.cwd, meta.providerSessionId ?? meta.claudeSessionId ?? null, state.newerThanMs,
    );
  }

  /**
   * live 移行後の接続断: rollout を共有 tail と同じ起点から再走査し、配信済み本文を occurrence 照合で
   * 除外して継続する（起点より前の行は状態だけ進めて出さない＝基準の数え方と範囲を揃える）。
   */
  private startCodexFallbackRescan(
    session: string,
    actor: SessionActor,
    cwd: string,
    threadId: string | null,
    newerThanMs: number | null,
  ): void {
    const state = actor.codexLive;
    if (state === null) return;
    actor.tail?.stop();
    state.phase = "fallback-scan";
    state.disconnected = true;
    state.buffered.length = 0;
    state.scanContentCounts.clear();
    state.scanLastModel = null;
    state.fallbackBaselineCounts = new Map(state.publishedContentCounts);
    this.openCodexRollout(session, actor, cwd, threadId, newerThanMs);
  }

  private publishCodexContent(
    session: string,
    actor: SessionActor,
    state: CodexLiveState,
    payload: ControlMessage,
  ): void {
    const key = chatContentKey(payload);
    if (key !== null) incrementCount(state.publishedContentCounts, key);
    if (payload.type === "tool_activity") state.toolIdsBeforeLive.delete(payload.activity.id);
    this.publishConversationEvent(session, actor, payload);
    const imageService = this.options.imageService;
    if (imageService === undefined) return;
    const imagePath = payload.type === "tool_activity" ? readImagePath(payload.activity) : null;
    const attachment = payload.type === "chat_output" && payload.role === "user" ? payload : null;
    if (attachment === null && imagePath === null) return;
    const isCurrent = () => this.actors.get(session) === actor && actor.codexLive === state && actor.subscribers.size > 0;
    state.imageQueue = state.imageQueue.then(async () => {
      if (!isCurrent()) return;
      let images: Extract<ControlMessage, { type: "image_available" }>[];
      if (attachment !== null) {
        images = await imageService.makeAttachmentsAvailable(attachment.text, attachment.streamId);
      } else if (imagePath !== null && payload.type === "tool_activity") {
        // 先行する添付の結果を待つ。添付が失敗した場合は閲覧側でサムネ生成を再試行できる。
        if (state.attachedImagePaths.has(imagePath)) return;
        const image = await imageService.makeAvailable(imagePath, `read-${payload.activity.id}`);
        images = image === null ? [] : [image];
      } else return;
      if (!isCurrent()) return;
      for (const image of images) this.publishConversationEvent(session, actor, image);
    }).catch((error) => this.options.log?.(`Codex 画像サムネ生成失敗 session=${session}: ${String(error)}`));
  }

  /** 作業フォルダの変更の押さえの期限（WORKDIR_CHANGE_LEASE_MS の説明を参照）。 */
  private static readonly WORKDIR_CHANGE_LEASE_MS = WORKDIR_CHANGE_LEASE_MS;
  /** end が先に届いた token を覚えておく時間（begin の依頼が hub で詰まっていた分の遅れを吸う）。 */
  private static readonly ENDED_WORKDIR_TOKEN_TTL_MS = 120_000;
  /** end が先に届いた token（→ 覚えた時刻 ms）。 */
  private readonly endedWorkdirTokens = new Map<string, number>();

  private rememberEndedWorkdirToken(token: string): void {
    const now = this.nowMs();
    for (const [old, at] of this.endedWorkdirTokens) {
      if (now - at > SessionHub.ENDED_WORKDIR_TOKEN_TTL_MS) this.endedWorkdirTokens.delete(old);
    }
    this.endedWorkdirTokens.set(token, now);
  }

  /**
   * 作業フォルダの変更のために会話を押さえる（session-workdir-change）。同期の 1 回の処理で確かめて押さえるので、
   * 確かめた後に送信・ターンの開始が割り込まない。
   */
  private beginWorkdirChange(
    client: object, session: string, token: string, routeSwitch = false,
  ): { status: "granted"; token: string } | { status: "busy" | "in_flight" } {
    // engine が既に諦めた依頼（end が先に届いた）には与えない。与えると誰も放さない押さえが残る。
    if (this.endedWorkdirTokens.delete(token)) return { status: "busy" };
    if (this.shuttingDown || this.merges.has(session)) return { status: "busy" };
    const actor = this.actor(session);
    if (actor.workdirChange !== null) return { status: "in_flight" };
    if (this.conversationOccupied(session, actor) || (routeSwitch && actor.uncertainChatMessages.size > 0)) return { status: "busy" };
    const timer = setTimeout(() => {
      if (actor.workdirChange?.token !== token) return;
      this.options.log?.(`作業フォルダの変更の押さえが期限切れ session=${session}`);
      this.endWorkdirChange(session, actor);
    }, SessionHub.WORKDIR_CHANGE_LEASE_MS);
    timer.unref?.();
    actor.workdirChange = { token, client, timer, routeSwitch, terminals: this.terminals.pause(session) };
    return { status: "granted", token };
  }

  /** 押さえを放し、待たせていた送信・今すぐ送信・Codex のターンを流す。 */
  private endWorkdirChange(session: string, actor: SessionActor): void {
    if (actor.workdirChange === null) return;
    clearTimeout(actor.workdirChange.timer);
    actor.workdirChange.terminals.resume();
    actor.workdirChange = null;
    void this.drainChatQueue(session, actor);
    void this.runSendNow(session, actor);
    void this.drainCodexQueue(session, actor);
  }

  /**
   * 会話が今、作業フォルダを変えてはいけない状態か: ターンの実行中・設問の保留・設問の回答キーの注入中・送信待ち・
   * 打ち込み中・今すぐ送信の途中・始まりかけ / 実行中の Codex のターン（3 種類の会話に共通）。
   */
  private conversationOccupied(session: string, actor: SessionActor): boolean {
    return actor.processingSince !== null || actor.pendingQuestion !== null || actor.questionAnswerInjections > 0 ||
      actor.chatQueue.length > 0 || actor.injectingChatMessageIds.size > 0 || actor.chatDrainRunning ||
      actor.sendNowRunning || actor.sendNowWaiters.length > 0 ||
      actor.codexQueue.length > 0 || actor.startingCodexMessageIds.size > 0 || actor.pendingCodexTurns.size > 0 ||
      actor.codexCwdChanging || this.activeCodexTurns.has(session);
  }

  /**
   * 会話の作業フォルダが変わった（session-workdir-change）: 記録（metadata）の cwd を合わせ、購読者へ `pc:cwd` を
   * 配る（同じ値を続けて配らない）。記録が無ければ false。
   */
  private applyConversationCwd(session: string, cwd: string, reason: string): boolean {
    cwd = missingWorktreeFallback(cwd) ?? cwd;
    const meta = this.options.metadataStore.get(session);
    if (meta === null || meta.agent === "agy") return false;
    if (meta.cwd !== cwd) {
      try {
        this.options.metadataStore.put({ ...meta, cwd });
        this.options.log?.(`作業フォルダの記録を更新 session=${session} reason=${reason} ${meta.cwd} → ${cwd}`);
      } catch (error) {
        this.options.log?.(`作業フォルダの記録を更新できません session=${session}: ${String(error)}`);
      }
    }
    // API 作業は次のターンの起動フォルダとして同じ値を持つ（記録の照合・relocated 行・利用者の変更の確定に追従する）。
    if (meta.executionRoute === "api") this.apiAgentRuntime?.followCwd?.(session, cwd);
    const actor = this.actors.get(session);
    const conversationId = meta.providerSessionId ?? meta.claudeSessionId;
    if (conversationId !== undefined && (meta.cwd !== cwd || reason === "workdir-change")) {
      void this.options.onConversationCwd?.(session, conversationId, cwd).catch((error) =>
        this.options.log?.(`タスクの作業先を確認できません session=${session}: ${String(error)}`));
    }
    if (actor !== undefined && actor.lastPublishedCwd !== cwd) {
      actor.lastPublishedCwd = cwd;
      this.publishConversationEvent(session, actor, cwdMarker(cwd));
    }
    return true;
  }

  /**
   * Codex の thread の作業フォルダ（resume 応答・`thread/settings/updated`。ほかのクライアントでの変更を含む）を記録へ
   * 合わせる（session-workdir-change）。消えたフォルダ（worktree を片付けた後の古い値等）は採らない: 記録を起動できない
   * フォルダへ戻さない。削除済み worktree の場合、次の新規ターンの直前に Codex 側の作業フォルダも直す。
   */
  private applyCodexThreadCwd(session: string, cwd: string, threadId: string): void {
    const meta = this.options.metadataStore.get(session);
    if (meta?.agent !== "codex" || meta.providerSessionId !== threadId) return;
    let resolved: string;
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
      resolved = canonicalPath(cwd);
    } catch {
      this.options.log?.(`Codex thread の作業フォルダが見つからないため記録を変えない session=${session} cwd=${cwd}`);
      return;
    }
    if (canonicalPath(meta.cwd) === resolved) return;
    this.applyConversationCwd(session, resolved, "codex-thread");
  }

  /** codex_cwd_submit（session-workdir-change）: hub 所有の thread 接続で作業フォルダを変える。 */
  private handleCodexCwdSubmit(client: object, message: Extract<HubClientMessage, { type: "codex_cwd_submit" }>): void {
    if (this.shuttingDown) {
      this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "failed", error: CWD_BLOCKED_BY_SHUTDOWN });
      return;
    }
    // 始まりかけのターン（hub の待ち行列・開始中・結果待ち）が古いフォルダで動いたまま成功を返さない。controller は
    // 実行中のターン（activeTurnId）しか知らないので、hub の側で確かめる。
    // 枠の押さえ（workdir_change_begin）の間に届いた送信は、待ち行列で待たせているだけ（押さえを確かめた時点で行列は
    // 空で、押さえの間は始めない。放した後に新しいフォルダの会話で始まる）なので断らない（API 作業と同じ扱い）。
    const meta = this.options.metadataStore.get(message.session);
    if (meta?.agent !== "codex" || meta.providerSessionId !== message.threadId) {
      this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "failed" });
      return;
    }
    const codexActor = this.actor(message.session);
    const held = codexActor.workdirChange?.client === client;
    if ((!held && (codexActor.workdirChange !== null || message.expectedCwd !== undefined)) ||
      this.activeCodexTurns.has(message.session) || codexActor.codexCwdChanging ||
      codexActor.startingCodexMessageIds.size > 0 ||
      (!held && (codexActor.codexQueue.length > 0 || codexActor.pendingCodexTurns.size > 0))) {
      this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "busy" });
      return;
    }
    const controller = this.ensureCodexTurnController();
    const setCwd = controller.setCwd;
    if (setCwd === undefined) {
      this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "unsupported" });
      return;
    }
    const archiveLock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
    const archiveError = archiveLock === null ? "codex_archive_busy" : this.codexArchiveWriteError(message.threadId);
    if (archiveError !== undefined) {
      archiveLock?.release();
      this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "failed", error: archiveError });
      return;
    }
    // 既読の購読者がいない場合、接続の準備中の onGoal(null) でもここで接続を畳ませない。
    codexActor.codexCwdChanging = true;
    void this.trackOp(setCwd.call(controller, {
      session: message.session, threadId: message.threadId, cwd: meta.cwd, targetCwd: message.targetCwd,
      ...(message.expectedCwd !== undefined ? { expectedCwd: message.expectedCwd } : {}),
    })).then(
      (cwd) => {
        this.sendTo(client, { type: "codex_cwd_result", id: message.id, status: "ok", cwd });
      },
      (error) => {
        const status = error instanceof CodexCwdChangeError ? error.kind : "failed";
        this.options.log?.(`Codex 作業フォルダの変更に失敗 session=${message.session} status=${status}: ${String(error)}`);
        this.sendTo(client, { type: "codex_cwd_result", id: message.id, status, error: String(error) });
      },
    ).finally(() => {
      archiveLock?.release();
      codexActor.codexCwdChanging = false;
      if (this.actors.get(message.session) !== codexActor) return;
      // 操作だけの接続は畳む。依頼元が途中で切断し、後ろに turn が来たときはその turn を流す。
      this.maybeCloseIdleCodexSession(message.session);
      void this.drainCodexQueue(message.session, codexActor);
    });
  }

  /**
   * 今の作業フォルダを購読者へ添える（購読の開始時の履歴の後。値が同じでも送る）。状態の添え物なので serverSeq 0 で
   * 送り、replay buffer には積まない（後から加わる client には backfill の終わりで別に添える）。
   */
  private publishCurrentCwd(session: string, actor: SessionActor): void {
    // 会話ログの置き場所で記録を確かめてから配る（1 回も発話していない会話を `/cd` で移すと、会話ログは移動先に
    // 初めて作られ、記録の書き換えより先に履歴の読み込みが終わる。古い値を先に配らない）。照合で記録が変われば、
    // そこで新しい値を配り済みなので重ねて送らない。
    const before = this.options.metadataStore.get(session)?.cwd;
    const meta = this.reconciledMeta(session);
    const cwd = meta?.cwd;
    if (meta === null || cwd === undefined) return;
    if (cwd !== before && actor.lastPublishedCwd === cwd) return;
    // 会話ログが記録と違う場所にあるのに今のフォルダを決められない（移った直後で、`cwd` を持つ行がまだ書かれていない）
    // ときは、古いと分かっている記録の値を配らない（記録が直ったとき・変更の確定のときに配られる）。
    if ((meta.agent ?? "claude") === "claude") {
      const conversationId = meta.providerSessionId ?? meta.claudeSessionId;
      const located = conversationId === undefined ? null : locateClaudeTranscript(conversationId, cwd);
      if (located !== null && located.moved && located.cwd === null) {
        this.options.log?.(`作業フォルダを決められないため履歴の後の pc:cwd を見送り session=${session}`);
        return;
      }
    }
    actor.lastPublishedCwd = cwd;
    this.sendToMany(actor.subscribers.keys(), {
      type: "conversation_event", session, serverSeq: 0, payload: cwdMarker(cwd),
    }, (client) => actor.subscribers.get(client)?.backfilling === false);
  }

  /**
   * 会話を読む前の記録（metadata）。Claude の会話ログが記録上の cwd の slug に無く別の slug へ移っていれば
   * （hub が見ていない間の `/cd` 等, session-workdir-change）、記録を直して購読者へ知らせてから返す。
   */
  private reconciledMeta(session: string): SessionMeta | null {
    const meta = this.options.metadataStore.get(session);
    if (meta === null || meta.agent === "agy") return meta;
    let fixed = ensureClaudeMetaCwd(this.options.metadataStore, meta, {
      log: (message) => this.options.log?.(message),
    });
    const fallback = missingWorktreeFallback(fixed.cwd);
    if (fallback !== null) fixed = { ...fixed, cwd: fallback };
    if (fixed.cwd !== meta.cwd) this.applyConversationCwd(session, fixed.cwd, "transcript-moved");
    return fixed;
  }

  /** サブエージェント / 背景コマンドの最新の状態を覚え、動いているエージェントの数へ反映する。 */
  private noteSubagentNode(session: string, actor: SessionActor, payload: ControlMessage): void {
    if (payload.type !== "subagent_node") return;
    actor.latestSubagentNodes.set(payload.node.nodeId, payload);
    // tail している会話は transcript が権威（hook の取りこぼし・遅着を揃える）。コマンドは数えない。
    // Claude の Bash から起動した Codex の実行（codex_exec）はエージェントとして数える（codex-exec-delegation）。
    if (payload.node.kind === undefined || payload.node.kind === "codex_exec") {
      // agy は hub の中の制御役が、購読に関係なく終わりまで見届ける。購読が切れても数から外さない。
      this.setAgentRunning(
        session, actor, payload.node.nodeId, payload.node.status === "running",
        actor.agent === "agy" ? "hook" : "tail",
      );
    }
  }

  private publishConversationEvent(session: string, actor: SessionActor, payload: ControlMessage): void {
    if (payload.type === "image_available" && payload.id.startsWith("att-")) {
      actor.codexLive?.attachedImagePaths.add(payload.path);
    }
    this.noteSubagentNode(session, actor, payload);
    const event = { serverSeq: actor.nextServerSeq++, payload };
    actor.replayBuffer.push(event);
    if (actor.subscribers.size === 0) return;
    this.sendToMany(actor.subscribers.keys(), { type: "conversation_event", session, ...event },
      (client) => actor.subscribers.get(client)?.backfilling === false);
  }

  /**
   * バックグラウンドタスクからのエージェント操作（subagent-control）。
   * - Claude: 全停止だけを扱う（TUI の `chat:killAgents`）。個別の停止・メッセージは iOS が会話本体へ定型文で頼む。
   * - Codex: 子 thread（= nodeId）の turn を App Server で直接 interrupt / 追加の指示。全停止は実行中の子を全部止める。
   */
  private async controlSubagents(
    message: Extract<HubClientMessage, { type: "subagent_control" }>,
  ): Promise<{ status: SubagentControlStatus; error?: string }> {
    if (this.shuttingDown) return { status: "failed", error: STOP_BLOCKED_BY_SHUTDOWN };
    const meta = this.options.metadataStore.get(message.session);
    if (meta === null) return { status: "failed", error: "会話が見つかりませんでした。開き直してからお試しください。" };
    if (meta.agent === "agy") return { status: "unsupported" };
    if (meta.agent === "codex") {
      const controller = this.codexTurnController;
      if (controller === null) {
        return { status: "failed", error: "会話を開き直してから、もう一度お試しください。" };
      }
      if (controller.interruptSubagent === undefined || controller.sendToSubagent === undefined) {
        return { status: "unsupported" };
      }
      if (message.action === "message") {
        const text = message.text?.trim() ?? "";
        if (message.nodeId === undefined || text.length === 0) return { status: "failed", error: "送る内容がありません。" };
        await controller.sendToSubagent(message.session, message.nodeId, text);
        return { status: "ok" };
      }
      const targets = message.action === "stop"
        ? (message.nodeId === undefined ? [] : [message.nodeId])
        : this.runningSubagentIds(message.session);
      if (!(controller.hasOpenSession?.(message.session) ?? true)) {
        return { status: "failed", error: "この会話を開いてから、もう一度お試しください。" };
      }
      let stopped = 0;
      for (const threadId of targets) {
        if (await controller.interruptSubagent(message.session, threadId)) stopped += 1;
      }
      return { status: stopped > 0 ? "ok" : "not_running" };
    }
    if (message.action !== "stop_all") return { status: "unsupported" };
    if (this.options.killAllAgents === undefined) return { status: "unsupported" };
    const sent = await this.options.killAllAgents(message.session);
    return sent
      ? { status: "ok" }
      : {
        status: "failed",
        error: "Claude Code のキー設定で「エージェントをすべて停止」（chat:killAgents）の割り当てが変えられているため送れません。",
      };
  }

  /** 共有 tail が把握している、実行中のサブエージェント（コマンドを除く）の id。 */
  private runningSubagentIds(session: string): string[] {
    const ids: string[] = [];
    for (const payload of this.actors.get(session)?.latestSubagentNodes.values() ?? []) {
      if (payload.type === "subagent_node" && payload.node.kind === undefined && payload.node.status === "running") {
        ids.push(payload.node.nodeId);
      }
    }
    return ids;
  }

  /** 共有 tail が把握しているサブエージェントの最新状態をこの client へ送る（latestSubagentNodes 参照）。 */
  private sendSubagentSnapshot(client: object, session: string, actor: SessionActor): void {
    for (const payload of actor.latestSubagentNodes.values()) {
      this.sendTo(client, { type: "conversation_event", session, serverSeq: 0, payload });
    }
  }

  private startBackfill(client: object, session: string, actor: SessionActor, newerThanMs: number | null): void {
    const meta = this.reconciledMeta(session);
    if (meta === null) return;
    if (meta.agent === "agy") {
      const ownState = actor.subscribers.get(client);
      if (ownState === undefined) return;
      if (actor.agyLive === null || actor.agyLive.freshlyOpened) {
        this.startAgySharedStream(session, actor, meta.cwd, meta.providerSessionId ?? null);
        return;
      }
      if (actor.agyLive.phase === "opening") {
        ownState.backfilling = true;
        return;
      }
      ownState.backfilling = false;
      delete ownState.agyTerminalWarningSent;
      this.sendAgyHistoryToClient(client, session, actor.agyLive);
      this.warnAgyTerminalPresence(session, actor);
      return;
    }
    if (this.options.tailFactory === undefined) return;
    // 離脱→再購読で同じ client オブジェクトが**別の** SubscriberState / tail を持つ。古い
    // backfill の後始末が新しい購読を壊さないよう、自分が始めた分だけを識別して触る。
    const ownState = actor.subscribers.get(client)!;
    ownState.backfilling = true;
    // 本文の読み直しを待たずにピルを出す（今わかっている最新状態を先に送る）。
    this.sendSubagentSnapshot(client, session, actor);
    const boundarySeq = actor.nextServerSeq - 1;
    const liveCountsAtStart = new Map(actor.codexLive?.publishedContentCounts ?? []);
    const backfillCounts = new Map<string, number>();
    const backfillReasoningIds = new Set<string>();
    let completedSynchronously = false;
    let finished = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let tail: HubTail | null = null;
    const clearStallTimer = (): void => {
      if (stallTimer === null) return;
      clearTimeout(stallTimer);
      stallTimer = null;
    };
    const finish = (reason: "history-done" | "stalled" | "open-failed" | "superseded"): void => {
      if (finished) return;
      finished = true;
      delete ownState.cancelBackfill;
      clearStallTimer();
      // 自分の tail だけを管理表から外す。停滞タイマーが再購読後に発火した場合、無条件に
      // delete すると**新しい** tail が管理外になり、以後 unsubscribe しても停止できない。
      if (actor.backfillTails.get(client) === tail) actor.backfillTails.delete(client);
      const superseded = actor.subscribers.get(client) !== ownState;
      completedSynchronously = tail === null;
      tail?.stop();
      // 既に離脱済み、または再購読で別の backfill が走っているなら状態は触らない。
      if (superseded) return;
      // 共有 tail の emit 時点でイベントは transcript に存在する。その後 EOF まで読む
      // 履歴 tail に必ず含まれるため、同じ同期処理で live へ切り替えても取りこぼさない。
      ownState.backfilling = false;
      if (reason !== "history-done") {
        this.options.log?.(`audit backfill-force-finish session=${session} reason=${reason}`);
        // 完了印（history-done）の前に送れなかった強制完了も、中止の印より前に最新状態で補う。
        this.sendSubagentSnapshot(client, session, actor);
        // Claude も全履歴を begin/done で囲む。不完全な履歴を採用せず、iOS のバッファを解除する。
        this.sendTo(client, {
          type: "conversation_event", session, serverSeq: 0,
          payload: { type: "chat_output", v: PROTOCOL_V1,
            streamId: "pc:history-cancelled", role: "system", text: "", eof: true },
        });
      }
      if (actor.codexLive !== null) {
        for (const row of actor.codexLive.reasoningRows.values()) {
          if (backfillReasoningIds.has(row.id) || row.state === "remove") continue;
          this.sendTo(client, { type: "conversation_event", session, serverSeq: 0, payload: row });
        }
        // codex は rollout(履歴) と app-server(live) が同じ発話を二重に表すため、履歴側が
        // 何を出したかで打ち消してから境界後を replay する。強制完了で履歴が途中まで進んで
        // いた場合も `backfillCounts` にその分が入っているので、同じ経路が正しく効く。
        const representedAfterBoundary = new Map<string, number>();
        for (const [key, count] of backfillCounts) {
          const excess = count - (liveCountsAtStart.get(key) ?? 0);
          if (excess > 0) representedAfterBoundary.set(key, excess);
        }
        for (const event of actor.replayBuffer) {
          if (event.serverSeq <= boundarySeq) continue;
          const key = chatContentKey(event.payload);
          const represented = key === null ? 0 : (representedAfterBoundary.get(key) ?? 0);
          if (key !== null && represented > 0) {
            representedAfterBoundary.set(key, represented - 1);
            continue;
          }
          this.sendTo(client, { type: "conversation_event", session, ...event });
        }
      } else if (reason !== "history-done") {
        // 履歴を最後まで読めていない。境界後のイベントは履歴側に含まれないため replay で補う
        // （止まった backfill が境界後の行まで到達している見込みは薄く、重複表示のリスクより
        // 応答が丸ごと欠ける実害のほうが大きい）。
        for (const event of actor.replayBuffer) {
          if (event.serverSeq <= boundarySeq) continue;
          this.sendTo(client, { type: "conversation_event", session, ...event });
        }
      }
      // 後から加わった client にも、履歴の後に今の作業フォルダを 1 回添える（session-workdir-change）。
      const currentCwd = this.options.metadataStore.get(session)?.cwd ?? null;
      if (currentCwd !== null) {
        this.sendTo(client, { type: "conversation_event", session, serverSeq: 0, payload: cwdMarker(currentCwd) });
      }
      // 後から加わった client の履歴には、turn を伴わない設定変更（境界前に配信済みの
      // thread/settings/updated）が含まれない。会話の現在モデルを最後に 1 回添えて揃える。
      const currentModel = actor.codexLive?.lastModel ?? null;
      if (currentModel !== null) {
        this.sendTo(client, {
          type: "conversation_event", session, serverSeq: 0, payload: codexModelMarker(currentModel),
        });
      }
      // collaboration mode も同様（turn を伴わない `/plan` 等は境界前の live 配信にしか無い, codex-plan-mode）。
      const currentCollaborationMode = actor.codexLive?.lastCollaborationMode ?? null;
      if (currentCollaborationMode !== null) {
        this.sendTo(client, {
          type: "conversation_event", session, serverSeq: 0,
          payload: { type: "chat_output", v: PROTOCOL_V1, streamId: CODEX_COLLABORATION_MODE_STREAM_ID,
            role: "system", text: currentCollaborationMode, eof: true },
        });
      }
      this.sendCodexConfirmedPermissions(client, session, actor);
      // API 進捗は transcript に無い。backfilling 中に転送を見送った更新・完了は現在値で補う。
      const apiStatus = this.apiAgentRuntime?.status(session) ?? null;
      if (apiStatus !== null) {
        this.sendTo(client, { type: "conversation_event", session, serverSeq: 0, payload: apiStatus });
      }
    };
    ownState.cancelBackfill = () => finish("superseded");
    // 進捗は「最後に 1 行流れた時刻」で測る。履歴行ごとに setTimeout を張り替えると
    // 巨大な transcript でタイマー生成が支配的になるため、タイマーは 1 本のまま残時間を見る。
    let lastProgressAt = Date.now();
    const armStallTimer = (delayMs: number): void => {
      stallTimer = setTimeout(() => {
        stallTimer = null;
        if (finished) return;
        const remaining = BACKFILL_STALL_TIMEOUT_MS - (Date.now() - lastProgressAt);
        if (remaining > 0) {
          armStallTimer(remaining);
          return;
        }
        finish("stalled");
      }, delayMs);
      stallTimer.unref();
    };
    tail = this.options.tailFactory((payload) => {
      if (finished || actor.subscribers.get(client) !== ownState) return;
      // 共有の tail が起点より前を配らない会話でも、この client 向けの読み直しが発話の印を通す（codex-echo-settle）。
      this.noteCodexUserEcho(session, actor, payload);
      const historyDone = payload.type === "chat_output" && payload.streamId === HISTORY_DONE_STREAM_ID;
      if (payload.type === "codex_reasoning_summary") backfillReasoningIds.add(payload.id);
      // 読み直し中に変わった状態（backfilling の間は共有配信を送らない）と、ここで止める backfill tail が
      // まだ流していなかったノードを、最新状態で補う。履歴の完了印より**前**に送る（後に送ると engine が
      // 「読み直し途中」と取り違える）。
      if (historyDone) this.sendSubagentSnapshot(client, session, actor);
      this.sendTo(client, { type: "conversation_event", session, serverSeq: 0, payload });
      lastProgressAt = Date.now();
      const key = chatContentKey(payload);
      if (key !== null) incrementCount(backfillCounts, key);
      if (historyDone) finish("history-done");
    });
    if (!completedSynchronously) actor.backfillTails.set(client, tail);
    try {
      tail.open(
        meta.cwd, meta.providerSessionId ?? meta.claudeSessionId ?? null,
        newerThanMs, meta.agent ?? "claude", meta.executionRoute === "api",
      );
    } catch (error) {
      // transcript を開けない会話で旗を立てたまま抜けると live 配信が永久に止まる。
      this.options.log?.(`audit backfill-open-failed session=${session} error=${String(error)}`);
      finish("open-failed");
      return;
    }
    if (completedSynchronously) {
      tail.stop();
      return;
    }
    if (!finished) armStallTimer(BACKFILL_STALL_TIMEOUT_MS);
  }

  // ---- 履歴ページ（history-page） ----

  private readonly historyPageCache = new Map<string, HistoryPageCache>();
  /** 同じ会話・窓の読取を共有し、最後の待ち手の取消で fd / tail を止める。 */
  private readonly historyPageReads = new Map<string, {
    promise: Promise<HistoryWindow>;
    controller: AbortController; waiters: Set<AbortSignal>;
  }>();
  private readonly historyPageRequests = new Map<object, Map<string, Set<AbortController>>>();
  private cancelHistoryPageRequests(client: object, session?: string): void {
    for (const [name, controllers] of this.historyPageRequests.get(client) ?? []) {
      if (session !== undefined && name !== session) continue;
      for (const controller of controllers) controller.abort(new Error("history page cancelled"));
    }
  }

  private async answerHistoryPage(
    client: object,
    message: Extract<HubClientMessage, { type: "conversation_history_page_request" }>,
  ): Promise<void> {
    const anchor: HistoryPageAnchor | null =
      message.beforeStreamId !== undefined || message.beforeToolId !== undefined
        ? { ...(message.beforeStreamId !== undefined ? { streamId: message.beforeStreamId } : {}),
          ...(message.beforeToolId !== undefined ? { toolId: message.beforeToolId } : {}) }
        : null;
    const controller = new AbortController();
    const { signal } = controller;
    const sessions = this.historyPageRequests.get(client) ?? new Map<string, Set<AbortController>>();
    this.historyPageRequests.set(client, sessions);
    const requests = sessions.get(message.session) ?? new Set<AbortController>();
    sessions.set(message.session, requests);
    requests.add(controller);
    const timeoutMs = anchor === null ? LATEST_HISTORY_PAGE_TIMEOUT_MS : OLDER_HISTORY_PAGE_TIMEOUT_MS;
    const deadlineMs = Date.now() + timeoutMs;
    const checkActive = (): void => {
      // 巨大な1行の解析等でタイマーが遅れた場合も、期限後のページを成功として返さない。
      if (Date.now() >= deadlineMs) controller.abort(new Error("history read timed out"));
      signal.throwIfAborted();
    };
    const timer = setTimeout(() => controller.abort(new Error("history read timed out")), timeoutMs);
    timer.unref();
    // 画像サービスの注入実装が完了しない場合にも、RPC 自体は期限・取消で解く。
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    try {
      const work = async (): Promise<void> => {
        const { hostNowMs, slice, end } = await this.historyPage(message.session, anchor, message.limit, signal);
        checkActive();
        const rawLines = slice.events.map((event) => encodeControlMessage(event));
        const envelopeOverheadBytes = message.maxBytes !== undefined
          ? measureHistoryPageResponseOverheadBytes(message.id, hostNowMs, !slice.anchorFound)
          : undefined;
        const omitOversizedUnit = message.maxBytes !== undefined && message.allowOmitOversized === true;
        const trimmed = message.maxBytes !== undefined
          ? trimHistoryPageLinesToMaxBytes(
            slice.events,
            rawLines,
            slice.hasMore,
            message.maxBytes,
            envelopeOverheadBytes,
            { omitOversizedUnit },
          )
          : { events: slice.events, lines: rawLines, hasMore: slice.hasMore, failed: false };
        checkActive();
        if (trimmed.failed) {
          this.sendTo(client, {
            type: "conversation_history_page_response", id: message.id, session: message.session,
            lines: [], hasMore: false, hostNowMs, failed: true, oversized: true,
          });
          return;
        }
        this.rememberHistoryAnchors(message.session, trimmed.events, end);
        this.sendTo(client, {
          type: "conversation_history_page_response", id: message.id, session: message.session,
          lines: trimmed.lines,
          hasMore: trimmed.hasMore, hostNowMs,
          ...(slice.anchorFound ? {} : { anchorMissing: true }),
        });
      };
      await Promise.race([work(), cancelled]);
    } catch (error) {
      this.options.log?.(`audit history-page-failed session=${message.session} error=${String(error)}`);
      this.sendTo(client, {
        type: "conversation_history_page_response", id: message.id, session: message.session,
        lines: [], hasMore: false, hostNowMs: Date.now(), failed: true,
      });
    } finally {
      clearTimeout(timer);
      requests.delete(controller);
      if (requests.size === 0) sessions.delete(message.session);
      if (sessions.size === 0) this.historyPageRequests.delete(client);
    }
  }

  private rememberHistoryAnchors(session: string, events: readonly ControlMessage[], end: ClaudeHistoryCursor | null): void {
    const cache = this.historyPageCache.get(session);
    if (cache === undefined || end === null) return;
    const lastSentMs = Date.now();
    const remember = (kind: "stream" | "tool", id: string): void => {
      const key = `${kind}:${id}`;
      cache.anchors.delete(key);
      cache.anchors.set(key, { end, lastSentMs });
    };
    for (const event of events) {
      if (event.type === "chat_output" && !event.streamId.startsWith("pc:")) remember("stream", event.streamId);
      if (event.type === "tool_activity") remember("tool", event.activity.id);
      if (event.type === "chat_stream_alias") {
        remember("stream", event.streamId);
        for (const alias of event.aliasStreamIds) remember("stream", alias);
      }
    }
    while (cache.anchors.size > HISTORY_ANCHORS_PER_SESSION) {
      cache.anchors.delete(cache.anchors.keys().next().value!);
    }
  }

  private readHistoryBefore(session: string, before: ClaudeHistoryCursor, signal: AbortSignal): Promise<HistoryWindow> {
    const cached = this.historyPageCache.get(session)?.windows;
    const key = historyCursorKey(before);
    const latest = cached?.get("");
    const window = cached?.get(key) ??
      (latest?.end != null && historyCursorKey(latest.end) === key ? latest : undefined);
    return window === undefined ? this.readHistoryWindow(session, signal, before) : Promise.resolve(window);
  }

  private async findHistoryAnchor(session: string, anchor: HistoryPageAnchor, signal: AbortSignal): Promise<HistoryWindow> {
    const cache = this.historyPageCache.get(session);
    const containsAnchor = (window: HistoryWindow): boolean => sliceHistoryPage(window.events, anchor, 1).anchorFound;
    const matching = cache === undefined ? undefined : [...cache.windows.values()].reverse().find(containsAnchor);
    if (matching !== undefined) return matching;
    const locate = (kind: "stream" | "tool", id?: string) => id === undefined
      ? undefined : cache?.anchors.get(`${kind}:${id}`)?.end;
    const known = locate("stream", anchor.streamId) ?? locate("tool", anchor.toolId);
    if (known !== undefined) {
      const restored = await this.readHistoryBefore(session, known, signal);
      if (containsAnchor(restored)) return restored;
    }
    const cachedLatest = cache?.windows.get("");
    // 全体が窓に収まる履歴では、未知の ID はキャッシュ後の追記かもしれない。
    const latest = cachedLatest?.older != null ? cachedLatest : await this.readHistoryWindow(session, signal);
    if (containsAnchor(latest)) return latest;
    // 端末だけに残ったアンカーは明示的な過去ページでだけ調べる。候補ごとの要求も同じ窓を使う。
    let window = latest;
    for (let i = 0; i < HISTORY_UNKNOWN_ANCHOR_WINDOWS && window.older !== null; i += 1) {
      window = await this.readHistoryBefore(session, window.older, signal);
      signal.throwIfAborted();
      if (containsAnchor(window)) return window;
    }
    return latest;
  }

  private async historyPage(session: string, anchor: HistoryPageAnchor | null, limit: number, signal: AbortSignal):
    Promise<{ hostNowMs: number; slice: HistoryPageSlice; end: ClaudeHistoryCursor | null }> {
    const cutoff = Date.now() - HISTORY_PAGE_CACHE_TTL_MS;
    for (const [name, cache] of this.historyPageCache) {
      for (const [key, window] of cache.windows) {
        if (window.hostNowMs < cutoff) cache.windows.delete(key);
      }
      for (const [key, anchor] of cache.anchors) {
        if (anchor.lastSentMs < cutoff) cache.anchors.delete(key);
      }
      if (cache.windows.size === 0 && cache.anchors.size === 0) this.historyPageCache.delete(name);
    }
    const history = await (anchor === null
      ? this.readHistoryWindow(session, signal) : this.findHistoryAnchor(session, anchor, signal));
    signal.throwIfAborted();
    // ページに載らない正規履歴からも送信確定の印を拾う（codex-echo-settle）。
    const actor = this.actors.get(session);
    if (actor !== undefined && (actor.uncertainCodexMessages.size > 0 || actor.startingCodexMessageIds.size > 0)) {
      for (const event of history.events) this.noteCodexUserEcho(session, actor, event);
    }
    const page = await history.images.slice(anchor, limit, signal);
    if (anchor === null || !page.anchorFound || page.events.length > 0 || history.older === null) {
      return { hostNowMs: history.hostNowMs, end: history.end,
        slice: { ...page, hasMore: page.anchorFound && (page.hasMore || history.older !== null) } };
    }
    // 現在の窓の先頭まで表示した時だけ前の窓へ進む。表示可能な行の無い窓は飛ばす。
    // 大きなメタデータ区間でも、この要求だけで無制限に走査しない。再要求は検証済みの位置から再開する。
    for (let i = 0; i < HISTORY_EMPTY_WINDOWS_PER_REQUEST && history.older !== null; i += 1) {
      const before: ClaudeHistoryCursor = history.older;
      const older: HistoryWindow = await this.readHistoryBefore(session, before, signal);
      signal.throwIfAborted();
      const slice = await older.images.slice(null, limit, signal);
      if (slice.events.length > 0 || older.older === null) {
        return { hostNowMs: older.hostNowMs, end: older.end, slice: { ...slice, hasMore: slice.hasMore || older.older !== null } };
      }
      if (history.older === before) history.older = older.older;
    }
    throw new Error("history page contains only transcript metadata");
  }

  private async readHistoryWindow(session: string, signal: AbortSignal, before?: ClaudeHistoryCursor): Promise<HistoryWindow> {
    signal.throwIfAborted();
    const cacheKey = before === undefined ? "" : historyCursorKey(before);
    const readKey = JSON.stringify([session, cacheKey]);
    let task = this.historyPageReads.get(readKey);
    if (task === undefined) {
      const factory = this.options.tailFactory;
      const meta = this.reconciledMeta(session);
      if (meta?.agent === "agy") throw new Error("Agy の履歴は ACP の購読から取得してください。");
      if (factory === undefined || meta === null) throw new Error("history source unavailable");
      const controller = new AbortController();
      const events: ControlMessage[] = [];
      const hostNowMs = Date.now();
      let done!: () => void;
      let fail!: (error: unknown) => void;
      const complete = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
      let settled = false;
      const tail = factory((payload) => {
        if (settled || controller.signal.aborted) return;
        if (payload.type === "chat_output" && payload.streamId === HISTORY_DONE_STREAM_ID) {
          settled = true;
          done();
        } else if (payload.type !== "chat_output" ||
          (payload.streamId !== AUTO_COMPACT_WINDOW_STREAM_ID && payload.streamId !== CLAUDE_CONTEXT_WINDOW_STREAM_ID)) {
          events.push(payload);
        }
      });
      const abort = (): void => { tail.stop(); fail(controller.signal.reason); };
      controller.signal.addEventListener("abort", abort, { once: true });
      const promise = (async () => {
        // 管理表へ登録してから開始する（同期例外・同期完了でも古い task を残さない）。
        await Promise.resolve();
        try {
          controller.signal.throwIfAborted();
          const threadId = meta.providerSessionId ?? meta.claudeSessionId ?? null;
          const reasoningHistory = meta.agent === "codex" && threadId !== null
            ? this.ensureCodexTurnController().readStoredReasoningHistory?.(threadId, Date.now() + 1_000)
              .catch(() => null)
            : undefined;
          let older: ClaudeHistoryCursor | null = null;
          let end: ClaudeHistoryCursor | null = before ?? null;
          if (tail.readHistory !== undefined) {
            await tail.readHistory(meta.cwd, threadId, meta.agent ?? "claude", controller.signal, {
              before, onWindow: (cursor, cutoff) => { older = cursor; end = cutoff; },
            });
          } else {
            if (before !== undefined) throw new Error("history source cannot read older windows");
            // 旧 factory / テスト注入との互換。done で止めるのはこの経路だけ。
            tail.open(meta.cwd, meta.providerSessionId ?? meta.claudeSessionId ?? null, null, meta.agent ?? "claude");
            await complete;
          }
          controller.signal.throwIfAborted();
          const storedReasoning = await reasoningHistory;
          controller.signal.throwIfAborted();
          const merged = storedReasoning == null || threadId === null ? events : mergeCodexReasoningHistory(events, {
            ...storedReasoning,
            reasoningHistory: storedReasoning.reasoningHistory.filter((row) =>
              !isCodexReasoningSummarySuppressed(threadId, row.turnId)),
          });
          // 過去の窓は、その末尾が現在の会話状態として表示されないよう現在値マーカーを除外する。
          const body = before === undefined ? merged : merged.filter((event) =>
            event.type !== "chat_output" || !event.streamId.startsWith("pc:"));
          const history = { events: body, hostNowMs, older, end,
            images: new HistoryPageImages(body, this.options.imageService, before !== undefined || older !== null) };
          const cache: HistoryPageCache = this.historyPageCache.get(session) ?? { windows: new Map(), anchors: new Map() };
          cache.windows.delete(cacheKey);
          cache.windows.set(cacheKey, history);
          while (cache.windows.size > HISTORY_WINDOWS_PER_SESSION) {
            const oldest = [...cache.windows.keys()].find((key) => key !== "")!;
            cache.windows.delete(oldest);
          }
          this.historyPageCache.delete(session);
          this.historyPageCache.set(session, cache);
          while (this.historyPageCache.size > HISTORY_PAGE_CACHE_LIMIT) {
            this.historyPageCache.delete(this.historyPageCache.keys().next().value!);
          }
          return history;
        } finally {
          settled = true;
          controller.signal.removeEventListener("abort", abort);
          tail.stop();
          if (this.historyPageReads.get(readKey)?.controller === controller) this.historyPageReads.delete(readKey);
        }
      })();
      // 有限再生経路では complete を待たないので、取消の reject も必ず回収する。
      void complete.catch(() => {});
      task = { promise, controller, waiters: new Set() };
      this.historyPageReads.set(readKey, task);
    }
    const ownTask = task;
    ownTask.waiters.add(signal);
    const release = (): void => {
      ownTask.waiters.delete(signal);
      if (ownTask.waiters.size === 0) {
        if (this.historyPageReads.get(readKey) === ownTask) this.historyPageReads.delete(readKey);
        ownTask.controller.abort(new Error("history page has no readers"));
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      return await ownTask.promise;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  private canReplay(actor: SessionActor, afterSeq: number): boolean {
    const first = actor.replayBuffer.first?.serverSeq ?? actor.nextServerSeq;
    const last = actor.nextServerSeq - 1;
    return afterSeq >= first - 1 && afterSeq <= last;
  }

  /** watch 状態・処理中遷移で全 actor の pump 要否を見直す（対象は疎なので全走査で足りる）。 */
  private syncAllPreviews(): void {
    for (const [session, actor] of this.actors) this.syncPreview(session, actor);
  }

  private syncPreview(session: string, actor: SessionActor): void {
    if (actor.agent === "agy" || actor.agyLive !== null || this.openAgySessions.has(session)) {
      actor.previewPump?.stop();
      actor.previewPump = null;
      return;
    }
    const wantsForeground = [...actor.subscribers.values()].some((state) => state.preview);
    // 一覧 Mission Control: watcher がいる間、処理中会話は前面購読が無くても pump する。
    const wantsWatch = this.previewWatchers.size > 0 && actor.processingSince !== null;
    // 使用量制限の自動再開待ちの見張り（usage-limit-wait）: 購読者が居なくても低頻度で回す。
    const wantsLimitWatch = actor.usageLimitWatch !== null;
    if (!wantsForeground && !wantsWatch && !wantsLimitWatch) {
      if (actor.previewPump !== null) this.options.log?.(`audit preview-pump stop session=${session}`);
      actor.previewPump?.stop();
      actor.previewPump = null;
      return;
    }
    if (actor.previewPump !== null || this.options.previewPumpFactory === undefined) return;
    if (actor.agent === null) {
      const meta = this.options.metadataStore?.get(session) ?? null;
      if (meta !== null) actor.agent = meta.agent ?? "claude";
    }
    if (actor.agent === "agy") return;
    this.options.log?.(`audit preview-pump start session=${session}`);
    const pump = this.options.previewPumpFactory(
      (payload) => {
        const outgoingPayload = reconcileCodexInterruptedPreview(
          payload,
          (actor.agent ?? this.options.metadataStore?.get(session)?.agent) === "codex",
          actor.processingSince !== null,
        );
        function* recipients(watchers: Set<object>): IterableIterator<object> {
          const delivered = new Set<object>();
          for (const [client, state] of actor.subscribers) {
            if (state.preview) {
              yield client;
              delivered.add(client);
            }
          }
          // watcher へは処理中の会話だけ流す（前面都合で動く pump のアイドル画面は一覧に不要）。
          // 消灯フレーム（active=false）だけは処理完了直後でも届け、一覧側の表示を確実に落とす。
          const inactiveFrame = outgoingPayload.type === "pane_preview" && !outgoingPayload.active;
          // 制限待ちの見張り中（usage-limit-wait）も一覧へ流す（一覧の「制限待ち」ピル用）。
          if (actor.processingSince !== null || inactiveFrame || actor.usageLimitWatch !== null) {
            for (const watcher of watchers) {
              if (!delivered.has(watcher)) yield watcher;
            }
          }
        }
        this.sendToMany(recipients(this.previewWatchers), {
          type: "conversation_pane_preview",
          session,
          payload: outgoingPayload,
        });
      },
      (mode) => {
        // tmux 側 Shift+Tab の permission mode 切替をクライアント表示へ反映する
        // （iOS は mode_set_response をそのまま現況として採用する）。
        this.modePushSeq += 1;
        const payload: ControlMessage = {
          type: "mode_set_response", v: PROTOCOL_V1, id: `mode-watch-${this.modePushSeq}`, mode,
        };
        this.sendToMany(actor.subscribers.keys(), { type: "conversation_mode", session, payload },
          (client) => actor.subscribers.get(client)?.preview === true);
      },
      // 前面購読が無い（一覧 watch だけの）間は低頻度で capture し、多重 pump のコストを抑える。
      // 制限待ちの見張りだけの間はさらに低頻度（5s）。
      () => {
        if ([...actor.subscribers.values()].some((state) => state.preview)) return 250;
        if (this.previewWatchers.size > 0 && actor.processingSince !== null) return 1000;
        // 制限待ちの見張り: 数時間の静止画面を 5s で見る（再開は処理中遷移 = hook が権威なので、
        // 再開中の過渡表示を取りこぼしても構わない）。
        if (actor.usageLimitWatch !== null) return 5000;
        return 1000;
      },
      (state) => this.handleUsageLimitWait(session, actor, state),
      // 入力欄に残った文字の通知（input-residue）は処理中でない間だけ。hub 自身が発話・設問の回答・
      // 今すぐ送信を打っている最中の入力欄も、残り文字とみなさない。
      // 端末を開いている利用者には、書きかけの文が見えている。
      () => actor.processingSince === null && !actor.chatDrainRunning && actor.questionAnswerInjections === 0 &&
        !actor.sendNowRunning && !this.terminals.isOpen(session),
      () => [...actor.subscribers.values()].some((state) => state.preview),
    );
    actor.previewPump = pump;
    pump.start(
      session,
      (actor.agent ?? this.options.metadataStore?.get(session)?.agent) === "codex" ? "codex_terminal" : "claude_status",
      // 処理中の pump 起動（=一覧 watch 起因が典型）は初回フレームから送る。静止 pane
      //（承認ダイアログ等）で一覧カードが空のままになるのを防ぐ。
      { emitInitial: actor.processingSince !== null },
    );
  }

  private actor(session: string): SessionActor {
    let actor = this.actors.get(session);
    if (actor === undefined) {
      actor = { agent: null, pendingQuestion: null, processingSince: null, processingSinceMs: null, lastInterruptDoneMs: null,
        lastTurnEndMs: null, turnStartFiredAtMs: null, lastTurnStartMs: null, lastPublishedCwd: null,
        focusedBy: new Set(), subscribers: new Map(),
        nextServerSeq: 1, replayBuffer: new ReplayBuffer(this.replayLimit),
        latestSubagentNodes: new Map(), runningAgents: new Map(), tail: null,
        sharedTailCaughtUp: false,
        tailRetryTimer: null,
        previewPump: null, usageLimitWatch: null, backfillTails: new Map(),
        seenClientMessageIds: new Set(), deliveredChatMessageIds: new ReceiptTimestamps(),
        deliveredCodexMessageIds: new ReceiptTimestamps(),
        deletedChatMessageIds: new ReceiptTimestamps(), deletedCodexMessageIds: new ReceiptTimestamps(),
        pendingChatMessages: new Map(), injectingChatMessageIds: new Set(),
        reviewGenerations: new Map(), uncertainChatMessages: new Map(), uncertainCodexMessages: new Map(),
        pendingCodexTurns: new Map(), startingCodexMessageIds: new Set(),
        echoedCodexMessageIds: new Set(), uncertainCodexSubmittedAtMs: new Map(),
        runtimeClaim: null, codexLive: null, agyLive: null, deliveredAgyMessageIds: new Set(),
        pendingAgyTurns: new Map(),
        chatQueue: [], chatOrder: [], chatDrainRunning: false, chatDrainBlocked: false,
        questionAnswerInjections: 0, cancellingQuestionId: null, choiceCancelFailed: null,
        sendNowRunning: false, sendNowWaiters: [], terminalDraftTimer: null, terminalDraftWaiting: null,
        codexQueue: [], codexOrder: [], codexDrainRunning: false, codexDrainBlocked: false,
        codexCwdChanging: false, workdirChange: null };
      this.actors.set(session, actor);
    }
    return actor;
  }

  private claimInput(actor: SessionActor, clientMessageId: string): boolean {
    const duplicate = actor.seenClientMessageIds.has(clientMessageId);
    if (duplicate) return true;
    actor.seenClientMessageIds.add(clientMessageId);
    if (actor.seenClientMessageIds.size > 200) {
      const oldest = actor.seenClientMessageIds.values().next().value as string | undefined;
      if (oldest !== undefined) actor.seenClientMessageIds.delete(oldest);
    }
    return false;
  }

  private drainAndReportHeld(actor: SessionActor, entry: PendingChatSend | PendingCodexTurn, client: object): void {
    const { message } = entry;
    // drain は最初の await より前に注入・開始の印を付ける。そこまで進んだ発話には held を送らない。
    if (message.type === "chat_send") {
      actor.chatDrainBlocked = false;
      void this.drainChatQueue(message.session, actor);
      if (actor.pendingChatMessages.get(message.clientMessageId) !== entry ||
        actor.injectingChatMessageIds.has(message.clientMessageId)) return;
    } else {
      actor.codexDrainBlocked = false;
      void this.drainCodexQueue(message.session, actor);
      if (actor.pendingCodexTurns.get(message.clientUserMessageId) !== entry ||
        actor.startingCodexMessageIds.has(message.clientUserMessageId)) return;
    }
    this.observePendingMessage(entry, client, "held");
  }

  private watchPendingMessage(session: string, clientMessageId: string, client: object): void {
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    const entry = actor.pendingChatMessages.get(clientMessageId) ?? actor.pendingCodexTurns.get(clientMessageId);
    if (entry === undefined) return;
    const started = actor.injectingChatMessageIds.has(clientMessageId) || actor.startingCodexMessageIds.has(clientMessageId);
    this.observePendingMessage(entry, client, started ? "started" : "held");
  }

  private observePendingMessage(
    entry: PendingChatSend | PendingCodexTurn, client: object, state: "held" | "started",
  ): void {
    if (!this.clients.has(client)) return;
    (entry.stateClients ??= new Set()).add(client);
    this.sendTo(client, this.pendingMessageState(entry, state));
  }

  private pendingMessageState(
    entry: PendingChatSend | PendingCodexTurn, state: PendingMessageState,
  ): HubServerMessage {
    const { message } = entry;
    const identity = message.type === "chat_send"
      ? { kind: "chat" as const, clientMessageId: message.clientMessageId }
      : { kind: "codex" as const, clientMessageId: message.clientUserMessageId };
    return { type: "pending_message_state", session: message.session, ...identity, state };
  }

  private publishPendingMessageState(entry: PendingChatSend | PendingCodexTurn, state: PendingMessageState): void {
    if (state === "held") {
      // 見送り・保存失敗でキューへ戻した場合は、まだ保留を知らせていない waiter にも知らせる。
      const clients = new Set(entry.stateClients);
      for (const waiter of entry.waiters) clients.add(waiter.client);
      this.sendToMany(clients, this.pendingMessageState(entry, state), (client) => {
        if (!this.clients.has(client)) return false;
        (entry.stateClients ??= new Set()).add(client);
        return true;
      });
    } else {
      if (entry.stateClients === undefined) return;
      this.sendToMany(entry.stateClients, this.pendingMessageState(entry, state));
    }
  }

  private deletePendingChatMessage(
    client: object,
    requestId: string,
    session: string,
    clientMessageId: string,
    actor: SessionActor,
  ): void {
    if (actor.injectingChatMessageIds.has(clientMessageId) ||
      actor.uncertainChatMessages.has(clientMessageId) ||
      hasDeliveredReceipt(actor.deliveredChatMessageIds, clientMessageId)) {
      this.sendTo(client, {
        type: "pending_message_delete_result", id: requestId, status: "processing",
      });
      return;
    }
    const entry = actor.pendingChatMessages.get(clientMessageId);
    if (entry === undefined) {
      if (!hasDeliveredReceipt(actor.deletedChatMessageIds, clientMessageId)) {
        recordDeliveredReceipt(actor.deletedChatMessageIds, clientMessageId);
        if (!this.persistChatReceipts()) {
          actor.deletedChatMessageIds.delete(clientMessageId);
          this.sendTo(client, {
            type: "pending_message_delete_result",
            id: requestId,
            status: "failed",
            error: "Session Hub missing message delete receipt write failed",
          });
          return;
        }
      }
      this.sendTo(client, {
        type: "pending_message_delete_result", id: requestId, status: "not_found",
      });
      return;
    }
    const previousQueue = actor.chatQueue;
    const previousOrder = actor.chatOrder;
    actor.pendingChatMessages.delete(clientMessageId);
    actor.chatQueue = previousQueue.filter(
      (queued) => queued.message.clientMessageId !== clientMessageId,
    );
    actor.chatOrder = previousOrder.filter((id) => id !== clientMessageId);
    recordDeliveredReceipt(actor.deletedChatMessageIds, clientMessageId);
    if (!this.persistChatReceipts()) {
      actor.deletedChatMessageIds.delete(clientMessageId);
      actor.pendingChatMessages.set(clientMessageId, entry);
      actor.chatQueue = previousQueue;
      actor.chatOrder = previousOrder;
      this.sendTo(client, {
        type: "pending_message_delete_result",
        id: requestId,
        status: "failed",
        error: "Session Hub pending message delete receipt write failed",
      });
      return;
    }
    for (const waiter of entry.waiters) {
      this.sendTo(waiter.client, {
        type: "chat_send_result",
        id: waiter.id,
        status: "failed",
        error: "Message was deleted before processing",
      });
    }
    this.publishPendingMessageState(entry, "finished");
    this.sendTo(client, {
      type: "pending_message_delete_result", id: requestId, status: "deleted",
    });
    actor.chatDrainBlocked = false;
    void this.drainChatQueue(session, actor);
  }

  private deletePendingCodexTurn(
    client: object,
    requestId: string,
    session: string,
    clientMessageId: string,
    actor: SessionActor,
  ): void {
    if (actor.startingCodexMessageIds.has(clientMessageId) ||
      actor.uncertainCodexMessages.has(clientMessageId) ||
      hasDeliveredReceipt(actor.deliveredCodexMessageIds, clientMessageId)) {
      this.sendTo(client, {
        type: "pending_message_delete_result", id: requestId, status: "processing",
      });
      return;
    }
    const entry = actor.pendingCodexTurns.get(clientMessageId);
    if (entry === undefined) {
      if (!hasDeliveredReceipt(actor.deletedCodexMessageIds, clientMessageId)) {
        recordDeliveredReceipt(actor.deletedCodexMessageIds, clientMessageId);
        if (!this.persistChatReceipts()) {
          actor.deletedCodexMessageIds.delete(clientMessageId);
          this.sendTo(client, {
            type: "pending_message_delete_result",
            id: requestId,
            status: "failed",
            error: "Session Hub missing Codex turn delete receipt write failed",
          });
          return;
        }
      }
      this.sendTo(client, {
        type: "pending_message_delete_result", id: requestId, status: "not_found",
      });
      return;
    }
    const previousQueue = actor.codexQueue;
    const previousOrder = actor.codexOrder;
    actor.pendingCodexTurns.delete(clientMessageId);
    actor.codexQueue = previousQueue.filter(
      (queued) => queued.message.clientUserMessageId !== clientMessageId,
    );
    actor.codexOrder = previousOrder.filter((id) => id !== clientMessageId);
    recordDeliveredReceipt(actor.deletedCodexMessageIds, clientMessageId);
    if (!this.persistChatReceipts()) {
      actor.deletedCodexMessageIds.delete(clientMessageId);
      actor.pendingCodexTurns.set(clientMessageId, entry);
      actor.codexQueue = previousQueue;
      actor.codexOrder = previousOrder;
      this.sendTo(client, {
        type: "pending_message_delete_result",
        id: requestId,
        status: "failed",
        error: "Session Hub pending Codex turn delete receipt write failed",
      });
      return;
    }
    for (const waiter of entry.waiters) {
      this.sendTo(waiter.client, {
        type: "codex_turn_result",
        id: waiter.id,
        status: "failed",
        error: "Codex turn was deleted before processing",
      });
    }
    this.publishPendingMessageState(entry, "finished");
    this.sendTo(client, {
      type: "pending_message_delete_result", id: requestId, status: "deleted",
    });
    actor.codexDrainBlocked = false;
    void this.drainCodexQueue(session, actor);
  }

  /**
   * 未回答の設問が chat の注入を止めているか。
   *
   * 設問ダイアログの表示中に本文を打つと選択肢へ落ちるので、原則は回答（または TUI 側での解消）まで
   * durable queue に保留する。回答キーの注入中も同じ（受理の時点で `pendingQuestion` は clear
   * 済みだが、pane にはまだ設問が出ている）。
   *
   * 例外は利用者が「この設問に答えずに送る」と決めた送信が queue にあるとき（chat-cancel-choice）:
   * 設問を Esc で閉じてから注入するので保留しない。**`cancelQuestionId` がいま未回答の設問の id と
   * 一致するときだけ**解く。利用者が見ていない別の設問（queue に残っていた送信が、後から出た
   * 設問に出会う等）は閉じない。queue のどこかに 1 件あれば先頭から順に流す（FIFO を崩して
   * 後続だけを先に送らない。先に保留されていた発話も同じ利用者の発話で、設問を閉じれば届けられる）。
   * Codex の設問（App Server の request）は pane のダイアログではなく Esc で閉じられないため対象外。
   */
  private chatDrainHeldByQuestion(actor: SessionActor): boolean {
    if (actor.questionAnswerInjections > 0) return true;
    const pending = actor.pendingQuestion;
    if (pending === null) return false;
    if (pending.answerRoute !== "tui") return true;
    // 一度閉じられなかった設問は、利用者が新しい発話で改めて送るまで保留に戻す。
    if (actor.choiceCancelFailed?.questionId === pending.id) return true;
    return !actor.chatQueue.some((entry) => entry.message.cancelQuestionId === pending.id);
  }

  /**
   * 「今すぐ送信」を pane へ送る（chat-send-now）。chat の注入と同じ pane を触るので直列化する:
   * 注入の最中なら終わるのを待ち（`drainChatQueue` の終わりで呼び直される）、送っている間は
   * 注入を始めさせない。設問の表示中・回答キーの注入中は 1 キーも送らずに断る（chord は
   * ダイアログでは効かず、キーだけが選択肢へ落ちる）。
   */
  private async runSendNow(session: string, actor: SessionActor): Promise<void> {
    if (this.shuttingDown) {
      // 終了の準備中（graceful shutdown）は chord を送らない。1 キーも送らずに断る（待たせたまま接続を閉じると、
      // engine が再接続まで答えを返せない）。
      for (const waiter of actor.sendNowWaiters.splice(0)) {
        this.sendTo(waiter.client, {
          type: "chat_send_now_result", id: waiter.id, status: "blocked", error: SEND_NOW_BLOCKED_BY_SHUTDOWN,
        });
      }
      return;
    }
    if (actor.sendNowRunning || actor.chatDrainRunning || actor.workdirChange !== null ||
      this.opsModelReservations.has(session) || actor.sendNowWaiters.length === 0) return;
    // 待ちすぎた要求には chord を送らない（1 キーも送らずに失敗で返す）。
    const expired = actor.sendNowWaiters.filter(
      (waiter) => this.nowMs() - waiter.receivedAtMs > SEND_NOW_QUEUE_WAIT_LIMIT_MS);
    const changed = actor.sendNowWaiters.filter(waiter => !expired.includes(waiter) && waiter.expectedApiConversationId !== undefined
      && !this.matchesDeliveryTarget({ session, expectedConversationId: waiter.expectedApiConversationId, expectedExecutionRoute: "api" }));
    const waiters = actor.sendNowWaiters.filter(waiter => !expired.includes(waiter) && !changed.includes(waiter));
    actor.sendNowWaiters.length = 0;
    const reply = (outcome: SendQueuedNowOutcome, targets = waiters): void => {
      this.options.log?.(`audit chat-send-now session=${auditValue(session)} status=${outcome.status}`);
      for (const waiter of targets) {
        this.sendTo(waiter.client, {
          type: "chat_send_now_result", id: waiter.id, status: outcome.status,
          ...("reason" in outcome ? { error: outcome.reason } : {}),
        });
      }
    };
    if (expired.length > 0) reply({ status: "failed", reason: SEND_NOW_EXPIRED_IN_QUEUE }, expired);
    if (changed.length > 0) reply({ status: "blocked", reason: "API 作業の実行経路が変わりました。" }, changed);
    if (waiters.length === 0) {
      void this.drainChatQueue(session, actor);
      return;
    }
    // 設問を Esc で閉じている最中（`cancellingQuestionId`）は chat の注入の中なので、上の
    // `chatDrainRunning` で待っている。ここへ来るのは注入が終わった後だけ。
    const isApiAgent = this.apiAgentRuntime?.has(session) === true || this.options.metadataStore?.get(session)?.executionRoute === "api";
    if (actor.questionAnswerInjections > 0 || actor.pendingQuestion?.answerRoute === "tui" || (isApiAgent && actor.pendingQuestion !== null)) {
      reply({ status: "blocked", reason: SEND_NOW_BLOCKED_BY_DIALOG });
      // 注入の終わりから呼ばれた場合、残りの queue の再開はこちらの役目（門番は drain 側が持つ）。
      void this.drainChatQueue(session, actor);
      return;
    }
    actor.sendNowRunning = true;
    this.injectionsInFlight += 1;
    const terminals = this.terminals.pause(session);
    let outcome: SendQueuedNowOutcome;
    try {
      if (terminals.ready !== null) await terminals.ready;
      outcome = isApiAgent
        ? await (this.ensureApiAgent()?.sendQueuedNow?.(session) ??
          Promise.resolve<SendQueuedNowOutcome>({ status: "blocked", reason: "この API 作業は即時反映に対応していません。ホストを更新してください。" }))
        : await (this.options.sendNowInjector?.(session, terminals.resume) ??
          Promise.resolve<SendQueuedNowOutcome>({ status: "failed", reason: "send-now is unavailable" }));
    } catch (error) {
      outcome = { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    } finally {
      terminals.resume();
      this.injectionsInFlight -= 1;
      actor.sendNowRunning = false;
    }
    reply(outcome);
    // 明示 kill / reaper kill が await 中に actor を廃棄していたら、古い queue を動かさない。
    if (this.actors.get(session) !== actor) return;
    void this.drainChatQueue(session, actor);
    void this.runSendNow(session, actor);
  }

  opsApiLiveSession(conversationId: string): string | undefined {
    return this.apiAgentRuntime?.openSessions?.().find(({ session }) => {
      const meta = this.options.metadataStore.get(session);
      return (meta?.providerSessionId ?? meta?.claudeSessionId) === conversationId;
    })?.session;
  }

  opsApiLiveFolders(): string[] {
    return (this.apiAgentRuntime?.openSessions?.() ?? []).flatMap(({ session }) => {
      const meta = this.options.metadataStore.get(session);
      return meta === null ? [] : [meta.cwd];
    });
  }

  opsModelIdle(session: string): boolean {
    const actor = this.actors.get(session);
    return !this.shuttingDown && (actor === undefined || (
      actor.processingSince === null && actor.chatQueue.length === 0 && !actor.chatDrainRunning &&
      !actor.sendNowRunning && actor.workdirChange === null
    )) && this.opsChatWaiting(session) === undefined;
  }

  /** 会話の端末へ打ち込む間、ターミナルの側の打鍵を止める。 */
  pauseTerminalTyping(session: string): TypingPause {
    return this.terminals.pause(session);
  }

  reserveOpsModelChange(session: string): (() => void) | null {
    if (!this.opsModelIdle(session) || this.opsModelReservations.has(session)) return null;
    this.opsModelReservations.add(session);
    return () => {
      if (!this.opsModelReservations.delete(session)) return;
      const actor = this.actors.get(session);
      if (actor === undefined) return;
      void this.drainChatQueue(session, actor);
      void this.runSendNow(session, actor);
    };
  }

  opsRetireSession(session: string): void {
    this.retireSession(session);
  }

  opsChatRuntime(session: string, conversationId: string): string | undefined {
    const meta = this.options.metadataStore.get(session);
    if (meta === null || (meta.providerSessionId ?? meta.claudeSessionId) !== conversationId) return undefined;
    return JSON.stringify([this.opsChatProgress.boot, this.sessionGeneration(session), receiptSessionIdentity(meta),
      meta.executionRoute, meta.backend, meta.herdrSession, meta.herdrTerminalId]);
  }

  opsApiApprovalState(session: string, conversationId: string): (ApiAgentOpsApprovalState & { runtime: string }) | undefined {
    const runtime = this.opsChatRuntime(session, conversationId);
    const state = this.apiAgentRuntime?.opsApprovalState?.(session, conversationId);
    if (runtime === undefined || state === undefined) return undefined;
    return { ...state, runtime, idle: state.idle && this.opsApiQueueIdle(session) };
  }

  private opsApiQueueIdle(session: string): boolean {
    const actor = this.actors.get(session);
    return !this.shuttingDown && (actor === undefined || (actor.processingSince === null &&
      actor.workdirChange === null && actor.pendingQuestion === null && !actor.sendNowRunning &&
      !actor.chatDrainRunning && actor.pendingChatMessages.size === 0 && actor.chatOrder.length === 0));
  }

  async submitApprovedOpsApiChat(target: {
    session: string; conversationId: string; cwd: string; clientMessageId: string;
  }, text: string, expected: { runtime: string; revision: string }, unchanged: () => boolean): Promise<OpsResult> {
    const { session, conversationId, cwd, clientMessageId } = target;
    const runtime = this.apiAgentRuntime;
    const changed = { status: "target_changed", reason: "発話の順序または会話の実行設定が変わりました" };
    if (runtime?.submitApprovedTurn === undefined || !opsTerminalPromptSafe(text) || parseMergeIntent(text) !== undefined) return changed;
    const stillCurrent = (): boolean => this.opsApiQueueIdle(session) &&
      this.matchesDeliveryTarget({ session, expectedConversationId: conversationId, expectedCwd: cwd, opsRuntimeToken: expected.runtime }) &&
      unchanged();
    if (!stillCurrent()) return changed;
    const actor = this.actor(session);
    const saveAnchor = this.makeOpsBeforeSubmit({ session, text, clientMessageId, opsNormalTurn: true }, "api");
    try {
      await this.trackOp(runtime.submitApprovedTurn(session, conversationId, text, expected.revision, (turnId) => {
        if (!stillCurrent() || this.actors.get(session) !== actor) throw new ChatInjectionRejectedError("task_delivery_target_changed");
        saveAnchor?.(turnId);
      }));
    } catch (error) {
      if (error instanceof ChatInjectionRejectedError) return changed;
      if (error instanceof ApiAgentRejectedError) return { status: error.code === "conversation_in_use" || error.code === "not_open"
        ? "target_changed" : "execution_failed", reason: error.message };
      return { status: "outcome_unknown", reason: "API 作業へ発話が渡ったか確認できませんでした" };
    }
    recordDeliveredReceipt(actor.deliveredChatMessageIds, clientMessageId);
    this.recordChatDelivery(session, "claude", clientMessageId, text);
    this.persistChatReceipts();
    return { ...target, agent: "claude", route: "api", status: "accepted", delivery: "delivered",
      turnId: this.opsChatProgress.read(clientMessageId)?.turnId };
  }

  opsChatSeenAt(conversationId: string): number {
    return this.opsChatProgress.seenAt(conversationId);
  }

  markOpsChatSeen(result: OpsResult): void {
    const id = result["clientMessageId"];
    if (typeof id !== "string" || !["turn_completed", "turn_failed", "turn_interrupted"].includes(result.status)) return;
    const anchor = this.opsChatProgress.read(id);
    if (anchor === undefined) return;
    const seenAt = typeof result["endedAt"] === "number" ? result["endedAt"] : anchor.endedAt;
    if (seenAt === undefined) return;
    try { this.opsChatProgress.markSeen(anchor.conversationId, seenAt); }
    catch (error) { this.options.log?.(`ops の既読を保存できませんでした: ${String(error)}`); }
  }

  opsChatWaiting(session: string): Record<string, unknown> | undefined {
    const actor = this.actors.get(session);
    const approvals = approvalViews(listPendingApprovals(session));
    const ids = new Set(approvals.map((item) => item["approvalId"]));
    const generation = this.sessionGeneration(session);
    for (const [id, pending] of this.approvalStates) {
      if (pending.session === session && pending.generation === generation && !pending.resolved && !ids.has(id)) {
        approvals.push({ approvalId: id, tool: pending.tool, summary: pending.summary,
          ...(pending.sandboxRetry === true ? { sandboxRetry: true } : {}),
          ...(pending.reason !== undefined ? { reason: pending.reason } : {}) });
      }
    }
    const progress = this.apiAgentRuntime?.status(session)?.progress;
    if (approvals.length > 0 || progress?.phase === "approval") {
      return { kind: "tool_approval", approvals: approvals.length > 0 ? approvals : [{ tool: progress?.toolName }] };
    }
    const question = actor?.pendingQuestion;
    if (question != null) return { kind: "question", question: questionView({ session, ...question }) };
    if (actor?.usageLimitWatch?.state?.kind === "needs_enter" || progress?.phase === "question") return { kind: "input" };
    return undefined;
  }

  opsInterruptTarget(session: string, conversationId: string): { turnId: string; apply: () => Promise<OpsResult> } | undefined {
    const runtime = this.opsChatRuntime(session, conversationId);
    if (runtime === undefined) return undefined;
    const meta = this.options.metadataStore.get(session);
    const actor = this.actors.get(session);
    const api = meta?.executionRoute === "api";
    const codex = meta?.agent === "codex";
    const native = codex && this.codexTurnController?.activeTurnId?.(session) !== undefined;
    const managedPane = meta?.tmuxPaneId !== undefined || meta?.herdrPaneId !== undefined;
    const codexRollout = codex && !native && managedPane ? findCodexRollout(conversationId) : null;
    const terminal = !api && !native;
    const activeTurn = (): string | undefined => {
      if (api) return this.apiAgentRuntime?.activeTurnId?.(session);
      if (native) return this.codexTurnController?.activeTurnId?.(session);
      if (codex) return readOpsCodexActiveTurn(codexRollout);
      const current = this.actors.get(session);
      const firedAt = current?.turnStartFiredAtMs ?? current?.processingSinceMs;
      return current === actor && current?.processingSince !== null && firedAt != null ? String(firedAt) : undefined;
    };
    const turnId = activeTurn();
    if (turnId === undefined || (terminal && this.options.opsTerminalInterrupt === undefined)) return undefined;
    const stillActive = (): boolean => this.opsChatRuntime(session, conversationId) === runtime && activeTurn() === turnId;
    return { turnId, apply: async () => {
      if (!stillActive()) return { status: "target_changed", reason: "中断対象のターンが変わりました" };
      try {
        if (api) {
          if (!this.apiAgentRuntime?.interrupt(session, turnId)) return { status: "target_changed", reason: "中断対象のターンが変わりました" };
        } else if (native) {
          if (!await this.codexTurnController?.interruptExpectedTurn?.(session, conversationId, turnId)) {
            return { status: "target_changed", reason: "中断対象のターンが変わりました" };
          }
        } else {
          await this.options.opsTerminalInterrupt?.(session, stillActive);
        }
      } catch (error) {
        if (error instanceof ChatInjectionDeferredError) return { status: "target_changed", reason: "中断対象のターンが変わりました" };
        return { status: "outcome_unknown", reason: "中断が届いたか確認できませんでした" };
      }
      return { status: "completed", session, conversationId, turnId };
    } };
  }

  async submitOpsChat(target: {
    session: string; conversationId: string; cwd: string; agent: "claude" | "codex"; route: string; clientMessageId: string;
  }, text: string, options: { approvalPolicy?: "untrusted" | "on-request" | "never"; sandbox?: "workspace-write" | "read-only" | "danger-full-access"; collaborationMode?: "default" | "plan" } | undefined,
  effort?: string, expectedMode?: string, allowBypass = false): Promise<OpsResult> {
    const { session, conversationId, cwd, clientMessageId, agent, route } = target;
    const meta = this.options.metadataStore.get(session);
    if (!this.matchesDeliveryTarget({ session, expectedConversationId: conversationId, expectedCwd: cwd }) ||
      (meta?.executionRoute ?? "terminal") !== route || (meta?.agent ?? "claude") !== agent) {
      return { status: "target_changed", reason: "送信先の会話が変わりました" };
    }
    const id = randomUUID();
    const common = { id, session, text, expectedConversationId: conversationId, expectedCwd: cwd, opsNormalTurn: true as const,
      opsRuntimeToken: this.opsChatRuntime(session, conversationId) };
    const message: HubClientMessage = agent === "codex" ? {
      ...common, type: "codex_turn_submit", clientUserMessageId: clientMessageId, threadId: conversationId, cwd,
      ...(allowBypass ? { opsAllowBypass: true as const } : {}),
      approvalPolicy: options?.approvalPolicy ?? null, sandbox: options?.sandbox ?? null,
      collaborationMode: options?.collaborationMode ?? null, effort: effort ?? null, cliSandboxPolicy: true,
    } : { ...common, type: "chat_send", clientMessageId, ...(expectedMode !== undefined ? { opsExpectedPermissionMode: expectedMode } : {}) };
    const reply = await this.opsDispatch(message);
    const receipt = this.chatReceiptStatus(session, clientMessageId);
    if (receipt === "delivered" || reply?.status === "accepted" || reply?.status === "started" || reply?.status === "duplicate") {
      return { ...target, ...(this.opsChatProgress.read(clientMessageId)?.turnId ?
        { turnId: this.opsChatProgress.read(clientMessageId)?.turnId } : {}), status: "accepted", delivery: "delivered" };
    }
    if (receipt === "pending" || receipt === "uncertain" || reply === undefined || reply.error === "ops_delivery_unknown") {
      return { ...target, status: "outcome_unknown", stage: "send", reason: "送信の確定を確認できませんでした" };
    }
    const reason = reply.error;
    if (reason === "task_delivery_target_changed") return { ...target, status: "target_changed", reason: "送信先の会話が変わりました" };
    return { ...target, status: "execution_failed", stage: "send",
      reason: reason === OPS_PERMISSION_CHANGED ? "現在の許可モードを確認できません。アプリで通常の許可モードに設定してください"
        : reason === OPS_LITERAL_REQUIRED ? "エージェントの制御入力として扱われる本文は送れません"
          : reason === "ops_pending_input" ? "端末の入力欄に下書きがあります"
            : reason === "ops_send_queue_timeout" ? "送信順を待つ時間が過ぎたため、未送信の発話を取り消しました"
          : reason ?? "送信できませんでした" };
  }

  taskReviewCardsOccupied(session: string, conversationId: string, deliveryId: string): boolean {
    // 受領待ちの送信は開始フックがまだ無くても打ち切らない。
    return this.chatReceiptStatus(session, deliveryId) === "pending" || this.taskCompletionOccupied(session, conversationId);
  }

  async submitTaskReviewCards(request: TaskReviewCardsSubmission): Promise<string | undefined> {
    const { session, conversationId, cwd, method, deliveryId, text, turnOptions, effort } = request;
    const expected = { session, expectedConversationId: conversationId, expectedCwd: cwd };
    const meta = this.options.metadataStore.get(session);
    const current = meta?.executionRoute === "api" ? "claude_api" : meta?.agent ?? "claude";
    if (current !== method || !this.matchesDeliveryTarget(expected)) return "review_cards_session_unavailable";
    const actor = this.actors.get(session);
    if (this.taskCompletionOccupied(session, conversationId) || this.merges.has(session) || this.opsModelReservations.has(session) ||
        (actor !== undefined && (actor.chatOrder.length > 0 || actor.codexOrder.length > 0))) return "review_cards_session_busy";
    const common = { ...expected, id: randomUUID(), text };
    const reply = await this.opsDispatch(method === "codex" ? {
      ...common, type: "codex_turn_submit", clientUserMessageId: deliveryId, threadId: conversationId, cwd,
      approvalPolicy: turnOptions?.approvalPolicy ?? null, sandbox: turnOptions?.sandbox ?? null,
      collaborationMode: turnOptions?.collaborationMode ?? null, effort: effort ?? null, cliSandboxPolicy: true,
      ...(effort !== undefined ? { validateTaskEffort: true as const } : {}),
    } : { ...common, type: "chat_send", clientMessageId: deliveryId });
    const receipt = this.chatReceiptStatus(session, deliveryId);
    if (receipt === "delivered" || reply?.status === "accepted" || reply?.status === "started" || reply?.status === "duplicate") return undefined;
    if (reply?.error === "bad_effort" || reply?.error === "effort_needs_model" || reply?.error === "model_list_unavailable") return reply.error;
    if (reply?.error === "held_externally") return "review_cards_session_busy";
    if (receipt === "pending" || receipt === "uncertain" || reply === undefined ||
        reply.error?.endsWith("before delivery completed") || reply.error?.endsWith("before turn start completed")) {
      return "review_cards_delivery_unknown";
    }
    return reply.error === "task_delivery_target_changed" ? "review_cards_session_unavailable" : "review_cards_delivery_failed";
  }

  async submitReviewAnswer(target: {
    session: string; conversationId: string; cwd: string; agent: "claude" | "codex";
  }, answer: { deckId: string; requestId: string; text: string; retrying: boolean }): Promise<void> {
    const { session, conversationId, cwd, agent } = target;
    const clientMessageId = `review-${createHash("sha256").update(JSON.stringify([answer.deckId, answer.requestId])).digest("hex")}`;
    const meta = this.options.metadataStore.get(session);
    const expected = { session, expectedConversationId: conversationId, expectedCwd: cwd };
    if ((meta?.agent ?? "claude") !== agent || !this.matchesDeliveryTarget(expected)) {
      throw new ReviewDeliveryNotStarted("conversation_unavailable", "確認カードを出した会話を開いてから送ってください。");
    }
    const receipt = this.chatReceiptStatus(session, clientMessageId);
    if (receipt === "delivered") return;
    // 正常な履歴でも、停止・改版の間に配送不明の receipt が無くなる場合がある。
    // 送信結果の記録が予約済みなら、配送履歴のない依頼を新規として打ち直さない。
    if (receipt === "uncertain" || (answer.retrying && receipt === "unknown")) {
      throw new ReviewCardsError("delivery_unknown", "確認カードの結果が届いたか確認できませんでした。");
    }
    // 同じ依頼 ID は既存の送信待ち・配送記録に合流する。配信不明時の明示再送は行わない。
    const common = { ...expected, id: randomUUID(), text: answer.text };
    const reply = await this.opsDispatch(agent === "codex" ? {
      ...common, type: "codex_turn_submit", clientUserMessageId: clientMessageId, threadId: conversationId, cwd,
      approvalPolicy: null, effort: null, sandbox: null,
    } : { ...common, type: "chat_send", clientMessageId });
    const delivery = this.chatReceiptStatus(session, clientMessageId);
    if (delivery === "delivered" || (reply?.mergeQueued !== true &&
        (reply?.status === "accepted" || reply?.status === "started" || reply?.status === "duplicate"))) return;
    if (delivery === "pending" || delivery === "uncertain" || reply === undefined ||
        reply.error?.endsWith("before delivery completed") || reply.error?.endsWith("before turn start completed")) {
      throw new ReviewCardsError("delivery_unknown", "確認カードの結果が届いたか確認できませんでした。");
    }
    throw new ReviewDeliveryNotStarted("delivery_failed", "確認カードの結果を送信できませんでした。");
  }

  private opsDispatch(message: Extract<HubClientMessage, { type: "codex_turn_submit" | "chat_send" }>): Promise<
    Extract<HubServerMessage, { type: "codex_turn_result" | "chat_send_result" }> | undefined
  > {
    return new Promise((resolve) => {
      const client = {};
      const finish = (reply?: Extract<HubServerMessage, { type: "codex_turn_result" | "chat_send_result" }>): void => {
        clearTimeout(timer);
        this.unregisterClient(client);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        // 待機中の送信を取り除けた場合だけここで失敗を返す。注入中はその同じ注入の応答を待つ。
        if (this.cancelWaitingOpsSend(message)) {
          finish(message.type === "chat_send"
            ? { type: "chat_send_result", id: message.id, status: "failed", error: "ops_send_queue_timeout" }
            : { type: "codex_turn_result", id: message.id, status: "failed", error: "ops_send_queue_timeout" });
        }
      }, 100_000);
      this.registerClient(client, (line) => {
        const reply = decodeHubServerLine(line);
        if ((reply?.type === "codex_turn_result" || reply?.type === "chat_send_result") && reply.id === message.id) finish(reply);
      });
      this.handleClientMessage(client, encodeHubMessage(message));
    });
  }

  private cancelWaitingOpsSend(message: Extract<HubClientMessage, { type: "codex_turn_submit" | "chat_send" }>): boolean {
    const actor = this.actors.get(message.session);
    if (actor === undefined) return false;
    if (message.type === "chat_send") {
      const id = message.clientMessageId;
      const index = actor.chatQueue.findIndex((entry) => entry.message.clientMessageId === id);
      if (index < 0) return false;
      actor.chatQueue.splice(index, 1);
      actor.pendingChatMessages.delete(id);
      removeOrderedID(actor.chatOrder, id);
      void this.drainChatQueue(message.session, actor);
    } else {
      const id = message.clientUserMessageId;
      const index = actor.codexQueue.findIndex((entry) => entry.message.clientUserMessageId === id);
      if (index < 0) return false;
      actor.codexQueue.splice(index, 1);
      actor.pendingCodexTurns.delete(id);
      removeOrderedID(actor.codexOrder, id);
      void this.drainCodexQueue(message.session, actor);
    }
    this.persistChatReceipts();
    return true;
  }

  private makeOpsBeforeSubmit(message: { session: string; text: string; clientMessageId: string; opsNormalTurn?: true }, route: string):
    ((turnId?: string) => void) | undefined {
    if (message.opsNormalTurn !== true || !isOpsChatMessageId(message.clientMessageId)) return undefined;
    const prepared = this.options.metadataStore.get(message.session);
    const preparedId = prepared?.providerSessionId ?? prepared?.claudeSessionId;
    const codexOffset = prepared?.agent === "codex" && preparedId !== undefined ? opsTranscriptOffset(findCodexRollout(preparedId)) : undefined;
    return (turnId) => {
      const meta = this.options.metadataStore.get(message.session);
      const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
      if (meta === null || conversationId === undefined || conversationId !== preparedId || meta.agent === "agy") {
        throw new ChatInjectionRejectedError("task_delivery_target_changed");
      }
      const startedAt = this.nowMs();
      if (route === "terminal" && meta.agent !== "codex" && this.actors.get(message.session)?.processingSince != null) {
        throw new ChatInjectionRejectedError("別のターンが始まりました");
      }
      const transcript = meta.agent === "codex" ? codexOffset
        : opsTranscriptOffset((this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta));
      this.opsChatProgress.save({ session: message.session, conversationId, cwd: meta.cwd, agent: meta.agent ?? "claude", route,
        clientMessageId: message.clientMessageId, boot: this.opsChatProgress.boot, startedAt, turnId, textHash: utteranceDigest(message.text), transcript });
    };
  }

  private identifyOpsTerminalPrompt(session: string, atMs: number, digest: string): void {
    const anchor = this.opsChatProgress.current(session);
    if (anchor?.agent !== "claude" || anchor.route !== "terminal" || atMs < anchor.startedAt) return;
    try {
      if (anchor.hookAt === undefined && anchor.textHash === digest) {
        this.opsChatProgress.save({ ...anchor, hookAt: atMs });
      } else if (anchor.hookAt !== atMs) {
        this.opsChatProgress.end(session, "unknown", atMs);
      }
    } catch (error) { this.options.log?.(`ops の発話を照合できませんでした session=${session}: ${String(error)}`); }
  }

  private opsTurnTranscript(anchor: OpsChatAnchor): TurnTranscript {
    const { session, conversationId, cwd, agent } = anchor;
    const meta = this.options.metadataStore.get(session);
    const current = (meta?.providerSessionId ?? meta?.claudeSessionId) === conversationId;
    const file = agent === "codex" ? findCodexRollout(conversationId)
      : current && meta !== null && this.options.transcriptPathFor !== undefined ? this.options.transcriptPathFor(meta)
        : locateClaudeTranscript(conversationId, current ? meta?.cwd ?? cwd : cwd)?.path ?? null;
    return file === null ? { reply: null } : agent === "codex" ? readOpsCodexTurn(file, anchor) : readOpsClaudeTurn(file, anchor);
  }

  private finishOpsChat(session: string, outcome: NonNullable<OpsChatAnchor["outcome"]>, endedAt: number, turnId?: string, reason?: string): void {
    try {
      const anchor = this.opsChatProgress.current(session);
      if (anchor === undefined || (turnId !== undefined && turnId !== anchor.turnId)) return;
      const snapshot = this.opsTurnTranscript({ ...anchor, endedAt });
      if (anchor.agent === "claude" && anchor.route === "terminal" && anchor.hookAt === undefined && anchor.turnId === undefined &&
        outcome !== "unknown" && snapshot.turnId === undefined) return;
      this.opsChatProgress.end(session, outcome, endedAt, turnId, reason, snapshot);
    }
    catch (error) { this.options.log?.(`ops のターン結果を保存できませんでした session=${session}: ${String(error)}`); }
  }

  async recoverOpsChat(target: Record<string, unknown>): Promise<OpsResult | undefined> {
    const id = target["clientMessageId"];
    if (typeof id !== "string") return undefined;
    const anchor = this.opsChatProgress.read(id);
    if (anchor === undefined || this.chatReceiptStatus(anchor.session, id) !== "delivered") return undefined;
    return { ...target, session: anchor.session, conversationId: anchor.conversationId, status: "accepted", delivery: "delivered" };
  }

  async opsChatStatus(receipt: OpsResult): Promise<OpsResult> {
    const id = receipt["clientMessageId"];
    const anchor = typeof id === "string" ? this.opsChatProgress.read(id) : undefined;
    if (anchor === undefined) return { ...receipt, status: "outcome_unknown", reason: "送信とターンを照合できません" };
    const { session, conversationId } = anchor;
    const meta = this.options.metadataStore.get(session);
    const same = (meta?.providerSessionId ?? meta?.claudeSessionId) === conversationId;
    const snapshot = this.opsTurnTranscript(anchor);
    const current = anchor.boot === this.opsChatProgress.boot && this.opsChatProgress.current(session)?.clientMessageId === id && same;
    const turnId = snapshot.turnId ?? anchor.turnId;
    const endedAt = snapshot.endedAt ?? anchor.endedAt;
    const detail = { ...receipt, ...(turnId === undefined ? {} : { turnId }), ...(endedAt !== undefined && Number.isFinite(endedAt) ? { endedAt } : {}), reply: snapshot.reply ?? anchor.reply ?? null };
    const outcome = snapshot.outcome ?? anchor.outcome;
    if (outcome !== undefined) {
      if (current && snapshot.outcome !== undefined) {
        this.finishOpsChat(session, snapshot.outcome, endedAt ?? this.nowMs(), anchor.turnId, snapshot.reason);
      }
      const status = outcome === "completed" ? "turn_completed" : outcome === "interrupted" ? "turn_interrupted"
        : outcome === "failed" ? "turn_failed" : "outcome_unknown";
      return { ...detail, status, ...(status === "turn_completed" ? {} : {
        stage: "turn", reason: snapshot.reason ?? anchor.reason ?? (status === "turn_interrupted" ? "ターンは中断されました" : "ターンの実行結果を確認してください"),
      }) };
    }
    if (!current || snapshot.superseded) {
      if (current) this.finishOpsChat(session, "unknown", this.nowMs());
      return { ...detail, status: "outcome_unknown", stage: "turn", reason: "このターンの完了を照合できませんでした" };
    }
    if (anchor.agent === "claude" && anchor.route === "terminal" && turnId === undefined && anchor.hookAt === undefined) {
      if (this.nowMs() - anchor.startedAt > 120_000) {
        this.finishOpsChat(session, "unknown", this.nowMs());
        return { ...detail, status: "outcome_unknown", stage: "turn", reason: "発話を会話ログと照合できませんでした" };
      }
      return { ...detail, status: "in_progress" };
    }
    if (turnId !== undefined && anchor.turnId === undefined) {
      try { this.opsChatProgress.save({ ...anchor, turnId }); } catch { /* 次の確認で再試行する。 */ }
    }
    const waiting = this.opsChatWaiting(session);
    return waiting === undefined ? { ...detail, status: "in_progress" }
      : { ...detail, status: "awaiting_input", waiting };
  }

  private matchesDeliveryTarget(message: { session: string; expectedConversationId?: string; expectedCwd?: string; opsRuntimeToken?: string;
    expectedExecutionRoute?: "api" | "terminal" }): boolean {
    const { session, expectedConversationId, expectedCwd, opsRuntimeToken, expectedExecutionRoute } = message;
    if (opsRuntimeToken !== undefined && (expectedConversationId === undefined ||
      this.opsChatRuntime(session, expectedConversationId) !== opsRuntimeToken)) return false;
    if (expectedConversationId === undefined && expectedCwd === undefined && expectedExecutionRoute === undefined) return true;
    const meta = this.options.metadataStore.get(session);
    // 削除直後で作業先の記録がまだ更新されていない場合も移動済みとは扱わない。
    return meta !== null &&
      (expectedExecutionRoute === undefined || ((meta.agent ?? "claude") === "claude" && (meta.executionRoute ?? "terminal") === expectedExecutionRoute)) &&
      (expectedConversationId === undefined || (meta.providerSessionId ?? meta.claudeSessionId) === expectedConversationId) &&
      (expectedCwd === undefined || (fs.existsSync(expectedCwd) && canonicalPath(meta.cwd) === canonicalPath(expectedCwd)));
  }

  private async drainChatQueue(session: string, actor: SessionActor): Promise<void> {
    if (this.shuttingDown || this.opsModelReservations.has(session) || actor.chatDrainRunning || actor.chatDrainBlocked || actor.sendNowRunning ||
      actor.workdirChange !== null || actor.terminalDraftTimer !== null || this.chatDrainHeldByQuestion(actor)) return;
    actor.chatDrainRunning = true;
    try {
      // 終了の準備に入ったら次の発話へ進まない（queued のまま残し、次の hub に届けさせる）。
      while (!this.shuttingDown && !this.chatDrainHeldByQuestion(actor)) {
        // ターミナルで打ったばかりなら、書きかけの文が無いかを確かめる（本文を打つと、入力欄の文字が消える）。
        if (actor.chatQueue.length > 0 && this.terminals.typedRecently(session)) {
          if (await this.terminals.draftInProgress(session)) {
            this.retryAfterTerminalDraft(session, actor);
            break;
          }
          if (this.shuttingDown || this.chatDrainHeldByQuestion(actor)) break;
        }
        const entry = actor.chatQueue[0];
        if (entry === undefined) break;
        const { message } = entry;
        // journal のセッション順序を権威とする。ただし配送不明（uncertain）の送信は飛ばす（send-past-uncertain）:
        // 利用者が再送か削除を選ぶまで動かないので、待たせると後ろの送信が全部止まる（実機 2026-12-03: 入力欄待ちで
        // 失敗した 1 通の後ろで、次の送信が届かなかった）。明示の再送はそのとき送信順の先頭として流れる。
        if (chatOrderHead(actor) !== message.clientMessageId ||
          (message.opsNormalTurn === true && actor.processingSince !== null)) break;
        // 取り込みの間は、依頼の後に届いた送信を待たせる（取り込みのターンに別の発話を割り込ませない）。
        if (this.mergeHoldsDelivery(session, message.clientMessageId)) break;
        actor.chatQueue.shift();
        this.injectionsInFlight += 1;
        // この注入が閉じることになる設問（ここまで来て未回答の設問が残っているのは、それを指す
        // `cancelQuestionId` 付きの送信が queue にあって保留が解けたときだけ）。注入の前に控える:
        // await の間に別の設問へ替わっていたら触らない。
        const cancelledQuestion = actor.pendingQuestion;
        if (cancelledQuestion !== null) actor.cancellingQuestionId = cancelledQuestion.id;
        let resumeTerminals = (): void => {};
        try {
          const targetError = message.expectedExecutionRoute !== undefined ? "execution_route_changed" : "task_delivery_target_changed";
          if (!this.matchesDeliveryTarget(message)) throw new ChatInjectionRejectedError(targetError);
          const merge = this.merges.get(session);
          if (parseMergeIntent(message.text) !== undefined && merge?.messageId !== message.clientMessageId) {
            throw new ChatInjectionRejectedError("merge_check_stale");
          }
          if (merge?.messageId === message.clientMessageId) merge.injected = true;
          actor.injectingChatMessageIds.add(message.clientMessageId);
          if (!this.persistChatReceipts()) {
            actor.injectingChatMessageIds.delete(message.clientMessageId);
            actor.chatQueue.unshift(entry);
            actor.chatDrainBlocked = true;
            for (const waiter of entry.waiters) {
              this.sendTo(waiter.client, {
                type: "chat_send_result", id: waiter.id, status: "failed",
                error: "Session Hub injecting receipt write failed",
              });
            }
            this.publishPendingMessageState(entry, "held");
            break;
          }
          this.publishPendingMessageState(entry, "started");
          const resolveCancelledQuestion = (): void => {
            if (cancelledQuestion === null || this.actors.get(session) !== actor ||
              actor.pendingQuestion?.id !== cancelledQuestion.id) return;
            this.setPendingQuestion(session, actor, null);
            this.broadcast({ type: "question_event", session, event: "dismiss", id: cancelledQuestion.id });
            this.options.log?.(
              `audit chat-cancel-choice session=${auditValue(session)} question=${auditValue(cancelledQuestion.id)}`,
            );
          };
          const transport = this.options.metadataStore.get(session)?.executionRoute === "api" ? "api" : "terminal";
          if (transport === "terminal") actor.previewPump?.invalidateResidue?.();
          const feedback = this.beginReviewFeedback(session, actor, message.clientMessageId, message.text,
            transport, message.cancelQuestionId);
          const isSessionCurrent = (): boolean => this.actors.get(session) === actor;
          const opsBeforeSubmit = this.makeOpsBeforeSubmit(message, transport);
          await (this.options.chatInjector?.(message.text, session, {
            clientMessageId: message.clientMessageId,
            ...(message.opsNormalTurn === true ? { opsNormalTurn: true, opsExpectedPermissionMode: message.opsExpectedPermissionMode, opsBeforeSubmit } : {}),
            ...(feedback !== undefined ? { reviewFeedback: {
              taskId: feedback.taskId, onInputAccepted: () => this.acceptReviewFeedbackStart(session, actor, feedback),
              onDeferred: () => this.reviewFeedback.get(actor)?.delete(feedback.clientMessageId),
            } } : {}),
            recordedPromptText: () => this.trailingUserPromptText(session),
            cancelChoice: cancelledQuestion !== null,
            // 閉じた時点で片付ける（続く本文の注入が失敗しても、TUI に設問はもう無い）。
            onChoiceCancelled: resolveCancelledQuestion,
            onResidueDiscarded: (text) => this.publishResidueDiscarded(session, message.id, text),
            isSessionCurrent,
            // 終了の準備に入ったら、打ち始める前の発話は見送らせる（起動待ちの間まで終了を待たせない）。
            mayStartTyping: () => {
              if (!isSessionCurrent()) return false;
              if (!this.matchesDeliveryTarget(message)) throw new ChatInjectionRejectedError(targetError);
              return !this.shuttingDown;
            },
            beforeTyping: async () => {
              const paused = this.terminals.pause(session);
              resumeTerminals = paused.resume;
              await paused.ready;
              // 確かめてから手を止めるまでの間に、書き始めていた。
              if (await this.terminals.draftInProgress(session)) throw new ChatInjectionDeferredError();
            },
          }) ?? Promise.resolve());
          // 明示 kill / reaper kill が注入 await 中に actor を廃棄した場合、同名の新 actorへ
          // 古い receipt を復活させない。waiter は retireSession が既に失敗で解放している。
          if (this.actors.get(session) !== actor) continue;
          // 本文が入力欄へ届いた = 設問はもう pane を塞いでいない（閉じたのを見届けた場合に加え、
          // TUI 側で先に解消されていて dismiss だけが届いていなかった場合もここで片付く）。
          resolveCancelledQuestion();
          actor.injectingChatMessageIds.delete(message.clientMessageId);
          actor.pendingChatMessages.delete(message.clientMessageId);
          removeOrderedID(actor.chatOrder, message.clientMessageId);
          recordDeliveredReceipt(actor.deliveredChatMessageIds, message.clientMessageId);
          this.recordChatDelivery(session, "claude", message.clientMessageId, message.text);
          const receiptPersisted = this.persistChatReceipts();
          if (!receiptPersisted) {
            // pane 注入済みというメモリ上の権威結果を返す。failed を返すと利用者の明示再送で
            // 二重実行になるため、durability は dirty retry と監査ログで回復させる。
            this.options.log?.(
              `chat delivered receipt 遅延永続化 session=${session} clientMessageId=${message.clientMessageId}`,
            );
          }
          if (feedback !== undefined) this.acceptReviewFeedbackReceipt(session, actor, feedback);
          this.publishPendingMessageState(entry, "finished");
          for (const waiter of entry.waiters) {
            this.sendTo(waiter.client, { type: "chat_send_result", id: waiter.id, status: "accepted" });
          }
        } catch (error) {
          // retire が注入 await 中に actor を廃棄した場合、catch から同名 actor や
          // 古い会話のエラーマーカーを復活させない。
          if (this.actors.get(session) !== actor) continue;
          actor.injectingChatMessageIds.delete(message.clientMessageId);
          this.reviewFeedback.get(actor)?.delete(message.clientMessageId);
          if (error instanceof ChatInjectionDeferredError) {
            // 終了の準備中か、ターミナルで書き始めていたので、打ち始める前に見送った（1 キーも打っていない）。queue の
            // 先頭へ戻して queued のまま残し、次の hub か、書き終えた後の自分が届ける。waiter には答えない（接続を閉じると engine が配送不明にし、
            // アプリの明示再送が次の hub の queued へ合流する）。
            actor.chatQueue.unshift(entry);
            const merge = this.merges.get(session);
            if (merge?.messageId === message.clientMessageId) merge.injected = false;
            this.persistChatReceipts();
            this.publishPendingMessageState(entry, "held");
            this.options.log?.(`audit chat-inject-deferred session=${auditValue(session)}`);
            continue;
          }
          actor.pendingChatMessages.delete(message.clientMessageId);
          // `/login` 中の門番（LoginCodeError）は 1 キーも送る前の確定拒否 = 非配達が確定している。
          // uncertain（配送不明）に積むと削除不能・後続ブロックのゾンビになるので、失敗として
          // そのまま片付ける。それ以外の注入失敗は従来どおり配送不明として明示再送に倒す。
          // 1 キーも打つ前に諦めた注入（`/login` 門番・ダイアログ表示中・残存を流し切れない）は
          // **非配達が確定**している。uncertain は「二重送信が怖くて消せない」分類なので、
          // ここへ積むと削除不能・後続ブロックのゾンビになる（下のコメント参照）。
          const rejectedBeforeSend =
            error instanceof LoginCodeError || error instanceof ChatInjectionRejectedError;
          // 設問を閉じられなかった（設問はまだ未回答で残っている）。後続の保留分で Esc を
          // 撃ち直さない。
          if (cancelledQuestion !== null && actor.pendingQuestion?.id === cancelledQuestion.id) {
            const failed = actor.choiceCancelFailed?.questionId === cancelledQuestion.id
              ? actor.choiceCancelFailed
              : { questionId: cancelledQuestion.id, clientMessageIds: new Set<string>() };
            failed.clientMessageIds.add(message.clientMessageId);
            actor.choiceCancelFailed = failed;
          }
          if (rejectedBeforeSend) {
            const merge = this.merges.get(session);
            if (merge?.messageId === message.clientMessageId && merge.startedAt === undefined) {
              this.releaseMerge(session, merge, undefined, false, error instanceof Error ? error.message : "merge_delivery_failed");
            }
            removeOrderedID(actor.chatOrder, message.clientMessageId);
          } else if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientMessageId)) {
            removeOrderedID(actor.chatOrder, message.clientMessageId);
            this.finishOpsChat(session, "unknown", this.nowMs());
          } else {
            actor.uncertainChatMessages.set(message.clientMessageId, message);
          }
          this.persistChatReceipts();
          this.publishPendingMessageState(entry, "finished");
          // 利用者向け文言だけを出す（`String(error)` は `LoginCodeError: …` と型名が前置される）。
          const userText = !rejectedBeforeSend && isOpsChatMessageId(message.clientMessageId) ? "ops_delivery_unknown"
            : rejectedBeforeSend && error instanceof Error ? error.message : String(error);
          for (const waiter of entry.waiters) {
            this.sendTo(waiter.client, {
              type: "chat_send_result", id: waiter.id, status: "failed", error: userText,
            });
          }
          const notice = userText === DIALOG_WAITING_FOR_DRAFT
            ? "端末の入力欄に下書きが残っています。退避するか消してから、送り直してください。"
            : userText;
          this.publishCodexMarker(session, `chat-send-error-${message.id}`, `⚠️ メッセージ送信失敗: ${notice}`);
          this.options.log?.(`chat 注入失敗 session=${session}: ${String(error)}`);
        } finally {
          this.injectionsInFlight -= 1;
          resumeTerminals();
          // 閉じ終えた（設問は片付いた）か、諦めた（設問は残っている = また回答を受け付ける）。
          if (cancelledQuestion !== null && actor.cancellingQuestionId === cancelledQuestion.id) {
            actor.cancellingQuestionId = null;
          }
        }
      }
    } finally {
      actor.chatDrainRunning = false;
      if (actor.sendNowWaiters.length > 0) {
        // 注入が終わるのを待っていた「今すぐ送信」を先に流す（残りの queue はその後で再開する）。
        void this.runSendNow(session, actor);
      } else if (!actor.chatDrainBlocked && actor.terminalDraftTimer === null && !this.chatDrainHeldByQuestion(actor) && actor.chatQueue.length > 0 &&
        chatOrderHead(actor) === actor.chatQueue[0]?.message.clientMessageId &&
        !(actor.chatQueue[0]?.message.opsNormalTurn === true && actor.processingSince !== null) &&
        // 取り込みの間に待たせている先頭は、押さえを外したとき（releaseMerge）に流す。
        !this.mergeHoldsDelivery(session, actor.chatQueue[0]?.message.clientMessageId ?? "")) {
        void this.drainChatQueue(session, actor);
      }
    }
  }

  /** 待たせた送信を、少し後に見直す。書きかけの文が送られるか消されるか、最後に打ってから 10 秒たてば流れる。 */
  private retryAfterTerminalDraft(session: string, actor: SessionActor): void {
    const waiting = actor.chatQueue[0]?.message.clientMessageId ?? null;
    if (waiting !== actor.terminalDraftWaiting) {
      actor.terminalDraftWaiting = waiting;
      this.options.log?.(`audit chat-wait-terminal-draft session=${auditValue(session)}`);
    }
    actor.terminalDraftTimer = setTimeout(() => {
      actor.terminalDraftTimer = null;
      void this.drainChatQueue(session, actor);
    }, TERMINAL_DRAFT_RETRY_MS);
    actor.terminalDraftTimer.unref();
  }

  private ensureCodexAppServer(): NonNullable<SessionHub["codexAppServer"]> {
    this.codexAppServer ??= (this.options.codexAppServerFactory ??
      (() => new CodexAppServerManager({ ...(this.options.log ? { log: this.options.log } : {}) })))();
    return this.codexAppServer;
  }

  private ensureCodexTurnController(): CodexTurnControllerRuntime {
    if (this.codexTurnController !== null) return this.codexTurnController;
    const appServer = this.ensureCodexAppServer();
    const connectIfRunning = appServer.connectIfRunning?.bind(appServer);
    if (connectIfRunning !== undefined) {
      let pending: Promise<string | undefined> | undefined;
      // 先行する error 注記と turn/completed の push が同じ読み取りを共有する。
      this.loadCodexUsageLimitResetAt = () => pending ??= readCodexUsageLimitResetAt({ connectIfRunning }, this.nowMs)
        .finally(() => { pending = undefined; });
    }
    const create = this.options.codexTurnControllerFactory ??
      ((options: CodexNativeTurnControllerOptions) => new CodexNativeTurnController(options));
    this.codexTurnController = create({
      appServer,
      skippedAsyncQuestionsPath: this.options.pendingQuestionsPath === undefined
        ? undefined : `${this.options.pendingQuestionsPath}.codex-async-skips`,
      readUsageLimitResetAt: this.loadCodexUsageLimitResetAt,
      onTailiiBotTool: this.options.onTailiiBotTool,
      log: (message) => this.options.log?.(message),
      onProcessing: (session, state, outcome) => {
        const actor = this.actors.get(session);
        if (state === "active") {
          if (actor !== undefined) actor.codexUsageLimitPush = undefined;
          // 新しいターン: 前のターンの回答は完了通知の本文に使わない。
          if (!this.activeCodexTurns.has(session)) this.codexTurnAnswers.delete(session);
          this.activeCodexTurns.add(session);
        } else {
          this.activeCodexTurns.delete(session);
        }
        const wasProcessing = actor?.processingSince != null;
        this.applyProcessing(session, state);
        this.broadcast(this.processingBroadcast(session, state));
        // Codex の turn 終了（turn/completed の status）に合わせて push と会話イベントを扱う。
        if (state === "done" && outcome !== undefined) this.handleCodexTurnOutcomePush(session, outcome, wasProcessing);
        // 購読者ゼロで turn が終われば接続を畳む。ただし目標（goal）が active な会話は畳まない:
        // 継続 turn は server 起点で、購読を落とすと処理中 / heartbeat / 完了通知を観測できない
        // （reaper が idle 扱いで pane を掃除する）ため（codex-goal）。
        if (state === "done") this.maybeCloseIdleCodexSession(session);
      },
      onTurnStarted: (session) => {
        const atMs = this.nowMs();
        this.actor(session).codexActivityAtMs = atMs;
        this.emitChatObservation(session, { type: "codex_turn_started" }, atMs);
      },
      onGoal: (session, goal) => {
        // 目標の現在値を会話 stream に載せる（replay buffer 経由で後から加わった購読者にも届く）。
        this.publishConversationEvent(session, this.actor(session), {
          type: "codex_goal_state", v: PROTOCOL_V2, session, ...(goal !== null ? { goal } : {}),
        });
        if (goal === null || goal.status !== "active") this.maybeCloseIdleCodexSession(session);
      },
      onApprovalEvent: (event) => {
        if (event.event === "pending") {
          this.announceUnreachableCodexApproval(event);
          return;
        }
        if (event.event === "request") this.trackApproval(event.id, event.session, false, event.tool, undefined, event);
        this.recordChatApproval(event.session, event.id, event.event, event.tool, event);
        if (event.event === "resolved") {
          this.trackApproval(event.id, event.session, true);
          this.broadcast({ type: "remote_pending_cleared", v: PROTOCOL_V1, id: event.id, session: event.session, kind: "approval" });
        }
      },
      onCollaborationMode: (session, mode) => {
        // backfill 中は iOS が live 行を history-done まで捨てるため、finish で配る値も最新へ更新しておく。
        const live = this.actors.get(session)?.codexLive ?? null;
        if (live !== null) {
          live.lastCollaborationMode = mode;
          if (live.phase === "backfill") live.subscribedCollaborationMode = mode;
        }
        this.publishCodexMarker(session, CODEX_COLLABORATION_MODE_STREAM_ID, mode);
      },
      onModel: (session, model) => this.publishCodexMarker(session, CODEX_MODEL_STREAM_ID, model),
      onCwd: (session, cwd, threadId) => this.applyCodexThreadCwd(session, cwd, threadId),
      onTokenUsage: (session, totalTokens, contextWindow) => {
        this.publishCodexMarker(session, CODEX_CONTEXT_STREAM_ID, String(totalTokens));
        if (contextWindow !== null) {
          this.publishCodexMarker(session, CODEX_CONTEXT_WINDOW_STREAM_ID, String(contextWindow));
        }
      },
      onQuestion: ({ session, id, questions }) => {
        const actor = this.actor(session);
        const previous = actor.pendingQuestion;
        this.setPendingQuestion(session, actor, { id, questions, answerRoute: "codex_native" });
        this.broadcast({ type: "question_event", session, event: "prompt", id, questions });
        // 背景会話の非同期設問は一覧に出ない。前の停止型設問のバッジを個別に閉じる。
        if (previous?.answerRoute === "codex_native" && previous.id !== id && !isNonBlockingQuestionId(previous.id)) {
          this.broadcast({ type: "question_event", session, event: "dismiss", id: previous.id });
        }
      },
      onQuestionDismiss: (session, id) => {
        const actor = this.actors.get(session);
        // answerQuestion は first-wins 側が既に clear+broadcast 済み。controller 自発 dismiss
        // （turn 完了/close）のときだけここで状態とイベントを更新する。
        if (actor?.pendingQuestion?.id !== id) return;
        this.setPendingQuestion(session, actor, null);
        this.broadcast({ type: "question_event", session, event: "dismiss", id });
        void this.drainChatQueue(session, actor);
      },
      onChatItem: ({ session, itemId, payload }) => {
        // 完了通知の本文用に、今のターンの最後の回答を持つ（購読者ゼロでも。下の配信は購読者がいるときだけ）。
        if (payload.type === "chat_output" && payload.role === "assistant" && !payload.streamId.startsWith("pc:") &&
          payload.text.trim().length > 0) {
          this.codexTurnAnswers.set(session, payload.text);
        }
        // 購読者がいなくても、App Server が知らせた発話の印は見る（codex-echo-settle）。
        const echoActor = this.actors.get(session);
        if (echoActor !== undefined) this.noteCodexUserEcho(session, echoActor, payload);
        this.handleCodexChatItem(session, itemId, payload);
      },
      onConfirmedPermissions: (session, threadId, snapshot, fromBootstrap) =>
        this.recordCodexConfirmedPermissions(session, threadId, snapshot, fromBootstrap),
      onDisconnect: (session, error) => this.handleCodexDisconnect(session, error),
      onThreadTitle: ({ session, threadId, title, source, attempts, error }) => {
        if (error !== null) {
          this.options.log?.(
            `Codex title 生成失敗 session=${session} thread=${threadId} attempts=${attempts}: ${error}`,
          );
          return;
        }
        const attemptSuffix = attempts > 1 ? ` attempts=${attempts}` : "";
        this.options.log?.(
          title === null
            ? `Codex title 生成スキップ session=${session} thread=${threadId}${attemptSuffix}`
            : source === "promptFallback"
              ? `Codex title 先頭文fallback session=${session} thread=${threadId}${attemptSuffix} title=${title}`
              : `Codex title AI生成成功 session=${session} thread=${threadId}${attemptSuffix} title=${title}`,
        );
      },
    });
    return this.codexTurnController;
  }

  private ensureAgyProcessPool(): AgyProcessPool {
    if (this.agyProcessPool === null) {
      this.agyProcessPool = new AgyProcessPool({
        ...(this.options.log ? { onLog: (message) => this.options.log?.(message) } : {}),
      });
    }
    return this.agyProcessPool;
  }

  private ensureAgySessionStore(): AgySessionStoreLike | null {
    if (this.options.agySessionStore !== undefined) return this.options.agySessionStore;
    if (this.options.agyTurnControllerFactory !== undefined) return null;
    if (this.agySessionStoreInstance === null) {
      this.agySessionStoreInstance = new AgySessionStore({
        getPool: () => this.ensureAgyProcessPool(),
        requireDataDir: true,
        ...(this.options.log ? { onLog: (message) => this.options.log?.(message) } : {}),
      });
    }
    return this.agySessionStoreInstance;
  }

  /**
   * 開いたままの agy の会話の作業フォルダ（ワークツリー）が消えていたら閉じる。次に開くとき `agyOpenCwd` が本体で開き直す
   * （会話の中で agy 自身にワークツリーを片付けさせた場合など。agy の中の会話は消えたフォルダのままになる）。
   * ターンの途中は閉じない（動いているものを止めない）。
   */
  private closeAgySessionInMissingWorktree(session: string): void {
    if (!this.openAgySessions.has(session) || this.activeAgyTurns.has(session)) return;
    const meta = this.options.metadataStore.get(session);
    if (meta === null || meta.agent !== "agy" || missingWorktreeFallback(meta.cwd) === null) return;
    this.options.log?.(`作業フォルダが消えた agy の会話を開き直す session=${session} cwd=${meta.cwd}`);
    this.closeAgySession(session, { notifyWatchers: false });
  }

  /**
   * agy の会話を開く作業フォルダ。片付けた（消えた）`.claude/worktrees/<名前>` なら本体へ戻し、記録と画面の作業フォルダも
   * 合わせる。agy は消えたフォルダでは起動できず（`spawn agy ENOENT`）、開けてもコマンドがそのフォルダで動けない。
   * 一覧にも片付けたワークツリーの会話として残ってしまう。
   */
  private agyOpenCwd(session: string, cwd: string): string {
    const fallback = missingWorktreeFallback(cwd);
    if (fallback === null) return cwd;
    try {
      const meta = this.options.metadataStore.get(session);
      if (meta !== null && meta.agent === "agy" && meta.cwd !== fallback) {
        this.options.metadataStore.put({ ...meta, cwd: fallback });
        this.options.log?.(`作業フォルダの記録を更新 session=${session} reason=missing-worktree ${meta.cwd} → ${fallback}`);
      }
    } catch (error) {
      this.options.log?.(`作業フォルダの記録を更新できません session=${session}: ${String(error)}`);
    }
    const actor = this.actors.get(session);
    if (actor !== undefined && actor.lastPublishedCwd !== fallback) {
      actor.lastPublishedCwd = fallback;
      this.publishConversationEvent(session, actor, cwdMarker(fallback));
    }
    return fallback;
  }

  private recordAgyMetaUpdate(
    session: string,
    patch: { title?: string; updatedAt?: number },
  ): void {
    try {
      const meta = this.options.metadataStore.get(session);
      if (meta === null || meta.agent !== "agy") return;
      const nextTitle =
        patch.title !== undefined && patch.title.length > 0 ? patch.title : meta.title;
      const nextUpdatedAt =
        patch.updatedAt !== undefined
          ? Math.max(meta.updatedAt ?? 0, patch.updatedAt)
          : meta.updatedAt;
      if (nextTitle === meta.title && nextUpdatedAt === meta.updatedAt) return;
      this.options.metadataStore.put({
        ...meta,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
      });
    } catch {
      // メタデータ更新失敗はライブ会話の進行を止めない。
    }
  }

  private openAgySessionSnapshots(): AgyOpenSessionSnapshot[] {
    const snapshots: AgyOpenSessionSnapshot[] = [];
    for (const session of this.openAgySessions) {
      const actor = this.actors.get(session);
      const meta = this.options.metadataStore.get(session);
      const recordedCwd = meta?.cwd ?? "";
      const cwd = missingWorktreeFallback(recordedCwd) ?? recordedCwd;
      const providerSessionId =
        actor?.agyLive?.providerSessionId ??
        this.agyTurnController?.providerSessionId?.(session) ??
        meta?.providerSessionId;
      const title = actor?.agyLive?.title ?? meta?.title;
      const updatedAt = actor?.agyLive?.updatedAt ?? meta?.updatedAt ?? meta?.createdAt;
      snapshots.push({
        name: session,
        cwd,
        ...(providerSessionId !== undefined && providerSessionId.length > 0 ? { providerSessionId } : {}),
        ...(title !== undefined && title.length > 0 ? { title } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      });
    }
    return snapshots.sort((lhs, rhs) => (lhs.name < rhs.name ? -1 : lhs.name > rhs.name ? 1 : 0));
  }

  private async listAgySessionsWithLiveOverrides(): Promise<ClaudeSessionInfo[]> {
    const store = this.ensureAgySessionStore();
    if (store === null) return [];
    let sessions: ClaudeSessionInfo[];
    try {
      sessions = await store.list();
    } catch {
      return [];
    }
    if (sessions.length === 0) return [];

    const overrides = new Map<string, { title?: string; hasLiveTitle: boolean; updatedAt?: number }>();
    try {
      for (const meta of this.options.metadataStore.all()) {
        if (meta.agent !== "agy" || !meta.providerSessionId) continue;
        const prev = overrides.get(meta.providerSessionId);
        const updatedAt = meta.updatedAt ?? prev?.updatedAt;
        const title = meta.title ?? prev?.title;
        overrides.set(meta.providerSessionId, {
          ...(title !== undefined ? { title } : {}),
          hasLiveTitle: prev?.hasLiveTitle ?? false,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        });
      }
    } catch {
      // メタデータ全件読み取り失敗は無視し live state のみ使う。
    }
    // 開いているのに、agy がまだ題名を知らせていない会話。`session/list` は、題名が付く前の会話に
    // 最初の発言を仮の題名として返す。これを正式な題名として渡すと、アプリは題名の取り直しをそこで
    // やめ、直後に付く題名を取り逃す（一覧へ戻るまでヘッダーが最初の発言のままになる）。
    const titlePending = new Set<string>();
    for (const session of this.openAgySessions) {
      const actor = this.actors.get(session);
      const live = actor?.agyLive;
      if (!live?.providerSessionId) continue;
      const prev = overrides.get(live.providerSessionId);
      const title = live.title ?? prev?.title;
      if (title === undefined || title.length === 0) titlePending.add(live.providerSessionId);
      const updatedAt =
        live.updatedAt !== null ? Math.max(prev?.updatedAt ?? 0, live.updatedAt) : prev?.updatedAt;
      overrides.set(live.providerSessionId, {
        ...(title !== undefined ? { title } : {}),
        hasLiveTitle: live.title !== null || (prev?.hasLiveTitle ?? false),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      });
    }

    return sessions
      .map((row) => {
        const over = overrides.get(row.sessionId);
        if (over === undefined) return row;
        const shouldUseOverrideTitle =
          over.title !== undefined &&
          over.title.length > 0 &&
          (over.hasLiveTitle || row.hasProviderTitle !== true);
        const mergedUpdatedAt =
          over.updatedAt !== undefined
            ? Math.max(row.updatedAt ?? 0, over.updatedAt)
            : row.updatedAt;
        return {
          ...row,
          ...(shouldUseOverrideTitle
            ? { title: over.title!, hasProviderTitle: true }
            : titlePending.has(row.sessionId) ? { hasProviderTitle: false } : {}),
          ...(mergedUpdatedAt !== undefined && mergedUpdatedAt > 0 ? { updatedAt: mergedUpdatedAt } : {}),
        };
      })
      .sort((lhs, rhs) => {
        const l = lhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
        const r = rhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
        if (l !== r) return r - l;
        return lhs.sessionId < rhs.sessionId ? -1 : lhs.sessionId > rhs.sessionId ? 1 : 0;
      });
  }

  private ensureAgyTurnController(): AgyTurnControllerRuntime {
    if (this.agyTurnController !== null) return this.agyTurnController;
    const callbacks: AgyTurnControllerCallbacks = {
      onLog: (message) => this.options.log?.(message),
      onTier: (tier) => this.options.agyTierRecorder?.observe(tier),
      onChatItem: (session, payload) => {
        if (
          payload.type === "chat_output" &&
          payload.role === "assistant" &&
          !payload.streamId.startsWith("pc:") &&
          payload.text.trim().length > 0
        ) {
          this.agyTurnAnswers.set(session, payload.text);
        }
        this.handleAgyChatItem(session, payload);
      },
      onProcessing: (session, state) => {
        const actor = this.actors.get(session);
        const nowSec = this.now();
        if (actor?.agyLive !== null && actor?.agyLive !== undefined) {
          actor.agyLive.updatedAt = nowSec;
          this.markAgyActivity(actor.agyLive);
          if (state === "active") {
            this.clearAgyUnsubscribedTimer(actor.agyLive);
          }
        }
        this.recordAgyMetaUpdate(session, { updatedAt: nowSec });
        if (state === "active") {
          if (!this.activeAgyTurns.has(session)) this.agyTurnAnswers.delete(session);
          this.activeAgyTurns.add(session);
        } else {
          this.activeAgyTurns.delete(session);
        }
        this.applyProcessing(session, state);
        this.broadcast(this.processingBroadcast(session, state));
        if (state === "done") this.scheduleAgyIdleClose(session);
      },
      onTurnComplete: (session, event) => {
        this.handleAgyTurnCompletePush(session, event);
        this.scheduleAgyIdleClose(session);
      },
      onQuestion: (session, { id, questions }) => {
        const actor = this.actor(session);
        if (actor.agyLive !== null) {
          this.markAgyActivity(actor.agyLive);
          this.clearAgyUnsubscribedTimer(actor.agyLive);
        }
        this.setPendingQuestion(session, actor, { id, questions, answerRoute: "agy" });
        this.broadcast({ type: "question_event", session, event: "prompt", id, questions });
      },
      onQuestionDismiss: (session, id) => {
        const actor = this.actors.get(session);
        if (actor?.pendingQuestion?.id !== id) return;
        this.setPendingQuestion(session, actor, null);
        this.broadcast({ type: "question_event", session, event: "dismiss", id });
        void this.drainChatQueue(session, actor);
        this.scheduleAgyIdleClose(session);
      },
      onModel: (session, model) => {
        const actor = this.actor(session);
        if (actor.agyLive !== null) {
          actor.agyLive.lastModel = model.modelId;
          actor.agyLive.lastEffort = model.thoughtLevel ?? null;
          this.touchAgyActivity(session);
          if (actor.agyLive.phase === "opening") return;
        }
        this.publishCodexMarker(session, CODEX_MODEL_STREAM_ID, model.modelId);
        if (model.thoughtLevel !== undefined && model.thoughtLevel.length > 0) {
          this.publishCodexMarker(session, EFFORT_STREAM_ID, model.thoughtLevel);
        }
      },
      onTitle: (session, title) => {
        const normalized = normalizeAgyTitle(title);
        if (normalized.length === 0) return;
        const actor = this.actors.get(session);
        const nowSec = this.now();
        if (actor?.agyLive !== null && actor?.agyLive !== undefined) {
          actor.agyLive.title = normalized;
          actor.agyLive.updatedAt = nowSec;
          this.touchAgyActivity(session);
        }
        this.recordAgyMetaUpdate(session, { title: normalized, updatedAt: nowSec });
        this.options.log?.(`Agy title 更新 session=${session} title=${normalized}`);
      },
      recallSettings: (providerSessionId) => this.options.agySessionSettingsStore?.get(providerSessionId) ?? null,
      rememberSettings: (providerSessionId, settings) => {
        this.options.agySessionSettingsStore?.remember(providerSessionId, settings);
      },
      onCommands: (session, rawCommands) => {
        const commands = normalizeAgySlashCommands(rawCommands);
        const actor = this.actors.get(session);
        if (actor?.agyLive !== null && actor?.agyLive !== undefined) {
          actor.agyLive.commands = commands;
          this.touchAgyActivity(session);
        }
        this.broadcast({ type: "agy_commands_update", session, commands });
      },
      requestApproval: (session, req) => this.requestAgyApproval(session, req),
    };
    if (this.options.agyTurnControllerFactory !== undefined) {
      this.agyTurnController = this.options.agyTurnControllerFactory(callbacks);
      return this.agyTurnController;
    }
    const childAgents = this.options.agyChildAgents === undefined
      ? new AgyChildAgentReader({
        ...(this.options.log ? { onLog: (message: string) => this.options.log?.(message) } : {}),
      })
      : this.options.agyChildAgents;
    this.agyTurnController = new AgyTurnController(this.ensureAgyProcessPool(), callbacks, {
      ...(childAgents !== null ? { childAgents } : {}),
    });
    return this.agyTurnController;
  }

  private async requestAgyApproval(session: string, req: AgyApprovalRequest): Promise<"allow" | "deny" | null> {
    if (req.signal.aborted) return null;
    this.pendingAgyApprovals.set(req.id, session);
    const actor = this.actors.get(session);
    if (actor !== undefined) this.warnAgyTerminalPresence(session, actor);
    const live = actor?.agyLive ?? null;
    if (live !== null) {
      this.markAgyActivity(live);
      this.clearAgyUnsubscribedTimer(live);
    }
    try {
      const decision = await requestApiAgentApproval(
        {
          id: req.id,
          session,
          tool: req.tool,
          summary: req.summary,
          cwd: req.cwd,
          ...(req.diff !== undefined ? { diff: req.diff } : {}),
          signal: req.signal,
        },
        {
          ...(this.options.approvalSocketPathResolver !== undefined
            ? { socketPathFor: this.options.approvalSocketPathResolver }
            : {}),
          publishPending: (message) => {
            this.handleRelayMessage(message);
          },
          notifier: (pushRequest) => {
            const notification = approvalNotification({
              approvalId: pushRequest.approvalId,
              tool: pushRequest.tool,
              session: pushRequest.session,
              summary: pushRequest.summary,
            });
            // API 作業と同じ安全方針: bodyComplete は付けない（通知上でのワンタップ許可を禁止）。
            this.requestPush({
              kind: "approval",
              session: pushRequest.session,
              id: pushRequest.approvalId,
              tool: pushRequest.tool,
              body: notification.body,
            });
          },
          ...(this.options.agyApprovalBridgeOptions ?? {}),
        },
      );
      if (req.signal.aborted) return null;
      return decision;
    } finally {
      this.pendingAgyApprovals.delete(req.id);
      this.scheduleAgyIdleClose(session);
    }
  }

  private async drainCodexQueue(session: string, actor: SessionActor): Promise<void> {
    if (this.shuttingDown || actor.codexDrainRunning || actor.codexDrainBlocked ||
      actor.codexCwdChanging || actor.workdirChange !== null || actor.codexArchiveRetry !== undefined) return;
    let heldByArchive = false;
    actor.codexDrainRunning = true;
    try {
      // 終了の準備に入ったら次の turn を始めない（queued のまま残し、次の hub に始めさせる）。
      while (!this.shuttingDown) {
        const entry = actor.codexQueue[0];
        if (entry === undefined) break;
        const id = entry.message.clientUserMessageId;
        if (actor.codexOrder[0] !== id) break;
        // 取り込みの間は、依頼の後に届いた送信を待たせる（取り込みのターンに別の発話を割り込ませない）。
        if (this.mergeHoldsDelivery(session, id)) break;
        const archiveLock = this.options.codexArchiveStore === undefined ? undefined : acquireCodexArchiveLock("shared", this.options.codexArchiveStore.codexHome);
        const archiveError = archiveLock === null ? "codex_archive_busy" : this.codexArchiveWriteError(entry.message.threadId, session, id);
        if (archiveError !== undefined) {
          archiveLock?.release();
          heldByArchive = true;
          this.publishPendingMessageState(entry, "held");
          for (const waiter of entry.waiters.splice(0)) {
            this.sendTo(waiter.client, { type: "codex_turn_result", id: waiter.id, status: "failed", error: archiveError });
          }
          if (archiveError !== "codex_archived") {
            actor.codexArchiveRetry = setTimeout(() => {
              actor.codexArchiveRetry = undefined;
              if (this.actors.get(session) === actor) void this.drainCodexQueue(session, actor);
            }, 1_000);
            actor.codexArchiveRetry.unref();
          }
          break;
        }
        actor.codexQueue.shift();
        actor.startingCodexMessageIds.add(id);
        if (!this.persistChatReceipts()) {
          actor.startingCodexMessageIds.delete(id);
          actor.codexQueue.unshift(entry);
          actor.codexDrainBlocked = true;
          archiveLock?.release();
          for (const waiter of entry.waiters) {
            this.sendTo(waiter.client, {
              type: "codex_turn_result", id: waiter.id, status: "failed",
              error: "Session Hub Codex starting receipt write failed",
            });
          }
          this.publishPendingMessageState(entry, "held");
          break;
        }
        this.publishPendingMessageState(entry, "started");
        this.codexStartsInFlight += 1;
        try {
          await this.startCodexTurn(entry, actor);
        } finally {
          archiveLock?.release();
          this.codexStartsInFlight -= 1;
        }
      }
    } finally {
      actor.codexDrainRunning = false;
      if (!heldByArchive && !actor.codexDrainBlocked && !actor.codexCwdChanging && actor.codexQueue.length > 0 &&
        actor.codexOrder[0] === actor.codexQueue[0]?.message.clientUserMessageId &&
        // 取り込みの間に待たせている先頭は、押さえを外したとき（releaseMerge）に流す。
        !this.mergeHoldsDelivery(session, actor.codexQueue[0]?.message.clientUserMessageId ?? "")) {
        void this.drainCodexQueue(session, actor);
      }
    }
  }

  private async startCodexTurn(
    entry: PendingCodexTurn,
    expectedActor: SessionActor,
  ): Promise<void> {
    const { message } = entry;
    const meta = this.options.metadataStore.get(message.session);
    const feedback = meta?.providerSessionId === message.threadId
      ? this.beginReviewFeedback(message.session, expectedActor, message.clientUserMessageId, message.text, "codex")
      : undefined;
    // turn の開始を頼み始めた時刻。その前の照合で失敗したら無いまま。
    let submittedAtMs: number | undefined;
    try {
      const taskPolicy = await this.options.taskCodexConversationPolicy?.(message.threadId);
      const cliSandbox = isCliCodexSandboxPolicy(message);
      const explicitTaskSandbox = taskPolicy?.kind === "work" && !cliSandbox && message.taskSandboxOverride === true &&
        typeof message.sandbox === "string" ? message.sandbox : undefined;
      // App Server 再起動で元の policy が消える場合に備え、確認済みの明示指定を復元する。
      let sandbox = message.sandbox;
      if (taskPolicy?.kind === "review") {
        sandbox = "read-only";
      } else if (taskPolicy?.kind === "work") {
        if (!cliSandbox) sandbox = explicitTaskSandbox ?? taskPolicy.sandbox;
        else if (taskPolicy.sandbox === "read-only" ||
            (taskPolicy.sandbox === "workspace-write" && (sandbox == null || sandbox === "danger-full-access"))) {
          // 外部 CLI の上限と、タスク側で明示した制限のうち厳しい方を適用する。
          sandbox = taskPolicy.sandbox;
        }
      }
      if (message.opsNormalTurn === true && message.opsAllowBypass !== true &&
          (message.approvalPolicy === "never" || sandbox === "danger-full-access")) {
        throw new CodexTurnNotStartedError(OPS_PERMISSION_CHANGED);
      }
      const confirmedSandbox = taskPolicy?.kind === "work" && !cliSandbox &&
        (explicitTaskSandbox !== undefined || message.taskExecutionSandbox === true) && typeof sandbox === "string"
        ? sandbox : undefined;
      const merge = this.merges.get(message.session);
      const isMerge = merge?.messageId === message.clientUserMessageId;
      if (parseMergeIntent(message.text) !== undefined && !isMerge) throw new CodexTurnNotStartedError("merge_check_stale");
      if (isMerge) merge.injected = true;
      let newTurn = false;
      if (!this.matchesDeliveryTarget(message)) throw new CodexTurnNotStartedError("task_delivery_target_changed");
      const usageFailedAtMs = this.options.taskCodexUsageResumeSince?.(message.session, message.threadId, message.clientUserMessageId);
      if (usageFailedAtMs !== undefined && (expectedActor.codexActivityAtMs ?? 0) > usageFailedAtMs) {
        throw new CodexTurnNotStartedError("task_delivery_target_changed");
      }
      submittedAtMs = this.nowMs();
      const opsOnStart = this.makeOpsBeforeSubmit({ ...message, clientMessageId: message.clientUserMessageId }, "terminal");
      const archiveError = this.codexArchiveWriteError(message.threadId, message.session, message.clientUserMessageId);
      if (archiveError !== undefined) throw new CodexTurnNotStartedError(archiveError);
      await this.ensureCodexTurnController().startTurn({
        // 作業フォルダは始める時点の記録で（送信の時点の値だと、作業フォルダの変更の押さえの間に待たせた送信が
        // 変更前のフォルダで thread を開き直し得る, session-workdir-change）。
        session: message.session, threadId: message.threadId,
        cwd: this.options.metadataStore.get(message.session)?.cwd ?? message.cwd,
        ...(message.expectedCwd !== undefined ? { expectedCwd: message.expectedCwd } : {}),
        text: message.text, clientUserMessageId: message.clientUserMessageId,
        ...(opsOnStart !== undefined || feedback !== undefined || confirmedSandbox !== undefined || isMerge ? { onNewTurn: (turnId) => {
          opsOnStart?.(turnId);
          if (isMerge && this.merges.get(message.session) === merge) {
            merge.codexTurnId = turnId;
            merge.startedAt = this.nowMs();
          }
          newTurn = true;
          if (feedback !== undefined) this.acceptReviewFeedbackStart(message.session, expectedActor, feedback);
        } } : {}),
        effort: message.effort,
        ...(message.validateTaskEffort === true ? { validateTaskEffort: true } : {}),
        approvalPolicy: message.approvalPolicy,
        // 許可している間は、App Server に通常の sandbox と承認の強制を頼まない（ターンの追跡は hub の印で続ける）。
        ...(message.opsNormalTurn === true && message.opsAllowBypass !== true ? { opsNormalTurn: true } : {}),
        sandbox,
        ...(message.opsNormalTurn === true || isMerge || taskPolicy?.kind === "review" || explicitTaskSandbox !== undefined ||
          (taskPolicy?.kind === "work" && cliSandbox && typeof sandbox === "string") ? { requireNewTurn: true } : {}),
        // collaboration mode（プランモード, codex-plan-mode）。旧 engine は付けないので従来どおり省略。
        ...(message.collaborationMode !== undefined && message.collaborationMode !== null
          ? { collaborationMode: message.collaborationMode }
          : {}),
      });
      if (this.freshCodexThreads.get(message.session)?.threadId === message.threadId) {
        this.freshCodexThreads.delete(message.session);
      }
      if (newTurn && confirmedSandbox !== undefined &&
          this.options.metadataStore.get(message.session)?.providerSessionId === message.threadId) {
        try { await this.options.recordTaskCodexSandbox?.(message.threadId, confirmedSandbox); }
        catch (error) { this.options.log?.(`Codex タスク会話の権限を保存できない thread=${message.threadId}: ${String(error)}`); }
      }
      const actor = this.actors.get(message.session);
      if (actor === undefined || actor !== expectedActor) return;
      actor.startingCodexMessageIds.delete(message.clientUserMessageId);
      actor.echoedCodexMessageIds.delete(message.clientUserMessageId);
      actor.uncertainCodexSubmittedAtMs.delete(message.clientUserMessageId);
      actor.pendingCodexTurns.delete(message.clientUserMessageId);
      removeOrderedID(actor.codexOrder, message.clientUserMessageId);
      recordDeliveredReceipt(actor.deliveredCodexMessageIds, message.clientUserMessageId);
      actor.codexActivityAtMs = Math.max(actor.codexActivityAtMs ?? 0, submittedAtMs);
      this.recordChatDelivery(message.session, "codex", message.clientUserMessageId, message.text);
      const receiptPersisted = this.persistChatReceipts();
      if (!receiptPersisted) {
        this.options.log?.(
          `Codex delivered receipt 遅延永続化 session=${message.session} clientUserMessageId=${message.clientUserMessageId}`,
        );
      }
      if (feedback !== undefined) {
        if (feedback.started) this.acceptReviewFeedbackReceipt(message.session, actor, feedback);
        else this.reviewFeedback.get(actor)?.delete(feedback.clientMessageId);
      }
      this.publishPendingMessageState(entry, "finished");
      for (const waiter of entry.waiters) {
        this.sendTo(waiter.client, { type: "codex_turn_result", id: waiter.id, status: "started" });
      }
    } catch (error) {
      if (feedback !== undefined) this.reviewFeedback.get(expectedActor)?.delete(feedback.clientMessageId);
      const actor = this.actors.get(message.session);
      if (actor === undefined || actor !== expectedActor) return;
      actor.startingCodexMessageIds.delete(message.clientUserMessageId);
      actor.pendingCodexTurns.delete(message.clientUserMessageId);
      actor.uncertainCodexSubmittedAtMs.delete(message.clientUserMessageId);
      const echoed = actor.echoedCodexMessageIds.delete(message.clientUserMessageId);
      // 結果を待つ間に、Codex がこの発話を受け取った印を見ている（応答だけが時間切れ・切断で失われた）。届いたか不明に
      // せず配送済みにする（codex-echo-settle）。ops の送信は turn の ID が要るので従来どおり（下の unknown）。
      if (echoed && !(message.opsNormalTurn === true && isOpsChatMessageId(message.clientUserMessageId))) {
        this.options.log?.(
          `Codex turn 開始の応答は失われたが発話は届いていた session=${message.session} ` +
          `clientUserMessageId=${message.clientUserMessageId}: ${String(error)}`,
        );
        this.finishCodexDeliveryByEcho(message.session, actor, message, submittedAtMs);
        this.publishPendingMessageState(entry, "finished");
        for (const waiter of entry.waiters) {
          this.sendTo(waiter.client, { type: "codex_turn_result", id: waiter.id, status: "started" });
        }
        // 応答を失った接続は使えない。下の失敗の経路と同じく、購読者も turn も無ければここで畳む。
        this.maybeCloseIdleCodexSession(message.session);
        return;
      }
      // turn を始める前（thread 接続を開く段階）の失敗は届いていないと確か。配送不明にすると明示の再送でしか解けず、
      // この会話の後ろの送信が全部止まる。順番から外して失敗を返す（同じ送信 ID で打ち直せる。Fable レビュー 中3）。
      // 明示の再送（元の試行が届いたか不明なもの）は、再送が始める前に失敗しても不明のまま残す（Fable 確かめ 低1）。
      if (error instanceof CodexTurnNotStartedError && message.explicitRetry !== true) {
        const launch = this.freshCodexThreads.get(message.session);
        if (launch?.threadId === message.threadId && launch.deliveryId === message.clientUserMessageId) {
          delete launch.deliveryId;
        }
        const merge = this.merges.get(message.session);
        if (merge?.messageId === message.clientUserMessageId && merge.startedAt === undefined) {
          this.releaseMerge(message.session, merge, undefined, false, error.message);
        }
        removeOrderedID(actor.codexOrder, message.clientUserMessageId);
      } else if (message.opsNormalTurn === true && isOpsChatMessageId(message.clientUserMessageId)) {
        removeOrderedID(actor.codexOrder, message.clientUserMessageId);
        this.finishOpsChat(message.session, "unknown", this.nowMs());
      } else {
        actor.uncertainCodexMessages.set(message.clientUserMessageId, message);
        if (submittedAtMs !== undefined) actor.uncertainCodexSubmittedAtMs.set(message.clientUserMessageId, submittedAtMs);
      }
      this.persistChatReceipts();
      this.publishPendingMessageState(entry, "finished");
      for (const waiter of entry.waiters) {
        this.sendTo(waiter.client, {
          type: "codex_turn_result", id: waiter.id, status: "failed",
          error: !(error instanceof CodexTurnNotStartedError) && isOpsChatMessageId(message.clientUserMessageId) ? "ops_delivery_unknown"
            : error instanceof CodexSandboxTurnActiveError ? "task_sandbox_turn_active"
            : error instanceof CodexTurnNotStartedError && this.codexArchiveWriteError(message.threadId) === "codex_archived"
              ? "codex_archived"
            : error instanceof CodexTurnNotStartedError && ["task_delivery_target_changed", OPS_PERMISSION_CHANGED, "codex_archived", "codex_archive_state_unknown",
              "bad_effort", "effort_needs_model", "model_list_unavailable", "held_externally"].includes(error.message)
              ? error.message : String(error),
        });
      }
      this.publishCodexMarker(
        message.session,
        `codex-turn-error-${message.id}`,
        `⚠️ Codex turn 開始失敗: ${String(error)}`,
      );
      this.options.log?.(`codex turn 開始失敗 session=${message.session}: ${String(error)}`);
      // 始める途中は畳まなかったので、失敗の後に購読者も turn も無ければここで畳む（Fable レビュー 低4）。
      this.maybeCloseIdleCodexSession(message.session);
    }
  }

  /**
   * Codex が発話を受け取った印を見る（codex-echo-settle）。印は `codex-user-<clientUserMessageId>` の利用者の発話で、
   * Codex が rollout / App Server の item に書いた `client_id` から作られる。本文の一致は証拠にしない。
   * - 届いたか不明（uncertain）の送信の印なら、配送済みにして、後ろで待っていた送信を流す。
   * - 開始の結果を待っている送信の印なら覚えておき、結果が失敗で返ったときに配送済みにする（`startCodexTurn`）。
   *
   * 理由: `turn/start` の応答だけが時間切れで失われると、hub は届いたか不明として送信順の先頭に残し、後ろの送信を
   * 流さない。アプリは同じ印で前の発話を送信済みにするので（`settleCodexDeliveriesConfirmedByStableEcho`）再送の
   * ボタンが出ず、会話を片付けるまで後ろの送信が「送信待ち」で止まった（2026-12-14 実機。当時の上限の 5 秒で
   * 時間切れになった約 0.1 秒後に turn が始まり、発話もその直後に rollout へ書かれていた）。
   */
  private noteCodexUserEcho(session: string, actor: SessionActor, payload: ControlMessage): void {
    if (payload.type !== "chat_output" || payload.role !== "user" ||
      !payload.streamId.startsWith(CODEX_USER_ECHO_PREFIX)) return;
    const id = payload.streamId.slice(CODEX_USER_ECHO_PREFIX.length);
    if (actor.startingCodexMessageIds.has(id)) {
      actor.echoedCodexMessageIds.add(id);
      return;
    }
    const uncertain = actor.uncertainCodexMessages.get(id);
    if (uncertain === undefined) return;
    actor.uncertainCodexMessages.delete(id);
    const submittedAtMs = actor.uncertainCodexSubmittedAtMs.get(id);
    actor.uncertainCodexSubmittedAtMs.delete(id);
    this.options.log?.(
      `Codex の届いたか不明の送信を、発話の印で配送済みに確定 session=${session} clientUserMessageId=${id}`,
    );
    this.finishCodexDeliveryByEcho(session, actor, uncertain, submittedAtMs);
    void this.drainCodexQueue(session, actor);
  }

  /** 発話の印で届いたと分かった Codex の送信を配送済みにする（送信順から外し、受理記録と配送の記録に残す）。 */
  private finishCodexDeliveryByEcho(
    session: string,
    actor: SessionActor,
    message: Extract<HubClientMessage, { type: "codex_turn_submit" }>,
    submittedAtMs: number | undefined,
  ): void {
    const id = message.clientUserMessageId;
    removeOrderedID(actor.codexOrder, id);
    recordDeliveredReceipt(actor.deliveredCodexMessageIds, id);
    if (submittedAtMs !== undefined) {
      actor.codexActivityAtMs = Math.max(actor.codexActivityAtMs ?? 0, submittedAtMs);
    }
    if (this.freshCodexThreads.get(session)?.threadId === message.threadId) this.freshCodexThreads.delete(session);
    this.recordChatDelivery(session, "codex", id, message.text);
    if (!this.persistChatReceipts()) {
      this.options.log?.(`Codex delivered receipt 遅延永続化 session=${session} clientUserMessageId=${id}`);
    }
  }

  /**
   * 画面外に隠れて戻せない設問へ、回答を文字で送る（scrolled-hiding-bottom）。chat の注入経路を
   * 「答えずに送る」指定で使う: backend が隠れたダイアログを Esc で 1 回だけ閉じ、入力欄が見えたのを
   * 確かめてから本文を送る（Esc は承認ダイアログでも「許可しない」側に働くので、誤って許可しない）。
   * 閉じる前に諦めた失敗は throw（呼び出し側が設問を戻して再提示する）。閉じた後に本文を送れなかった
   * 失敗は、設問がもう TUI に無いので戻さず、メッセージで答え直すよう会話内に出す。
   */
  private async answerHiddenQuestionAsText(
    session: string, snapshot: PendingQuestion, answers: QuestionAnswer[],
  ): Promise<void> {
    const injector = this.options.chatInjector;
    if (injector === undefined) throw new Error("chat injector unavailable");
    this.options.log?.(`audit question-answer-as-text session=${auditValue(session)} question=${auditValue(snapshot.id)}`);
    let dialogClosed = false;
    try {
      await injector(formatQuestionAnswerText(snapshot.questions, answers), session, {
        // 通常の chat と同じく、中断で書き戻された直前の発話を見分ける材料を渡す（送り直して二重に届けない）。
        recordedPromptText: () => this.trailingUserPromptText(session),
        cancelChoice: true,
        onChoiceCancelled: () => { dialogClosed = true; },
        onResidueDiscarded: (text) => this.publishResidueDiscarded(session, `question-${snapshot.id}`, text),
      });
    } catch (error) {
      if (!dialogClosed) throw error;
      this.options.log?.(`設問の文字回答の送信失敗（設問は閉じた）session=${session}: ${String(error)}`);
      this.publishCodexMarker(
        session,
        `question-answer-as-text-failed-${snapshot.id}`,
        "⚠️ 設問はホスト側で閉じましたが、回答の送信に失敗しました。メッセージで回答を送り直してください。",
      );
      return;
    }
    // 送る直前に画面が戻って設問がもう無かった（Mac 側で片付いていた）場合は、閉じてはいない。
    this.publishCodexMarker(
      session,
      `question-answer-as-text-${snapshot.id}`,
      dialogClosed
        ? "ℹ️ 設問がホスト側の画面で隠れていたため、設問を閉じて回答を文字で送りました。"
        : "ℹ️ 設問がホスト側の画面で見つからなかったため、回答を文字で送りました。",
    );
  }

  /**
   * 入力欄に残っていた文字を送らずに消したことを会話内に出す（residue-clear）。黙って消さない:
   * ホスト側の打ちかけが消えたことに利用者が気づけるようにする。長い残りは先頭だけ見せる。
   */
  private publishResidueDiscarded(session: string, key: string, text: string): void {
    const oneLine = text.replace(/\s+/g, " ").trim();
    const excerpt = [...oneLine].length > RESIDUE_EXCERPT_CHARS
      ? `${[...oneLine].slice(0, RESIDUE_EXCERPT_CHARS).join("")}…`
      : oneLine;
    this.options.log?.(`audit chat-residue-discarded session=${auditValue(session)} chars=${[...text].length}`);
    this.publishCodexMarker(
      session,
      `chat-residue-discarded-${key}`,
      `ℹ️ ホスト側の入力欄に残っていた「${excerpt}」は送らずに消しました。`,
    );
  }

  private publishCodexMarker(session: string, streamId: string, text: string): void {
    const actor = this.actor(session);
    if (streamId === CODEX_MODEL_STREAM_ID && actor.codexLive !== null) {
      this.publishCodexModelMarker(session, actor, actor.codexLive, text);
      return;
    }
    this.publishConversationEvent(session, actor, {
      type: "chat_output" as const, v: PROTOCOL_V1, streamId, role: "system" as const, text, eof: true,
    });
  }

  /**
   * 利用中モデルの marker を、直前に配信した値と異なるときだけ配信する。App Server 通知
   * （thread/settings/updated / model/rerouted）・rollout の turn_context・購読時の
   * thread モデルは同じ値を別経路で運ぶため、ここで 1 本に畳む。
   */
  private publishCodexModelMarker(
    session: string,
    actor: SessionActor,
    state: CodexLiveState,
    model: string | null,
  ): void {
    if (model === null || model.length === 0 || state.lastModel === model) return;
    state.lastModel = model;
    this.publishConversationEvent(session, actor, codexModelMarker(model));
  }

  /**
   * transcript の中断確定マーカーで処理完了を補完する。Claude Code の Stop hook は利用者の中断
   * （Esc / Ctrl-C）では発火しないため、hook だけでは処理中状態がターン終了後も残り、iOS は
   * 会話を開き直す・再接続するたびに停止ボタン/処理中表示を張り直してしまう（実機 09-02）。
   * 共有 tail は購読の張り直しで履歴から再生されるため、マーカーの timestamp が現ターンの
   * 処理開始時刻以降のものだけを採用する（過去ターンのマーカーで進行中ターンを落とさない）。
   *
   * 時刻の比較根拠: `processingSinceMs` は UserPromptSubmit hook を hub が受信した時刻（ターン
   * 開始。継続 hook では進めない）。中断→即再送信（実測 10〜200ms 後）でも、新ターンの hook
   * 受信は必ずマーカー書込より後（同一マシンの時計・因果順）なので、マーカーは新ターンの開始
   * より古く見えて棄却される。tail がマーカーを hook より先に届けた場合は前ターンを done に
   * し、直後の UserPromptSubmit で active に戻る。中断直後に遅着する Pre/PostToolUse の active
   * は `applyProcessing` が残響として無視する。
   *
   * 副作用は hook の Stop と同じ `applyProcessing("done")` 一式（heartbeat idle。設問提示中なら
   * その dismiss と chat queue の drain）。中断はターン終了なので Stop 後と同じ振る舞い。
   */
  private handleClaudeTurnLifecycle(session: string, actor: SessionActor, event: ClaudeTurnLifecycleEvent): void {
    // API エラー終端（使用量上限 429「You've hit your session limit」等）も中断と同じ扱い: Stop hook が
    // 発火しないままターンが終わるため、hub の処理中状態がそのまま残る（実機 2026-09-07: 制限到達後の
    // 会話が停止ボタン点灯のまま固まり、開き直しても履歴再生が走らず送信が queued で止まった）。
    if (this.actors.get(session) !== actor) return;
    const agent = this.options.metadataStore.get(session)?.agent;
    if (agent === "codex" || agent === "agy") return;
    if (event.kind === "relocated") {
      // 会話中の `/cd`・EnterWorktree / ExitWorktree で作業フォルダが移った（session-workdir-change）。追尾中に
      // 書かれた行だけを今の値として採る（履歴の再生で流れる過去の移動は、開くときの照合 reconciledMeta が拾う）。
      if (event.live === true && event.cwd !== undefined) this.applyConversationCwd(session, event.cwd, "relocated");
      return;
    }
    if (event.kind === "turn_start") {
      // 発話の観測（履歴再生も含めて最新値を保つ）。処理中状態は動かさない（権威は hook）。
      actor.lastTurnStartMs = Math.max(actor.lastTurnStartMs ?? 0, event.atMs);
      const merge = this.merges.get(session);
      if (merge?.injected === true && merge.startedAt === undefined) {
        const prompt = this.trailingUserPromptText(session, event.atMs);
        if (prompt !== null && utteranceDigest(prompt) === merge.digest) merge.startedAt = event.atMs;
      }
      if (this.reviewFeedback.get(actor)?.size) {
        const prompt = this.trailingUserPromptText(session, event.atMs);
        if (prompt !== null) this.matchTerminalReviewFeedback(session, actor, event.atMs, utteranceDigest(prompt));
      }
      return;
    }
    if (event.kind !== "interrupted" && event.kind !== "api_error") return;
    // 使用量制限（rate_limit）: Claude Code 2.1.234〜は待機して自動再開する。pane の待機フッターを
    // 見張り、遷移を push で知らせる（usage-limit-wait）。処理中判定とは独立に武装する。
    // 履歴再生の古いマーカーでは武装しない（直近 10 分以内の live な制限到達だけ）。
    if (
      event.kind === "api_error" && event.errorKind === "rate_limit" &&
      this.nowMs() - event.atMs <= SessionHub.USAGE_LIMIT_ARM_RECENT_MS
    ) {
      this.armUsageLimitWatch(session, actor);
    }
    if (actor.processingSince === null) {
      // 処理中でなくても終端の時刻は覚える: 終端より前に発火した hook（別プロセス起動 + relay で遅着する
      // UserPromptSubmit / Pre・PostToolUse）は既に終わったターンの残響として無視する
      // （late-hook-before-turn-end）。連続 API エラー（実測 2026-09-06: エラー行の 69ms 後に queued 発話が
      // 自動 dequeue され 1.15s 後に再びエラー）で 2 本目のマーカーが新ターンの hook より先に届いても、
      // その hook の発火時刻はマーカーより古いので処理中へ戻さない。
      actor.lastTurnEndMs = Math.max(actor.lastTurnEndMs ?? 0, event.atMs);
      return;
    }
    if (actor.processingSinceMs !== null && event.atMs < actor.processingSinceMs) return;
    this.options.log?.(
      `${event.kind === "api_error" ? "api-error" : "interrupt"} marker で処理完了を補完 session=${session}`,
    );
    if (event.kind === "interrupted") {
      if (this.applyProcessing(session, "done", "interrupt-marker", event.atMs)) {
        this.broadcast({ type: "session_processing", session, state: "done" });
      }
      return;
    }
    actor.lastTurnEndMs = Math.max(actor.lastTurnEndMs ?? 0, event.atMs);
    this.rememberEndedClaudePrompt(actor, actor.claudePromptId);
    // 3 秒の残響窓は中断だけに武装する。
    // API エラー後は queued 発話の自動 dequeue や task-notification の再開が数十 ms で始まり得る
    // （実測 51〜69ms）ため、窓を張ると生きた新ターンの継続 hook を握り潰して idle へ書き戻す。
    // 現在のターンの終端と確かめた後でだけ完了通知の予約を取り消す（履歴再生の古いマーカーで、今回の Stop の
    // 予約を消さない）。
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    this.applyProcessing(session, "done");
    this.finishOpsChat(session, "failed", event.atMs, undefined, event.errorKind ?? undefined);
    this.recordChatTurnFailure(session, event.errorKind, event.atMs);
    this.broadcast({ type: "session_processing", session, state: "done" });
    // 進行中のターンが API エラーで終わった（rate_limit は使用量制限の見張りが知らせる）→ turn_error。
    if (event.errorKind !== "rate_limit") {
      this.notifyTurnError(session, actor, claudeApiErrorNotificationBody(event.errorKind, event.apiDenial));
    }
  }

  /** 見張りを武装する制限到達マーカーの新しさ（履歴再生の古い rate_limit では武装しない）。 */
  private static readonly USAGE_LIMIT_ARM_RECENT_MS = 10 * 60 * 1000;
  /** 待機表示が現れないまま見張りを畳む猶予（制限到達直後に TUI がフッターを描くまでの窓 + 余裕）。 */
  private static readonly USAGE_LIMIT_ARM_GRACE_MS = 120_000;
  /** 待機表示の消失から見張りを畳むまでの猶予（過渡フレームの取りこぼしを吸収。5s poll の数周）。 */
  private static readonly USAGE_LIMIT_MISSING_GRACE_MS = 30_000;
  /** 待機表示を観測した後の見張り上限（週次制限のリセットでも一晩は見張る）。 */
  private static readonly USAGE_LIMIT_WATCH_MAX_MS = 12 * 60 * 60 * 1000;

  /** 使用量制限の自動再開待ちの見張りを武装する（usage-limit-wait）。既に武装中なら猶予を延ばすだけ。 */
  private armUsageLimitWatch(session: string, actor: SessionActor): void {
    const existing = actor.usageLimitWatch;
    // 待機表示を観測済みの見張りは上限タイマーのまま触らない（繰り返し到達で猶予タイマーに差し替えると、
    // 猶予発火時に state があるため何もせずタイマーだけ消え、見張りが永久化する）。
    if (existing !== null && existing.state !== null) return;
    if (existing !== null && existing.timer !== null) clearTimeout(existing.timer);
    const watch = existing ?? { state: null, timer: null, missingTimer: null };
    watch.timer = setTimeout(() => {
      if (this.actors.get(session) !== actor || actor.usageLimitWatch !== watch) return;
      if (watch.state === null) {
        this.options.log?.(`usage-limit-watch 待機表示なしで解除 session=${session}`);
        this.disarmUsageLimitWatch(session, actor);
      }
    }, SessionHub.USAGE_LIMIT_ARM_GRACE_MS);
    watch.timer.unref?.();
    actor.usageLimitWatch = watch;
    this.options.log?.(`usage-limit-watch 武装 session=${session}`);
    this.syncPreview(session, actor);
  }

  private disarmUsageLimitWatch(session: string, actor: SessionActor): void {
    const watch = actor.usageLimitWatch;
    if (watch === null) return;
    if (watch.timer !== null) clearTimeout(watch.timer);
    if (watch.missingTimer !== null) clearTimeout(watch.missingTimer);
    actor.usageLimitWatch = null;
    this.syncPreview(session, actor);
  }

  /** pump からの待機フッターの遷移（null = 表示なし）。通知は遷移ごとに 1 回。 */
  private handleUsageLimitWait(session: string, actor: SessionActor, state: UsageLimitWaitState | null): void {
    if (this.actors.get(session) !== actor) return;
    const watch = actor.usageLimitWatch;
    // 武装外（直近の rate_limit 到達が無い）の観測は無視する。前ターンの待機行が pane に残っている
    // だけの処理中フレームで push しない（10 分 recency gate の迂回を塞ぐ）。
    if (watch === null) return;
    const previous = watch.state;
    this.options.log?.(
      `usage-limit-wait session=${session} ${previous?.kind ?? "none"} -> ${state?.kind ?? "none"}` +
        (state?.kind === "waiting" && state.resumeAt !== null ? ` at=${state.resumeAt}` : ""),
    );
    // 前面で見ている購読者が居る間は push しない（承認 push の presence ゲートと同じ考え方）。
    const unattended = actor.subscribers.size === 0;
    if (state !== null) {
      // 再観測: 消失猶予中なら取り消す（過渡フレームで 1 回写らなかっただけ）。
      if (watch.missingTimer !== null) {
        clearTimeout(watch.missingTimer);
        watch.missingTimer = null;
      }
      // 同じ状態への戻り（猶予中の再観測）は再通知しない。
      // 状態を更新してから通知する（dispatcher の有効性確認は「いまの待機の状態」と照合する）。
      watch.state = state;
      if (!sameUsageLimitWait(previous, state)) {
        watch.resetAtMs = state.kind === "waiting" ? usageLimitResetAt(state.resumeAt ?? undefined, this.nowMs()) : undefined;
        this.notifyUsageLimit(session, state, unattended);
      }
      if (watch.timer !== null) clearTimeout(watch.timer);
      watch.timer = setTimeout(() => {
        if (this.actors.get(session) === actor && actor.usageLimitWatch === watch) {
          this.options.log?.(`usage-limit-watch 上限で解除 session=${session}`);
          this.disarmUsageLimitWatch(session, actor);
        }
      }, SessionHub.USAGE_LIMIT_WATCH_MAX_MS);
      watch.timer.unref?.();
      return;
    }
    // 待機表示が消えた。再描画途中の capture で 1 フレーム写らないだけの消失で畳むと、以後 reaper 保護が
    // 外れて 30 分後に kill される。猶予を置き、その間に再観測が無ければ解除する（再開中からの消失は
    // 「作業を再開した」= 処理中遷移が先に来ていれば applyProcessing 側で既に畳まれている）。
    if (previous === null || watch.missingTimer !== null) return;
    watch.missingTimer = setTimeout(() => {
      if (this.actors.get(session) !== actor || actor.usageLimitWatch !== watch) return;
      this.options.log?.(`usage-limit-wait 消失で解除 session=${session} last=${previous.kind}`);
      if (previous.kind === "resuming") {
        this.notifyUsageLimit(session, { kind: "resumed" }, actor.subscribers.size === 0);
      }
      this.disarmUsageLimitWatch(session, actor);
    }, SessionHub.USAGE_LIMIT_MISSING_GRACE_MS);
    watch.missingTimer.unref?.();
  }

  /** 遅着 hook が直書きした active の heartbeat を idle へ戻す（その hook の書込のままのときだけ）。 */
  private revertLateHookHeartbeat(session: string, event: string | undefined, reason: string): void {
    // 別の書込（新ターンの UserPromptSubmit 等）に置き換わっていれば触らない（生きたターンの reaper
    // 保護を剥がさない）。
    try {
      const latest = readHeartbeat(this.options.heartbeatDir, session);
      if (latest !== null && latest.state === "active" && latest.event === event) {
        writeHeartbeat(this.options.heartbeatDir, session, { ts: this.now(), state: "idle", event: reason });
      }
    } catch (error) { this.options.log?.(`heartbeat 書込失敗: ${String(error)}`); }
  }

  private rememberEndedClaudePrompt(actor: SessionActor, promptId: string | undefined): void {
    if (promptId === undefined) return;
    const ids = actor.endedClaudePromptIds ??= new Set();
    ids.add(promptId);
    if (ids.size > 32) {
      const oldest = ids.values().next();
      if (!oldest.done) ids.delete(oldest.value);
    }
  }

  private restoreHeartbeatAfterLateStop(session: string, actor: SessionActor, event: string | undefined): void {
    try {
      const latest = readHeartbeat(this.options.heartbeatDir, session);
      if (actor.processingSince !== null && latest?.state === "idle" && latest.event === event) {
        writeHeartbeat(this.options.heartbeatDir, session, { ts: this.now(), state: "active",
          event: "hub-processing",
          ...(actor.processingSinceMs !== null ? { sinceMs: actor.processingSinceMs } : {}) });
      }
    } catch (error) { this.options.log?.(`heartbeat 書込失敗: ${String(error)}`); }
  }

  /**
   * 処理中状態を反映する。戻り値 false は「中断済みターンの残響として無視した」（呼び手は
   * broadcast しない）。`event` は hook 名（relay 由来。codex controller / 旧 hook は undefined）。
   */
  private applyProcessing(session: string, state: "active" | "done", event?: string, atMs?: number, error?: string,
    promptDigest?: string, promptId?: string, apiDenial?: ClaudeApiDenial): boolean {
    const actor = this.actor(session);
    const wasProcessing = actor.processingSince !== null;
    const interrupted = event === "Interrupt" || event === "interrupt-marker" || event === "prompt-cancelled";
    if (interrupted && state !== "done") return false;
    if (state === "active") {
      if (event === "UserPromptSubmit" && promptId !== undefined &&
        (actor.endedClaudePromptIds?.has(promptId) === true ||
          (atMs !== undefined && actor.turnStartFiredAtMs !== null && atMs < actor.turnStartFiredAtMs))) {
        if (!wasProcessing) this.revertLateHookHeartbeat(session, event, "late-hook-before-turn-end");
        return false;
      }
      // 発火時刻付きの hook（hook プロセスの開始時刻。node 起動遅延を含まない）が transcript の最新の
      // ターン終端（中断確定 / API エラー）より前（かつ配送遅延として説明できる古さ）なら、既に終わった
      // ターンの遅着 hook。UserPromptSubmit でも同じ（連続 API エラーで自動 dequeue されたターンの hook
      // が、その終端マーカーより後に届く実測）。処理中（新ターン確定後）に届く古い hook は処理中を
      // 続けるだけなので無視しない。
      // UserPromptSubmit は、終端マーカーより後に新しい発話が transcript に現れていれば新ターン
      // （queued 発話の dequeue）として採用する。発火時刻だけでは「終わったターンの遅着」と
      // 「enqueue 時に発火して dequeue まで待った発話」を区別できないため、transcript を権威にする。
      const newerTurnObserved = actor.lastTurnStartMs !== null && actor.lastTurnEndMs !== null &&
        actor.lastTurnStartMs > actor.lastTurnEndMs;
      if (actor.processingSince === null && atMs !== undefined && actor.lastTurnEndMs !== null &&
        atMs < actor.lastTurnEndMs && actor.lastTurnEndMs - atMs <= LATE_HOOK_MAX_AGE_MS &&
        !(event === "UserPromptSubmit" && newerTurnObserved)) {
        this.options.log?.(
          `audit late-hook-before-turn-end ignored session=${session} event=${event} firedAtMs=${atMs} turnEndMs=${actor.lastTurnEndMs}`,
        );
        // hook が直書きした active の heartbeat も戻す（reaper の bump 代行で不死化させない）。
        this.revertLateHookHeartbeat(session, event, "late-hook-before-turn-end");
        return false;
      }
      // 中断直後に遅着する継続 hook（Pre/PostToolUse）は中断済みターンの残響。hook は別プロセス
      // 起動+relay で 100〜300ms 遅れるため、マーカー書込より後に届き得る。採用すると Stop hook の
      // 無いターンが永久に処理中へ戻る（停止ボタン再点灯）。新ターンの開始は UserPromptSubmit
      // だけが権威（中断→即再送信は通常どおり active）。発火時刻の有無に関わらず 3 秒窓を保つ
      // （Esc で abort されたツールの PostToolUse がマーカーの数百 ms 後に発火し得るため、発火時刻で
      // 窓を狭めない。実機 09-02 の根治を退行させない）。
      if (isContinuationHookEvent(event) && actor.processingSince === null && actor.lastInterruptDoneMs !== null &&
        this.nowMs() - actor.lastInterruptDoneMs < LATE_HOOK_AFTER_INTERRUPT_MS) {
        this.options.log?.(`audit late-hook-after-interrupt ignored session=${session} event=${event}`);
        this.revertLateHookHeartbeat(session, event, "late-hook-after-interrupt");
        return false;
      }
      actor.processingSince = this.now();
      if (!wasProcessing) this.emitChatEvent(session, { type: "turn_started" }, atMs);
      // 完了通知の 3 秒待ちの間に処理へ戻った（送信待ちの自動投入・task-notification の再開・遅着 Stop）→ 送らない。
      this.pushDispatcher?.cancelTurnDone(session);
      this.cancelChatTurnDone(session);
      // 使用量制限の待機中に処理へ戻った = 自動再開（usage-limit-wait）。pane の過渡表示を取りこぼしても
      // 処理中遷移を権威に「再開した」を知らせ、見張りを畳む。
      if (actor.usageLimitWatch !== null && actor.usageLimitWatch.state !== null) {
        this.options.log?.(`usage-limit-wait 処理再開で解除 session=${session}`);
        this.notifyUsageLimit(session, { kind: "resumed" }, actor.subscribers.size === 0);
        this.disarmUsageLimitWatch(session, actor);
      }
      // ターン開始は UserPromptSubmit で確定し、継続 hook では進めない（未確定なら今）。
      if (event === "UserPromptSubmit") {
        const merge = this.merges.get(session);
        if (merge?.injected === true && promptDigest !== undefined && merge.digest === promptDigest) {
          merge.startedAt ??= atMs ?? this.nowMs();
        }
        actor.turnStartFiredAtMs = atMs ?? null;
        if (promptId === undefined) delete actor.claudePromptId;
        else actor.claudePromptId = promptId;
        if (atMs !== undefined && promptDigest !== undefined) {
          this.matchTerminalReviewFeedback(session, actor, atMs, promptDigest);
          this.identifyOpsTerminalPrompt(session, atMs, promptDigest);
        }
      } else if (!wasProcessing && isContinuationHookEvent(event)) {
        // 自動再開は UserPromptSubmit を発火せず、CLI が前の prompt_id を共有する。
        // 再開後の終端を、その活動を最初に知らせた hook の時刻で区別する。
        actor.turnStartFiredAtMs = atMs ?? null;
      }
      actor.processingSinceMs =
        event === "UserPromptSubmit" || actor.processingSinceMs === null ? this.nowMs() : actor.processingSinceMs;
    } else {
      const meta = interrupted ? this.options.metadataStore.get(session) : null;
      if (meta?.agent === "codex" || meta?.executionRoute === "api") return false;
      if (promptId !== undefined && ((!wasProcessing && actor.endedClaudePromptIds?.has(promptId) === true) ||
        (actor.claudePromptId !== undefined && actor.claudePromptId !== promptId))) {
        if (interrupted) this.rememberEndedClaudePrompt(actor, promptId);
        else this.restoreHeartbeatAfterLateStop(session, actor, event);
        return false;
      }
      // 前ターンの Stop が新ターンの UserPromptSubmit より後に届いた（queued 発話の自動 dequeue で
      // 両 hook がほぼ同時に発火し、到着順が入れ替わる）場合、現ターンを落とさない
      // （late-stop-before-turn-start）。発火時刻は現ターンの UserPromptSubmit の発火時刻と比べる
      // （hub 到着時刻と比べると、短いターンの正規の Stop が UserPromptSubmit の到着前に発火して
      // 誤って捨てられる）。
      const promptMatches = promptId !== undefined && promptId === actor.claudePromptId;
      if (!promptMatches && atMs !== undefined && actor.turnStartFiredAtMs !== null && atMs < actor.turnStartFiredAtMs) {
        this.options.log?.(
          `audit late-stop-before-turn-start ignored session=${session} event=${event} firedAtMs=${atMs} turnStartMs=${actor.turnStartFiredAtMs}`,
        );
        // Stop hook は relay より先に heartbeat を idle で直書きする（sinceMs も落ちる）。無視した Stop の
        // 書込のままなら現ターンの active（開始時刻付き）へ戻す（hub 再起動時の復元と reaper 保護を
        // 失わないように）。別の書込に置き換わっていれば触らない。
        if (!interrupted) this.restoreHeartbeatAfterLateStop(session, actor, event);
        return false;
      }
      if (interrupted) {
        const endedAt = atMs ?? this.nowMs();
        if (actor.turnStartFiredAtMs === null && actor.processingSinceMs !== null && endedAt < actor.processingSinceMs) return false;
        this.rememberEndedClaudePrompt(actor, promptId ?? actor.claudePromptId);
        if (!wasProcessing && actor.lastTurnEndMs !== null &&
          (endedAt <= actor.lastTurnEndMs || (promptId === undefined && actor.lastInterruptDoneMs !== null &&
            this.nowMs() - actor.lastInterruptDoneMs < LATE_HOOK_AFTER_INTERRUPT_MS))) return false;
        actor.lastTurnEndMs = Math.max(actor.lastTurnEndMs ?? 0, endedAt);
        actor.lastInterruptDoneMs = this.nowMs();
        this.pushDispatcher?.cancelTurnDone(session);
        this.cancelChatTurnDone(session);
        this.finishOpsChat(session, "interrupted", endedAt);
        if (wasProcessing) this.emitChatEvent(session, { type: "turn_ended", outcome: "interrupted" }, endedAt);
        else if (event === "Interrupt") this.emitChatObservation(session, { type: "turn_ended", outcome: "interrupted" }, endedAt);
      } else if (event === "Stop" || event === "StopFailure") {
        this.rememberEndedClaudePrompt(actor, promptId ?? actor.claudePromptId);
      }
      actor.processingSince = null;
      actor.processingSinceMs = null;
      actor.turnStartFiredAtMs = null;
      delete actor.claudePromptId;
      try { this.options.onProcessingDone?.(session, event); } catch { /* 観測者の失敗で処理の終わりを止めない。 */ }
      // 会話中の片付けでフォルダだけ消えた場合も、次の一覧更新・開き直しを待たずに戻り先を配る。
      if (actor.agent !== "agy") this.reconciledMeta(session);
      // Claude のターン完了（Stop hook）。利用者の中断・API エラーは Stop が来ないので含まれない。
      if (event === "Stop" && wasProcessing) {
        this.finishOpsChat(session, "completed", atMs ?? this.nowMs());
        this.scheduleTurnDonePush(session, actor);
      }
      if (event === "Stop" || event === "StopFailure" || interrupted) this.observeClaudeVersion(session);
      // API エラーで終わったターン（StopFailure hook）。購読者がいなくても届く唯一の失敗の知らせ。
      if (event === "StopFailure") {
        this.finishOpsChat(session, "failed", atMs ?? this.nowMs(), undefined, error);
        // 終端の時刻は処理中だったかどうかに関係なく記録する（開始の hook より先に届いた失敗でも、後から遅着した
        // その開始の hook を「終わったターンの遅着」として捨てられるように）。時刻は hook の発火時刻（late-hook
        // 判定と同じ基準）。通知するかどうかだけを、処理中だったかで決める。
        actor.lastTurnEndMs = Math.max(actor.lastTurnEndMs ?? 0, atMs ?? this.nowMs());
        if (wasProcessing) this.handleStopFailurePush(session, actor, error, atMs, apiDenial);
        else if (atMs !== undefined) {
          // 失敗の hook が開始の hook を追い越すときも、タスクには送信時刻との照合に必要な終端を渡す。
          this.emitChatObservation(session, { type: "turn_ended", outcome: "failed",
            error: isChatEventErrorKind(error) ? error : "unknown" }, atMs);
        }
      }
    }
    // 一覧 watch 中は処理開始/完了で pump を起動/停止する（前面購読とは独立）。
    this.syncPreview(session, actor);
    try {
      writeHeartbeat(this.options.heartbeatDir, session, { ts: this.now(), state: state === "active" ? "active" : "idle",
        event: state === "active" ? "hub-processing" : "hub-processing-done",
        // 再起動後の中断マーカー照合用に開始時刻を残す（bump は保持する）。
        ...(actor.processingSinceMs !== null ? { sinceMs: actor.processingSinceMs } : {}) });
    } catch (error) { this.options.log?.(`heartbeat 書込失敗: ${String(error)}`); }
    // Codex、API 作業、agy の設問は各ランタイムの終了通知で閉じる。
    // 処理中表示の done には steer の不確定失敗なども含まれる。
    if (state === "done") {
      this.cancelStaleQuestionRecheck(session);
      if (actor.chatQueue[0]?.message.opsNormalTurn === true) {
        queueMicrotask(() => void this.drainChatQueue(session, actor));
      }
    }
    if (
      state === "done" &&
      actor.pendingQuestion?.answerRoute === "tui" &&
      !isNonBlockingQuestionId(actor.pendingQuestion.id)
    ) {
      const id = actor.pendingQuestion.id;
      this.setPendingQuestion(session, actor, null, { reason: "turn_ended" });
      this.broadcast({ type: "question_event", session, event: "dismiss", id });
      void this.drainChatQueue(session, actor);
    }
    return true;
  }

  private bumpSafe(session: string, event: string, fallbackState: "active" | "idle" = "idle"): void {
    // 開いていない API 作業の会話（自動終了・終了の後）には heartbeat を作らない。pane が無いので、作ると次の巡回で
    // reaper が「消滅」として retire し、送信待ちを捨て・タスクを失敗にする。開いている間の計時は hub の記録が持つ。
    if (this.apiAgentRuntime !== null && !this.apiAgentRuntime.has(session) &&
      this.options.metadataStore.get(session)?.executionRoute === "api") return;
    try { bumpHeartbeat(this.options.heartbeatDir, session, this.now(), event, fallbackState); }
    catch (error) { this.options.log?.(`heartbeat 書込失敗: ${String(error)}`); }
  }

  /**
   * `stale` で捨てた設問を、少し後に確かめ直す（question-stale）。設問の通知は PreToolUse hook が allow を
   * 返す前に届くので、利用者の他の遅い hook があるとダイアログはまだ描かれていないことがある。その窓で
   * 答えられた設問は、ダイアログが出てきたら戻して再提示する。間隔を広げて数回まで確かめ、別の設問が来た・
   * CLI 側で片付いた（PostToolUse の dismiss）・会話が入れ替わった・hub を閉じたら止める。
   */
  private recheckStaleQuestion(session: string, actor: SessionActor, snapshot: PendingQuestion): void {
    const dialogVisible = this.options.questionDialogVisible;
    if (dialogVisible === undefined) return;
    this.cancelStaleQuestionRecheck(session);
    const delays = this.options.staleQuestionRecheckMs !== undefined
      ? [this.options.staleQuestionRecheckMs, this.options.staleQuestionRecheckMs * 2, this.options.staleQuestionRecheckMs * 4]
      : [1_500, 3_000, 6_000];
    const schedule = (attempt: number): void => {
      const delay = delays[attempt];
      if (delay === undefined) {
        this.cancelStaleQuestionRecheck(session);
        return;
      }
      const timer = setTimeout(() => {
        void (async () => {
          const mine = (): boolean => this.staleQuestionRechecks.get(session)?.timer === timer;
          const alive = (): boolean => mine() && this.actors.get(session) === actor && actor.pendingQuestion === null;
          const settle = (): void => { if (mine()) this.staleQuestionRechecks.delete(session); };
          if (!alive() || this.questionHasTerminalResult(session, snapshot)) {
            settle();
            return;
          }
          const visible = await dialogVisible(session);
          if (!alive() || this.questionHasTerminalResult(session, snapshot)) {
            settle();
            return;
          }
          if (visible !== true && visible !== "waiting-for-draft") {
            schedule(attempt + 1);
            return;
          }
          this.cancelStaleQuestionRecheck(session);
          this.setPendingQuestion(session, actor, snapshot);
          this.broadcast({ type: "question_event", session, event: "prompt", id: snapshot.id, questions: snapshot.questions });
          this.options.log?.(`audit question-stale-restored session=${auditValue(session)} question=${auditValue(snapshot.id)}`);
        })().catch(() => { /* 確認は best-effort。 */ });
      }, delay);
      timer.unref?.();
      this.staleQuestionRechecks.set(session, { id: snapshot.id, timer });
    };
    schedule(0);
  }

  private cancelStaleQuestionRecheck(session: string): void {
    const recheck = this.staleQuestionRechecks.get(session);
    if (recheck === undefined) return;
    clearTimeout(recheck.timer);
    this.staleQuestionRechecks.delete(session);
  }

  private setPendingQuestion(
    session: string, actor: SessionActor, pending: PendingQuestion | null, resolution: QuestionResolution = { reason: "dismissed" },
  ): void {
    const previousId = actor.pendingQuestion?.id ?? null;
    actor.pendingQuestion = pending;
    this.persistPendingQuestions();
    this.recordChatQuestionChange(session, actor, previousId, pending?.id ?? null, resolution);
    // 新しい設問を push（push v1 §5）。turn を止めない Codex の非同期質問は送らない。同じ設問の
    // 再提示（stale の再確認・注入失敗の復元）では送り直さない。
    if (pending !== null && pending.id !== previousId && !isNonBlockingQuestionId(pending.id) &&
      this.pushedQuestionIds.get(session) !== pending.id && this.pushDispatcher !== null) {
      this.pushedQuestionIds.set(session, pending.id);
      const questions = pending.questions;
      const questionId = pending.id;
      void this.pushDispatcher.notify({
        kind: "question", session, id: questionId, body: () => questionNotificationBody(questions),
        // 在席確認の間に答えられた・片付いた設問は送らない。
        stillValid: () => this.actors.get(session) === actor && actor.pendingQuestion?.id === questionId,
      }).then((outcome) => {
        // 送れなかった（見送り・失敗）なら記録を戻し、同じ設問の再提示で改めて判断できるようにする。
        if (outcome.status !== "sent" && this.pushedQuestionIds.get(session) === questionId) {
          this.pushedQuestionIds.delete(session);
        }
      });
    }
  }

  // MARK: - プッシュ通知（push v1）

  /**
   * hook・API 作業の承認からの送信依頼を dispatcher へ渡す（在席判定・間引きは dispatcher が一元に行う）。
   * 送信器が無い・終了後は false（呼び手は送らない）。結果は待たない（承認の待機を止めない）。
   */
  requestPush(event: HubPushEvent): boolean {
    if (!this.closed && event.kind === "approval" && event.id !== undefined) this.recordChatApproval(event.session, event.id, "request", event.tool);
    if (this.pushDispatcher === null || this.closed) return false;
    const approvalId = event.kind === "approval" ? event.id : undefined;
    if (approvalId === undefined) {
      void this.pushDispatcher.notify(event);
      return true;
    }
    // 依頼を受けた時点で追跡を始める（remote_pending が届いていなくても）。送信待ちの間は記録を追い出さない。
    // 在席確認・再試行の間に hook が再接続して承認・拒否された（remote_pending_cleared）・会話が終わった
    // （retire で世代が進んだ）承認は「承認待ち」として送らない。
    this.trackApproval(approvalId, event.session, false);
    this.approvalPushesInFlight.add(approvalId);
    void this.pushDispatcher.notify({
      ...event,
      stillValid: () => {
        const state = this.approvalStates.get(approvalId);
        return state !== undefined && !state.resolved && state.generation === this.sessionGeneration(event.session);
      },
    }).finally(() => this.approvalPushesInFlight.delete(approvalId));
    return true;
  }

  /**
   * Codex の承認をアプリの承認チャネルに届けられない（会話を開いていない・切れた）とき、Claude の hook と同じく
   * 一覧の「承認待ち」と背景の通知で知らせる（承認待ちの側は期限までつなぎ直しを続け、通知の「許可 / 拒否」や
   * 会話を開き直したときに同じ id で答えを受ける）。通知の上で許可できるのは、コマンドの全文と実行する場所が分かり、
   * Claude の Bash と同じ条件を満たすときだけ（それ以外は拒否だけ）。
   */
  private announceUnreachableCodexApproval(event: SandboxRetryApproval & {
    session: string; id: string; tool?: string; summary?: string; command?: string; cwd?: string;
  }): void {
    const tool = event.tool ?? "Bash";
    const summary = event.summary ?? tool;
    this.trackApproval(event.id, event.session, false, tool, summary, event);
    const retry = {
      ...(event.sandboxRetry === true ? { sandboxRetry: true as const } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
    };
    this.broadcast({ type: "remote_pending", v: PROTOCOL_V1, id: event.id, session: event.session, kind: "approval", tool, summary, ...retry });
    const allowSummary = event.sandboxRetry !== true && event.command !== undefined && event.cwd !== undefined
      ? describeToolForApproval("Bash", { command: event.command }, event.cwd).allowSummary : null;
    const notification = approvalNotification({
      approvalId: event.id, tool, session: event.session, summary, ...(allowSummary !== null ? { allowSummary } : {}),
    });
    this.requestPush({
      kind: "approval", session: event.session, id: event.id, tool,
      ...(event.sandboxRetry === true ? { sandboxRetry: true } : {}),
      body: event.sandboxRetry === true && event.reason ? `${event.reason} · ${notification.body}` : notification.body,
      ...(notification.complete ? { bodyComplete: true } : {}),
    });
  }

  /** 在席判定に渡す、生きている接続の申告と表示中の会話（push v1 §6）。 */
  private pushConnections(session: string): PushPresenceConnection[] {
    const actor = this.actors.get(session);
    const connections: PushPresenceConnection[] = [];
    for (const [client, presence] of this.clientPresence) {
      if (!this.clients.has(client)) continue;
      connections.push({
        key: client,
        deviceId: presence.deviceId,
        state: presence.state,
        // preview = 前面購読（engine の activeChatSession）。背景購読は「表示中」ではない。
        viewing: actor?.subscribers.get(client)?.preview === true,
        ping: (timeoutMs) => this.pingClient(client, timeoutMs),
        deliverTask: (notice) => this.sendTo(client, { type: "task_notification",
          payload: { type: "task_notification", v: PROTOCOL_V1, ...notice } }),
      });
    }
    return connections;
  }

  /** host が起動した Claude の会話の transcript 末尾から版を読み、記録へ渡す（ターンの終わりに 1 回）。 */
  private observeClaudeVersion(session: string): void {
    const recorder = this.options.claudeVersionRecorder;
    if (recorder === undefined) return;
    const meta = this.options.metadataStore.get(session);
    if (meta === null || (meta.agent ?? "claude") !== "claude") return;
    const transcriptPath = (this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta);
    const version = transcriptPath === null ? null : findTrailingClaudeVersion(transcriptPath);
    if (version !== null) recorder.observe(version);
  }

  /** 承認の保留・解決を記録する（古いものから捨て、上限を超えて溜めない）。 */
  private trackApproval(
    id: string, session: string, resolved: boolean, tool?: string, summary?: string, retry?: SandboxRetryApproval,
  ): void {
    const previous = this.approvalStates.get(id);
    this.approvalStates.delete(id);
    this.approvalStates.set(id, {
      session,
      resolved: resolved || previous?.resolved === true,
      generation: previous?.generation ?? this.sessionGeneration(session),
      tool: tool ?? previous?.tool,
      summary: summary ?? previous?.summary,
      sandboxRetry: retry?.sandboxRetry ?? previous?.sandboxRetry,
      reason: retry?.reason ?? previous?.reason,
    });
    // 古いものから捨てる。送信待ちの承認の記録は捨てない（捨てると解決済みが分からなくなる）。
    if (this.approvalStates.size <= APPROVAL_STATES_MAX) return;
    for (const key of [...this.approvalStates.keys()]) {
      if (this.approvalStates.size <= APPROVAL_STATES_MAX) break;
      if (!this.approvalPushesInFlight.has(key)) this.approvalStates.delete(key);
    }
  }

  private sessionGeneration(session: string): number {
    return this.sessionGenerations.get(session) ?? 0;
  }

  /** その接続への応答待ちの presence_ping をすべて解く。 */
  private settlePresencePings(client: object, alive: boolean): void {
    for (const [id, ping] of this.presencePings) {
      if (ping.client === client) {
        this.presencePings.delete(id);
        ping.settle(alive);
      }
    }
  }

  /** 接続へ presence_ping を送り、timeoutMs 以内に presence_pong が返れば true。 */
  private pingClient(client: object, timeoutMs: number): Promise<boolean> {
    if (!this.clients.has(client)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const id = randomUUID();
      const timers = this.options.pushPingTimers ?? {
        set: (callback: () => void, ms: number): unknown => {
          const timer = setTimeout(callback, ms);
          timer.unref?.();
          return timer;
        },
        clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
      };
      const timer = timers.set(() => {
        if (this.presencePings.delete(id)) resolve(false);
      }, Math.max(0, timeoutMs));
      this.presencePings.set(id, {
        client,
        settle: (alive) => {
          timers.clear(timer);
          resolve(alive);
        },
      });
      this.sendTo(client, { type: "presence_ping", id });
    });
  }

  private isAutomaticMergeTurn(session: string): boolean {
    const merge = this.merges.get(session);
    return merge?.auto === true && merge.startedAt !== undefined;
  }

  /** Claude / Codex のターン完了 → 3 秒後に完了通知（その間に処理中へ戻ったら送らない）。 */
  private scheduleTurnDonePush(session: string, actor: SessionActor): void {
    this.scheduleChatTurnDone(session, actor);
    if (this.isAutomaticMergeTurn(session)) return;
    this.pushDispatcher?.scheduleTurnDone(session, {
      isStillDone: () => this.actors.get(session) === actor && actor.processingSince === null,
      body: () => summarizeForNotification(this.lastAssistantText(session), TURN_DONE_BODY_CHARS),
    });
  }

  /**
   * 最後の応答の本文。Claude は transcript 末尾、Codex は今のターンで受けた最後の回答（購読者の有無に関係なく
   * 持つ）。取れなければ null（定型文）。replay buffer は前のターンの内容が残りうるので使わない。
   */
  private lastAssistantText(session: string): string | null {
    const meta = this.options.metadataStore.get(session);
    if (meta?.agent === "codex") return this.codexTurnAnswers.get(session) ?? null;
    if (meta?.agent === "agy" || this.actors.get(session)?.agent === "agy") {
      return this.agyTurnAnswers.get(session) ?? null;
    }
    if (meta === null) return null;
    const transcriptPath = (this.options.transcriptPathFor ?? defaultTranscriptPathFor)(meta);
    return transcriptPath === null ? null : findTrailingAssistantText(transcriptPath);
  }

  /** agy のターン（通常ターン・ターン外活動）の終わり方を push へ写す。 */
  private handleAgyTurnCompletePush(session: string, event: AgyTurnCompleteEvent): void {
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    if (actor.processingSince !== null) {
      this.activeAgyTurns.delete(session);
      this.applyProcessing(session, "done");
      this.broadcast({ type: "session_processing", session, state: "done" });
    }
    if (event.status === "completed") {
      if (typeof event.lastAssistantText === "string" && event.lastAssistantText.trim().length > 0) {
        this.agyTurnAnswers.set(session, event.lastAssistantText);
      }
      this.scheduleTurnDonePush(session, actor);
      return;
    }
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    if (event.status === "cancelled") {
      this.emitChatEvent(session, { type: "turn_ended", outcome: "interrupted" });
      return;
    }
    this.recordChatTurnFailure(session, "agy_turn_failed");
    this.notifyTurnError(session, actor, summarizeForNotification(event.error, TURN_DONE_BODY_CHARS));
  }

  /** Codex の turn の終わり方を push へ写す。 */
  private handleCodexTurnOutcomePush(session: string, outcome: CodexTurnOutcome, wasProcessing: boolean): void {
    if (outcome.turnId !== undefined) this.finishOpsChat(session, outcome.status, this.nowMs(), outcome.turnId,
      outcome.status === "failed" ? codexChatTurnError(outcome.errorKind) : undefined);
    const actor = this.actors.get(session);
    if (actor === undefined) return;
    // 処理中フラグとは別に、turn id ごとに終端を 1 回だけ知らせる（rollout からの補完が先に outcome 無しの done を
    // 出して処理中を落としても、後から来た turn/completed の結果を捨てない）。turn id が無い旧形式は従来どおり。
    if (outcome.turnId !== undefined) {
      const key = `${session}\0${outcome.turnId}`;
      if (this.notifiedCodexTurns.has(key)) return;
      this.rememberNotifiedCodexTurn(key);
    } else if (!wasProcessing) {
      return;
    }
    actor.codexUsageLimitPush = undefined;
    this.finishMerge(session, this.nowMs(), outcome.turnId);
    if (outcome.status === "completed") {
      this.scheduleTurnDonePush(session, actor);
      return;
    }
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    if (outcome.status === "interrupted") {
      this.emitChatEvent(session, { type: "turn_ended", outcome: "interrupted" });
      return;
    }
    this.recordChatTurnFailure(session, codexChatTurnError(outcome.errorKind));
    if (this.isAutomaticMergeTurn(session)) return;
    if (outcome.errorKind === "usage_limit") {
      void this.notifyCodexUsageLimit(session, actor, outcome);
    } else {
      this.notifyTurnError(session, actor, codexLimitMessage(outcome) ?? outcome.errorMessage ?? null, outcome.turnId);
    }
  }

  private async notifyCodexUsageLimit(session: string, actor: SessionActor, outcome: CodexTurnOutcome): Promise<void> {
    const dispatcher = this.pushDispatcher;
    if (dispatcher === null) return;
    const token = Symbol();
    actor.codexUsageLimitPush = token;
    const stillValid = (): boolean => this.actors.get(session) === actor &&
      actor.processingSince === null && actor.codexUsageLimitPush === token;
    const resetsAt = await this.codexUsageLimitResetAt();
    if (!stillValid()) return;
    void dispatcher.notify({
      kind: "usage_limit", session, id: outcome.turnId,
      body: codexLimitMessage(outcome, resetsAt), stillValid,
    });
  }

  /**
   * API 作業のターンの終わり方を push へ写す（端末の Stop / StopFailure と同じ判断に乗せる）。
   * 成功は完了の予約（在席判定・遅延は端末の会話と同じ）、上限・失敗は turn_error、利用者の中断は送らない。
   */
  private handleApiAgentTurnEndPush(
    session: string, actor: SessionActor, status: ApiAgentStatusMessage, failureKind?: import("../apiAgent/workerProtocol.js").WorkerFailureKind,
  ): void {
    this.finishMerge(session);
    this.emitChatObservation(session, { type: "api_agent_ended", outcome: status.outcome, error: status.error, failureKind });
    if (status.outcome === "success" && status.error === undefined) {
      this.scheduleTurnDonePush(session, actor);
      return;
    }
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    if (status.outcome === "interrupted") this.emitChatEvent(session, { type: "turn_ended", outcome: "interrupted" });
    else this.recordChatTurnFailure(session, "api_agent_failed");
    if (status.outcome === "interrupted") return;
    this.notifyTurnError(session, actor, apiAgentTurnEndNotificationBody(status));
  }

  /** 通知済みの Codex の turn を覚える（保持期間 6 時間・上限 1000 件。古いものから捨てる）。 */
  private rememberNotifiedCodexTurn(key: string): void {
    const now = this.nowMs();
    this.notifiedCodexTurns.set(key, now);
    for (const [entry, at] of this.notifiedCodexTurns) {
      if (this.notifiedCodexTurns.size <= NOTIFIED_CODEX_TURNS_MAX && now - at <= NOTIFIED_CODEX_TURN_TTL_MS) break;
      this.notifiedCodexTurns.delete(entry);
    }
  }

  /** エラーで止まったターンを知らせる（在席確認の間に処理が再開していたら送らない = 利用者は既に対応している）。 */
  private notifyTurnError(session: string, actor: SessionActor, body: string | null, id?: string): void {
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    if (this.isAutomaticMergeTurn(session)) return;
    void this.pushDispatcher?.notify({
      kind: "turn_error",
      session,
      ...(id !== undefined ? { id } : {}),
      body,
      stillValid: () => this.actors.get(session) === actor && actor.processingSince === null,
    });
  }

  /**
   * StopFailure hook（API エラーでターンが終わった。Stop の代わりに発火し、購読の有無に関係なく届く）。
   * rate_limit は使用量制限の見張りを始め、それ以外は turn_error を送る。transcript の終端マーカー経由の
   * 検知と二重にならないのは、どちらも「処理中だったターンを終わらせた側」だけが知らせるため
   * （先に来た方が処理中を落とし、後から来た方は wasProcessing = false で何もしない）。
   */
  private handleStopFailurePush(
    session: string, actor: SessionActor, error: string | undefined, atMs?: number, apiDenial?: ClaudeApiDenial,
  ): void {
    this.recordChatTurnFailure(session, error, atMs);
    this.pushDispatcher?.cancelTurnDone(session);
    this.cancelChatTurnDone(session);
    if (error === "rate_limit") {
      this.armUsageLimitWatch(session, actor);
      return;
    }
    this.notifyTurnError(session, actor, claudeApiErrorNotificationBody(error, apiDenial));
  }

  /**
   * 使用量制限の遷移を知らせる。dispatcher があればそちらの在席判定に任せる（背景へ移った直後の猶予中の
   * 接続も正しく不在と判定できる）。無ければ旧経路（購読者ゼロのときだけ `usageLimitNotify`）。
   */
  private notifyUsageLimit(session: string, state: UsageLimitWaitState | { kind: "resumed" }, unattended: boolean): void {
    this.recordChatUsageLimit(session, state);
    if (this.pushDispatcher !== null) {
      const body = state.kind === "resumed"
        ? "使用量制限の待機が終わり、作業を再開しました"
        : describeUsageLimitWait(state);
      const actor = this.actors.get(session);
      void this.pushDispatcher.notify({
        kind: "usage_limit", session, body,
        // 待機の状態がまだ同じときだけ送る（在席確認の間に再開・別の状態へ移っていれば古い）。
        ...(state.kind !== "resumed" && actor !== undefined
          ? { stillValid: () => this.actors.get(session) === actor && sameUsageLimitWait(actor.usageLimitWatch?.state ?? null, state) }
          : {}),
      });
      return;
    }
    if (unattended) this.options.usageLimitNotify?.(session, state);
  }

  private emitChatObservation(session: string, event: ChatSessionObservation["event"], atMs = this.nowMs(), record?: SessionMeta | null,
    feedback?: ReviewFeedbackReceipt): void {
    if (this.options.onChatObservation === undefined) return;
    try {
      const meta = record === undefined ? this.options.metadataStore.get(session) : record;
      if (meta?.agent === "agy") return;
      this.options.onChatObservation({ session, event, atMs, conversationId: meta?.providerSessionId ?? meta?.claudeSessionId,
        ...(feedback !== undefined ? { feedbackText: feedback.text, reviewGeneration: feedback.generation } : {}) });
    } catch { /* 状態の受け手が会話や記録へ影響しないようにする。 */ }
  }

  private emitChatEvent(session: string, event: SessionChatEvent, atMs?: number): void {
    if (event.type === "turn_ended") this.finishMerge(session, atMs);
    if (this.options.chatEvents === undefined && this.options.onChatObservation === undefined) return;
    try {
      const meta = this.options.metadataStore.get(session);
      if (meta?.agent === "agy") return;
      this.emitChatObservation(session, event, atMs, meta);
      const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
      this.options.chatEvents?.append({ ...event, session, agent: meta?.agent === "codex" ? "codex" : "claude",
        ...(conversationId ? { conversationId } : {}) });
      this.chatEventWriteFailed = false;
    } catch (error) {
      if (!this.chatEventWriteFailed) {
        this.chatEventWriteFailed = true;
        try { this.options.log?.(`chat events 記録失敗 session=${session}: ${String(error)}`); } catch { /* 最善努力。 */ }
      }
    }
  }

  private recordChatUsageLimit(session: string, state: UsageLimitWaitState | { kind: "resumed" }): void {
    if (state.kind === "needs_enter" || state.kind === "stopped") return;
    this.emitChatEvent(session, { type: "usage_limit", state: state.kind,
      ...(state.kind === "waiting" && state.resumeAt !== null ? { resumeAt: state.resumeAt } : {}) });
  }

  private recordChatTurnFailure(session: string, error: string | null | undefined, atMs?: number): void {
    this.emitChatEvent(session, { type: "turn_ended", outcome: "failed", error: isChatEventErrorKind(error) ? error : "unknown" }, atMs);
  }

  private scheduleChatTurnDone(session: string, actor: SessionActor): void {
    if ((this.options.chatEvents === undefined && this.options.onChatObservation === undefined && !this.merges.has(session)) || this.closed) return;
    this.cancelChatTurnDone(session);
    const completedAtMs = this.nowMs();
    const timer = setTimeout(() => {
      if (this.chatTurnDoneTimers.get(session) !== timer) return;
      this.chatTurnDoneTimers.delete(session);
      if (this.actors.get(session) === actor && actor.processingSince === null) {
        this.emitChatEvent(session, { type: "turn_ended", outcome: "completed" }, completedAtMs);
      }
    }, this.options.turnEndedDelayMs ?? TURN_DONE_DELAY_MS);
    timer.unref();
    this.chatTurnDoneTimers.set(session, timer);
  }

  private cancelChatTurnDone(session: string): void {
    const timer = this.chatTurnDoneTimers.get(session);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.chatTurnDoneTimers.delete(session);
  }

  private recordChatQuestionChange(
    session: string, actor: SessionActor, previousId: string | null, nextId: string | null, resolution: QuestionResolution,
  ): void {
    if (previousId === nextId) return;
    if (previousId !== null) {
      this.emitChatEvent(session, { type: "question_resolved", questionId: previousId,
        ...(this.retiringActors.has(actor) ? { reason: "session_ended" } : resolution) });
    }
    if (nextId !== null) {
      this.emitChatEvent(session, { type: "question_asked", questionId: nextId, blocking: !isNonBlockingQuestionId(nextId) });
    }
  }

  private recordChatApproval(
    session: string, id: string, event: "request" | "resolved", tool?: string, resolution?: ApprovalResolution & SandboxRetryApproval,
  ): void {
    if (this.options.chatEvents === undefined) return;
    const previous = this.chatApprovals.get(id);
    if (previous === undefined) {
      this.emitChatEvent(session, { type: "approval_requested", approvalId: id, ...(tool !== undefined ? { tool } : {}),
        ...(resolution?.sandboxRetry === true ? { sandboxRetry: true } : {}),
        ...(resolution?.reason !== undefined ? { reason: resolution.reason } : {}) });
    }
    if (event === "resolved" && previous?.resolved !== true) {
      const { decision, by } = resolution ?? {};
      this.emitChatEvent(session, { type: "approval_resolved", approvalId: id,
        ...(decision !== undefined ? { decision } : {}), ...(by !== undefined ? { by } : {}) });
    }
    this.chatApprovals.delete(id);
    this.chatApprovals.set(id, { session, resolved: event === "resolved" || previous?.resolved === true });
    if (this.chatApprovals.size > APPROVAL_STATES_MAX) {
      const oldest = this.chatApprovals.keys().next();
      if (!oldest.done) this.chatApprovals.delete(oldest.value);
    }
  }

  private retireChatEvents(session: string): void {
    if (this.options.chatEvents === undefined) return;
    const actor = this.actors.get(session);
    if (actor !== undefined) this.retiringActors.add(actor);
    for (const [id, approval] of this.chatApprovals) {
      if (approval.session !== session || approval.resolved) continue;
      approval.resolved = true;
      this.emitChatEvent(session, { type: "approval_resolved", approvalId: id });
    }
  }

  private persistPendingQuestions(): void {
    const target = this.options.pendingQuestionsPath;
    if (target === undefined) return;
    const persisted: Record<string, PendingQuestion> = {};
    for (const [session, actor] of this.actors) {
      if (actor.pendingQuestion !== null) persisted[session] = actor.pendingQuestion;
    }
    try {
      ensureDirectory0700(path.dirname(target));
      const tmp = `${target}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(persisted), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (error) { this.options.log?.(`pending question 書込失敗: ${String(error)}`); }
  }

  private readPendingQuestions(): Record<string, PendingQuestion> {
    const target = this.options.pendingQuestionsPath;
    if (target === undefined) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const result: Record<string, PendingQuestion> = {};
      for (const [session, value] of Object.entries(parsed)) {
        if (!isPersistedPendingQuestion(value)) continue;
        result[session] = value;
      }
      return result;
    } catch { return {}; }
  }

  private chatReceiptSessions(now: number): Map<string, readonly string[]> {
    const sessions = new Map<string, readonly string[]>();
    for (const [session, actor] of this.actors) {
      actor.deliveredChatMessageIds.compact(now);
      actor.deliveredCodexMessageIds.compact(now);
      actor.deletedChatMessageIds.compact(now);
      actor.deletedCodexMessageIds.compact(now);
      if (actor.pendingChatMessages.size === 0 && actor.uncertainChatMessages.size === 0 &&
        actor.pendingCodexTurns.size === 0 && actor.uncertainCodexMessages.size === 0 &&
        actor.chatQueue.length === 0 && actor.codexQueue.length === 0 &&
        actor.deliveredChatMessageIds.size === 0 && actor.deletedChatMessageIds.size === 0 &&
        actor.deliveredCodexMessageIds.size === 0 && actor.deletedCodexMessageIds.size === 0) continue;
      const queued = actor.chatQueue.map((entry) => entry.message);
      // shift 済みで注入中の entry も pending map には残るため必ず journal に含める。
      for (const entry of actor.pendingChatMessages.values()) {
        if (!actor.injectingChatMessageIds.has(entry.message.clientMessageId) &&
          !queued.some((message) => message.clientMessageId === entry.message.clientMessageId)) {
          queued.unshift(entry.message);
        }
      }
      const injecting = [...actor.pendingChatMessages.values()]
        .filter((entry) => actor.injectingChatMessageIds.has(entry.message.clientMessageId))
        .map((entry) => entry.message)
        .concat([...actor.uncertainChatMessages.values()]);
      const queuedCodex = actor.codexQueue.map((entry) => entry.message);
      for (const entry of actor.pendingCodexTurns.values()) {
        if (!actor.startingCodexMessageIds.has(entry.message.clientUserMessageId) &&
          !queuedCodex.some((message) => message.clientUserMessageId === entry.message.clientUserMessageId)) {
          queuedCodex.unshift(entry.message);
        }
      }
      const startingCodex = [...actor.pendingCodexTurns.values()]
        .filter((entry) => actor.startingCodexMessageIds.has(entry.message.clientUserMessageId))
        .map((entry) => entry.message)
        .concat([...actor.uncertainCodexMessages.values()]);
      const sessionIdentity = receiptSessionIdentity(this.options.metadataStore.get(session));
      const queuedIds = new Set([...queued, ...injecting].map((message) => message.clientMessageId)
        .concat([...queuedCodex, ...startingCodex].map((message) => message.clientUserMessageId)));
      for (const id of actor.reviewGenerations.keys()) {
        if (!queuedIds.has(id)) actor.reviewGenerations.delete(id);
      }
      // 従来の通常オブジェクトによる保存・復元では、この名前は own property に入らない。
      if (session === "__proto__") continue;
      const queue = {
        ...(actor.reviewGenerations.size ? { reviewGenerations: Object.fromEntries(actor.reviewGenerations) } : {}),
        ...(sessionIdentity !== undefined ? { sessionIdentity } : {}),
        queued, injecting, chatOrder: actor.chatOrder,
        queuedCodex, startingCodex, codexOrder: actor.codexOrder,
      } satisfies Pick<PersistedChatReceipts[string], "reviewGenerations" | "sessionIdentity" | "queued" |
        "injecting" | "chatOrder" | "queuedCodex" | "startingCodex" | "codexOrder">;
      // 旧 reader が読む ID 配列も残す。大きい receipt の断片は、queue だけが変わった間は再利用する。
      sessions.set(session, [
        JSON.stringify(queue).slice(0, -1),
        actor.deliveredChatMessageIds.fields("delivered"),
        actor.deliveredCodexMessageIds.fields("deliveredCodex"),
        actor.deletedChatMessageIds.size === 0 ? "" : actor.deletedChatMessageIds.fields("deleted"),
        actor.deletedCodexMessageIds.size === 0 ? "" : actor.deletedCodexMessageIds.fields("deletedCodex"),
      ]);
    }
    return sessions;
  }

  private persistChatReceipts(): boolean {
    const target = this.options.chatReceiptsPath;
    if (target === undefined) {
      this.chatReceiptsDirty = false;
      return true;
    }
    try {
      const now = Date.now();
      const sessions = this.chatReceiptSessions(now);
      this.retiredChatDeliveries.compact(now);
      const retired = this.retiredChatDeliveries.size > 0 ? this.retiredChatDeliveries.timestamps() : undefined;
      const saved = this.savedChatReceipts;
      // 失敗の後は内容が前回と同じでも書き直す。writer がどこまで進んだかは分からない。
      if (!this.chatReceiptsDirty && saved !== undefined && saved.retired === retired &&
        saved.sessions.size === sessions.size && [...sessions].every(([session, fields]) => {
          const previous = saved.sessions.get(session);
          return previous !== undefined && fields.every((field, index) => field === previous[index]);
        })) return true;
      const entries = [...sessions].map(([session, fields]) => `${JSON.stringify(session)}:${fields.join("")}}`);
      const retiredField = retired === undefined ? "" : `,"retiredChatDeliveredAtMs":${retired}`;
      const contents = `{"version":1,"sessions":{${entries.join(",")}}${retiredField}}`;
      if (this.options.chatReceiptsWriter !== undefined) {
        this.options.chatReceiptsWriter(target, contents);
      } else {
        ensureDirectory0700(path.dirname(target));
        const tmp = `${target}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, contents, { mode: 0o600 });
        fs.renameSync(tmp, target);
      }
      this.savedChatReceipts = { sessions, retired };
      this.chatReceiptsDirty = false;
      return true;
    } catch (error) {
      this.chatReceiptsDirty = true;
      this.options.log?.(`chat receipt 書込失敗: ${String(error)}`);
      return false;
    }
  }

  /**
   * 届けた発話を記録に追記する（chatDeliveryLog.ts）。失敗しても配送の結果は変えない（出所の判定が推定に戻るだけ）。
   */
  private feedbackTaskAtAdmission(session: string, actor: SessionActor, enabled?: boolean,
    cancelQuestionId?: string): { taskId: string; generation: string } | undefined {
    const dismissingQuestion = cancelQuestionId !== undefined && actor.pendingQuestion?.id === cancelQuestionId;
    if (!enabled || (!dismissingQuestion && (actor.processingSince !== null || actor.pendingQuestion !== null))) return undefined;
    const meta = this.options.metadataStore.get(session);
    const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
    return conversationId ? this.options.reviewFeedbackTask?.(session, conversationId) : undefined;
  }

  private rememberReviewGeneration(session: string, actor: SessionActor, clientMessageId: string,
    enabled?: boolean, cancelQuestionId?: string): void {
    const target = this.feedbackTaskAtAdmission(session, actor, enabled, cancelQuestionId);
    if (target !== undefined) actor.reviewGenerations.set(clientMessageId, target.generation);
    else actor.reviewGenerations.delete(clientMessageId);
  }

  private beginReviewFeedback(session: string, actor: SessionActor, clientMessageId: string, text: string,
    transport: ReviewFeedbackReceipt["transport"], cancelQuestionId?: string): ReviewFeedbackReceipt | undefined {
    const generation = actor.reviewGenerations.get(clientMessageId);
    if (generation === undefined || /^(?:cli|tsk)-/.test(clientMessageId) || !text.trim()) return undefined;
    const target = this.feedbackTaskAtAdmission(session, actor, true, cancelQuestionId);
    if (target?.generation !== generation) return undefined;
    const now = this.nowMs();
    const meta = this.options.metadataStore.get(session);
    const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
    if (!conversationId) return undefined;
    const feedback: ReviewFeedbackReceipt = { conversationId, taskId: target.taskId, generation, clientMessageId, text,
      digest: utteranceDigest(text), inputAtMs: now, transport, received: false, started: false };
    const pending = this.reviewFeedback.get(actor) ?? new Map();
    for (const [id, previous] of pending) {
      if (now - previous.inputAtMs > 90_000) pending.delete(id);
    }
    pending.set(clientMessageId, feedback);
    this.reviewFeedback.set(actor, pending);
    return feedback;
  }

  private matchTerminalReviewFeedback(session: string, actor: SessionActor, atMs: number, digest: string): void {
    const feedback = [...(this.reviewFeedback.get(actor)?.values() ?? [])].find((candidate) =>
      candidate.transport === "terminal" && !candidate.started && atMs >= candidate.inputAtMs &&
      atMs - candidate.inputAtMs <= 90_000 && candidate.digest === digest);
    if (feedback !== undefined) this.acceptReviewFeedbackStart(session, actor, feedback);
  }

  private acceptReviewFeedbackStart(session: string, actor: SessionActor, feedback: ReviewFeedbackReceipt): void {
    feedback.started = true;
    this.emitReviewFeedbackIfReady(session, actor, feedback);
  }

  private acceptReviewFeedbackReceipt(session: string, actor: SessionActor, feedback: ReviewFeedbackReceipt): void {
    feedback.received = true;
    this.emitReviewFeedbackIfReady(session, actor, feedback);
  }

  private emitReviewFeedbackIfReady(session: string, actor: SessionActor, feedback: ReviewFeedbackReceipt): void {
    if (!feedback.started || !feedback.received || this.reviewFeedback.get(actor)?.get(feedback.clientMessageId) !== feedback) return;
    this.reviewFeedback.get(actor)?.delete(feedback.clientMessageId);
    if (this.actors.get(session) !== actor || this.nowMs() - feedback.inputAtMs > 90_000) return;
    const meta = this.options.metadataStore.get(session);
    if ((meta?.providerSessionId ?? meta?.claudeSessionId) !== feedback.conversationId ||
        this.options.reviewFeedbackTask?.(session, feedback.conversationId)?.generation !== feedback.generation) return;
    const event = { type: "review_feedback_delivered", clientMessageId: feedback.clientMessageId,
      inputAtMs: feedback.inputAtMs } as const;
    this.emitChatObservation(session, event, this.nowMs(), meta, feedback);
    try {
      this.options.chatEvents?.append({ ...event, session, conversationId: feedback.conversationId,
        agent: feedback.transport === "codex" ? "codex" : "claude" });
    } catch { /* 通常の送信済み結果には影響させない。 */ }
  }

  private recordChatDelivery(session: string, agent: "claude" | "codex", clientMessageId: string, text: string): void {
    this.emitChatEvent(session, { type: "message_delivered", clientMessageId, origin: clientMessageId.startsWith("cli-") ? "cli" : "app" });
    const target = this.options.chatDeliveryLogPath;
    if (target === undefined) return;
    try {
      const meta = this.options.metadataStore.get(session);
      const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
      appendChatDelivery(target, {
        v: 1, atMs: Date.now(), session, agent, clientMessageId, textHash: utteranceDigest(text),
        ...(conversationId !== undefined && conversationId.length > 0 ? { conversationId } : {}),
      });
    } catch (error) {
      this.options.log?.(`chat delivery 記録失敗 session=${session}: ${String(error)}`);
    }
  }

  private readRetiredChatDeliveries(): Record<string, number> {
    const target = this.options.chatReceiptsPath;
    if (target === undefined) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const ledger = (parsed as Record<string, unknown>)["retiredChatDeliveredAtMs"];
      if (typeof ledger !== "object" || ledger === null || Array.isArray(ledger)) return {};
      const result: Record<string, number> = {};
      for (const [clientMessageId, deliveredAt] of Object.entries(ledger as Record<string, unknown>)) {
        if (typeof deliveredAt === "number" && Number.isFinite(deliveredAt)) result[clientMessageId] = deliveredAt;
      }
      return result;
    } catch { return {}; }
  }

  /**
   * Claude 発話の配送状態を、何も登録せずに答える（`chat_receipt_query`, restored-receipt-probe）。
   * `chat_send` と違い、どの記録にも無い ID を新規として受け付けない（unknown を返すだけ）。
   * 会話が片付いた後も配送済みは台帳から答える。actor が無ければ作らない。
   */
  /**
   * 保留中の送信が、送信順の先頭に残った「届いたか分からない」別の送信の後ろで止まっているか（4 周目レビュー 中2）。
   * 先頭の uncertain は、同じ送信 ID の明示の再送か会話の片付け、または Codex が受け取った印を hub が見たとき
   * （codex-echo-settle）にしか解けないので、それまでこの送信は流れない。
   */
  private chatReceiptBlocked(session: string, clientMessageId: string): boolean {
    const actor = this.actors.get(session);
    if (actor === undefined) return false;
    // Claude の送信は uncertain の後ろで止まらない（`chatOrderHead` が飛ばす, send-past-uncertain）。
    // Codex の turn は先頭の uncertain の後ろで止まる（明示の再送・片付け・届いた印のどれかで解けるまで）。
    if (actor.pendingCodexTurns.has(clientMessageId)) {
      const head = actor.codexOrder[0];
      return head !== undefined && head !== clientMessageId && actor.uncertainCodexMessages.has(head);
    }
    return false;
  }

  private chatReceiptStatus(session: string, clientMessageId: string): ChatReceiptStatus {
    const actor = this.actors.get(session);
    if (actor !== undefined) {
      if (hasDeliveredReceipt(actor.deletedChatMessageIds, clientMessageId)) return "deleted";
      if (hasDeliveredReceipt(actor.deliveredChatMessageIds, clientMessageId)) return "delivered";
      if (actor.uncertainChatMessages.has(clientMessageId)) return "uncertain";
      if (actor.pendingChatMessages.has(clientMessageId)) return "pending";
      // Codex の turn（`codex_turn_submit` の clientUserMessageId。`tailii-host chat` が Codex の送信を確かめる）。
      // アプリは Codex の復元行の削除可否にもこの照会を使う。id は Claude の送信と重ならない。
      if (hasDeliveredReceipt(actor.deletedCodexMessageIds, clientMessageId)) return "deleted";
      if (hasDeliveredReceipt(actor.deliveredCodexMessageIds, clientMessageId)) return "delivered";
      if (actor.uncertainCodexMessages.has(clientMessageId)) return "uncertain";
      if (actor.pendingCodexTurns.has(clientMessageId) || actor.startingCodexMessageIds.has(clientMessageId)) return "pending";
    }
    if (this.merges.get(session)?.messageId === clientMessageId) return "pending";
    if (hasDeliveredReceipt(this.retiredChatDeliveries, clientMessageId)) return "delivered";
    return "unknown";
  }

  private readChatReceipts(): PersistedChatReceipts {
    const target = this.options.chatReceiptsPath;
    if (target === undefined) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const root = parsed as Record<string, unknown>;
      if (root["version"] !== 1 || typeof root["sessions"] !== "object" ||
        root["sessions"] === null || Array.isArray(root["sessions"])) return {};
      const result: PersistedChatReceipts = {};
      for (const [session, value] of Object.entries(root["sessions"] as Record<string, unknown>)) {
        if (!isPersistedChatReceipt(value)) continue;
        result[session] = value;
      }
      return result;
    } catch { return {}; }
  }
}

/**
 * Codex TUI 0.145 は abort 済みでも `Conversation interrupted` の下に古い
 * `Working (... esc to interrupt)` 行を残すことがある。Hub の turn lifecycle が
 * idle を確定済みなら、その矛盾フレームを消灯へ正規化し、旧 iOS でもライブ表示を
 * 復活させない。番号付き choice prompt など通常の idle pane はそのまま通す。
 */
function reconcileCodexInterruptedPreview(
  payload: ControlMessage,
  isCodex: boolean,
  processing: boolean,
): ControlMessage {
  if (!isCodex || processing || payload.type !== "pane_preview" || !payload.active) return payload;
  const lower = payload.text.toLowerCase();
  const interruptedIndex = lower.lastIndexOf("conversation interrupted");
  const workingIndex = lower.lastIndexOf("esc to interrupt");
  if (interruptedIndex < 0 || workingIndex <= interruptedIndex) return payload;
  // 中断後に新しい user prompt が在れば、その下の Working は新 turn の正当な表示。
  // stale 事例は interrupted → Working が直結し、入力欄プレースホルダは Working の後ろに在る。
  const between = lower.slice(interruptedIndex, workingIndex);
  if (/^[ \t]*[›❯][ \t]*\S/mu.test(between)) return payload;
  return { ...payload, active: false, text: "" };
}

/** 監査行を必ず 1 行の key=value として保つ。 */
function auditValue(value: string): string {
  return value.replace(/[\s=]+/g, "_");
}

function isPersistedPendingQuestion(value: unknown): value is PendingQuestion {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record["id"] !== "string" || !Array.isArray(record["questions"]) ||
    (record["answerRoute"] !== "tui" && record["answerRoute"] !== "codex_native" &&
      record["answerRoute"] !== "api_agent" && record["answerRoute"] !== "agy")) return false;
  return record["questions"].every((question) => {
    if (typeof question !== "object" || question === null || Array.isArray(question)) return false;
    const item = question as Record<string, unknown>;
    return typeof item["header"] === "string" && typeof item["question"] === "string" &&
      Array.isArray(item["options"]) && typeof item["multiSelect"] === "boolean";
  });
}

type PersistedChatReceipts = Record<string, {
  sessionIdentity?: string;
  reviewGenerations?: Record<string, string>;
  delivered: string[];
  deliveredAtMs?: Record<string, number>;
  deleted?: string[];
  deletedAtMs?: Record<string, number>;
  queued: Array<Extract<HubClientMessage, { type: "chat_send" }>>;
  injecting: Array<Extract<HubClientMessage, { type: "chat_send" }>>;
  chatOrder?: string[];
  deliveredCodex: string[];
  deliveredCodexAtMs?: Record<string, number>;
  deletedCodex?: string[];
  deletedCodexAtMs?: Record<string, number>;
  queuedCodex?: Array<Extract<HubClientMessage, { type: "codex_turn_submit" }>>;
  startingCodex: Array<Extract<HubClientMessage, { type: "codex_turn_submit" }>>;
  codexOrder?: string[];
}>;

function isPersistedChatReceipt(value: unknown): value is PersistedChatReceipts[string] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record["sessionIdentity"] !== undefined &&
    (typeof record["sessionIdentity"] !== "string" || record["sessionIdentity"].length === 0)) return false;
  const generations = record["reviewGenerations"];
  if (generations !== undefined && (typeof generations !== "object" || generations === null || Array.isArray(generations) ||
    !Object.values(generations).every((generation) => typeof generation === "string" && generation.length > 0))) return false;
  if (!Array.isArray(record["delivered"]) ||
    !record["delivered"].every((id) => typeof id === "string" && id.length > 0) ||
    (record["deleted"] !== undefined && (!Array.isArray(record["deleted"]) ||
      !record["deleted"].every((id) => typeof id === "string" && id.length > 0))) ||
    !Array.isArray(record["queued"]) || !Array.isArray(record["injecting"]) ||
    !Array.isArray(record["deliveredCodex"]) ||
    !record["deliveredCodex"].every((id) => typeof id === "string" && id.length > 0) ||
    (record["deletedCodex"] !== undefined && (!Array.isArray(record["deletedCodex"]) ||
      !record["deletedCodex"].every((id) => typeof id === "string" && id.length > 0))) ||
    !Array.isArray(record["startingCodex"])) return false;
  if (!isOptionalTimestampRecord(record["deliveredAtMs"]) ||
    !isOptionalTimestampRecord(record["deletedAtMs"]) ||
    !isOptionalTimestampRecord(record["deliveredCodexAtMs"]) ||
    !isOptionalTimestampRecord(record["deletedCodexAtMs"]) ||
    !isOptionalStringArray(record["chatOrder"]) || !isOptionalStringArray(record["codexOrder"]) ||
    (record["queuedCodex"] !== undefined && !Array.isArray(record["queuedCodex"]))) return false;
  const validChat = [...record["queued"], ...record["injecting"]].every((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const message = item as Record<string, unknown>;
    return message["type"] === "chat_send" && typeof message["id"] === "string" &&
      typeof message["session"] === "string" && typeof message["clientMessageId"] === "string" &&
      typeof message["text"] === "string" && message["text"].length > 0;
  });
  const validCodex = [...((record["queuedCodex"] as unknown[] | undefined) ?? []),
    ...record["startingCodex"]].every((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const message = item as Record<string, unknown>;
    return message["type"] === "codex_turn_submit" && typeof message["id"] === "string" &&
      typeof message["session"] === "string" && typeof message["clientUserMessageId"] === "string" &&
      typeof message["text"] === "string" && typeof message["threadId"] === "string" &&
      typeof message["cwd"] === "string";
  });
  return validChat && validCodex;
}

function isOptionalTimestampRecord(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([id, timestamp]) =>
    id.length > 0 && typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0,
  );
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) &&
    value.every((id) => typeof id === "string" && id.length > 0));
}

/** session 名の再利用を durable receipt 上で区別する世代 ID。 */
function receiptSessionIdentity(meta: SessionMeta | null): string | undefined {
  if (meta === null) return undefined;
  return JSON.stringify([
    meta.createdAt,
    meta.agent ?? "claude",
    meta.providerSessionId ?? null,
    meta.tmuxPaneId ?? meta.herdrPaneId ?? null,
    meta.cwd,
  ]);
}

function restoreOrder(persisted: string[] | undefined, fallback: string[], valid: Set<string>): string[] {
  const result: string[] = [];
  for (const id of [...(persisted ?? fallback), ...fallback, ...valid]) {
    if (valid.has(id) && !result.includes(id)) result.push(id);
  }
  return result;
}

function hasDeliveredReceipt(receipts: Map<string, number>, id: string, now = Date.now()): boolean {
  const deliveredAt = receipts.get(id);
  if (deliveredAt === undefined) return false;
  if (now - deliveredAt <= DELIVERED_RECEIPT_TTL_MS) return true;
  receipts.delete(id);
  return false;
}

function restoredReceiptTimestamp(timestamps: Record<string, number> | undefined, id: string, fallback: number): number {
  return timestamps !== undefined && Object.hasOwn(timestamps, id) ? timestamps[id] ?? fallback : fallback;
}

function recordDeliveredReceipt(receipts: ReceiptTimestamps, id: string, now = Date.now()): void {
  receipts.delete(id);
  receipts.set(id, now);
  receipts.compact(now);
}

class ReceiptTimestamps extends Map<string, number> {
  private earliest = Infinity;
  private serializedTimestamps?: string;
  private serializedFields?: { name: string; value: string };

  constructor(private readonly limit = MAX_DELIVERED_RECEIPTS_PER_SESSION) {
    super();
  }

  override set(id: string, at: number): this {
    this.earliest = Math.min(this.earliest, at);
    this.serializedTimestamps = undefined;
    this.serializedFields = undefined;
    return super.set(id, at);
  }

  override delete(id: string): boolean {
    if (!super.delete(id)) return false;
    this.serializedTimestamps = undefined;
    this.serializedFields = undefined;
    return true;
  }

  override clear(): void {
    super.clear();
    this.earliest = Infinity;
    this.serializedTimestamps = undefined;
    this.serializedFields = undefined;
  }

  compact(now: number): void {
    // 復元値は時刻順とは限らない。最小時刻を過ぎたときだけ全体を確認する。
    if (now - this.earliest > DELIVERED_RECEIPT_TTL_MS) {
      this.earliest = Infinity;
      for (const [id, deliveredAt] of this) {
        if (now - deliveredAt > DELIVERED_RECEIPT_TTL_MS) this.delete(id);
        else this.earliest = Math.min(this.earliest, deliveredAt);
      }
    }
    while (this.size > this.limit) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  timestamps(): string {
    return this.serializedTimestamps ??= JSON.stringify(Object.fromEntries(this));
  }

  fields(name: "delivered" | "deliveredCodex" | "deleted" | "deletedCodex"): string {
    if (this.serializedFields?.name === name) return this.serializedFields.value;
    const value = `,"${name}":${JSON.stringify([...this.keys()])},"${name}AtMs":${this.timestamps()}`;
    this.serializedFields = { name, value };
    return value;
  }
}

/** 片付けた会話の配送済み receipt の上限（全会話合計）。 */
const MAX_RETIRED_CHAT_DELIVERIES = 20_000;

type ChatReceiptStatus = "delivered" | "deleted" | "uncertain" | "pending" | "unknown";

function adoptRetiredChatDeliveries(
  ledger: ReceiptTimestamps, delivered: Map<string, number>, now = Date.now(),
): void {
  for (const [clientMessageId, deliveredAt] of delivered) {
    ledger.delete(clientMessageId);
    ledger.set(clientMessageId, deliveredAt);
  }
  ledger.compact(now);
}

/**
 * Claude の送信順の先頭（send-past-uncertain）。配送不明（uncertain）の送信は飛ばす: 利用者が再送か削除を選ぶまで
 * 動かないので、送信順に残したまま後ろの送信を先に流す。明示の再送は `uncertainChatMessages` から外れた時点で
 * 先頭に戻る（送信順の位置は変えない）。
 */
function chatOrderHead(actor: Pick<SessionActor, "chatOrder" | "uncertainChatMessages">): string | undefined {
  return actor.chatOrder.find((id) => !actor.uncertainChatMessages.has(id));
}

function removeOrderedID(order: string[], id: string): void {
  const index = order.indexOf(id);
  if (index >= 0) order.splice(index, 1);
}

function sameCodexRetry(
  left: Extract<HubClientMessage, { type: "codex_turn_submit" }>,
  right: Extract<HubClientMessage, { type: "codex_turn_submit" }>,
): boolean {
  return left.session === right.session && left.text === right.text &&
    left.clientUserMessageId === right.clientUserMessageId && left.effort === right.effort &&
    (left.approvalPolicy ?? null) === (right.approvalPolicy ?? null) &&
    left.sandbox === right.sandbox &&
    (left.taskSandboxOverride === true) === (right.taskSandboxOverride === true) &&
    (left.taskExecutionSandbox === true) === (right.taskExecutionSandbox === true) &&
    isCliCodexSandboxPolicy(left) === isCliCodexSandboxPolicy(right) &&
    (left.collaborationMode ?? null) === (right.collaborationMode ?? null) &&
    left.threadId === right.threadId && left.cwd === right.cwd;
}

function isOpsChatMessageId(id: string): boolean {
  return /^ops-[a-f0-9]{64}$/.test(id);
}

function isCliCodexSandboxPolicy(message: Extract<HubClientMessage, { type: "codex_turn_submit" }>): boolean {
  // 旧版の durable 送信記録には cliSandboxPolicy がない。
  return message.cliSandboxPolicy === true || /^cli-[0-9a-f]{24}$/.test(message.clientUserMessageId);
}

/** 利用中モデル通知（`pc:model`）の conversation_event payload。 */
function codexModelMarker(model: string): ControlMessage {
  return {
    type: "chat_output", v: PROTOCOL_V1, streamId: CODEX_MODEL_STREAM_ID,
    role: "system", text: model, eof: true,
  };
}

function incrementCount(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function normalizeAgySlashCommands(commands: readonly AgySlashCommand[]): SlashCommandInfo[] {
  const result: SlashCommandInfo[] = [];
  const seen = new Set<string>();
  for (const cmd of commands) {
    const rawName = cmd.name.trim();
    if (rawName.length === 0) continue;
    const name = rawName.startsWith("/") ? rawName : `/${rawName}`;
    if (seen.has(name)) continue;
    seen.add(name);
    result.push({ name, summary: cmd.description });
  }
  return result;
}
