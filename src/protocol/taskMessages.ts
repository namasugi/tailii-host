import type { ReviewAnswer, TaskReviewDeck } from "../reviewCards/types.js";
import type { TaskListCursor } from "../tasks/listPage.js";
import type { TaskSchedule, TaskSchedulePatch } from "../tasks/scheduleTypes.js";
import type { TaskSlots } from "../tasks/scheduler.js";
import type { TaskAutoMerge, TaskCodexSandbox, TaskConfirmation, TaskExecution, TaskInfo, TaskKind, TaskPriority, TaskProject, TaskMissionSummary, TaskBotAssignment, TaskReason, TaskSettings } from "../tasks/types.js";

/** 登録・編集で選ぶ末尾の文言。`text` があればそれを、無ければ `templateId` のテンプレートを写す。`null` は付けない。 */
export interface TaskPromptAppendixInput {
  text?: string;
  templateId?: string;
}

export interface TaskExecutionSelection {
  presetId?: string;
  execution?: TaskExecution;
  supportsTaskCodexSandbox?: boolean;
}

export type TaskSettingsPatch = Partial<TaskSettings> & {
  assignment?: TaskBotAssignment;
  supportsTaskCodexSandbox?: boolean;
  projectReviewCards?: { projectPath: string; reviewCards: boolean | null };
  projectAutoMerge?: { projectPath: string; autoMerge: TaskAutoMerge | null };
  projectConfirmation?: { projectPath: string; confirmation: TaskConfirmation | null };
};

export interface TaskPutFields extends TaskExecutionSelection {
  executionBotId?: string | null;
  title?: string | null;
  prompt?: string;
  cwd?: string;
  priority?: TaskPriority;
  createWorktree?: boolean;
  inheritWorktreeFrom?: string | null;
  dependsOn?: string[];
  exclusiveTag?: string | null;
  notBeforeMs?: number | null;
  notifyOnCompletion?: boolean | null;
  confirmation?: TaskConfirmation;
  reviewCards?: boolean | null;
  autoMerge?: TaskAutoMerge | boolean | null;
  verificationPresetId?: string | null;
  missionId?: string | null;
  promptAppendix?: TaskPromptAppendixInput | null;
  /** 新規で省略すると種別なし、編集で省略すると今の値。`null` は種別と種別の指示を外す。 */
  kind?: TaskKind | null;
  /** 省略で設定の文言を写し（新規・種別を変えたとき）、`null` で付けず、文字列ならその文言を使う。 */
  kindInstruction?: string | null;
}

export interface TaskSummary extends TaskInfo {
  reviewDeck?: TaskReviewDeck;
  canRequestReviewCards?: boolean;
  reviewCardsCreating?: boolean;
  failureNeedsAttention?: boolean;
  promptPreview: string;
  promptTruncated: boolean;
}

export interface TaskDetail extends TaskInfo {
  reviewDeck?: TaskReviewDeck;
  canRequestReviewCards?: boolean;
  reviewCardsCreating?: boolean;
  failureNeedsAttention?: boolean;
  prompt: string;
  conversationCwd?: string;
  canCreateWorktreeOnReopen?: boolean;
}

export interface TaskAttentionCount {
  project: TaskProject;
  count: number;
}

