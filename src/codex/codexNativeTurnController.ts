import type { CodexConfirmedPermissions } from "../protocol/codexConfirmedPermissions.js";
import { botDynamicToolResponse, tailiiBotDynamicTool, type TailiiBotDynamicCall } from "../tailiiBot/codexTool.js";
// Codex App Server の長寿命 thread 接続、native approval、turn/start を Tailii へ結線する。

import { randomBytes, randomUUID } from "node:crypto";
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateFileAtomic } from "../push/pushDeviceStore.js";
import type {
  CodexAppServerApprovalPolicy,
  CodexAppServerNotification,
  CodexAppServerRequest,
  CodexAppServerRequestContext,
  CodexAppServerThreadOptions,
  CodexThreadTitleGenerationResult,
  CodexThreadTitleSource,
} from "./codexAppServer.js";
import { CodexAppServerRpcRejectedError, CodexCwdChangeError, CodexTaskEffortError, codexGoalFromWire, codexItemCompletedAtMs, codexItemTurnId, isCodexLegacyHistoryItem } from "./codexAppServer.js";
import {
  acceptedCodexReasoningSummaryTurn,
  clearPendingCodexReasoningSummary,
  getCodexReasoningSummary,
  hasPendingSuppressedCodexReasoningSummary,
  isCodexReasoningSummarySuppressed,
  pendingCodexReasoningSummary,
  reconcileCodexReasoningSummaryTurn,
  recordPendingCodexReasoningSummary,
  type CodexAppliedReasoningSummary,
  type CodexReasoningSummary,
} from "./codexReasoningSummarySettings.js";
import { canonicalPath, ensureDirectory0700 } from "../shared/paths.js";
import {
  decodeControlMessage,
  encodeControlMessage,
  PROTOCOL_V1,
  PROTOCOL_V2,
  type CodexCollaborationMode,
  type CodexGoalAction,
  type CodexGoalInfo,
  type Decision,
  type QuestionAnswer,
  type QuestionPromptQuestion,
} from "../protocol.js";
import type { ControlMessage } from "../protocol.js";
import { isVisibleCodexMessagePhase } from "./codexMessagePhase.js";
import { codexPlanChatOutput } from "./codexPlanItem.js";
import { CodexLiveReasoning, codexReasoningSummaryMessage, readCodexReasoningNotification, type CodexReasoningSummaryMessage } from "./codexReasoningSummary.js";
import { resolveSocketPath } from "../shared/socketPath.js";
import { closeAfterReply, replyDecisionApplied } from "../approval/decisionResult.js";
import { PushDeviceStore } from "../push/pushDeviceStore.js";
import {
  botMayApprove,
  defaultApprovalsBase,
  isCliSession,
  removePendingApproval,
  waitForMailboxDecision,
  writePendingApproval,
} from "../approval/approvalMailbox.js";
import { abortableSleep, sleep } from "../shared/sleep.js";
import {
  codexItemToolActivities,
  codexPlanUpdateActivity,
  toolActivityContentKey,
  toolActivityMessage,
} from "./codexToolActivity.js";
import { CodexSubagentTracker } from "./codexSubagentTracker.js";
import {
  codexAppServerSystemNotice,
  codexCollaborationModeSteerNotice,
  codexDeprecationNoticeLogLine,
  codexGoalClearedNotice,
  codexGoalNotice,
  codexGoalNoticeKey,
  codexAsyncAnswerFailedNotice,
  codexSystemNoticeContentKey,
  turnErrorMessage,
} from "./codexSystemNotice.js";
import { codexTurnError, type CodexTurnError } from "./codexTurnError.js";
import {
  CODEX_ASYNC_QUESTION_ID_PREFIX,
  codexAsyncQuestionItem,
  codexAsyncQuestionReplyDisplayText,
  codexAsyncQuestionReplyTargets,
  codexAsyncQuestionReplyText,
  type CodexAsyncQuestion,
  type CodexAsyncQuestionReply,
} from "./codexAsyncQuestion.js";

const TITLE_GENERATION_MAX_ATTEMPTS = 3;
const TITLE_GENERATION_RETRY_BASE_MS = 250;
/** 記録済み deprecationNotice 文言の保持上限。 */
const DEPRECATION_NOTICE_LOG_CAP = 64;
/** 予算到達で止まった turn id の保持上限（通常は直後の turn/completed で消える）。 */
const BUDGET_LIMITED_TURN_IDS_CAP = 16;

export interface CodexNativeApproval {
  id: string;
  session: string;
  tool: string;
  summary: string;
  /** 承認カードと文面を分ける場合に、承認待ちの一覧・通知で使う要約。 */
  pendingSummary?: string;
  sandboxRetry?: true;
  reason?: string;
  cwd: string;
  /** サブエージェント（子 thread）が求めた承認なら、その thread id（= subagent_node の nodeId）。 */
  agentId?: string;
  /** 子 thread の種類（agentRole / nickname）。分からなければ省略。 */
  agentType?: string;
  /** 新しいコマンドの実行の承認なら、そのコマンドの全文（通知の上で許可できるかを hub が決めるのに使う）。 */
  command?: string;
}

/** 操作のために開いた接続が直後に閉じられたとき、開き直す上限（際限なく繰り返して turn が始まらないのを防ぐ）。 */
const MAX_OPERATE_REOPENS = 3;

/**
 * turn を始める前（App Server の接続・状態確認）で失敗した: turn/start も turn/steer も送っていないので、
 * 届いていないと確かである。hub はこれを「届いたか分からない」にせず、順番から外して失敗を返す（同じ送信 ID で
 * 打ち直せる。Fable レビュー 中3）。
 */
export class CodexTurnNotStartedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CodexTurnNotStartedError";
  }
}

export class CodexSandboxTurnActiveError extends CodexTurnNotStartedError {
  constructor() {
    super("Codex の実行中はサンドボックスの指定を適用できません。ターンの終了後に送信してください。");
  }
}

export type CodexApprovalBroker = (approval: CodexNativeApproval, context?: CodexAppServerRequestContext) => Promise<Decision | null>;

/**
 * turn の終わり方（`turn/completed` の status, push v1）。完了・失敗・中断を区別できるのは App Server の
 * turn/completed だけなので、それ以外の done（接続の切断・close・開始失敗・rollout からの補完）では渡さない。
 */
export interface CodexTurnOutcome extends CodexTurnError {
  status: "completed" | "failed" | "interrupted";
  turnId?: string;
  /** 失敗の本文（利用者向け。無ければ省略）。 */
  errorMessage?: string;
}

type CodexApprovalEvent = {
  session: string;
  id: string;
  /** `pending` はアプリの承認チャネルに届けられない（会話を開いていない・切れた）とき。1 回だけ出す。 */
  event: "request" | "pending" | "resolved";
  tool?: string;
  /** `pending` で、一覧と通知に出す要約と、コマンドの全文・実行する場所（通知の上で許可できるかの判断に使う）。 */
  summary?: string;
  command?: string;
  cwd?: string;
  sandboxRetry?: true;
  reason?: string;
  decision?: Decision;
  by?: "cli" | "app" | "timeout";
};

export interface CodexNativeTurnControllerOptions {
  appServer: CodexAppServerThreadRuntime;
  approvalBroker?: CodexApprovalBroker;
  onTailiiBotTool?: (call: TailiiBotDynamicCall) => Promise<unknown>;
  onApprovalEvent?: (event: CodexApprovalEvent) => void;
  onProcessing?: (session: string, state: "active" | "done", outcome?: CodexTurnOutcome) => void;
  onTurnStarted?: (session: string) => void;
  onModel?: (session: string, model: string) => void;
  onTokenUsage?: (
    session: string,
    totalTokens: number,
    contextWindow: number | null,
  ) => void;
  onQuestion?: (event: {
    session: string;
    id: string;
    questions: QuestionPromptQuestion[];
  }) => void;
  onQuestionDismiss?: (session: string, id: string) => void;
  /** 非同期質問の設問 id に入れる起動ごとの値（テストで固定する。既定は乱数）。 */
  asyncPromptNonce?: string;
  skippedAsyncQuestionsPath?: string | undefined;
  onChatItem?: (event: { session: string; itemId: string; payload: ControlMessage }) => void;
  readUsageLimitResetAt?: () => Promise<string | undefined>;
  /**
   * 目標の現在値（codex-goal）。`thread/goal/updated` / `cleared`、goal RPC の結果、会話オープン時の
   * 読み取りから配る。null は「目標なし」。Hub は会話 stream（codex_goal_state）へ流し、目標が
   * active な間は購読者ゼロでも thread 購読を保持する（継続 turn は server 起点のため）。
   */
  onGoal?: (session: string, goal: CodexGoalInfo | null) => void;
  /** thread の collaboration mode（`thread/settings/updated`）。Hub は `pc:collab` マーカーで iOS へ配る。 */
  onCollaborationMode?: (session: string, mode: CodexCollaborationMode) => void;
  /**
   * thread の作業フォルダが、Tailii が開いたときに渡した値（会話の記録）と違う / 変わった（session-workdir-change）。
   * resume 応答の `cwd` と、この thread の `thread/settings/updated`（ほかのクライアントでの変更を含む）から届く。
   * サブエージェント（子 thread）の設定変更は渡さない。Hub は記録を合わせて `pc:cwd` を配る。
   */
  onCwd?: (session: string, cwd: string, threadId: string) => void;
  onDisconnect?: (session: string, error: Error) => void;
  onConfirmedPermissions?: (session: string, threadId: string, snapshot: CodexConfirmedPermissions, fromBootstrap?: boolean) => void;
  onThreadTitle?: (event: {
    session: string;
    threadId: string;
    title: string | null;
    source: CodexThreadTitleSource | null;
    attempts: number;
    error: string | null;
  }) => void;
  /** 診断ログ（hub.log）。App Server の deprecationNotice など利用者へ見せない通知を記録する。 */
  log?: (message: string) => void;
}

export interface CodexTurnControllerRuntime {
  readStoredReasoningHistory?(threadId: string, deadlineMs: number): Promise<CodexReasoningHistory | null>;
  subscribeSession?(options: {
    session: string;
    threadId: string;
    cwd: string;
  }): Promise<CodexSubscriptionSnapshot>;
  startTurn(options: {
    session: string;
    threadId: string;
    cwd: string;
    expectedCwd?: string;
    text: string;
    clientUserMessageId?: string | null;
    onNewTurn?: (turnId: string) => void;
    requireNewTurn?: boolean;
    validateTaskEffort?: true;
    opsNormalTurn?: true;
    effort?: string | null;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null;
    approvalPolicy?: CodexAppServerApprovalPolicy | null;
    /** collaboration mode（プランモード, codex-plan-mode）。未指定は thread の現状のまま。 */
    collaborationMode?: CodexCollaborationMode | null;
  }): Promise<string>;
  interruptTurn?(session: string): Promise<void>;
  activeTurnId?(session: string): string | undefined;
  interruptExpectedTurn?(session: string, threadId: string, turnId: string): Promise<boolean>;
  /** 子 thread（サブエージェント）の操作（subagent-control）。 */
  interruptSubagent?(session: string, threadId: string): Promise<boolean>;
  /** この会話の thread を開いているか（子の操作は開いている接続からしか送れない）。 */
  hasOpenSession?(session: string): boolean;
  sendToSubagent?(session: string, threadId: string, text: string): Promise<void>;
  /** 目標の読み取り / 設定 / 解除（codex-goal）。thread を開いていなければ開いてから実行する。 */
  goal?(options: CodexGoalOperation): Promise<CodexGoalOperationResult>;
  /**
   * thread の作業フォルダを変える（session-workdir-change）。thread を開いていなければ開いてから実行し、App Server が
   * 適用を通知した値を返す。失敗は CodexCwdChangeError（kind = unsupported / busy / failed）か、その他のエラー。
   */
  setCwd?(options: CodexCwdOperation): Promise<string>;
  /** 目標が active な会話か（Hub が購読者ゼロでも thread 購読を保持する判定）。 */
  hasActiveGoal?(session: string): boolean;
  /**
   * rollout の terminal event（task_complete / turn_aborted）を、現在追跡中の
   * 同一 turn に限って完了へ反映する。App Server の turn/completed 通知欠落を補う副経路。
   */
  reconcileCompletedTurn?(session: string, turnId: string): boolean;
  closeSession(session: string): void;
  close(): void;
  answerQuestion?(id: string, answers: QuestionAnswer[]): boolean;
  answerQuestionWithReceipt?(id: string, answers: QuestionAnswer[]): Promise<boolean>;
}

export interface CodexThreadClient {
  readonly supportsReasoningSummary?: boolean;
  readonly confirmedPermissions?: CodexConfirmedPermissions | null;
  readonly fromBootstrap?: boolean;
  readonly initialItems?: readonly Record<string, unknown>[];
  readonly initialActiveTurnId?: string | null;
  /** 開いた直後の最新 turn 状態を確認済み。履歴を省いた制御復旧でも idle を確定できる。 */
  readonly initialTurnStateKnown?: boolean;
  /** false は turn 履歴が未生成で購読時の履歴スナップショットが読めず、live 通知を保証できない接続。 */
  readonly liveSubscriptionReady?: boolean;
  /** liveSubscriptionReady=false の理由（診断ログ用）。 */
  readonly liveSubscriptionError?: string | null;
  /** 購読時点の thread のモデル（thread/resume / thread/start 応答）。不明なら null。 */
  readonly model?: string | null;
  /** thread の今の作業フォルダ（resume 応答と thread/settings/updated で追従, session-workdir-change）。不明なら null。 */
  readonly cwd?: string | null;
  /** 作業フォルダを変え、App Server が適用を通知した値を返す（session-workdir-change）。旧 fake では未提供。 */
  setCwd?(cwd: string, timeoutMs?: number, expectedCwd?: string): Promise<string>;
  /** 待機中 thread で削除された worktree の作業フォルダを修復する。 */
  restoreMissingWorktreeCwd?(expectedCwd: string): Promise<string | null>;
  verifyTurnCwd?(expectedCwd: string): Promise<void>;
  /**
   * 保存済み thread から現在の turn ID を読み直す。
   * undefined は rollout 未生成で、App Server からまだ確認できない状態を表す。
   */
  readActiveTurnId?(onActiveWithoutId?: () => void): Promise<string | null | undefined>;
  /** 履歴復元時に、各 sub-agent thread 自身の現在状態と安定した開始時刻を確認する。 */
  readThreadStatus?(threadId: string): Promise<{
    status: unknown;
    timestampMs?: number;
    /** 子 thread の実行モデル（thread/read の Thread.model）。無ければ省略。 */
    model?: string;
  } | undefined>;
  startTurn(
    text: string,
    clientUserMessageId?: string | null,
    effort?: string | null,
    sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null,
    approvalPolicy?: CodexAppServerApprovalPolicy | null,
    collaborationMode?: CodexCollaborationMode | null,
    expectedCwd?: string,
    opsNormalTurn?: true,
    prepareSummary?: () => CodexReasoningSummary | undefined,
    beforeTaskTurn?: () => Promise<() => void>,
  ): Promise<string>;
  steerTurn(
    turnId: string,
    text: string,
    clientUserMessageId?: string | null,
  ): Promise<void>;
  interruptTurn(turnId: string): Promise<void>;
  /** 子 thread（サブエージェント）の実行中 turn を止める。止めたら true、実行中でなければ false（subagent-control）。 */
  interruptOtherThread?(threadId: string): Promise<boolean>;
  /** 子 thread へ追加の指示を送る（実行中なら steer、待機中なら新しい turn, subagent-control）。 */
  sendToOtherThread?(threadId: string, text: string): Promise<void>;
  /** `thread/settings/updated` の取り込み（モデル / effort / collaboration mode の追従, codex-plan-mode）。 */
  noteThreadSettings?(settings: Record<string, unknown>): void;
  /** この接続で最後に観測 / 送信した collaboration mode（server の thread 設定に残る値）。不明は null。 */
  readonly collaborationMode?: CodexCollaborationMode | null;
  /** plan 直前の model / effort（default 復帰で戻す値）。plan 中でなければ null。未対応は undefined。 */
  readonly planRestoreSnapshot?: CodexPlanRestoreSnapshot | null;
  /** 接続を作り直したときに controller が預かっていた plan 直前の値を引き継ぐ（既にあれば上書きしない）。 */
  seedPlanRestoreSnapshot?(snapshot: CodexPlanRestoreSnapshot): void;
  /** `model/rerouted` 等のモデルだけの変更の取り込み。 */
  noteModel?(model: string): void;
  /** 目標 API（codex-goal）。旧 App Server / テスト fake では未提供。 */
  goalGet?(): Promise<CodexGoalInfo | null>;
  goalSet?(params: { objective?: string; status?: string; tokenBudget?: number }): Promise<CodexGoalInfo>;
  goalClear?(): Promise<boolean>;
  close(): void;
}

