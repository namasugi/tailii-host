import type { TaskPromptAppendixInput } from "../protocol/taskMessages.js";
import type { TaskExecution, TaskKind, TaskPriority, TaskProject, TaskPromptAppendix } from "./types.js";

export const TASK_SCHEDULE_FREQUENCIES = ["daily", "weekdays", "weekly", "monthly"] as const;
export const TASK_SCHEDULE_MISSED_OPTIONS = ["run_once", "skip"] as const;
export const TASK_SCHEDULE_RESULTS = ["queued", "completed", "failed", "cancelled", "skipped_overlap", "skipped_missed"] as const;

export interface TaskScheduleRule {
  frequency: typeof TASK_SCHEDULE_FREQUENCIES[number];
  hour: number;
  minute: number;
  weekday?: number;
  day?: number;
}

export interface TaskScheduleResult {
  kind: typeof TASK_SCHEDULE_RESULTS[number];
  atMs: number;
  taskId?: string;
}

export interface TaskSchedule {
  id: string;
  title: string;
  tailiiBotId?: string;
  projectless?: boolean;
  prompt: string;
  cwd: string;
  project: TaskProject;
  priority: TaskPriority;
  execution: TaskExecution;
  executionBotId?: string;
  presetId?: string;
  createWorktree: boolean;
  exclusiveTag?: string;
  /** 各回のタスクへ写す、末尾に付ける文言。 */
  promptAppendix?: TaskPromptAppendix;
  /** 各回のタスクへ写す種別と種別の指示。 */
  kind?: TaskKind;
  kindInstruction?: string;
  rule: TaskScheduleRule;
  enabled: boolean;
  missed: typeof TASK_SCHEDULE_MISSED_OPTIONS[number];
  nextAtMs?: number;
  lastResult?: TaskScheduleResult;
  consecutiveFailures: number;
  disabledReason?: "consecutive_failures" | "bot_unassigned";
}

export type TaskSchedulePatch = Partial<Pick<TaskSchedule,
  "tailiiBotId" | "prompt" | "cwd" | "priority" | "execution" | "presetId" | "createWorktree" | "rule" | "enabled" | "missed">>
  & { executionBotId?: string | null; title?: string | null; exclusiveTag?: string | null; supportsTaskCodexSandbox?: boolean; promptAppendix?: TaskPromptAppendixInput | null;
    kind?: TaskKind | null; kindInstruction?: string | null };

export interface StoredTaskSchedule extends TaskSchedule {
  /** 次回時刻の算出に使ったホストのタイムゾーン。 */
  timeZone?: string;
  /** 最後に登録した回。飛ばした回が lastResult を更新しても追跡する。 */
  activeTaskId?: string;
  /** 同じ登録・編集要求を通信の再送で重ねて適用しない。 */
  putRequests?: string[];
  failureStopTaskId?: string;
  activeBotOccurrenceMs?: number;
}
