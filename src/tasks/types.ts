import type { ApiAgentBudget, ApiAgentConfig } from "../protocol/messages.js";
import { KNOWN_MODES } from "../shared/permissionMode.js";

export const TASK_PRIORITIES = ["highest", "high", "medium", "low"] as const;
export const TASK_STATUSES = [
  "draft", "queued", "starting", "running", "attention", "deferred",
  "completed", "acknowledged", "failed", "cancelled",
] as const;
export const TASK_ORIGINS = ["app", "command", "bot", "manager"] as const;
export const TASK_OPERATION_ORIGINS = [...TASK_ORIGINS, "tailii-bot", "ops"] as const;
export const TASK_ACTIONS = ["start_now", "hold", "resume", "cancel", "retry", "archive", "approve", "reopen", "complete_manually", "return_to_review", "return_to_hold"] as const;
export const TASK_CONFIRMATIONS = ["none", "self", "manager"] as const;
export const TASK_OUTCOMES = ["success", "interrupted", "error", "budget_reached"] as const;
export const TASK_NOTIFICATION_MODES = ["all", "attention_only"] as const;
export const TASK_CODEX_SANDBOXES = ["read-only", "workspace-write", "danger-full-access"] as const;
export type TaskCodexSandbox = typeof TASK_CODEX_SANDBOXES[number];
export type TaskCodexConversationPolicy = { kind: "work"; sandbox?: TaskCodexSandbox } | { kind: "review" };
export const REVIEW_DEADLINE_MS = 10 * 60_000;

export type TaskPriority = typeof TASK_PRIORITIES[number];
export type TaskStatus = typeof TASK_STATUSES[number];
export type TaskOrigin = typeof TASK_ORIGINS[number];
export type TaskAction = typeof TASK_ACTIONS[number];
export type TaskConfirmation = typeof TASK_CONFIRMATIONS[number];
export type TaskOutcome = typeof TASK_OUTCOMES[number];

export interface TaskOperationContext {
  origin: typeof TASK_OPERATION_ORIGINS[number];
  requestId: string;
}

export interface TaskProject {
  path: string;
  kind: "git" | "directory";
}

type SubscriptionTaskExecution = { model?: string; permissionMode: typeof KNOWN_MODES[number]; budget?: never; keySource?: never };
export type TaskExecution =
  | (SubscriptionTaskExecution & { method: "claude"; effort?: ApiAgentConfig["effort"] })
  | (SubscriptionTaskExecution & { method: "codex"; effort?: string; codexSandbox?: TaskCodexSandbox })
  | { method: "claude_api"; model: string; permissionMode: ApiAgentConfig["permissionMode"]; budget: ApiAgentBudget;
      keySource?: ApiAgentConfig["keySource"]; effort?: ApiAgentConfig["effort"] }
  | { method: "api_single"; provider: "claude" | "openai"; model: string; permissionMode: "default"; budgetCents: number;
      budget?: never; keySource?: ApiAgentConfig["keySource"]; effort?: never };

/** Codex の工数を継承すると persistent で始まる可能性があるため、明示指定と同じ実行時間を確保する。 */
export function taskReviewRunBudgetMs(execution: TaskExecution): number {
  const mayRunPersistent = execution.method === "codex" && (execution.effort === undefined || execution.effort === "persistent");
  return REVIEW_DEADLINE_MS + (mayRunPersistent ? 24 * 60 * 60_000 : 0);
}

export interface TaskManagerSettings {
  enabled: boolean;
  presetId?: string;
  fallbackPresetId?: string;
  authority: "propose" | "delegate";
  whenUnavailable: "self" | "pass" | "wait";
  external?: boolean;
  memo?: string;
}

export const isPaidTask = (method: TaskExecution["method"]): method is "claude_api" | "api_single" =>
  method === "claude_api" || method === "api_single";

export interface TaskPreset {
  id: string;
  name: string;
  execution: TaskExecution;
}

export interface TaskAutoMerge {
  enabled: boolean;
  onConflict: "stop" | "resolve";
  method: "merge" | "squash";
  endAfter: boolean;
}