/** plan に入る直前の thread 設定（default 復帰で戻す, codex-plan-mode）。 */
export interface CodexPlanRestoreSnapshot {
  model: string | null;
  effort: string | null;
}

/** 目標操作の入力（Hub の `codex_goal_submit` と同形）。 */
export interface CodexGoalOperation {
  session: string;
  threadId: string;
  cwd: string;
  action: CodexGoalAction;
  objective?: string;
  status?: string;
  tokenBudget?: number;
}

/** 作業フォルダの変更（session-workdir-change）の入力。 */
export interface CodexCwdOperation {
  session: string;
  threadId: string;
  /** 会話の記録の作業フォルダ（thread を開くときだけ使う）。 */
  cwd: string;
  /** 移す先（呼び出し側が実在するフォルダの実体パスか確かめ済み）。 */
  targetCwd: string;
  expectedCwd?: string;
}

export interface CodexGoalOperationResult {
  /** 操作後の現在値（clear 後や未設定は null）。 */
  goal: CodexGoalInfo | null;
  /** clear の結果（server が何かを消したか）。 */
  cleared?: boolean;
}

export interface CodexSubscriptionSnapshot {
  itemIds: ReadonlySet<string>;
  contentCounts: ReadonlyMap<string, number>;
  reasoningHistory?: readonly CodexReasoningSummaryMessage[];
  legacyReasoningTurnIds?: ReadonlySet<string>;
  reasoningCompletedAt?: ReadonlyMap<string, number>;
  activeTurnId?: string | null;
  /** false の場合、Hub は初回 turn を rollout の継続 tail で表示する。 */
  liveSubscribed: boolean;
  /** liveSubscribed=false の理由（履歴読み取りの失敗文言）。 */
  liveSubscriptionError?: string | null;
  /**
   * 購読時点で thread に設定されているモデル。Hub は履歴 backfill の後に `pc:model` として
   * 配信し、会話を開いていない間の変更（thread/settings/updated が届かない）を開き直しで
   * 反映する。null は不明（未materialize で resume が成立しない・旧 App Server）。
   */
  model?: string | null;
  /**
   * 購読時点で thread に残っている collaboration mode（controller が観測 / 送信した値。codex-plan-mode）。
   * Hub は backfill 完了後に `pc:collab` として配り、iOS のトグルを実体へ揃える。null は不明。
   */
  collaborationMode?: CodexCollaborationMode | null;
}

export interface CodexAppServerThreadRuntime {
  openThread(options: CodexAppServerThreadOptions): Promise<CodexThreadClient>;
  readStoredThreadItems?(threadId: string, deadlineMs: number): Promise<readonly Record<string, unknown>[] | null>;
  generateThreadTitle?(options: {
    threadId: string;
    cwd: string;
    prompt: string;
  }): Promise<CodexThreadTitleGenerationResult>;
}

function isAppServerRequestTimeout(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("Codex App Server request timed out:");
}

function isDefinitiveSteerRejection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return [
    "no active turn to steer",
    "expected active turn id",
    "cannot steer a review turn",
    "cannot steer a compact turn",
    "active turn not steerable",
    "turn already completed",
    "turn has already completed",
  ].some((marker) => message.includes(marker));
}

/** App Server の競合エラーから、その時点で実際に active だった turn ID を取り出す。 */
function activeTurnIdFromMismatch(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const match = error.message.match(
    /expected active turn id [A-Za-z0-9_-]+ but found ([A-Za-z0-9_-]+)/i,
  );
  return match?.[1] ?? null;
}

/** 同じフォルダか（実体パスで比べる。消えたフォルダは字句で, session-workdir-change）。 */
function sameDirectory(lhs: string, rhs: string): boolean {
  return lhs === rhs || canonicalPath(lhs) === canonicalPath(rhs);
}

/** Codex thread ID はUUIDv7。先頭48bitのUnixミリ秒を履歴snapshotの安定時刻に使う。 */
function codexThreadIdTimestampMs(threadId: string): number | null {
  const compact = threadId.replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(compact) || compact[12]?.toLowerCase() !== "7") return null;
  const value = Number.parseInt(compact.slice(0, 12), 16);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

interface OpenThread {
  threadId: string;
  cwd: string;
  thread: CodexThreadClient;
  /** 進行中の fileChange item（承認要求の要約に使う。完了・所属 thread の turn 終了で破棄する）。 */
  items: Map<string, Record<string, unknown>>;
  /** 各 `items` エントリの所属 threadId（root の turn 完了で子 thread の進行中 item を消さない）。 */
  itemThreadIds: Map<string, string>;
  reasoning: CodexLiveReasoning;
  reasoningUserTurns: Map<string, { itemId: string; verified: boolean }>;
  unverifiedReasoning: Map<string, Array<() => void>> | null;
  activeTurnId: string | null;
  retiredTurnIds: Set<string>;
  closedQuestionThreads: Set<string>;
  lastTurnStartedNotification: string | null;
  submittedSandbox?: { turnId: string; sandbox: NonNullable<Parameters<CodexThreadClient["startTurn"]>[3]> };
  /** この controller の最初のユーザー入力成功後に一度だけ命名を試す。既存名はApp Server側で保護する。 */
  titleGenerationPending: boolean;
  /** turn/plan/updated へ振る連番（通知に item id が無いため dedup 用 id を合成する）。 */
  planSeq: number;
  /** App Server の collab/thread lifecycle を Tailii 共通の workflow node へ合流する。 */
  subagents: CodexSubagentTracker;
  /** subagent_node は同じ collab item から状態更新を複数回流すため専用連番で dedup する。 */
  subagentSeq: number;
  /** 目標の現在値（codex-goal）。open 時に `thread/goal/get` で読み、通知と RPC 結果で追従する。 */
  goal: CodexGoalInfo | null;
  /** 直近に注記した目標の照合キー（状態 / 内容が変わったときだけ 🎯 注記を出す）。null は未確定。 */
  goalNoticeKey: string | null;
  /**
   * 目標のトークン予算で止まった turn（`thread/goal/updated` の budgetLimited に付く turnId）。
   * その turn の `turn/completed`（interrupted）では中断の注記を出さない（理由は 🎯 注記が示す。TUI と同じ）。
   */
  budgetLimitedTurnIds: Set<string>;
}

interface PendingUserInput {
  session: string;
  threadId: string;
  turnId: string | null;
  prompt: { session: string; id: string; questions: QuestionPromptQuestion[] };
  questions: Record<string, unknown>[];
  presented: boolean;
  resolve: (response: unknown) => void;
  receipt?: Promise<boolean>;
  submitting?: boolean;
}

/**
 * 未回答の非同期質問（codex-async-question）。turn は止まらないので App Server の request ではなく、
 * 回答は通常のユーザー入力（封筒）として steer で送る。会話ごとに未回答分をまとめて 1 枚の設問として
 * iOS へ出す（hub の未回答の設問は会話に 1 つなので、後から来た質問は前の分と束ねて出し直す）。
 */
interface PendingAsyncQuestions {
  threadId: string;
  turnId: string;
  entries: { itemId: string; question: CodexAsyncQuestion }[];
  /** いま iOS へ出している設問 id。null は未提示（止まる設問の表示中など）。 */
  promptId: string | null;
  /**
   * 提示中の設問に載せた質問（提示した時点の写し）。回答の questionIndex はこの並びを指す。質問の並びが
   * 1 件でも変われば設問 id を変えるので、hub が受理する回答は必ずこの写しと同じ並びに対するもの。
   */
  presentedEntries: { itemId: string; question: CodexAsyncQuestion }[];
  /** 提示中の内容の照合キー（同じ内容の出し直しを省く）。 */
  presentedKey: string | null;
  /** 一度受け取った item（同じ item/completed の再送や、回答済みの質問を出し直さない）。 */
  seenItemIds: Set<string>;
  /** 回答の封筒で回答済みと分かった質問（`itemId#index`、旧形式は item id だけ）。 */
  answeredKeys: Set<string>;
  /** 処理済みの入力。snapshot と live の重複で、入力より後に届いた質問を消さない。 */
  seenUserMessageIds: Set<string>;
}

/** 非同期質問 1 件の照合キー（`itemId#index`）。 */
function asyncEntryKey(entry: { itemId: string; question: CodexAsyncQuestion }): string {
  return `${entry.itemId}#${entry.question.index}`;
}

function skippedAsyncQuestionKey(
  session: string,
  threadId: string,
  turnId: string,
  entry: { itemId: string; question: CodexAsyncQuestion },
): string {
  return JSON.stringify([session, threadId, turnId, entry.itemId, entry.question.index]);
}

function isAnsweredAsyncEntry(
  pending: PendingAsyncQuestions,
  entry: { itemId: string; question: CodexAsyncQuestion },
): boolean {
  return pending.answeredKeys.has(entry.itemId) || pending.answeredKeys.has(asyncEntryKey(entry));
}

/**
 * Tailii から開始した Codex turn を同じ App Server 接続で保持する。
 * server-initiated approval は既存 per-session serve socket へ渡すため、Codex hook は不要。
 */
export class CodexNativeTurnController implements CodexTurnControllerRuntime {
  private readonly appServer: CodexAppServerThreadRuntime;
  private readonly approvalBroker: CodexApprovalBroker;
  private readonly onProcessing: (session: string, state: "active" | "done", outcome?: CodexTurnOutcome) => void;
  private readonly onTurnStarted: NonNullable<CodexNativeTurnControllerOptions["onTurnStarted"]>;
  private readonly onModel: NonNullable<CodexNativeTurnControllerOptions["onModel"]>;
  private readonly onTokenUsage: NonNullable<
    CodexNativeTurnControllerOptions["onTokenUsage"]
  >;
  private readonly onQuestion: NonNullable<CodexNativeTurnControllerOptions["onQuestion"]>;
  private readonly onQuestionDismiss: NonNullable<
    CodexNativeTurnControllerOptions["onQuestionDismiss"]
  >;
  private readonly onChatItem: NonNullable<CodexNativeTurnControllerOptions["onChatItem"]>;
  private readonly readUsageLimitResetAt: CodexNativeTurnControllerOptions["readUsageLimitResetAt"];
  private readonly onGoal: NonNullable<CodexNativeTurnControllerOptions["onGoal"]>;
  private readonly onCollaborationMode: NonNullable<
    CodexNativeTurnControllerOptions["onCollaborationMode"]
  >;
  private readonly onCwd: NonNullable<CodexNativeTurnControllerOptions["onCwd"]>;
  private readonly onConfirmedPermissions: NonNullable<CodexNativeTurnControllerOptions["onConfirmedPermissions"]>;
  private readonly onDisconnect: NonNullable<CodexNativeTurnControllerOptions["onDisconnect"]>;
  private readonly onThreadTitle: NonNullable<CodexNativeTurnControllerOptions["onThreadTitle"]>;
  private readonly log: (message: string) => void;
  /** 同文の deprecationNotice は process 内で 1 回だけ記録する（thread を開くたびに届く）。 */
  private readonly loggedDeprecationNotices = new Set<string>();
  private readonly open = new Map<string, OpenThread>();
  /** session ごとの開始中 Promise（threadFor の同時呼び出しを 1 回の open に畳む）。 */
  private readonly opening = new Map<string, { threadId: string; task: Promise<OpenThread> }>();
  /**
   * plan に入る直前の model / effort（codex-plan-mode）。thread 接続は購読者ゼロで畳まれるため、接続を
   * 作り直しても default 復帰で元の値へ戻せるよう controller が session 単位で預かる（hub 再起動では失う）。
   */
  private readonly planRestoreBySession = new Map<string, { threadId: string; snapshot: CodexPlanRestoreSnapshot }>();
  /** 開始中（opening）に close を要求された session。開き終わった時点で畳む。 */
  private readonly onTailiiBotTool: CodexNativeTurnControllerOptions["onTailiiBotTool"];
  private readonly closeRequestedWhileOpening = new Set<string>();
  private readonly pendingUserInput = new Map<string, PendingUserInput>();
  /** session → 未回答の非同期質問（codex-async-question）。 */
  private readonly pendingAsyncQuestions = new Map<string, PendingAsyncQuestions>();
  /** 非同期質問の設問 id の通し番号（質問の並びが変わるたびに新しい id にする）。 */
  private asyncPromptSeq = 0;
  // Recent skips survive controller recreation and are scoped to the originating session and thread.
  private readonly skippedAsyncQuestionsPath: string | undefined;
  private skippedAsyncQuestions = new Set<string>();
  private static readonly skippedAsyncQuestionsLimit = 4096;
  /**
   * 設問 id に入れる起動ごとの値。通し番号は hub の再起動で 1 に戻るので、これが無いと再起動前に iOS が
   * 出した回答の自動再送が、復元後の別の並びの設問 id と一致して受理されてしまう。
   */
  private readonly asyncPromptNonce: string;

  private rememberPlanRestoreSnapshot(session: string, threadId: string, thread: CodexThreadClient): void {
    const snapshot = thread.planRestoreSnapshot;
    if (snapshot === undefined) return;
    if (snapshot === null) this.planRestoreBySession.delete(session);
    else this.planRestoreBySession.set(session, { threadId, snapshot });
  }

  constructor(options: CodexNativeTurnControllerOptions) {
    this.appServer = options.appServer;
    this.readUsageLimitResetAt = options.readUsageLimitResetAt;
    this.onTailiiBotTool = options.onTailiiBotTool;
    this.approvalBroker = options.approvalBroker ??
      ((approval, context) => requestCodexApprovalViaBroker(approval, {
        signal: context?.signal,
        onResponse: context?.onResponse,
        onApprovalEvent: options.onApprovalEvent,
      }));
    this.onProcessing = options.onProcessing ?? (() => {});
    this.onTurnStarted = options.onTurnStarted ?? (() => {});
    this.onModel = options.onModel ?? (() => {});
    this.onTokenUsage = options.onTokenUsage ?? (() => {});
    this.onQuestion = options.onQuestion ?? (() => {});
    this.onQuestionDismiss = options.onQuestionDismiss ?? (() => {});
    this.asyncPromptNonce = options.asyncPromptNonce ?? randomBytes(3).toString("hex");
    this.onChatItem = options.onChatItem ?? (() => {});
    this.onGoal = options.onGoal ?? (() => {});
    this.onCollaborationMode = options.onCollaborationMode ?? (() => {});
    this.onCwd = options.onCwd ?? (() => {});
    this.onConfirmedPermissions = options.onConfirmedPermissions ?? (() => {});
    this.onDisconnect = options.onDisconnect ?? (() => {});
    this.onThreadTitle = options.onThreadTitle ?? (() => {});
    this.log = options.log ?? (() => {});
    this.skippedAsyncQuestionsPath = options.skippedAsyncQuestionsPath;
    if (this.skippedAsyncQuestionsPath !== undefined) {
      try {
        const stored: unknown = JSON.parse(fs.readFileSync(this.skippedAsyncQuestionsPath, "utf8"));
        if (Array.isArray(stored)) {
          this.skippedAsyncQuestions = new Set(stored
            .filter((key): key is string => typeof key === "string")
            .slice(-CodexNativeTurnController.skippedAsyncQuestionsLimit));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.log(`Codex 非同期質問のスキップ読込失敗: ${String(error)}`);
        }
      }
    }
  }

  async subscribeSession(options: {
    session: string;
    threadId: string;
    cwd: string;
  }): Promise<CodexSubscriptionSnapshot> {
    const opened = await this.threadFor(options.session, options.threadId, options.cwd, "subscribe");
    if (this.open.get(options.session) === opened && opened.thread.confirmedPermissions != null) {
      this.onConfirmedPermissions(options.session, opened.threadId, opened.thread.confirmedPermissions, opened.thread.fromBootstrap);
    }
    const itemIds = new Set<string>();
    const contentCounts = new Map<string, number>();
    for (const item of opened.thread.initialItems ?? []) {
      const id = item["id"];
      if (typeof id === "string" && id.length > 0) itemIds.add(id);
      const payloads = [codexItemToChatOutput(item)];
      codexItemToolActivities(item).forEach((activity, index) => {
        if (activity.name !== "MCP" && activity.name !== "Read") return;
        payloads.push(toolActivityMessage(activity));
        // 画像は backfill 中にも buffer し、rollout へまだ書かれていない完了を補完する。
        if (activity.name === "Read" && typeof id === "string") itemIds.add(`${id}#tool-${index}`);
      });
      for (const payload of payloads) {
        const key = payload === null || payload === undefined ? null : chatContentKey(payload);
        if (key !== null) contentCounts.set(key, (contentCounts.get(key) ?? 0) + 1);
      }
    }
    // 目標の現在値は購読のたびに配る（既存 thread の再利用 = 開き直し / 再接続 / 別端末でも届く。
    // null も配って、開いていない間に解除された目標の古い表示を消す）。
    this.onGoal(options.session, opened.goal);
    return {
      itemIds,
      contentCounts,
      ...codexReasoningHistory(options.threadId, opened.thread.initialItems ?? []),
      activeTurnId: opened.thread.initialActiveTurnId ?? null,
      liveSubscribed: opened.thread.liveSubscriptionReady !== false,
      liveSubscriptionError: opened.thread.liveSubscriptionError ?? null,
      model: opened.thread.model ?? null,
      collaborationMode: opened.thread.collaborationMode ?? null,
    };
  }