export interface TaskQueueSummary {
  id: string;
  atMs: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export const TASK_NOTIFICATION_KINDS = ["turn_done", "usage_limit", "task_attention", "task_summary"] as const;
export interface TaskNotification {
  kind: typeof TASK_NOTIFICATION_KINDS[number];
  session: string;
  id: string;
  taskReason: string;
  title: string;
  body: string;
}

type TaskRequest<T extends string, Fields extends object> = { type: T; v: number; id: string } & Fields;
type TaskResult<T extends string, Fields extends object> = TaskRequest<T,
  ({ ok: true } & Fields) | { ok: false; error: string }>;

export type TaskQueueMessage =
  | TaskRequest<"task_list_request", {
      cwd?: string; watch?: boolean; botId?: string; missionId?: string;
      supportsTaskExecutionBot?: boolean; supportsTaskFailureRecovery?: boolean;
      /** 終わったタスクを新しい順に何件返すか。これか `endedBefore`・`endedSince` を送る要求だけを区切る。 */
      endedLimit?: number; endedBefore?: TaskListCursor; endedSince?: TaskListCursor;
    }>
  | TaskResult<"task_list_response", {
      project?: TaskProject; tasks: TaskSummary[]; settings: TaskSettings; slots: TaskSlots;
      missions?: TaskMissionSummary[];
      schedules?: TaskSchedule[]; scheduleTimeZone?: string; supportsExclusiveTags?: boolean; supportsTaskReopen?: boolean; supportsTaskReviewReopen?: boolean;
      supportsTaskExecutionBot?: boolean; supportsTaskCodexSandbox?: boolean; supportsTaskAutoMerge?: boolean; supportsTaskAutoMergeReopen?: boolean; supportsTaskReopenDraft?: boolean; supportsTaskListPaging?: boolean; endedTotal?: number; endedHasMore?: boolean;
      supportsTaskManualCompletion?: boolean; supportsTaskMergeFailureCompletion?: boolean; supportsTaskFailureRecovery?: boolean; supportsTaskReviewCards?: boolean; supportsTaskReviewCardRequests?: boolean;
      supportsTaskLookup?: boolean; supportsTaskReopenExecution?: boolean;
      attentionByProject: TaskAttentionCount[]; pauseReason?: TaskReason; lastSummary?: TaskQueueSummary;
    }>
  | TaskRequest<"task_detail_request", { taskId: string }>
  | TaskResult<"task_detail_response", { task: TaskDetail }>
  /** 一覧に読み込んでいないタスク（詳細の先行タスクなど）を 1 回でまとめて引く。行の形で返し、無い ID は `missingIds`。 */
  | TaskRequest<"task_lookup_request", { taskIds: string[] }>
  | TaskResult<"task_lookup_response", { tasks: TaskSummary[]; missingIds: string[] }>
  | TaskRequest<"task_put", { taskId?: string; draft?: boolean; task: TaskPutFields }>
  | TaskResult<"task_put_result", { task: TaskSummary; replayed?: true }>
  | TaskRequest<"task_merge_request", {
      taskId: string; attempt: number; target: string; method: "merge" | "squash"; onConflict: "stop" | "resolve";
      endAfter: boolean; requestId: string; sourceHead?: string; targetHead?: string; commitTemplate?: string; allowTargetAdvance?: boolean;
    }>
  | TaskResult<"task_merge_result", { taskId: string; task?: TaskSummary }>
  | TaskRequest<"task_action", { taskId: string; action: string; note?: string; reviewAttempt?: number; taskIds?: string[]; createWorktree?: boolean; autoMerge?: TaskAutoMerge;
      deckId?: string; cardAnswers?: ReviewAnswer[];
      /** `reopen` を待機ではなく下書きへ戻す。 */
      draft?: boolean;
      /** `reopen` で、同じ会話のまま次から使う権限（許可モード）と Codex のサンドボックスを変える。 */
      permissionMode?: string; codexSandbox?: TaskCodexSandbox } & TaskExecutionSelection>
  | TaskResult<"task_action_result", { taskId: string; task?: TaskSummary }>
  | TaskRequest<"task_schedule_put", { scheduleId?: string; schedule: TaskSchedulePatch }>
  | TaskRequest<"task_schedule_remove", { scheduleId: string }>
  | TaskResult<"task_schedule_result", { scheduleId: string; schedule?: TaskSchedule }>
  | TaskRequest<"task_reorder", { ids: string[] }>
  | TaskResult<"task_reorder_result", Record<never, never>>
  | TaskRequest<"task_settings_set", { patch: TaskSettingsPatch }>
  | TaskResult<"task_settings_result", { settings: TaskSettings; supportsTaskAutoMerge?: boolean; supportsTaskAutoMergeReopen?: boolean; supportsTaskReviewCards?: boolean }>
  | { type: "task_changed"; v: number }
  | ({ type: "task_notification"; v: number } & TaskNotification);

export const TASK_RESPONSE_TYPES = {
  task_list_request: "task_list_response",
  task_detail_request: "task_detail_response",
  task_lookup_request: "task_lookup_response",
  task_put: "task_put_result",
  task_schedule_put: "task_schedule_result",
  task_schedule_remove: "task_schedule_result",
  task_action: "task_action_result",
  task_merge_request: "task_merge_result",
  task_reorder: "task_reorder_result",
  task_settings_set: "task_settings_result",
} as const;

export type TaskQueueRequest = Extract<TaskQueueMessage, { type: keyof typeof TASK_RESPONSE_TYPES }>;
export type TaskQueueResponse = Extract<TaskQueueMessage, { type: typeof TASK_RESPONSE_TYPES[keyof typeof TASK_RESPONSE_TYPES] }>;

export function taskFailureResponse(request: TaskQueueRequest, error: string): TaskQueueResponse {
  return { type: TASK_RESPONSE_TYPES[request.type], v: request.v, id: request.id, ok: false, error };
}