export const DEFAULT_TASK_AUTO_MERGE: Readonly<TaskAutoMerge> = {
  enabled: false, onConflict: "stop", method: "merge", endAfter: true,
};

export interface TaskProjectOverride {
  reviewCards?: boolean;
  autoMerge?: TaskAutoMerge;
  projectPath: string;
  limit?: number;
  defaultPresetId?: string;
  defaultConfirmation?: TaskConfirmation;
  manager?: TaskManagerSettings;
  tailiiBotId?: string | null;
}

export interface TaskBotAssignment {
  projectPath: string;
  botId: string | null;
  copy?: boolean;
  confirmProvider?: boolean;
  includeMissionProjects?: boolean;
}

export interface TaskMissionSummary {
  id: string;
  name: string;
  purpose: string;
  status: "draft" | "active" | "closed";
  projectPaths: string[];
  taskIds: string[];
  completedCount: number;
  totalCount: number;
  hasFailedTasks: boolean;
  /** 一覧で選んだプロジェクトの中の数（下書きを除く登録数と、完了・確認済みの数）。終わったタスクを区切って返すため host が数える。 */
  projectTotalCount?: number;
  projectCompletedCount?: number;
}

/** 指示文の末尾に付ける定型文。 */
export interface TaskPromptTemplate {
  id: string;
  name: string;
  text: string;
}

export interface TaskPromptAppendixSettings {
  templates: TaskPromptTemplate[];
  /** 既定の定型文。新しいタスクに付ける項目。 */
  defaultTemplateId: string | null;
  /** 付け方の指定が無い新しいタスク（アプリの旧版・コマンド・bot の提案を含む）に既定の定型文を付ける。 */
  appendToNewTasks: boolean;
}

/** タスク・繰り返し予定に保存する、定型文の写し。定型文を後で変えても登録済みの分は変えない。 */
export interface TaskPromptAppendix {
  text: string;
  templateId?: string;
}

export const TASK_PROMPT_TEMPLATE_LIMIT = 50;
export const TASK_PROMPT_TEMPLATE_NAME_LIMIT = 80;
export const TASK_PROMPT_APPENDIX_TEXT_LIMIT = 4_000;
export const STANDARD_TASK_PROMPT_TEMPLATE: TaskPromptTemplate = {
  id: "standard",
  name: "規定メッセージ",
  text: [
    "実装後、私に聞かずに次まで進めてください。",
    "1. セルフレビュー修正ループ指示が無くなるまで回す",
    "2. 直している間は関係するテストだけ流し、全件は最後に1回",
    "3. コミットする（push はしない）",
    "4. 最後の応答は「判定: 合格 / 要確認」「理由」「コミット」だけ",
  ].join("\n"),
};

export function defaultTaskPromptAppendixSettings(): TaskPromptAppendixSettings {
  return { templates: [{ ...STANDARD_TASK_PROMPT_TEMPLATE }], defaultTemplateId: STANDARD_TASK_PROMPT_TEMPLATE.id, appendToNewTasks: false };
}

/** タスクの種別。ID は固定で、表示名はアプリが持つ（host はコマンドと確認への指示のために同じ名前を持つ）。 */
export const TASK_KINDS = ["feature", "fix", "improve", "cleanup", "investigate", "design", "upstream"] as const;
export type TaskKind = typeof TASK_KINDS[number];
export const TASK_KIND_INSTRUCTION_LIMIT = 4_000;
export const TASK_KIND_NAMES: Readonly<Record<TaskKind, string>> = {
  feature: "追加", fix: "修正", improve: "改善", cleanup: "整理", investigate: "調査", design: "設計", upstream: "追随",
};
/** マネージャー・bot・agent-guide に渡す、種別の中身の短い説明。 */
export const TASK_KIND_SUMMARIES: Readonly<Record<TaskKind, string>> = {
  feature: "新しい機能・画面・コマンドを足す",
  fix: "不具合を直す（今の動きが期待や設計書と違う）",
  improve: "動いているものを良くする（使い勝手・見た目・速さ・文言）",
  cleanup: "利用者から見える動きを変えずに、作りを直す・消す",
  investigate: "ファイルを変えずに調べて報告する",
  design: "設計書・下絵を書く。実装はしない",
  upstream: "外の道具や依存の更新に合わせる",
};
/** マネージャーと bot への指示に載せる、種別の ID と中身の一覧。 */
export const TASK_KIND_GUIDE = TASK_KINDS.map((id) => `${id}（${TASK_KIND_NAMES[id]}: ${TASK_KIND_SUMMARIES[id]}）`).join("、");