  async readStoredReasoningHistory(threadId: string, deadlineMs: number): Promise<CodexReasoningHistory | null> {
    const items = await this.appServer.readStoredThreadItems?.(threadId, deadlineMs);
    return items == null ? null : codexReasoningHistory(threadId, items);
  }

  async startTurn(options: {
    session: string;
    threadId: string;
    cwd: string;
    expectedCwd?: string;
    text: string;
    clientUserMessageId?: string | null;
    onNewTurn?: (turnId: string) => void;
    requireNewTurn?: boolean;
    validateTaskEffort?: true;
    opsNormalTurn?: true;
    effort?: string | null;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null;
    approvalPolicy?: CodexAppServerApprovalPolicy | null;
    collaborationMode?: CodexCollaborationMode | null;
  }): Promise<string> {
    let opened: OpenThread;
    let recovery: Pick<OpenThread, "goal" | "goalNoticeKey"> | undefined;
    try {
      opened = await this.threadFor(options.session, options.threadId, options.cwd);
      if (opened.thread.supportsReasoningSummary === true && options.clientUserMessageId) {
        const accepted = acceptedCodexReasoningSummaryTurn(options.threadId, options.clientUserMessageId);
        if (accepted !== undefined) return accepted;
      }
      // fallback 接続は初回 turn の後も通知を保証できず、送信前に最新 turn を確かめる。
      // 同じ socket での有界リトライでも timeout するなら、本文を送る前に限って接続を一度交換する。
      // 履歴表示は Hub の rollout fallback を継続し、ここでは制御に必要な状態だけを読む。
      try {
        await this.refreshActiveTurnBeforeSend(options.session, opened);
      } catch (error) {
        if (!isAppServerRequestTimeout(error)) throw error;
        recovery = { goal: opened.goal, goalNoticeKey: opened.goalNoticeKey };
        this.discardUnresponsiveThread(options.session, opened, error);
        opened = await this.threadFor(options.session, options.threadId, options.cwd, "operate", 0, recovery);
        try {
          if (opened.thread.initialTurnStateKnown !== true) await this.refreshActiveTurnBeforeSend(options.session, opened);
        } catch (retryError) {
          if (isAppServerRequestTimeout(retryError)) {
            this.discardUnresponsiveThread(options.session, opened, retryError);
          }
          throw retryError;
        }
      }
    } catch (error) {
      throw new CodexTurnNotStartedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    const canSteer = (turnId: string) => options.opsNormalTurn !== true && (options.requireNewTurn !== true ||
      (opened.submittedSandbox?.turnId === turnId && opened.submittedSandbox.sandbox === options.sandbox));
    let processing = false;
    const beforeTaskTurn = options.validateTaskEffort !== true ? undefined : async () => {
      let activeWithoutId = false;
      try { await this.refreshActiveTurnBeforeSend(options.session, opened, () => { activeWithoutId = true; }); }
      catch (error) { throw new CodexTurnNotStartedError("ターンの待機を確認できません", { cause: error }); }
      if (activeWithoutId || opened.activeTurnId !== null) throw new CodexTurnNotStartedError("held_externally");
      return () => {
        if (opened.activeTurnId !== null) throw new CodexTurnNotStartedError("held_externally");
        this.onProcessing(options.session, "active");
        processing = true;
      };
    };
    if (beforeTaskTurn !== undefined && opened.activeTurnId !== null) throw new CodexTurnNotStartedError("held_externally");
    if (options.expectedCwd !== undefined && opened.activeTurnId !== null) {
      throw new CodexTurnNotStartedError("ターンの待機を確認できません");
    }
    if (opened.activeTurnId !== null && !canSteer(opened.activeTurnId)) {
      throw new CodexSandboxTurnActiveError();
    }
    let submitted = false;
    try {
      const activeTurnId = opened.activeTurnId;
      if (activeTurnId !== null) {
        this.onProcessing(options.session, "active");
        processing = true;
        try {
          await opened.thread.steerTurn(
            activeTurnId,
            options.text,
            options.clientUserMessageId,
          );
          submitted = true;
          this.noteCollaborationModeNotAppliedBySteer(options.session, opened, activeTurnId, options.collaborationMode);
          this.generateThreadTitle(opened, options.session, options.text);
          return activeTurnId;
        } catch (error) {
          // 接続切替などでローカル ID だけが古い場合、App Server は未受理を明示しつつ
          // 実際の active ID を返す。同じ入力をその turn へ一度だけ steer し直せる。
          const currentTurnId = activeTurnIdFromMismatch(error);
          if (currentTurnId !== null && currentTurnId !== activeTurnId) {
            if (opened.activeTurnId === activeTurnId) this.setActiveTurn(options.session, opened, currentTurnId);
            if (!canSteer(currentTurnId)) throw new CodexSandboxTurnActiveError();
            await opened.thread.steerTurn(
              currentTurnId,
              options.text,
              options.clientUserMessageId,
            );
            submitted = true;
            this.noteCollaborationModeNotAppliedBySteer(options.session, opened, currentTurnId, options.collaborationMode);
            this.generateThreadTitle(opened, options.session, options.text);
            return currentTurnId;
          }
          // App Serverが明示的に「このturnへはsteerできない」と拒否した場合だけ、新規turnへ
          // 切り替える。timeout/切断はsteer受理済みか不明なので、turn/startすると二重実行に
          // なり得る。到達不明は上位へ返し、clientUserMessageId receiptで後から確定させる。
          if (!isDefinitiveSteerRejection(error)) throw error;
        }
      }
      // 実行中 turn への steer は入力を足すだけで collaboration mode は変えられない（上の steer 経路）。
      // 新規 turn だけが iOS のトグルどおりの mode で始まる。
      try {
        if (options.expectedCwd !== undefined) {
          if (opened.thread.verifyTurnCwd === undefined) throw new Error("Codex の作業フォルダを確認できません");
          await opened.thread.verifyTurnCwd(options.expectedCwd);
        } else {
          const restored = await opened.thread.restoreMissingWorktreeCwd?.(options.cwd);
          if (restored != null) this.noteThreadCwd(options.session, opened, restored);
        }
      } catch (error) {
        if (isAppServerRequestTimeout(error)) this.discardUnresponsiveThread(options.session, opened, error);
        throw new CodexTurnNotStartedError(error instanceof Error ? error.message : String(error), { cause: error });
      }
      if (!processing && beforeTaskTurn === undefined) {
        this.onProcessing(options.session, "active");
        processing = true;
      }
      const args = [options.text, options.clientUserMessageId, options.effort, options.sandbox,
        options.approvalPolicy, options.collaborationMode ?? null] as const;
      const turnId = opened.thread.supportsReasoningSummary === true
        ? await this.startTurnWithReasoningSummary(options.session, opened, options.clientUserMessageId, (clientId, prepare) =>
          opened.thread.startTurn(options.text, clientId, options.effort, options.sandbox, options.approvalPolicy,
            options.collaborationMode ?? null, options.expectedCwd, options.opsNormalTurn, prepare,
            ...(beforeTaskTurn === undefined ? [] : [beforeTaskTurn] as const)))
        : beforeTaskTurn !== undefined ? await opened.thread.startTurn(...args, options.expectedCwd, options.opsNormalTurn, undefined, beforeTaskTurn)
          : options.opsNormalTurn === true ? await opened.thread.startTurn(...args, options.expectedCwd, true)
          : options.expectedCwd === undefined ? await opened.thread.startTurn(...args)
            : await opened.thread.startTurn(...args, options.expectedCwd);
      submitted = true;
      this.setActiveTurn(options.session, opened, turnId);
      opened.submittedSandbox = options.sandbox == null ? undefined : { turnId, sandbox: options.sandbox };
      options.onNewTurn?.(turnId);
      this.generateThreadTitle(opened, options.session, options.text);
      return turnId;
    } catch (error) {
      // 書き込みは受理済みかもしれないため再送しない。応答しなかった接続だけを捨て、
      // 明示の再送は新しい接続で現在の turn を確かめてから行う。
      if (isAppServerRequestTimeout(error)) this.discardUnresponsiveThread(options.session, opened, error);
      if (processing && !(error instanceof CodexSandboxTurnActiveError) &&
        !(error instanceof CodexTurnNotStartedError && error.cause instanceof CodexCwdChangeError && error.cause.kind === "busy")) {
        this.onProcessing(options.session, "done");
      }
      if (error instanceof CodexTaskEffortError) throw new CodexTurnNotStartedError(error.code, { cause: error });
      if (error instanceof CodexCwdChangeError) {
        throw new CodexTurnNotStartedError(error.message, { cause: error });
      }
      throw error;
    } finally {
      // 補助的な目標取得で送信 ACK を遅らせない。先に前の目標を保持して送信を完了し、後から更新する。
      if (submitted && recovery !== undefined && this.open.get(options.session) === opened) {
        void this.loadGoal(options.session, opened, true);
      }
    }
  }

  private readonly pendingReasoningSummary = new Map<string, Array<{ turnId: string; deliver: () => void }>>();

  private reasoningSummaryDelivery(opened: OpenThread, turnId: string, deliver: () => void): void {
    const { threadId, unverifiedReasoning, reasoningUserTurns } = opened;
    if (isCodexReasoningSummarySuppressed(threadId, turnId)) return;
    const staged = this.pendingReasoningSummary.get(threadId);
    if (staged !== undefined) {
      if (staged.length < 4096) staged.push({ turnId, deliver });
      return;
    }
    if (unverifiedReasoning !== null && reasoningUserTurns.get(turnId)?.verified !== true) {
      const turn = unverifiedReasoning.get(turnId) ?? [];
      if (turn.length < 4096) turn.push(deliver);
      unverifiedReasoning.set(turnId, turn);
      return;
    }
    deliver();
  }

  private async startTurnWithReasoningSummary(
    session: string,
    opened: OpenThread,
    existingClientId: string | null | undefined,
    start: (clientId: string, prepare: () => CodexReasoningSummary | undefined) => Promise<string>,
  ): Promise<string> {
    const { threadId } = opened;
    const clientId = existingClientId || randomUUID();
    const staged: Array<{ turnId: string; deliver: () => void }> = [];
    let summary: CodexAppliedReasoningSummary | undefined;
    let acceptedTurnId: string | undefined;
    let rejected = false;
    let alreadyPending = false;
    try {
      acceptedTurnId = await start(clientId, () => {
        // 実際の RPC の直前に保存値を読む。設定の atomic rename とこの読み取りで順序が決まる。
        if (this.pendingReasoningSummary.has(threadId)) {
          throw new CodexTurnNotStartedError("Codex のターンを開始しています");
        }
        try {
          // 応答を失った送信の再試行は同じ発話 ID を使う。照合前に元の選択を上書きしない。
          const pending = pendingCodexReasoningSummary(threadId, clientId);
          alreadyPending = pending !== undefined;
          const selected = pending ?? getCodexReasoningSummary(threadId) ?? "inherit";
          if (!alreadyPending) recordPendingCodexReasoningSummary(threadId, clientId, selected);
          if (selected === "none") this.pendingReasoningSummary.set(threadId, staged);
          summary = selected;
          return selected === "inherit" ? undefined : selected;
        } catch (error) {
          throw new CodexTurnNotStartedError("思考の要約の設定を読み取れませんでした", { cause: error });
        }
      });
      if (summary !== undefined) {
        this.reconcileReasoningSummaryTurn(threadId, acceptedTurnId, clientId);
        this.flushVerifiedReasoning(opened);
      }
      return acceptedTurnId;
    } catch (error) {
      // 作業フォルダの検証も、本文の受付前に中止したと分かる。
      if (summary !== undefined && (error instanceof CodexAppServerRpcRejectedError || error instanceof CodexCwdChangeError)) {
        rejected = true;
        try {
          if (!alreadyPending) clearPendingCodexReasoningSummary(threadId, clientId);
        } catch (cleanupError) {
          this.log(`Codex reasoning summary receipt cleanup failed: ${String(cleanupError)}`);
        }
      } else if (summary === "none" && error instanceof Error) {
        // 応答欠落でも受理済みかもしれない。配信の保留を外す前に接続を閉じ、履歴から復旧する。
        this.discardUnresponsiveThread(session, opened, error);
      }
      throw error;
    } finally {
      if (this.pendingReasoningSummary.get(threadId) === staged) this.pendingReasoningSummary.delete(threadId);
      for (const { turnId, deliver } of staged) {
        // 応答を失った時は発話 ID の照合を待つ。確定した要約は履歴から復元できる。
        if (rejected || (acceptedTurnId !== undefined && acceptedTurnId !== turnId) ||
          (acceptedTurnId === undefined && opened.reasoningUserTurns.get(turnId)?.verified === true)) {
          this.reasoningSummaryDelivery(opened, turnId, deliver);
        }
      }
    }
  }

  private reconcileReasoningSummaryTurn(threadId: string, turnId: string, clientId: string): void {
    try {
      reconcileCodexReasoningSummaryTurn(threadId, turnId, clientId);
    } catch (error) {
      this.log(`Codex reasoning summary receipt reconciliation failed: ${String(error)}`);
    }
  }

  private observeReasoningSummaryUserItem(
    opened: OpenThread,
    turnId: string,
    item: Record<string, unknown>,
    fromHistory = false,
  ): void {
    const itemId = item["id"];
    if (item["type"] !== "userMessage" || typeof itemId !== "string") return;
    const first = opened.reasoningUserTurns.get(turnId);
    if (first !== undefined && (first.verified || first.itemId !== itemId)) return;
    const clientId = item["clientId"];
    const hasClientId = typeof clientId === "string" && clientId.length > 0;
    const verified = hasClientId || !fromHistory;
    opened.reasoningUserTurns.set(turnId, { itemId, verified });
    // 古い履歴の項目に ID が無ければ、同じ項目の live 完了通知や rollout での補完を待つ。
    if (!verified) return;
    if (hasClientId) this.reconcileReasoningSummaryTurn(opened.threadId, turnId, clientId);
    const staged = opened.unverifiedReasoning?.get(turnId);
    opened.unverifiedReasoning?.delete(turnId);
    for (const deliver of staged ?? []) this.reasoningSummaryDelivery(opened, turnId, deliver);
    this.flushVerifiedReasoning(opened);
  }

  private flushVerifiedReasoning(opened: OpenThread): void {
    const { unverifiedReasoning, threadId } = opened;
    if (unverifiedReasoning === null || unverifiedReasoning.size > 0) return;
    try {
      if (hasPendingSuppressedCodexReasoningSummary(threadId)) return;
    } catch (error) {
      this.log(`Codex reasoning summary pending receipt read failed: ${String(error)}`);
      return;
    }
    opened.unverifiedReasoning = null;
  }

  private rememberRetiredTurn(opened: OpenThread, turnId: string): void {
    const retired = opened.retiredTurnIds;
    retired.add(turnId);
    if (retired.size > 256) retired.delete(retired.values().next().value!);
  }

  private setActiveTurn(session: string, opened: OpenThread, turnId: string | null): boolean {
    if (this.open.get(session) !== opened) return false;
    if (turnId === opened.activeTurnId) return false;
    if (turnId !== null && opened.retiredTurnIds.has(turnId)) return false;
    if (opened.activeTurnId !== null) this.rememberRetiredTurn(opened, opened.activeTurnId);
    opened.activeTurnId = turnId;
    this.resolvePendingQuestionsForSession(session);
    return true;
  }

  private async refreshActiveTurnBeforeSend(session: string, opened: OpenThread, onActiveWithoutId?: () => void): Promise<void> {
    if (opened.activeTurnId !== null || opened.thread.liveSubscriptionReady !== false) return;
    const refreshedTurnId = await opened.thread.readActiveTurnId?.(onActiveWithoutId);
    if (refreshedTurnId !== undefined && opened.activeTurnId === null) this.setActiveTurn(session, opened, refreshedTurnId);
  }

  private discardUnresponsiveThread(session: string, opened: OpenThread, error: Error): void {
    if (this.open.get(session) !== opened) return;
    this.closeSession(session);
    // closeSession は意図した close の切断 callback を抑制する。表示側には別途知らせ、
    // live だった会話も rollout から読み続けられるようにする。
    this.onDisconnect(session, error);
  }

  /**
   * 実行中 turn への steer は collaboration mode を変えられない（turn/steer に mode 引数が無い）。iOS の
   * トグルと違う mode の turn が走っている間の送信は、そのまま steer しつつ注記で知らせる（次の新規 turn
   * から反映される）。thread の現 mode が不明な接続（テスト fake / 旧 server）では判定できないので黙る。
   */
  private noteCollaborationModeNotAppliedBySteer(
    session: string,
    opened: OpenThread,
    turnId: string,
    requested: CodexCollaborationMode | null | undefined,
  ): void {
    if (!requested) return;
    const current = opened.thread.collaborationMode;
    if (current === undefined || current === null || current === requested) return;
    const notice = codexCollaborationModeSteerNotice(requested, turnId);
    this.onChatItem({ session, itemId: notice.itemId, payload: notice.payload });
  }

  /** 目標の読み取り / 設定 / 解除（codex-goal）。結果は通知と同じ経路（onGoal / 注記）にも反映する。 */
  async goal(options: CodexGoalOperation): Promise<CodexGoalOperationResult> {
    const opened = await this.threadFor(options.session, options.threadId, options.cwd);
    const thread = opened.thread;
    if (options.action === "get") {
      if (thread.goalGet === undefined) throw new Error("この Codex App Server は目標（goal）に対応していません");
      const goal = await thread.goalGet();
      this.applyGoal(options.session, opened, goal, { publishState: true });
      return { goal };
    }
    if (options.action === "clear") {
      if (thread.goalClear === undefined) throw new Error("この Codex App Server は目標（goal）に対応していません");
      const cleared = await thread.goalClear();
      this.applyGoal(options.session, opened, null, { publishState: true });
      return { goal: null, cleared };
    }
    if (thread.goalSet === undefined) throw new Error("この Codex App Server は目標（goal）に対応していません");
    const goal = await thread.goalSet({
      ...(options.objective !== undefined ? { objective: options.objective } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
    });
    this.applyGoal(options.session, opened, goal, { publishState: true });
    return { goal };
  }

  /**
   * thread の作業フォルダを変える（session-workdir-change）。turn と同じ hub 所有の接続で `thread/settings/update` を
   * 送る（開いていなければ resume で開く。読み込まれていない thread もこれで読み込まれる）。ターンの実行中は断る
   * （受け付けはされるが、効くのは次のターンからで、実行中のターンは前のフォルダのまま動く）。
   */
  async setCwd(options: CodexCwdOperation): Promise<string> {
    const opened = await this.threadFor(options.session, options.threadId, options.cwd);
    if (opened.thread.liveSubscriptionReady === false && !opened.thread.initialTurnStateKnown) {
      await this.refreshActiveTurnBeforeSend(options.session, opened);
    }
    if (opened.activeTurnId !== null) {
      throw new CodexCwdChangeError("busy", "ターンの実行中は作業フォルダを変更できません");
    }
    if (opened.thread.setCwd === undefined) {
      throw new CodexCwdChangeError("unsupported", "この Codex 連携は作業フォルダの変更に対応していません");
    }
    const applied = options.expectedCwd === undefined ? await opened.thread.setCwd(options.targetCwd)
      : await opened.thread.setCwd(options.targetCwd, undefined, options.expectedCwd);
    // 通知（handleNotification）で既に取り込んでいれば何もしない。
    this.noteThreadCwd(options.session, opened, applied);
    return applied;
  }

  /** 開いている thread の作業フォルダを更新し、変わっていれば Hub へ知らせる。 */
  private noteThreadCwd(session: string, opened: OpenThread, cwd: string): void {
    if (this.open.get(session) !== opened || sameDirectory(opened.cwd, cwd)) return;
    opened.cwd = cwd;
    this.onCwd(session, cwd, opened.threadId);
  }

  hasActiveGoal(session: string): boolean {
    return this.open.get(session)?.goal?.status === "active";
  }

  /**
   * 目標の現在値を取り込む。状態 / 内容が変わったときだけ 🎯 注記を chat へ出し（進捗だけの更新では
   * 出さない）、必要なら onGoal で Hub へ配る。open 直後の初回読み取りは注記を出さない（履歴側の
   * rollout 注記と二重になるため）。
   */
  private applyGoal(
    session: string,
    opened: OpenThread,
    goal: CodexGoalInfo | null,
    options: { publishState: boolean; initial?: boolean },
  ): void {
    const key = codexGoalNoticeKey(goal);
    const changed = opened.goalNoticeKey !== key;
    const previousCreatedAt = opened.goal?.createdAt ?? null;
    opened.goal = goal;
    // 注記は「変化」だけ。初回読み取り（履歴の rollout 注記と二重になる）と、目標を一度も見ていない
    // 状態での「解除」（意味が無い）は出さない。
    const knownBefore = opened.goalNoticeKey !== null;
    if (changed && options.initial !== true && (goal !== null || knownBefore)) {
      const notice = goal === null ? codexGoalClearedNotice(previousCreatedAt) : codexGoalNotice(goal);
      this.onChatItem({ session, itemId: notice.itemId, payload: notice.payload });
    }
    opened.goalNoticeKey = key;
    if (options.publishState) this.onGoal(session, goal);
  }

  /**
   * open 直後に現在の目標を読む（失敗は無視: 旧 server / ephemeral thread は未対応）。通常の threadFor は
   * await して未読の false を避ける。制御復旧は前の状態を引き継ぎ、本文送信後に refresh する。
   */
  private async loadGoal(session: string, opened: OpenThread, refresh = false): Promise<void> {
    if (opened.thread.goalGet === undefined) return;
    const previousGoal = opened.goal;
    const previousNoticeKey = opened.goalNoticeKey;
    try {
      const goal = await opened.thread.goalGet();
      if (this.open.get(session) !== opened) return;
      // 通知（thread/goal/updated）が先に届いて確定済みなら上書きしない。
      if (refresh) {
        if (opened.goal !== previousGoal || opened.goalNoticeKey !== previousNoticeKey) return;
      } else if (opened.goalNoticeKey !== null) return;
      // 初回の配信は subscribeSession 側。制御復旧後の更新だけはここから Hub へ知らせる。
      this.applyGoal(session, opened, goal, { publishState: refresh, initial: true });
    } catch (error) {
      this.log(`Codex 目標の読み取りに失敗（無視） session=${session}: ${String(error)}`);
    }
  }

  private generateThreadTitle(opened: OpenThread, session: string, prompt: string): void {
    if (!opened.titleGenerationPending || this.appServer.generateThreadTitle === undefined) return;
    opened.titleGenerationPending = false;
    void this.generateThreadTitleWithRetry({
      threadId: opened.threadId,
      cwd: opened.cwd,
      prompt,
    }).then(
      ({ result, attempts }) => this.onThreadTitle({
        session,
        threadId: opened.threadId,
        title: result.title,
        source: result.source,
        attempts,
        error: null,
      }),
      (error) => this.onThreadTitle({
        session,
        threadId: opened.threadId,
        title: null,
        source: null,
        attempts: TITLE_GENERATION_MAX_ATTEMPTS,
        error: String(error),
      }),
    );
  }

  private async generateThreadTitleWithRetry(options: {
    threadId: string;
    cwd: string;
    prompt: string;
  }): Promise<{ result: CodexThreadTitleGenerationResult; attempts: number }> {
    const generate = this.appServer.generateThreadTitle;
    if (generate === undefined) {
      return { result: { title: null, source: null }, attempts: 0 };
    }
    let lastError: unknown = new Error("Codex title generation did not run");
    for (let attempt = 1; attempt <= TITLE_GENERATION_MAX_ATTEMPTS; attempt += 1) {
      try {
        return { result: await generate.call(this.appServer, options), attempts: attempt };
      } catch (error) {
        lastError = error;
        if (attempt < TITLE_GENERATION_MAX_ATTEMPTS) {
          await sleep(TITLE_GENERATION_RETRY_BASE_MS * attempt);
        }
      }
    }
    throw new Error(
      `Codex title generation failed after ${TITLE_GENERATION_MAX_ATTEMPTS} attempts: ${String(lastError)}`,
    );
  }

  hasOpenSession(session: string): boolean {
    return this.open.has(session);
  }

  /** 子 thread（サブエージェント）の実行中 turn を止める（subagent-control）。会話を開いていなければ false。 */
  async interruptSubagent(session: string, threadId: string): Promise<boolean> {
    const opened = this.open.get(session);
    if (opened === undefined || threadId === opened.threadId) return false;
    // この会話の木に無い thread（別の会話の thread など）は止めない。
    if (!opened.subagents.has(threadId)) return false;
    return (await opened.thread.interruptOtherThread?.(threadId)) ?? false;
  }

  /** 子 thread（サブエージェント）へ追加の指示を送る（subagent-control）。 */
  async sendToSubagent(session: string, threadId: string, text: string): Promise<void> {
    const opened = this.open.get(session);
    if (opened === undefined) throw new Error("Codex conversation is not open");
    if (threadId === opened.threadId || !opened.subagents.has(threadId)) throw new Error("not a subagent thread");
    if (opened.thread.sendToOtherThread === undefined) throw new Error("App Server does not support subagent messages");
    await opened.thread.sendToOtherThread(threadId, text);
  }

  activeTurnId(session: string): string | undefined {
    return this.open.get(session)?.activeTurnId ?? undefined;
  }

  async interruptExpectedTurn(session: string, threadId: string, turnId: string): Promise<boolean> {
    const opened = this.open.get(session);
    if (opened?.threadId !== threadId || opened.activeTurnId !== turnId) return false;
    try { await opened.thread.interruptTurn(turnId); }
    catch (error) {
      if (activeTurnIdFromMismatch(error) !== null) return false;
      throw error;
    }
    return true;
  }

  async interruptTurn(session: string): Promise<void> {
    const opened = this.open.get(session);
    if (opened === undefined) return;
    if (opened.activeTurnId === null && opened.thread.liveSubscriptionReady === false) {
      const refreshedTurnId = await opened.thread.readActiveTurnId?.();
      if (refreshedTurnId !== undefined && opened.activeTurnId === null) this.setActiveTurn(session, opened, refreshedTurnId);
    }
    const activeTurnId = opened.activeTurnId;
    if (activeTurnId === null) return;
    try {
      await opened.thread.interruptTurn(activeTurnId);
    } catch (error) {
      // 中断要求は「このセッションの現在の turn を止める」という利用者操作なので、
      // App Server が返した実 ID へ同期して一度だけ再試行する。二度目の失敗は伝播する。
      const currentTurnId = activeTurnIdFromMismatch(error);
      if (currentTurnId === null || currentTurnId === activeTurnId) throw error;
      if (opened.activeTurnId === activeTurnId) this.setActiveTurn(session, opened, currentTurnId);
      await opened.thread.interruptTurn(currentTurnId);
    }
  }

  reconcileCompletedTurn(session: string, turnId: string): boolean {
    const opened = this.open.get(session);
    if (opened === undefined || opened.activeTurnId !== turnId) return false;
    this.finishReasoningTurn(session, opened, turnId);
    this.setActiveTurn(session, opened, null);
    this.clearThreadItems(opened, opened.threadId);
    this.onProcessing(session, "done");
    return true;
  }

  closeSession(session: string): void {
    const opened = this.open.get(session);
    if (opened === undefined) {
      // 開いている途中なら、開き終わった時点で畳む（openThread の完了を待たずに孤児接続を作らない）。
      if (this.opening.has(session)) this.closeRequestedWhileOpening.add(session);
      return;
    }
    this.rememberPlanRestoreSnapshot(session, opened.threadId, opened.thread);
    this.open.delete(session);
    opened.thread.close();
    this.resolvePendingQuestionsForSession(session);
    this.onProcessing(session, "done");
  }

  close(): void {
    for (const session of [...this.open.keys()]) this.closeSession(session);
  }

  /** 停止型の設問では App Server への配送まで Hub の回答を確定しない。 */
  async answerQuestionWithReceipt(id: string, answers: QuestionAnswer[]): Promise<boolean> {
    const pending = this.pendingUserInput.get(id);
    if (!this.answerQuestion(id, answers)) return false;
    return pending?.receipt ?? true;
  }

  /** iOS の既存 QuestionPromptSheet 回答を native requestUserInput response へ戻す。 */
  answerQuestion(id: string, answers: QuestionAnswer[]): boolean {
    if (id.startsWith(CODEX_ASYNC_QUESTION_ID_PREFIX)) return this.answerAsyncQuestions(id, answers);
    if (answers.some((answer) => answer?.skip === true)) return false;
    const pending = this.pendingUserInput.get(id);
    if (pending === undefined || !pending.presented || pending.submitting === true) return false;
    pending.submitting = true;
    const wireAnswers: Record<string, { answers: string[] }> = {};
    for (const answer of answers) {
      const question = pending.questions[answer.questionIndex];
      if (question === undefined) continue;
      const questionId = question["id"];
      if (typeof questionId !== "string") continue;
      const rawOptions = Array.isArray(question["options"])
        ? question["options"].map(asRecord).filter((value): value is Record<string, unknown> => value !== null)
        : [];
      const values = answer.selectedOptionIndexes.flatMap((index) => {
        const label = rawOptions[index]?.["label"];
        return typeof label === "string" ? [label] : [];
      });
      const other = answer.otherText?.trim();
      if (other) values.push(other);
      wireAnswers[questionId] = { answers: values };
    }
    pending.resolve({ answers: wireAnswers });
    if (pending.receipt === undefined) this.finishUserInput(id, pending);
    return true;
  }

  /**
   * 非同期質問の回答（codex-async-question）。有効な回答がある分だけ片付け、未回答分は出し直す。
   * 回答は封筒にまとめ、質問した実行中の turn へ steer する（新しい turn は始めない: hub の送信キューを迂回して turn/start が競合
   * しないように。turn が終わっていれば TUI と同じく締め切り扱い）。送信は待たない（hub の回答受付は
   * 同期の真偽で返す）。届かなかったときは会話へ注記する。
   */
  private answerAsyncQuestions(id: string, answers: QuestionAnswer[]): boolean {
    let session: string | null = null;
    for (const [candidate, pending] of this.pendingAsyncQuestions) {
      if (pending.promptId === id) {
        session = candidate;
        break;
      }
    }
    if (session === null) return false;
    const pending = this.pendingAsyncQuestions.get(session)!;
    const opened = this.open.get(session);
    if (opened?.threadId !== pending.threadId || opened.activeTurnId !== pending.turnId) return false;
    const presented = pending.presentedEntries;
    if (answers.some((answer) => answer?.skip === true)) {
      const answer = answers[0];
      if (answers.length !== 1 || answer?.skip !== true || answer.multiSelect !== false ||
        answer.selectedOptionIndexes?.length !== 0 || answer.otherText !== undefined ||
        !Number.isInteger(answer.questionIndex)) return false;
      const entry = presented[answer.questionIndex];
      if (entry === undefined) return false;
      const key = skippedAsyncQuestionKey(session, pending.threadId, pending.turnId, entry);
      const keys = new Set(this.skippedAsyncQuestions);
      keys.add(key);
      if (keys.size > CodexNativeTurnController.skippedAsyncQuestionsLimit) keys.delete(keys.values().next().value!);
      const target = this.skippedAsyncQuestionsPath;
      if (target !== undefined) {
        try {
          ensureDirectory0700(path.dirname(target));
          writePrivateFileAtomic(target, JSON.stringify([...keys]));
        } catch (error) {
          this.log(`Codex 非同期質問のスキップ書込失敗: ${String(error)}`);
          return false;
        }
      }
      this.skippedAsyncQuestions = keys;
      pending.entries = pending.entries.filter((candidate) => candidate !== entry);
      this.presentAsyncQuestions(session);
      return true;
    }
    const replies: CodexAsyncQuestionReply[] = [];
    for (const answer of answers) {
      const entry = presented[answer.questionIndex];
      if (entry === undefined) continue;
      const selected = answer.selectedOptionIndexes.flatMap((index) => {
        const label = entry.question.options[index];
        return label === undefined ? [] : [label];
      });
      const other = answer.otherText?.trim() ?? "";
      const text = [...selected, ...(other.length > 0 ? [other] : [])].join("\n").trim();
      if (text.length === 0) continue;
      replies.push({
        itemId: entry.itemId, index: entry.question.index, title: entry.question.title, answer: text,
      });
    }
    // 封筒に載せる回答だけを外し、残りは下書きを引き継げるように直接差し替える。
    const repliedKeys = new Set(replies.map((reply) => `${reply.itemId}#${reply.index}`));
    pending.entries = pending.entries.filter((entry) => !repliedKeys.has(asyncEntryKey(entry)));
    pending.presentedKey = null;
    this.presentAsyncQuestions(session);
    if (replies.length > 0) void this.sendAsyncAnswer(session, pending.threadId, pending.turnId, replies);
    return true;
  }

  /** 回答の封筒を、質問した実行中の turn へ steer する（turn が替わっていれば締め切り扱い）。 */
  private async sendAsyncAnswer(session: string, threadId: string, turnId: string, replies: CodexAsyncQuestionReply[]): Promise<void> {
    const failedItemId = replies[0]!.itemId;
    const fail = (kind: "expired" | "uncertain", error: unknown): void => {
      this.log(`Codex 非同期質問の回答送信失敗（${kind}） session=${session}: ${String(error)}`);
      const notice = codexAsyncAnswerFailedNotice(failedItemId, kind);
      this.onChatItem({ session, itemId: notice.itemId, payload: notice.payload });
    };
    const opened = this.open.get(session);
    if (opened?.threadId !== threadId || opened.activeTurnId !== turnId) {
      fail("expired", "no active turn");
      return;
    }
    try {
      await opened.thread.steerTurn(turnId, codexAsyncQuestionReplyText(replies), null);
    } catch (error) {
      // 別の turn が active（質問した turn は終わった）/ steer 不可は締め切り。timeout・切断は届いたか不明。
      const activeTurn = activeTurnIdFromMismatch(error);
      const expired = activeTurn !== null || isDefinitiveSteerRejection(error);
      if (activeTurn !== null && opened.activeTurnId === turnId) {
        this.setActiveTurn(session, opened, activeTurn);
      }
      fail(expired ? "expired" : "uncertain", error);
    }
  }

  /** item/completed の agentMessage が非同期質問なら未回答に積む（`present` で iOS へ出す）。 */
  private ingestAsyncQuestions(
    session: string,
    opened: OpenThread,
    item: Record<string, unknown>,
    present = true,
  ): void {
    const asked = codexAsyncQuestionItem(item);
    if (asked === null) return;
    const pending = this.asyncQuestionsFor(session, opened);
    if (pending === undefined || pending.seenItemIds.has(asked.itemId)) return;
    pending.seenItemIds.add(asked.itemId);
    for (const question of asked.questions) {
      const entry = { itemId: asked.itemId, question };
      if (!isAnsweredAsyncEntry(pending, entry) &&
        !this.skippedAsyncQuestions.has(skippedAsyncQuestionKey(session, pending.threadId, pending.turnId, entry)) &&
        !this.skippedAsyncQuestions.has(JSON.stringify([session, pending.threadId, entry.itemId, question.index]))) {
        pending.entries.push(entry);
      }
    }
    if (present) this.presentAsyncQuestions(session);
  }

  /**
   * 通常入力はその時点の非同期質問を閉じ、回答の封筒は指された質問だけを外す。
   * snapshot の再生でも同じ順序で処理し、閉じた設問を復活させない。
   */
  private resolveAsyncQuestionsFromInput(
    session: string,
    opened: OpenThread,
    item: Record<string, unknown>,
    present = true,
  ): void {
    if (item["type"] !== "userMessage") return;
    const content = item["content"];
    if (!Array.isArray(content) || content.length === 0) return;
    const text = content.flatMap((part) => {
      const record = asRecord(part);
      return record?.["type"] === "text" && typeof record["text"] === "string" ? [record["text"] as string] : [];
    }).join("\n");
    // 空の本文や形のない履歴記録を照合に使わない。添付だけの入力も有効な入力として扱う。
    const hasValue = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
    const hasAttachment = content.some((part) => {
      const record = asRecord(part);
      switch (record?.["type"]) {
        case "image": return hasValue(record["url"]) || hasValue(record["fileId"]);
        case "audio": return hasValue(record["url"]);
        case "localImage":
        case "localAudio":
        case "skill":
        case "mention": return hasValue(record["path"]);
        default: return false;
      }
    });
    if (text.trim().length === 0 && !hasAttachment) return;
    const pending = this.asyncQuestionsFor(session, opened);
    if (pending === undefined) return;
    const id = item["id"];
    if (typeof id === "string") {
      if (pending.seenUserMessageIds.has(id)) return;
      pending.seenUserMessageIds.add(id);
    }
    const targets = codexAsyncQuestionReplyTargets(text);
    if (targets === null) {
      if (pending.entries.length === 0) return;
      pending.entries = [];
      if (present) this.presentAsyncQuestions(session);
      return;
    }
    for (const target of targets) {
      // 開き直しの再生で、後から出る質問を回答済みとして覚えておく（item id 全体の旧形式も）。
      pending.answeredKeys.add(target.index === null ? target.itemId : `${target.itemId}#${target.index}`);
    }
    const before = pending.entries.length;
    pending.entries = pending.entries.filter((entry) => !isAnsweredAsyncEntry(pending, entry));
    if (pending.entries.length === before) return;
    // 並びが変わったので新しい id で出し直す（同じ id のまま詰めると、iOS の回答の位置がずれる）。
    if (present) this.presentAsyncQuestions(session);
  }

  private asyncQuestionsFor(session: string, opened: OpenThread): PendingAsyncQuestions | undefined {
    const turnId = opened.activeTurnId;
    if (turnId === null) return;
    let pending = this.pendingAsyncQuestions.get(session);
    if (pending === undefined || pending.threadId !== opened.threadId || pending.turnId !== turnId) {
      if (pending?.promptId != null) this.onQuestionDismiss(session, pending.promptId);
      pending = {
        threadId: opened.threadId, turnId, entries: [], promptId: null, presentedEntries: [], presentedKey: null,
        seenItemIds: new Set(), answeredKeys: new Set(), seenUserMessageIds: new Set(),
      };
      this.pendingAsyncQuestions.set(session, pending);
    }
    return pending;
  }

  /**
   * 未回答の非同期質問を 1 枚の設問として iOS へ出す（出し直す）。**質問の並びが 1 件でも変われば
   * 設問 id を変える**（追記・他クライアントの回答で外れた分）: hub は設問 id が一致する回答しか
   * 受理しないので、回答は必ず提示した並びに対するものになる（同じ id で中身を差し替えると、すれ違った
   * 回答の位置がずれて別の質問へ届く・追記分が回答済み扱いで消える。iOS のシートも同じ id では
   * 作り直されず下書きの件数とずれる）。クライアントは questionKey で下書きを引き継ぐ。
   * 答えないと進まない設問（requestUserInput）が出ている間は待つ: hub の未回答の設問は会話に 1 つで、
   * 上書きすると答えないと進まない設問が消える。
   */
  private presentAsyncQuestions(session: string): void {
    const pending = this.pendingAsyncQuestions.get(session);
    if (pending === undefined) return;
    if ([...this.pendingUserInput.values()].some((input) => input.session === session)) return;
    const previous = pending.promptId;
    const first = pending.entries[0];
    if (first === undefined) {
      pending.promptId = null;
      pending.presentedEntries = [];
      pending.presentedKey = null;
      if (previous !== null) this.onQuestionDismiss(session, previous);
      return;
    }
    const key = pending.entries.map(asyncEntryKey).join("\u0000");
    if (previous !== null && pending.presentedKey === key) return;
    this.asyncPromptSeq += 1;
    const id = `${CODEX_ASYNC_QUESTION_ID_PREFIX}${pending.threadId}:${asyncEntryKey(first)}:` +
      `${this.asyncPromptNonce}-${this.asyncPromptSeq}`;
    // 置き換えでは前の id の dismiss を送らない: hub は未回答の設問を新しい id で上書きし、iOS は手元の
    // 前の設問と見比べて下書きを引き継ぐ（先に dismiss が届くと比べる相手が消える）。
    pending.promptId = id;
    pending.presentedEntries = [...pending.entries];
    pending.presentedKey = key;
    const questions: QuestionPromptQuestion[] = pending.entries.map(({ itemId, question }) => ({
      questionKey: JSON.stringify([pending.threadId, pending.turnId, itemId, question.index]),
      header: "Codex の質問",
      question: question.title,
      multiSelect: false,
      options: question.options.map((label) => ({ label, description: "" })),
    }));
    this.onQuestion({ session, id, questions });
  }

  /** turn の終わり / 接続を畳むときに未回答の非同期質問を締め切る（TUI と同じ: 回答はターン中だけ）。 */
  private expireAsyncQuestions(session: string): void {
    const pending = this.pendingAsyncQuestions.get(session);
    if (pending === undefined) return;
    this.pendingAsyncQuestions.delete(session);
    if (pending.promptId !== null) this.onQuestionDismiss(session, pending.promptId);
  }

  /**
   * 開いた時点で実行中の turn にある未回答の非同期質問を復元する（hub 再起動・開き直しの後も答えられる
   * ように。TUI の ThreadSnapshot 再生と同じ）。turn 所属が分からない item（旧 App Server）は対象外。
   */
  private restoreAsyncQuestions(session: string, opened: OpenThread, items: readonly Record<string, unknown>[]): void {
    const turnId = opened.activeTurnId;
    if (turnId === null) return;
    for (const item of items) {
      if (codexItemTurnId(item) !== turnId) continue;
      this.ingestAsyncQuestions(session, opened, item, false);
      this.resolveAsyncQuestionsFromInput(session, opened, item, false);
    }
    this.presentAsyncQuestions(session);
  }

  /**
   * `intent`: "operate"（turn 開始 / 目標操作）は、開いている途中で close 要求が入って畳まれた場合に開き直す
   * （閉じた接続へ turn/start を投げない）。"subscribe" は畳まれた OpenThread をそのまま返す（購読者が
   * 去った後の再 open は無駄で、hub 側が購読者ゼロなら結果を捨てる）。
   */
  private async threadFor(
    session: string,
    threadId: string,
    cwd: string,
    intent: "subscribe" | "operate" = "operate",
    reopenAttempt = 0,
    recovery?: Pick<OpenThread, "goal" | "goalNoticeKey">,
  ): Promise<OpenThread> {
    // 開始中（openThread → 目標読み取り → サブエージェント復元）の同じ session は完了を共有する。
    // 会話オープンでは hub の購読と iOS の目標 get がほぼ同時に届くため、共有しないと openThread が
    // 2 回走って片方の接続が閉じられずに残り、その切断が正しい方の OpenThread まで消す。
    // 待った後は必ず opening を見直す: 別 threadId の待ち手が先に起きて新しい open を始めていることが
    // あり、1 回だけの確認だと同じ threadId の open が 2 本走る。
    for (;;) {
      const pending = this.opening.get(session);
      if (pending === undefined) break;
      let opened: OpenThread | null = null;
      try {
        opened = await pending.task;
      } catch (error) {
        // 同じ thread の open が失敗したなら、待ち手全員が順番に開き直して待ち時間を積み上げない
        // （daemon 不調時に hub の RPC 予算を超える）。別 thread の失敗なら自分で開く。
        if (pending.threadId === threadId) throw error;
      }
      // 開き終わった直後に閉じられた / 別 thread へ切り替わった OpenThread は返さない。
      if (opened !== null && opened.threadId === threadId && this.open.get(session) === opened) return opened;
    }
    const existing = this.open.get(session);
    if (existing?.threadId === threadId) return existing;
    if (existing !== undefined) this.closeSession(session);
    this.closeRequestedWhileOpening.delete(session);
    const task = this.openThreadFor(session, threadId, cwd, recovery).finally(() => {
      if (this.opening.get(session)?.task === task) this.opening.delete(session);
    });
    this.opening.set(session, { threadId, task });
    const opened = await task;
    if (intent === "operate" && this.open.get(session) !== opened) {
      // 開いている途中に close 要求（購読者が去った等）で畳まれた。操作の相手が要るので開き直す。
      // 開くたびに畳まれ続ける（畳む側の判定の取りこぼし）と際限なく繰り返して turn が始まらないので、回数を切る。
      if (reopenAttempt >= MAX_OPERATE_REOPENS) {
        throw new Error(`Codex thread の接続を開いても直後に閉じられました（${MAX_OPERATE_REOPENS} 回）。少し待って再送してください。`);
      }
      return this.threadFor(session, threadId, cwd, intent, reopenAttempt + 1, recovery);
    }
    return opened;
  }

  private async openThreadFor(
    session: string,
    threadId: string,
    cwd: string,
    recovery?: Pick<OpenThread, "goal" | "goalNoticeKey">,
  ): Promise<OpenThread> {
    const items = new Map<string, Record<string, unknown>>();
    const bufferedEvents: (() => void)[] = [];
    let notificationTargetReady = false;
    const thread = await this.appServer.openThread({
      threadId,
      cwd,
      ...(recovery !== undefined ? { controlOnly: true } : {}),
      onNotification: (notification) => {
        if (!notificationTargetReady) {
          bufferedEvents.push(() => this.handleNotification(session, threadId, items, notification));
          return;
        }
        this.handleNotification(session, threadId, items, notification);
      },
      // 承認要求に cwd が無いときの既定は、今の作業フォルダ（開いた後に変わっていればその値）。
      onServerRequest: (request, context) => {
        const handle = (): Promise<unknown> => {
          const current = this.open.get(session);
          return this.handleServerRequest(session, threadId, current?.items === items ? current.cwd : cwd, items, request, context);
        };
        if (notificationTargetReady || request.method !== "item/tool/requestUserInput") return handle();
        // resume 中に届く設問も turn/started・turn/completed と同じ順序で処理する。
        return new Promise((resolve, reject) => {
          const cancel = (): void => resolve({ answers: {} });
          if (context?.signal.aborted) {
            cancel();
            return;
          }
          context?.signal.addEventListener("abort", cancel, { once: true });
          bufferedEvents.push(() => {
            context?.signal.removeEventListener("abort", cancel);
            void handle().then(resolve, reject);
          });
        });
      },
      onConfirmedPermissions: (snapshot) => {
        const current = this.open.get(session);
        if (current?.threadId === threadId && current.items === items) {
          this.onConfirmedPermissions(session, threadId, snapshot, current.thread.fromBootstrap);
        }
      },
      onDisconnect: (error) => {
        const current = this.open.get(session);
        if (current?.threadId !== threadId || current.items !== items) return;
        this.publishReasoning(session, current.reasoning.pause());
        this.rememberPlanRestoreSnapshot(session, threadId, current.thread);
        this.open.delete(session);
        this.resolvePendingQuestionsForSession(session);
        this.onProcessing(session, "done");
        this.onDisconnect(session, error);
      },
    });
    // plan 直前の model / effort は接続をまたいで復元する（接続は購読者ゼロで畳まれるため）。
    const planRestore = this.planRestoreBySession.get(session);
    if (planRestore !== undefined && planRestore.threadId === threadId) {
      thread.seedPlanRestoreSnapshot?.(planRestore.snapshot);
    }
    let unverifiedReasoning: OpenThread["unverifiedReasoning"] = null;
    try {
      if (hasPendingSuppressedCodexReasoningSummary(threadId)) unverifiedReasoning = new Map();
    } catch (error) {
      this.log(`Codex reasoning summary pending receipt read failed: ${String(error)}`);
    }
    const opened: OpenThread = {
      threadId,
      // resume 応答の今の作業フォルダ（開いていない間に別クライアントが変えていればその値）。
      cwd: thread.cwd ?? cwd,
      thread,
      items,
      itemThreadIds: new Map<string, string>(),
      reasoning: new CodexLiveReasoning(threadId),
      reasoningUserTurns: new Map<string, { itemId: string; verified: boolean }>(),
      unverifiedReasoning,
      activeTurnId: thread.initialActiveTurnId ?? null,
      // 名前と最初の user prompt は生成直前の thread/read を権威にする。これにより
      // TUI attach / resume の競合で initialItems が先に埋まっても、新規会話の命名を落とさない。
      titleGenerationPending: true,
      planSeq: 0,
      subagents: new CodexSubagentTracker(threadId),
      subagentSeq: 0,
      goal: recovery?.goal ?? null,
      goalNoticeKey: recovery?.goalNoticeKey ?? null,
      budgetLimitedTurnIds: new Set<string>(),
      retiredTurnIds: new Set<string>(),
      closedQuestionThreads: new Set<string>(),
      lastTurnStartedNotification: null,
    };
    this.open.set(session, opened);
    for (const item of thread.initialItems ?? []) {
      const turnId = codexItemTurnId(item);
      if (turnId !== null) this.observeReasoningSummaryUserItem(opened, turnId, item, true);
      const itemId = item["id"];
      if (item["type"] === "reasoning" && turnId !== null && typeof itemId === "string" &&
        !isCodexLegacyHistoryItem(item)) {
        if (turnId === opened.activeTurnId) opened.reasoning.seed(turnId, itemId);
        else opened.reasoning.finish(turnId);
      }
    }
    // 会話の記録（開いた側が渡した値）と thread の今の作業フォルダが違えば、記録を合わせさせる（session-workdir-change）。
    if (!sameDirectory(opened.cwd, cwd)) this.onCwd(session, opened.cwd, threadId);
    // 開いている間に close が要求されていた（購読者が去った等）なら、開き終わった接続を残さず畳む。
    if (this.closeRequestedWhileOpening.delete(session)) {
      this.closeSession(session);
      return opened;
    }
    if (thread.confirmedPermissions != null) {
      this.onConfirmedPermissions(session, threadId, thread.confirmedPermissions, thread.fromBootstrap);
    }
    if (opened.activeTurnId !== null) this.onProcessing(session, "active");
    // 目標は rollout に現在値が無い（SQLite 保存）ため、開くたびに App Server から読む（失敗無視）。
    // Hub の close 判定（hasActiveGoal）のため通常はここで待つ。制御復旧は前の状態を保ち、送信後に読む。
    // 実行中 turn の未回答の非同期質問は、待ち（目標の読み取り）の間に届く live の質問より先に並べる。
    this.restoreAsyncQuestions(session, opened, thread.initialItems ?? []);
    if (recovery === undefined) await this.loadGoal(session, opened);
    if (this.open.get(session) !== opened) return opened;
    const restoredSubagents = [];
    for (const item of thread.initialItems ?? []) {
      restoredSubagents.push(...opened.subagents.ingestItem(item, Date.now()));
    }
    // thread/resume の親履歴は subAgentActivity.started だけを返し、子の完了イベントを
    // 省略する版がある。現在の親 turn が active でも過去の子は既に idle になり得るため、
    // 子 thread 自身の status を権威にする。読めない子だけは親も idle の場合に終端補正する。
    const restoredNodeIds = [...new Set(restoredSubagents.map((node) => node.nodeId))];
    const unresolvedNodeIds = new Set(restoredNodeIds);
    if (thread.readThreadStatus !== undefined) {
      const statuses = await Promise.all(restoredNodeIds.map(async (nodeId) => {
        try {
          return { nodeId, status: await thread.readThreadStatus!(nodeId) };
        } catch {
          return { nodeId, status: undefined };
        }
      }));
      // status 読み取り中に切断・別threadへの切替が起きた場合、古いsnapshotを配信しない。
      if (this.open.get(session) !== opened) return opened;
      for (const { nodeId, status: snapshot } of statuses) {
        if (snapshot === undefined) continue;
        unresolvedNodeIds.delete(nodeId);
        restoredSubagents.push(...opened.subagents.ingestThreadSnapshot(
          nodeId,
          snapshot.status,
          snapshot.timestampMs ?? Date.now(),
        ));
        // 子 thread 自身の model を権威にする（spawn item に model が無い版・要求 slug と実モデルが
        // 食い違う場合でも、live の thread/started と同じ表示に揃える）。
        restoredSubagents.push(...opened.subagents.ingestThreadModel(
          nodeId,
          snapshot.model,
          snapshot.timestampMs ?? Date.now(),
        ));
      }
    }
    if (opened.activeTurnId === null) {
      for (const nodeId of unresolvedNodeIds) {
        restoredSubagents.push(...opened.subagents.ingestThreadSnapshot(
          nodeId,
          { type: "idle" },
          codexThreadIdTimestampMs(nodeId) ?? Date.now(),
        ));
      }
    }
    const latestRestoredSubagents = new Map(
      restoredSubagents.map((node) => [node.nodeId, node] as const),
    );
    this.publishSubagentNodes(session, opened, [...latestRestoredSubagents.values()]);
    // snapshot の構築中に届いたlive通知は、snapshot送出後に適用して必ず新しい状態を勝たせる。
    notificationTargetReady = true;
    for (const apply of bufferedEvents.splice(0)) apply();
    return opened;
  }

  private handleNotification(
    session: string,
    threadId: string,
    items: Map<string, Record<string, unknown>>,
    notification: CodexAppServerNotification,
  ): void {
    // 同じ thread を開き直した後、旧接続から遅れて来た通知で現在の状態を変えない。
    if (this.open.get(session)?.items !== items) return;
    const params = asRecord(notification.params);
    if (notification.method === "deprecationNotice") {
      // 開発者向け通知（API の非推奨・config の旧機能）は chat へ流さず、同文は 1 回だけログする。
      const line = codexDeprecationNoticeLogLine(params);
      if (line !== null && !this.loggedDeprecationNotices.has(line)) {
        // 通知の種類は少数の定数文言だが、可変値を含む版に備えて記憶は有界にする。
        if (this.loggedDeprecationNotices.size >= DEPRECATION_NOTICE_LOG_CAP) {
          this.loggedDeprecationNotices.clear();
        }
        this.loggedDeprecationNotices.add(line);
        this.log(line);
      }
      return;
    }
    const notificationThreadId = params?.["threadId"];
    // App Server が接続をまたいで通知する版でも、別 thread の lifecycle が
    // このセッションの activeTurnId と processing 状態を上書きしないようにする。
    // 子 thread（サブエージェント）の item も同じ接続に届く。workflow tree の更新には使うが、
    // 本文・操作カードは親会話に出さない（子の中身はエージェント会話画面で読む。rollout 再生とも一致）。
    const lifecycleMatchesThread =
      typeof notificationThreadId !== "string" || notificationThreadId === threadId;
    const current = this.open.get(session);
    const reasoningTurnId = params?.["turnId"];
    const reasoning = notificationThreadId === threadId && params !== null
      ? readCodexReasoningNotification(notification.method, params) : null;
    if (current !== undefined && reasoning !== null && typeof reasoningTurnId === "string" && reasoningTurnId.length > 0) {
      this.reasoningSummaryDelivery(current, reasoningTurnId, () => {
        if (this.open.get(session) !== current) return;
        const message = current.reasoning.notification(reasoningTurnId, reasoning);
        if (message !== null) this.publishReasoning(session, [message]);
      });
      return;
    }
    const systemNotice = current?.threadId === threadId && lifecycleMatchesThread
      ? codexAppServerSystemNotice(notification.method, params, {
        budgetLimitedTurnIds: current.budgetLimitedTurnIds,
      })
      : null;
    if (systemNotice !== null) {
      const publish = (notice: typeof systemNotice): void => {
        this.onChatItem({ session, itemId: notice.itemId, payload: notice.payload });
      };
      if (systemNotice.usageLimit && this.readUsageLimitResetAt !== undefined) {
        // 終端の状態は先に反映し、使用量の取得でターン終了を遅らせない。
        void this.readUsageLimitResetAt().catch(() => undefined).then((resetsAt) => {
          if (this.open.get(session)?.items !== items) return;
          publish(codexAppServerSystemNotice(notification.method, params, { usageLimitResetsAt: resetsAt }) ?? systemNotice);
        });
      } else {
        publish(systemNotice);
      }
    }
    if (current?.threadId === threadId && notification.method === "thread/started") {
      const startedThread = asRecord(params?.["thread"]);
      if (startedThread !== null) {
        const startedThreadId = startedThread["id"];
        if (typeof startedThreadId === "string") current.closedQuestionThreads.delete(startedThreadId);
        this.publishSubagentNodes(
          session,
          current,
          current.subagents.ingestThreadStarted(startedThread, Date.now()),
        );
      }
    }
    if (current?.threadId === threadId && notification.method === "thread/status/changed") {
      const changedThreadId = params?.["threadId"];
      if (typeof changedThreadId === "string") {
        this.publishSubagentNodes(
          session,
          current,
          current.subagents.ingestThreadStatus(changedThreadId, params?.["status"], Date.now()),
        );
      }
    }
    if (current?.threadId === threadId &&
      (notification.method === "thread/closed" || notification.method === "thread/archived")) {
      const closedThreadId = params?.["threadId"];
      if (typeof closedThreadId === "string") {
        const closed = current.closedQuestionThreads;
        if (closed.has(closedThreadId)) return;
        closed.add(closedThreadId);
        if (closed.size > 256) closed.delete(closed.values().next().value!);
        if (closedThreadId === threadId) {
          if (!this.setActiveTurn(session, current, null)) this.resolvePendingQuestionsForSession(session);
          this.clearThreadItems(current, threadId);
          this.onProcessing(session, "done");
          return;
        }
        const dismissed = this.expireUserInputs(session, closedThreadId);
        if (dismissed !== null && !this.presentNextUserInput(session)) this.onQuestionDismiss(session, dismissed);
        this.clearThreadItems(current, closedThreadId);
        this.publishSubagentNodes(
          session,
          current,
          current.subagents.ingestThreadClosed(closedThreadId, Date.now()),
        );
      }
    }
    if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = asRecord(params?.["item"]);
      const id = item?.["id"];
      if (notification.method === "item/started") {
        // items は fileChange 承認要約の参照専用。他種別を溜めると長時間会話で肥大化する。
        if (item !== null && typeof id === "string" && item["type"] === "fileChange") {
          items.set(id, item);
          current?.itemThreadIds.set(id, typeof notificationThreadId === "string" ? notificationThreadId : threadId);
        }
      } else if (typeof id === "string") {
        items.delete(id);
        current?.itemThreadIds.delete(id);
      }
      if (current?.threadId === threadId && item !== null) {
        this.publishSubagentNodes(
          session,
          current,
          current.subagents.ingestItem(
            item,
            Date.now(),
            typeof notificationThreadId === "string" ? notificationThreadId : threadId,
          ),
        );
      }
      if (item !== null && typeof id === "string" && lifecycleMatchesThread) {
        // 通常入力の受理は item/started でも届く。completed との重複は item id で除く。
        const itemTurnId = codexItemTurnId(item) ?? params?.["turnId"];
        if (current?.threadId === threadId && current.activeTurnId !== null &&
          (typeof itemTurnId !== "string" || itemTurnId === current.activeTurnId)) {
          if (notification.method === "item/completed") this.ingestAsyncQuestions(session, current, item);
          this.resolveAsyncQuestionsFromInput(session, current, item);
        }
      }
      if (notification.method === "item/completed" && item !== null && typeof id === "string" &&
        lifecycleMatchesThread) {
        const payload = codexItemToChatOutput(item);
        if (payload !== null) this.onChatItem({ session, itemId: id, payload });
        if (current !== undefined && notificationThreadId === threadId && typeof reasoningTurnId === "string" &&
          reasoningTurnId.length > 0) {
          this.observeReasoningSummaryUserItem(current, reasoningTurnId, item);
        }
        // コマンド実行 / ファイル変更 / MCP 操作は tool_activity カードとして別 itemId で流す
        // （同一 item から chat 本文と tool カードの両方が出ることは無いが、dedup 集合を分ける）。
        const activities = item["type"] === "mcpToolCall" && current?.threadId !== threadId
          ? [] : codexItemToolActivities(item);
        activities.forEach((activity, index) => {
          this.onChatItem({
            session,
            itemId: `${id}#tool-${index}`,
            payload: toolActivityMessage(activity),
          });
        });
      }
    }
    // 子 thread のプラン更新は親会話のカードにしない。
    if (notification.method === "turn/plan/updated" && params !== null && lifecycleMatchesThread) {
      const current = this.open.get(session);
      if (current?.threadId === threadId) {
        const turnId = typeof params["turnId"] === "string" ? params["turnId"] : "turn";
        const itemId = `plan:${turnId}:${current.planSeq}`;
        const activity = codexPlanUpdateActivity(itemId, params);
        if (activity !== null) {
          current.planSeq += 1;
          this.onChatItem({ session, itemId, payload: toolActivityMessage(activity) });
        }
      }
    }
    if (notification.method === "turn/started" && lifecycleMatchesThread) {
      const current = this.open.get(session);
      const startedTurn = asRecord(params?.["turn"])?.["id"];
      if (current?.threadId === threadId && typeof startedTurn === "string" && startedTurn.length > 0) {
        if (current.closedQuestionThreads.has(threadId) ||
          current.retiredTurnIds.has(startedTurn) || current.lastTurnStartedNotification === startedTurn) return;
        current.lastTurnStartedNotification = startedTurn;
        this.setActiveTurn(session, current, startedTurn);
        this.onProcessing(session, "active");
        this.onTurnStarted(session);
      }
    }
    if ((notification.method === "turn/started" || notification.method === "turn/completed") &&
      !lifecycleMatchesThread && current?.threadId === threadId && typeof notificationThreadId === "string") {
      const turn = asRecord(params?.["turn"]);
      const childTurnId = turn?.["id"];
      if (notification.method === "turn/started" && typeof childTurnId === "string" && childTurnId.length > 0) {
        this.publishSubagentNodes(session, current, current.subagents.ingestTurnStarted(
          notificationThreadId, childTurnId, Date.now(),
        ));
      }
      if (notification.method === "turn/completed") {
        if (typeof childTurnId === "string") {
          this.rememberRetiredTurn(current, JSON.stringify([notificationThreadId, childTurnId]));
        }
        const dismissed = this.expireUserInputs(session, notificationThreadId,
          typeof childTurnId === "string" ? childTurnId : null);
        if (dismissed !== null && !this.presentNextUserInput(session)) this.onQuestionDismiss(session, dismissed);
        this.clearThreadItems(current, notificationThreadId);
        if (typeof childTurnId === "string" && childTurnId.length > 0) {
          // 自己停止は他 worker を止めたときの interrupted item を出さず、子自身の turn は completed になる。
          this.publishSubagentNodes(session, current, current.subagents.ingestTurnCompleted(
            notificationThreadId, childTurnId, turn?.["status"], Date.now(),
          ));
        }
      }
    }
    if (notification.method === "turn/completed" && lifecycleMatchesThread) {
      const current = this.open.get(session);
      const completedTurn = asRecord(params?.["turn"])?.["id"];
      if (current?.closedQuestionThreads.has(threadId)) return;
      const alreadyRetired = typeof completedTurn === "string" && current?.retiredTurnIds.has(completedTurn);
      if (current?.threadId === threadId && typeof completedTurn === "string") {
        this.finishReasoningTurn(session, current, completedTurn);
        current.budgetLimitedTurnIds.delete(completedTurn);
        this.rememberRetiredTurn(current, completedTurn);
      }
      if (current?.threadId === threadId &&
        (typeof completedTurn !== "string" ||
          (current.activeTurnId === null && !alreadyRetired) || current.activeTurnId === completedTurn)) {
        const turnStatus = asRecord(params?.["turn"])?.["status"];
        this.publishSubagentNodes(
          session,
          current,
          current.subagents.settleRunning(turnStatus === "failed" ? "error" : "completed", Date.now()),
        );
        if (!this.setActiveTurn(session, current, null) && typeof completedTurn !== "string") {
          this.resolvePendingQuestionsForSession(session);
        }
        this.clearThreadItems(current, threadId);
        this.onProcessing(session, "done", codexTurnOutcome(asRecord(params?.["turn"])));
      }
    }
    if (notification.method === "thread/settings/updated") {
      // 子 thread（サブエージェント）の設定更新は親会話のモデル表示に混ぜず、該当ノードへ反映する。
      // threadId 無し（旧版）は従来どおり自 thread として扱う。
      const settingsThreadId = params?.["threadId"];
      const settings = asRecord(params?.["threadSettings"]);
      const model = settings?.["model"];
      const ownThread = typeof settingsThreadId !== "string" || settingsThreadId === threadId;
      if (typeof model === "string" && model.length > 0) {
        if (ownThread) {
          this.onModel(session, model);
        } else {
          this.applySubagentModel(session, threadId, settingsThreadId, model);
        }
      }
      if (ownThread && settings !== null && current?.threadId === threadId) {
        // collaboration mode / effort / モデルの実体を turn 開始側へ追従させる（codex-plan-mode）。
        current.thread.noteThreadSettings?.(settings);
        const mode = asRecord(settings["collaborationMode"])?.["mode"];
        if (mode === "plan" || mode === "default") this.onCollaborationMode(session, mode);
        // 作業フォルダ（session-workdir-change）。Tailii の変更もほかのクライアントの変更もここで記録へ合わせる。
        // 子 thread の設定変更（ownThread=false）は親の作業フォルダに混ぜない。
        const cwd = settings["cwd"];
        if (typeof cwd === "string" && cwd.length > 0) this.noteThreadCwd(session, current, cwd);
      }
    }
    if (notification.method === "model/rerouted") {
      const reroutedThreadId = params?.["threadId"];
      const model = params?.["toModel"];
      if (typeof reroutedThreadId === "string" && typeof model === "string" && model.length > 0) {
        if (reroutedThreadId === threadId) {
          // 表示だけ更新する。振り替え先を settings.model に採らない（default 毎回明示で恒久化しないため）。
          this.onModel(session, model);
        } else {
          this.applySubagentModel(session, threadId, reroutedThreadId, model);
        }
      }
    }
    if (notification.method === "thread/goal/updated" && lifecycleMatchesThread) {
      const goal = codexGoalFromWire(params?.["goal"]);
      if (goal !== null && current?.threadId === threadId) {
        // 予算到達で止める turn を覚える（続く turn/completed の interrupted で中断の注記を出さない）。
        const goalTurnId = params?.["turnId"];
        if (goal.status === "budgetLimited" && typeof goalTurnId === "string" && goalTurnId.length > 0) {
          // turn/completed が届かなかった分で膨らまないよう、上限を超えたら古い記録ごと捨てる。
          if (current.budgetLimitedTurnIds.size >= BUDGET_LIMITED_TURN_IDS_CAP) {
            current.budgetLimitedTurnIds.clear();
          }
          current.budgetLimitedTurnIds.add(goalTurnId);
        }
        this.applyGoal(session, current, goal, { publishState: true });
      }
    }
    if (notification.method === "thread/goal/cleared" && lifecycleMatchesThread) {
      if (current?.threadId === threadId) this.applyGoal(session, current, null, { publishState: true });
    }
    // 子 thread の使用量で親会話のコンテキスト表示を上書きしない。
    if (notification.method === "thread/tokenUsage/updated" && lifecycleMatchesThread) {
      const tokenUsage = asRecord(params?.["tokenUsage"]);
      const last = asRecord(tokenUsage?.["last"]);
      const contextTokens = nonNegativeInteger(last?.["totalTokens"]);
      if (contextTokens !== null) {
        this.onTokenUsage(
          session,
          contextTokens,
          positiveInteger(tokenUsage?.["modelContextWindow"]),
        );
      }
    }
  }

  private finishReasoningTurn(session: string, opened: OpenThread, turnId: string): void {
    this.reasoningSummaryDelivery(opened, turnId, () => {
      if (this.open.get(session) === opened) this.publishReasoning(session, opened.reasoning.finish(turnId));
    });
  }

  private publishReasoning(session: string, messages: readonly CodexReasoningSummaryMessage[]): void {
    for (const payload of messages) this.onChatItem({ session, itemId: payload.id, payload });
  }

  /** 子 thread（サブエージェント）のモデル変更を workflow ノードへ反映する。未知の thread は無視。 */
  private applySubagentModel(
    session: string,
    threadId: string,
    childThreadId: string,
    model: string,
  ): void {
    const current = this.open.get(session);
    if (current?.threadId !== threadId) return;
    this.publishSubagentNodes(
      session,
      current,
      current.subagents.ingestThreadModel(childThreadId, model, Date.now()),
    );
  }

  private publishSubagentNodes(
    session: string,
    opened: OpenThread,
    nodes: ReturnType<CodexSubagentTracker["ingestItem"]>,
  ): void {
    for (const node of nodes) {
      const itemId = `subagent:${node.nodeId}:${opened.subagentSeq}`;
      opened.subagentSeq += 1;
      this.onChatItem({
        session,
        itemId,
        payload: { type: "subagent_node", v: PROTOCOL_V2, node },
      });
    }
  }

  private clearThreadItems(opened: OpenThread, targetThreadId: string): void {
    for (const [id, ownerThreadId] of opened.itemThreadIds) {
      if (ownerThreadId === targetThreadId) {
        opened.items.delete(id);
        opened.itemThreadIds.delete(id);
      }
    }
  }

  private requestApproval(
    session: string,
    rootThreadId: string,
    params: Record<string, unknown>,
    approval: Omit<CodexNativeApproval, "id" | "session" | "agentId" | "agentType">,
    context?: CodexAppServerRequestContext,
  ): Promise<Decision | null> {
    const requestThreadId = params["threadId"];
    return this.approvalBroker({
      id: `codex:${context?.connectionId ?? randomUUID()}:${randomUUID()}`,
      session,
      ...approval,
      ...(typeof requestThreadId === "string" && requestThreadId !== rootThreadId
        ? { agentId: requestThreadId } : {}),
    }, context);
  }

  private async handleServerRequest(
    session: string,
    rootThreadId: string,
    fallbackCwd: string,
    items: Map<string, Record<string, unknown>>,
    request: CodexAppServerRequest,
    context?: CodexAppServerRequestContext,
  ): Promise<unknown> {
    if (request.method === "item/tool/call" && asRecord(request.params)?.["tool"] === tailiiBotDynamicTool.name) {
      return botDynamicToolResponse(request.params, this.open.get(session)?.threadId, this.onTailiiBotTool);
    }
    if (
      request.method === "item/commandExecution/requestApproval" ||
      request.method === "item/fileChange/requestApproval"
    ) {
      const params = asRecord(request.params) ?? {};
      const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "unknown";
      const item = items.get(itemId);
      const command = typeof params["command"] === "string" ? params["command"] : null;
      const reason = typeof params["reason"] === "string" ? params["reason"] : null;
      const cwd = typeof params["cwd"] === "string" ? params["cwd"] : fallbackCwd;
      const isCommand = request.method === "item/commandExecution/requestApproval";
      const approvalId = params["approvalId"];
      const sandboxRetry = isCommand && typeof approvalId === "string" && approvalId.startsWith("sandbox-retry:");
      // 0.158+ は実行中の端末への入力（stdin）も同じ request で承認を求める（`kind: "writeStdin"`）。
      // 新しいコマンドの実行と見分けられるよう、ツール名と要約を分ける。
      const writesStdin = isCommand && params["kind"] === "writeStdin";
      const summary = writesStdin
        ? codexWriteStdinApprovalSummary(command, reason)
        : isCommand
          ? (command ?? (sandboxRetry ? null : reason) ?? "コマンドの実行を許可しますか？")
          : fileChangeSummary(item, reason);
      const decision = await this.requestApproval(session, rootThreadId, params, {
        tool: writesStdin ? CODEX_WRITE_STDIN_TOOL_LABEL : isCommand ? "Bash" : "Edit",
        summary,
        cwd,
        ...(sandboxRetry ? { sandboxRetry: true, ...(reason !== null ? { reason } : {}) } : {}),
        // 通知の上で許可できるかの判断に、コマンドの全文を渡すのは「そのまま実行される新しいコマンド」と分かるときだけ。
        // 実行する場所が要求に無い（会話のフォルダで代えた）・理由が付いている（サンドボックスの外での再実行など）・
        // ネットワークの許可を求めるものは渡さない（通知からは拒否だけ。push v1 §6）。
        ...(isCommand && !sandboxRetry && !writesStdin && command !== null && typeof params["cwd"] === "string" && reason === null &&
          params["networkApprovalContext"] == null ? { command } : {}),
      }, context);
      if (context?.signal.aborted) return;
      return { decision: decision === "allow" ? "accept" : "decline" };
    }

    if (request.method === "item/permissions/requestApproval") {
      const params = asRecord(request.params) ?? {};
      const permissions = asRecord(params["permissions"]);
      if (permissions === null) return { permissions: {}, scope: "turn" };
      const decision = await this.requestApproval(session, rootThreadId, params, {
        tool: "Permissions",
        summary: permissionsApprovalSummary(permissions, params["reason"]),
        cwd: typeof params["cwd"] === "string" ? params["cwd"] : fallbackCwd,
      }, context);
      if (context?.signal.aborted) return;
      return { permissions: decision === "allow" ? permissions : {}, scope: "turn" };
    }

    if (request.method === "mcpServer/elicitation/request") {
      const params = asRecord(request.params) ?? {};
      // App Server v2 では elicitation の mode・_meta・message は params 直下。
      const meta = asRecord(params["_meta"]);
      if (params["mode"] !== "form" ||
          meta?.["codex_approval_kind"] !== "mcp_tool_call") {
        return { action: "decline" };
      }
      const message = typeof params["message"] === "string" && params["message"].trim().length > 0
        ? params["message"] : "MCP ツールの呼び出しを許可しますか？";
      const decision = await this.requestApproval(session, rootThreadId, params, {
        tool: "MCP",
        summary: mcpToolApprovalSummary(message, meta["tool_params_display"]),
        pendingSummary: message,
        cwd: fallbackCwd,
      }, context);
      if (context?.signal.aborted) return;
      // accept を返すと今回の呼び出しだけが許可される。
      return { action: decision === "allow" ? "accept" : "decline" };
    }

    if (request.method === "item/tool/requestUserInput") {
      const params = asRecord(request.params) ?? {};
      const threadId = typeof params["threadId"] === "string" ? params["threadId"] : "thread";
      const rawQuestions = Array.isArray(params["questions"])
        ? params["questions"].map(asRecord).filter((value): value is Record<string, unknown> => value !== null)
        : [];
      const id = `codex-question:${threadId}:${context ? `${context.connectionId}:` : ""}${String(request.id)}`;
      const questions: QuestionPromptQuestion[] = rawQuestions.map((question) => ({
        header: typeof question["header"] === "string" ? question["header"] : "質問",
        question: typeof question["question"] === "string" ? question["question"] : "入力してください",
        multiSelect: false,
        options: Array.isArray(question["options"])
          ? question["options"].flatMap((option) => {
              const record = asRecord(option);
              const label = record?.["label"];
              if (typeof label !== "string") return [];
              return [{
                label,
                description:
                  typeof record?.["description"] === "string" ? record["description"] : "",
              }];
            })
          : [],
      }));
      const opened = this.open.get(session);
      const requestTurnId = params["turnId"];
      if (context?.signal.aborted || opened?.items !== items ||
        opened.closedQuestionThreads.has(rootThreadId) || opened.closedQuestionThreads.has(threadId) ||
        (typeof requestTurnId === "string" && (threadId === rootThreadId
          ? requestTurnId !== opened.activeTurnId
          : opened.retiredTurnIds.has(JSON.stringify([threadId, requestTurnId])))) ||
        this.pendingUserInput.has(id)) return { answers: {} };
      return new Promise((resolve) => {
        let settleReceipt: ((sent: boolean) => void) | undefined;
        const receipt = context === undefined ? undefined : new Promise<boolean>((settle) => { settleReceipt = settle; });
        const pending: PendingUserInput = {
          session, threadId, turnId: typeof requestTurnId === "string" ? requestTurnId : opened.activeTurnId,
          prompt: { session, id, questions }, questions: rawQuestions, resolve, receipt, presented: false,
        };
        this.pendingUserInput.set(id, pending);
        context?.onResponse((sent) => {
          // 未回答のまま App Server が取り消した場合も要求の Promise を片付ける。
          settleReceipt?.(sent);
          if (sent) {
            this.finishUserInput(id, pending);
          } else {
            resolve({ answers: {} });
            // 接続切断では全要求の取消に続いて onDisconnect が来る。閉じる設問を順に再提示しない。
            queueMicrotask(() => this.finishUserInput(id, pending));
          }
        });
        this.presentNextUserInput(session);
      });
    }
    if (request.method === "currentTime/read") {
      return { currentTimeAt: Math.floor(Date.now() / 1000) };
    }
    throw new Error(`unsupported Codex App Server request: ${request.method}`);
  }

  private presentNextUserInput(session: string): boolean {
    const next = [...this.pendingUserInput.values()].find((pending) => pending.session === session);
    if (next === undefined) {
      this.presentAsyncQuestions(session);
      return this.pendingAsyncQuestions.get(session)?.promptId != null;
    }
    if (next.presented) return true;
    const asyncPending = this.pendingAsyncQuestions.get(session);
    if (asyncPending !== undefined) {
      asyncPending.promptId = null;
      asyncPending.presentedEntries = [];
      asyncPending.presentedKey = null;
    }
    next.presented = true;
    this.onQuestion(next.prompt);
    return true;
  }

  private finishUserInput(id: string, pending: PendingUserInput): void {
    if (this.pendingUserInput.get(id) !== pending) return;
    this.pendingUserInput.delete(id);
    if (!pending.presented) return;
    // 次がある場合は直接差し替え、hub が設問なしとして送信待ちの入力を流す隙を作らない。
    if (!this.presentNextUserInput(pending.session)) this.onQuestionDismiss(pending.session, id);
  }

  private expireUserInputs(session: string, threadId?: string, turnId?: string | null): string | null {
    let presentedId: string | null = null;
    for (const [id, pending] of this.pendingUserInput) {
      if (pending.session !== session ||
        (threadId !== undefined && pending.threadId !== threadId) ||
        (turnId != null && pending.turnId !== turnId)) continue;
      this.pendingUserInput.delete(id);
      pending.resolve({ answers: {} });
      if (pending.presented) presentedId = id;
    }
    return presentedId;
  }

  private resolvePendingQuestionsForSession(session: string): void {
    const dismissed = this.expireUserInputs(session);
    this.expireAsyncQuestions(session);
    if (dismissed !== null) this.onQuestionDismiss(session, dismissed);
  }
}

/** 実行中の端末への入力（stdin）承認のツール名（iOS の承認カードはツール名をそのまま見出しに出す）。 */
export const CODEX_WRITE_STDIN_TOOL_LABEL = "端末への入力";

/** stdin 承認の要約に載せる入力の上限（文字）。超えた分は省略を明記する（承認カード・通知に巨大な本文を流さない）。 */
const WRITE_STDIN_INPUT_DISPLAY_LIMIT = 2000;

/**
 * stdin 承認（`kind: "writeStdin"`）の要約。App Server は `command` に
 * `shlex_join(["write_stdin", "--session-id", <端末 id>, <入力>])` を入れる（codex-rs core の
 * tools/approvals.rs → app-server bespoke_event_handling.rs）。読めれば端末 id と入力を、読めなければ
 * 生の command を出す。見た目を偽装できる文字（制御文字・C1・書式文字＝bidi 制御 / ゼロ幅・行区切り）は
 * `\u{…}` で見せる（TUI の `Input: {input:?}` = Rust Debug 相当。承認カードで中身を取り違えさせない）。
 */
export function codexWriteStdinApprovalSummary(command: string | null, reason: string | null): string {
  const words = command === null ? null : splitShellWords(command);
  const lines: string[] = [];
  if (words !== null && words[0] === "write_stdin" && words[1] === "--session-id" && words.length >= 4) {
    lines.push(`実行中の端末 ${escapeInvisible(words[2]!)} へ入力を送ります`);
    const input = words.slice(3).join(" ");
    const shown = [...input];
    const clipped = shown.length > WRITE_STDIN_INPUT_DISPLAY_LIMIT;
    const body = clipped ? shown.slice(0, WRITE_STDIN_INPUT_DISPLAY_LIMIT).join("") : input;
    lines.push(`入力: "${escapeInvisible(body, true)}"${clipped ? `…（残り ${shown.length - WRITE_STDIN_INPUT_DISPLAY_LIMIT} 文字を省略）` : ""}`);
  } else {
    lines.push("実行中の端末へ入力を送ります");
    if (command !== null) lines.push(escapeInvisible(command));
  }
  if (reason !== null && reason.trim().length > 0) lines.push(`理由: ${escapeInvisible(reason.trim())}`);
  return lines.join("\n");
}

/**
 * 見た目を偽装できる文字を `\u{…}` / `\n` 等で見せる。`quoted` は `"` と `\\` もエスケープする（引用符で
 * 囲んで見せる入力用）。対象: C0 / DEL / C1 制御文字、書式文字（\p{Cf}: bidi 制御・ゼロ幅・BOM 等）、
 * 行区切り U+2028 / U+2029。
 */
function escapeInvisible(text: string, quoted = false): string {
  let result = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (char === "\n") result += "\\n";
    else if (char === "\r") result += "\\r";
    else if (char === "\t") result += "\\t";
    else if (quoted && (char === "\"" || char === "\\")) result += `\\${char}`;
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || /\p{Cf}/u.test(char)) {
      result += `\\u{${code.toString(16)}}`;
    } else {
      result += char;
    }
  }
  return result;
}

/**
 * POSIX shell の単語分割（クォートと `\` だけ。展開はしない）。閉じていないクォートは null。
 * `shlex_join` の出力（単語をシングル / ダブルクォートで包む）を元の単語列へ戻すのに使う。
 */
export function splitShellWords(text: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === " " || char === "\t" || char === "\n") {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      index += 1;
      continue;
    }
    inWord = true;
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return null;
      current += text.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === "\"") {
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index]!;
        if (inner === "\"") {
          closed = true;
          index += 1;
          break;
        }
        if (inner === "\\" && index + 1 < text.length && "$`\"\\\n".includes(text[index + 1]!)) {
          if (text[index + 1] !== "\n") current += text[index + 1];
          index += 2;
          continue;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= text.length) return null;
      if (text[index + 1] !== "\n") current += text[index + 1];
      index += 2;
      continue;
    }
    current += char;
    index += 1;
  }
  if (inWord) words.push(current);
  return words;
}

/** rollout の event_msg(user_message / agent_message) と同じ表示範囲へ写像する。 */
export function codexItemToChatOutput(item: Record<string, unknown>): ControlMessage | null {
  const id = item["id"];
  const type = item["type"];
  if (typeof id !== "string" || id.length === 0) return null;
  if (type === "userMessage") {
    const content = item["content"];
    if (!Array.isArray(content)) return null;
    const text = content.flatMap((part) => {
      const record = asRecord(part);
      return record?.["type"] === "text" && typeof record["text"] === "string"
        ? [record["text"] as string]
        : [];
    }).join("\n");
    if (text.length === 0) return null;
    // 非同期質問への回答（封筒）は `> 質問\n\n回答` で見せる（rollout 経路と同じ写像）。
    const displayText = codexAsyncQuestionReplyDisplayText(text) ?? text;
    // iOS の楽観バブルと rollout の client_id に合わせ、添付サムネのアンカーも一致させる。
    const clientId = item["clientId"];
    const streamId = typeof clientId === "string" && clientId.length > 0
      ? `codex-user-${clientId}` : `codex-item-${id}`;
    return { type: "chat_output", v: PROTOCOL_V1, streamId,
      role: "user", text: displayText, eof: true };
  }
  if (type === "agentMessage") {
    const phase = item["phase"];
    if (!isVisibleCodexMessagePhase(phase)) return null;
    const text = item["text"];
    if (typeof text !== "string" || text.length === 0) return null;
    return { type: "chat_output", v: PROTOCOL_V1, streamId: `codex-item-${id}`,
      role: "assistant", text, eof: true };
  }
  if (type === "plan") {
    // プランモードの提案プラン（codex-plan-mode）。rollout の item_completed/Plan と同じ streamId / 本文。
    const text = item["text"];
    return typeof text === "string" ? codexPlanChatOutput(id, text) : null;
  }
  return null;
}