/** 提案の JSON の種別。知らない値・形は捨てて種別なしにする。 */
export function proposalTaskKind(value: unknown): TaskKind | undefined {
  return TASK_KINDS.find((id) => id === value);
}

export const DEFAULT_TASK_KIND_INSTRUCTIONS: Readonly<Record<TaskKind, string>> = {
  feature: "関係する設計書があれば先に読む。作った内容に合わせて設計書も直す。",
  fix: "直す前に、再現の手順と原因を確かめる。症状を隠すのではなく原因を直し、同じ不具合を捕まえるテストを足す。最後に原因と直し方を短く書く。",
  improve: "変える所と変えない所を先にはっきりさせる。最後に、変える前と後の違いを短く書く。",
  cleanup: "利用者から見える動きは変えない。消す前に、使っている所が無いことを検索で確かめる。動きが変わりそうな所は手を付けずに報告する。",
  investigate: "ファイルは変えない（コミットもしない）。分かったこと・根拠（ファイルと行、実行したコマンドと結果）・分からなかったことを分けて報告する。直し方の案があれば最後に添える。",
  design: "設計書を書く。実装はしない。決めきれない点は推奨を添えて「決めること」にまとめる。",
  upstream: "先に変更履歴を読み、影響する所を洗い出してから直す。最後に、対応した版と、対応しなかった変更とその理由を書く。",
};

/**
 * 種別ごとの既定。指示以外の欄は省略で「自動」（種別が無いときと同じ決め方）。
 * `appendixTemplateId` は省略で全体の設定に従い、`null` で付けない。
 */
export interface TaskKindSettings {
  id: TaskKind;
  instruction: string;
  appendixTemplateId?: string | null;
  presetId?: string;
  createWorktree?: boolean;
  confirmation?: TaskConfirmation;
  codexSandbox?: TaskCodexSandbox;
}

export function defaultTaskKindSettings(): TaskKindSettings[] {
  return TASK_KINDS.map((id): TaskKindSettings => {
    const instruction = DEFAULT_TASK_KIND_INSTRUCTIONS[id];
    switch (id) {
      case "cleanup": return { id, instruction, confirmation: "self" };
      case "investigate": return { id, instruction, appendixTemplateId: null, createWorktree: false, codexSandbox: "read-only" };
      case "design": return { id, instruction, appendixTemplateId: null };
      default: return { id, instruction };
    }
  });
}

/** 7 件そろった設定にする。旧い設定・未知の ID・足りない ID を補う（保存済みの設定を読むとき用）。 */
export function normalizeTaskKindSettings(value: readonly TaskKindSettings[] | undefined): TaskKindSettings[] {
  const defaults = defaultTaskKindSettings();
  if (value === undefined) return defaults;
  return defaults.map((entry) => value.find(({ id }) => id === entry.id) ?? entry);
}

export function taskKindSettingsFor(settings: TaskSettings, kind: TaskKind): TaskKindSettings {
  return normalizeTaskKindSettings(settings.kinds).find(({ id }) => id === kind)!;
}

export const TASK_WORKTREE_MODES = ["auto", "on", "off"] as const;