export interface CodexReasoningHistory {
  reasoningHistory: CodexReasoningSummaryMessage[];
  legacyReasoningTurnIds: Set<string>;
  reasoningCompletedAt?: ReadonlyMap<string, number>;
}

export function codexReasoningHistory(
  threadId: string, items: readonly Record<string, unknown>[],
): CodexReasoningHistory {
  const reasoningHistory: CodexReasoningSummaryMessage[] = [];
  const legacyReasoningTurnIds = new Set<string>();
  const reasoningCompletedAt = new Map<string, number>();
  let pending: CodexReasoningSummaryMessage[] = [];
  for (const item of items) {
    const id = item["id"];
    const turnId = codexItemTurnId(item);
    if (item["type"] === "reasoning" && typeof id === "string" && id.length > 0 &&
      turnId !== null && !isCodexReasoningSummarySuppressed(threadId, turnId)) {
      if (isCodexLegacyHistoryItem(item)) legacyReasoningTurnIds.add(turnId);
      const summary = item["summary"];
      const row = codexReasoningSummaryMessage(threadId, turnId, id, Array.isArray(summary) ? summary : [], "complete");
      if (row.paragraphs.length > 0) {
        const at = codexItemCompletedAtMs(item) ?? codexThreadIdTimestampMs(turnId);
        if (at !== null) reasoningCompletedAt.set(row.id, at);
        reasoningHistory.push(row);
        pending.push(row);
      }
    } else if (pending.length > 0) {
      const output = codexItemToChatOutput(item);
      const anchor = output?.type === "chat_output" ? output.streamId : codexItemToolActivities(item)[0]?.id;
      if (anchor !== undefined) {
        for (const row of pending) row.beforeStreamId = anchor;
        pending = [];
      }
    }
  }
  return { reasoningHistory, legacyReasoningTurnIds, reasoningCompletedAt };
}