export interface TaskSettings {
  globalLimit: number;
  globalLimitMode?: "manual" | "auto";
  minPlanRemainingPercent?: number;
  dailyBudgetUsd?: number;
  dailySummaryMinute?: number | null;
  manager?: TaskManagerSettings;
  defaultProjectLimit: number;
  /** この欄のない旧 hub ではプロジェクトの上限から決める。 */
  defaultWorktreeMode?: typeof TASK_WORKTREE_MODES[number];
  projectOverrides: TaskProjectOverride[];
  presets: TaskPreset[];
  defaultPresetId: string | null;
  notificationMode: typeof TASK_NOTIFICATION_MODES[number];
  notifyWhenQueueEnds: boolean;
  retryLimit: number;
  countManualSessions: boolean;
  yieldAttentionSlots: boolean;
  attentionTimeoutMs: number;
  paused: boolean;
  /** 旧 hub の設定には無い。読み込みと既定値で補う。 */
  promptAppendix?: TaskPromptAppendixSettings;
  /** 種別ごとの既定（7 件）。旧 hub の設定には無い。読み込みと既定値で補う。 */
  kinds?: TaskKindSettings[];
  /**
   * `tailii-host ops task` から、ツール承認を迂回する実行設定（auto・Codex の「制限なし」など）のタスクを扱ってよいか。
   * 既定はオフ。アプリからだけ変えられる。旧 hub の設定には無い（欄があることが対応の印）。
   */
  opsApprovalBypass?: boolean;
  /** 設定の読み出しで返す対応の印。 */
  supportsProjectConfirmation?: boolean;
}

export function defaultTaskSettings(): TaskSettings {
  return {
    globalLimit: 2,
    defaultProjectLimit: 1,
    defaultWorktreeMode: "auto",
    projectOverrides: [],
    presets: [],
    defaultPresetId: null,
    notificationMode: "attention_only",
    notifyWhenQueueEnds: true,
    retryLimit: 3,
    countManualSessions: true,
    yieldAttentionSlots: true,
    attentionTimeoutMs: 10 * 60_000,
    paused: false,
    opsApprovalBypass: false,
    promptAppendix: defaultTaskPromptAppendixSettings(),
    kinds: defaultTaskKindSettings(),
  };
}

/** 未知の理由も受け取れるように、コードと表示用の値は独立させる。 */
export interface TaskReason {
  code: string;
  values?: Record<string, string | number | boolean>;
}

export interface TaskAttention {
  code: string;
  sinceMs: number;
}

export interface TaskFailure {
  code: string;
  attempt: number;
  atMs: number;
}

export interface RemovedTaskDependency {
  taskId: string;
  title: string;
  result: "satisfied" | "failed";
  worktreePath?: string;
  previousWorktreePaths?: string[];
}

/** 自動取り込みで指示を送る直前の Git の状態。再起動後の検証に用いる。 */
export interface TaskMergeCheckpoint {
  target: string;
  targetHead: string;
  sourceHead: string;
  sourcePath: string;
  repoRoot: string;
  branch: string;
  aheadCount: number;
  targetLocation: { kind: "main" | "worktree" | "none"; path?: string; name?: string };
  conflictPaths?: string[];
  conflictCount?: number;
}

export type TaskMergeFailure = { error: string }
  & Pick<TaskMergeResult, "paths" | "pathCount" | "targetName" | "targetPath">;

export interface TaskMergeResult {
  target: string;
  aheadCount: number;
  state?: "queued" | "running" | "merged" | "failed";
  busy?: string;
  canQueue?: boolean;
  auto?: boolean;
  error?: string;
  paths?: string[];
  pathCount?: number;
  targetPath?: string;
  targetName?: string;
  commit?: string;
  commitCount?: number;
  mergedAtMs?: number;
  endedAtMs?: number;
  resolvedPaths?: string[];
  resolvedCount?: number;
}

export interface TaskResultInfo {
  replyPreview?: string;
  replyText?: string;
  merge?: TaskMergeResult;
  git?: { uncommitted: number; unmergedCommits: number };
  costUsd?: number;
  unconfirmedCosts?: number;
}

/** 確認のやり取りの 1 件。今の判断（reviewNote）が上書き・消去されても、ここには残る。 */
export interface TaskReviewEntry {
  atMs: number;
  /** この判断・指摘が対象にした試行。 */
  attempt: number;
  by: "bot" | "verifier" | "manager" | "user";
  /** 担当の bot の名前。 */
  name?: string;
  verdict?: "pass" | "redo" | "ask";
  note: string;
}
export const TASK_REVIEW_HISTORY_LIMIT = 20;