export function chatContentKey(payload: ControlMessage): string | null {
  // tool_activity は live（App Server item）と rollout（response_item / patch_apply_end）の
  // 両系統から同じ内容で生成される。id は系統間で一致しないため内容キーで照合する。
  if (payload.type === "tool_activity") {
    return toolActivityContentKey(payload.activity);
  }
  const noticeKey = codexSystemNoticeContentKey(payload);
  if (noticeKey !== null) return noticeKey;
  if (payload.type !== "chat_output" || (payload.role !== "user" && payload.role !== "assistant")) {
    return null;
  }
  return `${payload.role}\u0000${payload.text}`;
}

/** 承認できる人が居るか（Claude の hook と同じ判定: Bot の承認の許可か、承認の通知を受ける端末）。読めなければ居る扱い。 */
function defaultApproverAvailable(): boolean {
  if (botMayApprove()) return true;
  try {
    return new PushDeviceStore().list().some((device) => device.prefs.approval);
  } catch {
    return true;
  }
}

/**
 * App Server approval を既存 iPhone serve channel へ流し、同じ id の決定だけを待つ。承認の受け渡し口
 * （`approvalMailbox.ts`。`tailii-host ops chat approve`）にも同じ承認を置き、早い方で決める。
 * アプリにつながれない・切れたときも Claude の hook と同じく期限まで待ち、一覧の「承認待ち」と通知で知らせる
 * （`pending` の出来事を hub が受ける）。コマンドが始めた会話で承認できる人が居なければ、待たずに拒否する。
 */
export async function requestCodexApprovalViaBroker(
  approval: CodexNativeApproval,
  options: {
    decisionTimeoutMs?: number;
    /** 受け渡し口のベース（null で使わない。既定 `~/.tailii/approvals`）。 */
    approvalsBase?: string | null;
    approvalsPollMs?: number;
    /**
     * 承認できる人が居るか（通知を受ける端末か Bot の承認の許可）。コマンドが始めた会話（`s-cli…`）で、アプリにつながらず
     * 居なければ待たずに拒否する（Claude の hook と同じ。誰にも知らされないまま期限まで止めない）。
     */
    approverAvailable?: () => boolean;
    signal?: AbortSignal | undefined;
    onResponse?: CodexAppServerRequestContext["onResponse"] | undefined;
    onApprovalEvent?: CodexNativeTurnControllerOptions["onApprovalEvent"];
  } = {},
): Promise<Decision | null> {
  if (options.signal?.aborted) return null;
  const pendingSummary = approval.pendingSummary ?? approval.summary;
  const retry = {
    ...(approval.sandboxRetry === true ? { sandboxRetry: true as const } : {}),
    ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
  };
  const deadline = Date.now() + (options.decisionTimeoutMs ?? 540_000);
  const base = options.approvalsBase === undefined ? defaultApprovalsBase() : options.approvalsBase;
  const stop = new AbortController();
  let socket: net.Socket | null = null;
  let acknowledgeApp: ((sent: boolean) => void) | undefined;
  let decidedBy: "cli" | "app" | "timeout" = "timeout";
  let decision: Decision = "deny";
  let withdraw!: () => void;
  const withdrawn = new Promise<null>((resolve) => { withdraw = () => resolve(null); });
  options.signal?.addEventListener("abort", withdraw, { once: true });
  if (base !== null) {
    writePendingApproval({
      id: approval.id, session: approval.session, tool: approval.tool, summary: pendingSummary, cwd: approval.cwd,
      atMs: Date.now(), pid: process.pid,
      ...retry,
      ...(approval.agentId !== undefined ? { agentId: approval.agentId } : {}),
      ...(approval.agentType !== undefined ? { agentType: approval.agentType } : {}),
    }, base);
  }
  const emitApprovalEvent = (event: Omit<CodexApprovalEvent, "session" | "id">): void => {
    try { options.onApprovalEvent?.({ session: approval.session, id: approval.id, ...event }); }
    catch { /* 承認の決着には影響させない。 */ }
  };
  emitApprovalEvent({ event: "request", tool: approval.tool, ...retry });
  const fromMailbox: Promise<Decision | null> = base === null
    ? new Promise<null>(() => {})
    : waitForMailboxDecision(approval.session, approval.id, deadline, stop.signal, {
      base, ...(options.approvalsPollMs !== undefined ? { intervalMs: options.approvalsPollMs } : {}),
    }).then((record) => record?.decision ?? null);
  // アプリへの要求。会話を開いていない・切れたときもすぐ拒否せず、期限まで同じ承認チャネルへつなぎ直しを続ける
  // （Claude の承認と同じ。通知の「許可 / 拒否」は短い接続でこの承認チャネルを開き、同じ id の要求を待って答える。
  // 会話を開き直せば、そこへ同じ id で送り直す）。届けられない間は一覧の「承認待ち」と背景の通知で 1 回知らせる。
  // 以前はアプリの会話だけ 10 秒でつながらなければ拒否していたため、会話を開かずに動くタスクの承認は誰も答えられないまま
  // 「rejected by user」で拒否され、作業が進まなかった（2026-12-03）。
  let announced = false;
  const announce = (): void => {
    if (announced || stop.signal.aborted) return;
    announced = true;
    emitApprovalEvent({
      event: "pending", tool: approval.tool, summary: pendingSummary, cwd: approval.cwd,
      ...retry,
      ...(approval.command !== undefined ? { command: approval.command } : {}),
    });
  };
  let noApprover = false;
  const fromApp = (async (): Promise<Decision | null> => {
    const socketPath = resolveSocketPath(approval.session);
    let firstAttempt = true;
    for (;;) {
      do {
        if (stop.signal.aborted) return null;
        const connected = await connectSocket(socketPath, deadline, stop.signal);
        // 待っている間に決まった（受け渡し口）なら、決まった後の承認をアプリへ送らない。
        if (connected !== null && stop.signal.aborted) {
          connected.destroy();
          return null;
        }
        socket = connected;
        if (socket !== null) break;
        if (firstAttempt && isCliSession(approval.session) && !(options.approverAvailable ?? defaultApproverAvailable)()) {
          noApprover = true;
          return "deny";
        }
        firstAttempt = false;
        announce();
        await abortableSleep(Math.min(200, Math.max(0, deadline - Date.now())), stop.signal);
      } while (Date.now() <= deadline);
      if (socket === null) return null;
      firstAttempt = false;
      const decided = await waitAppDecision(socket, approval, deadline);
      if (decided !== null) {
        socket = null;
        if (stop.signal.aborted) {
          decided.acknowledge(false);
          return null;
        }
        acknowledgeApp = decided.acknowledge;
        return decided.decision;
      }
      // アプリが切れた（会話を閉じた・通信が切れた）か、期限が来た。期限なら時間切れ（null）として拒否に倒す。
      socket = null;
      if (Date.now() >= deadline) return null;
      announce();
      await abortableSleep(Math.min(200, Math.max(0, deadline - Date.now())), stop.signal);
    }
  })();
  try {
    const first = await Promise.race([
      withdrawn,
      fromMailbox.then((value) => ({ by: "cli" as const, value })),
      fromApp.then((value) => ({ by: "app" as const, value })),
    ]);
    if (first === null || options.signal?.aborted) return null;
    if (first.value !== null && !noApprover) {
      decidedBy = first.by;
      decision = first.value;
    }
    return decision;
  } finally {
    options.signal?.removeEventListener("abort", withdraw);
    stop.abort();
    const opened = socket as net.Socket | null;
    opened?.destroy();
    const finish = (sent: boolean): void => {
      acknowledgeApp?.(sent && decidedBy === "app");
      const outcome = sent ? { decision, by: decidedBy } : undefined;
      if (base !== null) removePendingApproval(approval.session, approval.id, base, outcome);
      emitApprovalEvent({ event: "resolved", ...outcome });
    };
    if (options.signal?.aborted) finish(false);
    else if (options.onResponse === undefined) finish(true);
    else options.onResponse(finish);
  }
}