export interface TaskInfo {
  reviewCards?: boolean;
  id: string;
  title: string;
  cwd: string;
  project: TaskProject;
  priority: TaskPriority;
  order: number;
  execution: TaskExecution;
  executionBotId?: string;
  createWorktree: boolean;
  inheritWorktreeFrom?: string | null;
  worktreePath?: string;
  worktreePresent?: boolean;
  dependsOn: string[];
  exclusiveTag?: string;
  notBeforeMs?: number;
  notifyOnCompletion?: boolean;
  confirmation: TaskConfirmation;
  autoMerge?: TaskAutoMerge;
  confirmedAtMs?: number;
  confirmedBy?: "self" | "manager";
  /** 手動で完了したときに確認した自動取り込み元。null はワークツリーなし。 */
  manualCompletionWorktree?: string | null;
  /** 自動取り込みの失敗を利用者が手動で完了にした時刻。この試行では自動で取り込み直さない。次の試行で消える。 */
  mergeFailureCompletedAtMs?: number;
  status: TaskStatus;
  reason?: TaskReason;
  attention?: TaskAttention;
  startNow?: boolean;
  attempt: number;
  lastFailure?: TaskFailure;
  sessionName?: string;
  sessionId?: string;
  createdAtMs: number;
  startedAtMs?: number;
  endedAtMs?: number;
  outcome?: TaskOutcome;
  createdBy: TaskOrigin;
  requestId: string;
  scheduleId?: string;
  scheduleOccurrenceMs?: number;
  result?: TaskResultInfo;
  verificationPresetId?: string;
  reviewRounds?: number;
  reviewNote?: string;
  /** 確認のやり取りの履歴（古い順・最新 20 件）。詳細にだけ載せる。 */
  reviewHistory?: TaskReviewEntry[];
  reviewTaskIds?: string[];
  reviewKind?: "manager" | "verifier";
  reviewPending?: boolean;
  reviewOrigin?: string;
  missionId?: string;
  missionName?: string;
  missionClosed?: boolean;
  proposedByBotId?: string;
  proposedByBotName?: string;
  proposalConversationId?: string;
  reviewBotId?: string;
  reviewBotName?: string;
  crossProjectDependencyIds?: string[];
  /** 送るときに指示文の後ろへ足す定型文。`prompt` は本文だけを持つ。 */
  promptAppendix?: TaskPromptAppendix;
  /** 種別。種別なしは省略。 */
  kind?: TaskKind;
  /** 送るときに本文と定型文の間へ足す、種別の指示の写し。付けないときは省略。 */
  kindInstruction?: string;
}