/**
 * アプリの承認チャネルで同じ id の決定を待つ。期限と切断は「決めていない（null）」（呼び手が期限を見て、つなぎ直すか拒否する）。
 * App Server に応答を渡した時点で `approval_decision_result: applied` を返す。
 */
function waitAppDecision(
  socket: net.Socket,
  approval: CodexNativeApproval,
  deadline: number,
): Promise<{ decision: Decision; acknowledge: (sent: boolean) => void } | null> {
  const request = encodeControlMessage({
    type: "approval_request",
    v: PROTOCOL_V1,
    id: approval.id,
    tool: approval.tool,
    summary: approval.summary,
    cwd: approval.cwd,
    ...(approval.sandboxRetry === true ? { sandboxRetry: true } : {}),
    ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
    ...(approval.agentId !== undefined ? { agentId: approval.agentId } : {}),
    ...(approval.agentType !== undefined ? { agentType: approval.agentType } : {}),
  });
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (decision: Decision | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (decision === null) {
        socket.destroy();
        resolve(null);
        return;
      }
      socket.removeListener("data", onData);
      resolve({
        decision,
        acknowledge(sent) {
          if (sent) replyDecisionApplied(socket, approval.id);
          closeAfterReply(socket);
        },
      });
    };
    // 期限は「決めていない（null）」で返し、呼び手が時間切れの拒否として記録する（アプリで決めたとは記録しない）。
    const timer = setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      while (true) {
        const index = buffer.indexOf("\n");
        if (index < 0) break;
        const line = buffer.slice(0, index).replaceAll("\r", "");
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          const message = decodeControlMessage(line);
          if (message.type === "approval_decision" && message.id === approval.id) {
            finish(message.decision);
            return;
          }
        } catch {
          // channel_hello 以外の壊れた行も無視し、正しい決定を待つ。
        }
      }
    };
    socket.on("data", onData);
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(null));
    socket.write(request + "\n");
  });
}

function connectSocket(socketPath: string, deadline: number, signal: AbortSignal): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (value: net.Socket | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (value === null) socket.destroy();
      resolve(value);
    };
    const abort = (): void => finish(null);
    const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => finish(socket));
    socket.once("error", abort);
    if (signal.aborted) abort();
  });
}

function fileChangeSummary(item: Record<string, unknown> | undefined, reason: string | null): string {
  const changes = item?.["changes"];
  if (Array.isArray(changes)) {
    const paths = changes
      .map((change) => asRecord(change)?.["path"])
      .filter((value): value is string => typeof value === "string")
      .slice(0, 4);
    if (paths.length > 0) return `ファイル変更: ${paths.join(", ")}`;
  }
  return reason ?? "ファイルの変更を許可しますか？";
}

function permissionsApprovalSummary(permissions: Record<string, unknown>, reason: unknown): string {
  const lines = ["このターンの追加権限"];
  if (asRecord(permissions["network"])?.["enabled"] === true) lines.push("ネットワークアクセス");
  const fileSystem = asRecord(permissions["fileSystem"]);
  const accessLabels: Record<string, string> = { read: "読み取り", write: "書き込み", deny: "拒否" };
  const entries = fileSystem?.["entries"];
  if (Array.isArray(entries)) {
    for (const rawEntry of entries) {
      const entry = asRecord(rawEntry);
      const access = entry?.["access"];
      const path = asRecord(entry?.["path"]);
      if ((access !== "read" && access !== "write" && access !== "deny") || path === null) continue;
      const special = asRecord(path["value"]);
      const target = path["type"] === "special"
        ? [special?.["path"] ?? special?.["kind"], special?.["subpath"]].filter(Boolean).join("/")
        : path["path"] ?? path["pattern"];
      if (typeof target === "string") lines.push(`${accessLabels[access]}: "${escapeInvisible(target, true)}"`);
    }
  } else {
    // Codex は entries が無い場合だけ、旧形式の read / write を使う。
    for (const access of ["read", "write"]) {
      const paths = fileSystem?.[access];
      if (!Array.isArray(paths)) continue;
      for (const path of paths) {
        if (typeof path === "string") lines.push(`${accessLabels[access]}: "${escapeInvisible(path, true)}"`);
      }
    }
  }
  const depth = fileSystem?.["globScanMaxDepth"];
  if (typeof depth === "number") lines.push(`パターン探索の深さ: ${depth}`);
  if (typeof reason === "string" && reason.trim().length > 0) lines.push(`理由: ${escapeInvisible(reason.trim())}`);
  return lines.join("\n");
}

function mcpToolApprovalSummary(message: string, displayArgs: unknown): string {
  if (!Array.isArray(displayArgs)) return message;
  const lines = [message];
  for (const rawArg of displayArgs) {
    const arg = asRecord(rawArg);
    const displayName = arg?.["display_name"];
    const name = typeof displayName === "string" && displayName.trim().length > 0 ? displayName : arg?.["name"];
    if (typeof name !== "string" || arg?.["value"] === undefined) continue;
    const value = JSON.stringify(arg["value"]);
    lines.push(`${escapeInvisible(name)}: ${escapeInvisible(value)}`);
  }
  return lines.join("\n");
}

/** `turn/completed` の turn から終わり方を読む（未知の status は完了扱いにしない = push しない）。 */
function codexTurnOutcome(turn: Record<string, unknown> | null): CodexTurnOutcome | undefined {
  const status = turn?.["status"];
  const turnId = typeof turn?.["id"] === "string" && turn["id"].length > 0 ? turn["id"] : undefined;
  if (status !== "completed" && status !== "failed" && status !== "interrupted") return undefined;
  const error = turn?.["error"];
  const errorMessage = status === "failed" ? turnErrorMessage(error) : null;
  return {
    status,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(status === "failed" ? codexTurnError(error) : {}),
    ...(errorMessage !== null ? { errorMessage } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveInteger(value: unknown): number | null {
  const integer = nonNegativeInteger(value);
  return integer !== null && integer > 0 ? integer : null;
}