export interface Task extends TaskInfo {
  /** 失敗を確認待ちへ戻したときに記録した作業先。承認時まで保持する。 */
  returnedToReviewWorktree?: string;
  /** 利用者が失敗から保留へ戻した。 */
  returnedToHold?: boolean;
  /** カードの記録とタスクの判断を同じタスク保存で確定する。 */
  reviewCardDecisions?: string[];
  reviewCardReopen?: boolean;
  reviewCardRequest?: {
    deliveryId: string;
    attempt: number;
    sessionName: string;
    sessionId: string;
    completedTask: boolean;
    creating: boolean;
  };
  reviewCardRequestIds?: string[];
  prompt: string;
  /** 旧 task add と作成依頼の名前空間を分ける。 */
  opsCreated?: boolean;
  /**
   * タスクの設定（差し戻し・会話のあるタスクの編集）で変えた Claude の許可モード。続きを送る前に会話の許可モードをこれにそろえる
   * （閉じていた会話も開き直した後にそろえる）。始まったら消す。会話の中で利用者が手で変えたモードは、これが無ければ上書きしない。
   */
  reopenPermissionMode?: string;
  /** 確認済みの明示指定。やり直し後も旧会話の値を別に保つ。 */
  conversationCodexSandboxes?: Record<string, TaskCodexSandbox | null>;
  missionPurpose?: string;
  botProposalRequest?: string;
  /** 手動のやり直しで戻すのはこの回数だけ。attempt は会話・送信の照合に使えるよう連番にする。 */
  retryCount: number;
  /** 別の実行設定でのやり直しには、新しい会話と最初の指示文が必要。 */
  retryFromScratch?: boolean;
  launch?: TaskLaunchRecord;
  /**
   * 確認待ちの会話で利用者が発言して始まった試行の番号。この試行の結果は利用者が確認する。
   * 番号で持つので、次の試行（差し戻し・リトライ）には引き継がれない。
   */
  userTurnAttempt?: number;
  /** 起動から待機へ戻した際、記録済みの送信の受領を照合する必要がある。 */
  pendingDeliveryRecovery?: boolean;
  /** 完了は保存済みで、結果カードの採取または保存が残っている。 */
  resultCapturePending?: boolean;
  mergeDeliveryId?: string;
  mergeCheckpoint?: TaskMergeCheckpoint;
  mergeRequestIds?: string[];
  reviewInstruction?: string;
  /**
   * 下書きへ差し戻した時点の指示文（本文・種別の指示・定型文）。次の試行で今の指示文と違っていれば、
   * 直した内容を元の会話へ送り直す。直して元に戻した場合は送らない。次の試行が始まったら消す。
   */
  reopenedInstructions?: string;
  reviewJobId?: string;
  reviewApplied?: boolean;
  reviewMayDelegate?: boolean;
  reviewIsGreeting?: boolean;
  reviewFallbackUsed?: boolean;
  reviewWaitingForQuota?: boolean;
  reviewRetryAtMs?: number;
  reviewDeadlineMs?: number;
  reviewTimedOut?: boolean;
  verifiedAttempt?: number;
  previousSessionIds?: string[];
  /** 会話が別の作業先に移っても、残る worktree は後続の起動条件に含める。 */
  previousWorktreePaths?: string[];
  /** 同じ差し戻しを再試行するときに、作成済みのワークツリーを使い直す。 */
  reopenWorktree?: { id: string; cwd: string; branch: string; commit: string; mergedTarget?: "main" | "worktree" };
  putRequests?: TaskOperationContext[];
  /** 参照先の掃除で、後続の開始条件を変えないために結果だけを残す。 */
  removedDependencies?: RemovedTaskDependency[];
}

export function taskNeedsWorktreeCreation(task: Readonly<Task>): boolean {
  return task.reopenWorktree !== undefined ? task.reopenWorktree.mergedTarget !== "main" : task.createWorktree && task.inheritWorktreeFrom == null &&
    (task.retryFromScratch === true || (task.sessionId === undefined && task.worktreePath === undefined));
}

/** 新しい会話はタスクの選択、既存会話は会話IDに紐づく確認済みの選択を優先する。 */
export function taskCodexSandboxFor(task: Task, conversationId?: string): TaskCodexSandbox | undefined {
  const saved = task.conversationCodexSandboxes;
  if (conversationId !== undefined && saved !== undefined && Object.hasOwn(saved, conversationId)) return saved[conversationId] ?? undefined;
  if (task.execution.method === "codex" && (conversationId === undefined || task.sessionId === conversationId)) {
    return task.execution.codexSandbox;
  }
}

/** 起動依頼と最初の入力の前に保存し、結果が失われても同じ依頼を照合できるようにする。 */
export interface TaskLaunchRecord {
  phase: "starting" | "started" | "sent";
  generation: number;
  name: string;
  sendId: string;
  promptKind: "initial" | "continue";
  requested?: boolean;
  inputAtMs?: number;
  text?: string;
  /** 違う会話や以前のターンの終端を受け取らないための現在の試行。 */
  turnAttempt?: number;
  /** 利用者が作業会話へ既に届けた指摘。タスク側で再送しない。 */
  feedback?: boolean;
  /** Codex が制限で停止した時刻。この続行の前の発話と状態を照合する。 */
  codexUsageFailedAtMs?: number;
}
