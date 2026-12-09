import type { ReviewAnswer } from "../reviewCards/types.js";
import { decodeTaskSchedule, decodeTaskSchedulePatch } from "./taskScheduleValues.js";
import type { SlotCount } from "../tasks/scheduler.js";
import { TASK_CODEX_SANDBOXES } from "../tasks/types.js";
import { compact, requireArray, requireBoolean, requireObject, requireString, requireStringArray, type Raw } from "./common.js";
import { TASK_NOTIFICATION_KINDS, type TaskQueueMessage, type TaskQueueSummary, type TaskSummary } from "./taskMessages.js";
import {
  decodeAutoMerge, decodeTaskExecutionSelection, decodeTaskInfo, decodeTaskProject, decodeTaskPutFields, decodeTaskReason, decodeTaskSettings, decodeTaskSettingsPatch,
  invalidTaskField, taskEnum, taskInteger, taskNonemptyString, taskOptional, taskNullable,
} from "./taskValues.js";

/** `task_lookup_request` で 1 回に引けるタスクの数。詳細の先行タスクを引くのに足りる数にとどめる。 */
export const TASK_LOOKUP_LIMIT = 50;

function decodeSummary(value: unknown): TaskSummary {
  const task = requireObject(value, "task");
  return { ...decodeTaskInfo(task), ...decodeTaskReviewDeck(task), promptPreview: requireString(task, "promptPreview"), promptTruncated: requireBoolean(task, "promptTruncated") };
}

function decodeTaskReviewDeck(task: Raw) {
  return compact({
    canRequestReviewCards: taskOptional(task, "canRequestReviewCards", requireBoolean),
    failureNeedsAttention: taskOptional(task, "failureNeedsAttention", requireBoolean),
    reviewCardsCreating: taskOptional(task, "reviewCardsCreating", requireBoolean),
    reviewDeck: taskOptional(task, "reviewDeck", (raw, key) => {
      const deck = requireObject(raw[key], key);
      return compact({
        deckId: taskNonemptyString(deck, "deckId"), cards: taskInteger(deck, "cards", 1),
        state: taskEnum(deck, "state", ["open", "answered", "superseded", "dismissed"] as const),
        carried: taskOptional(deck, "carried", (obj, name) => taskInteger(obj, name)),
        ok: taskOptional(deck, "ok", (obj, name) => taskInteger(obj, name)),
        fix: taskOptional(deck, "fix", (obj, name) => taskInteger(obj, name)),
      });
    }),
  });
}

function decodeListCursor(raw: Raw, key: string): { endedAtMs: number; id: string } {
  const cursor = requireObject(raw[key], key);
  return { endedAtMs: taskInteger(cursor, "endedAtMs"), id: taskNonemptyString(cursor, "id") };
}

function decodeSlot(value: unknown, key: string): SlotCount {
  const slot = requireObject(value, key);
  return { used: taskInteger(slot, "used"), limit: taskInteger(slot, "limit", 1) };
}

export function decodeTaskQueueSummary(value: unknown): TaskQueueSummary {
  const summary = requireObject(value, "lastSummary");
  return {
    id: taskNonemptyString(summary, "id"), atMs: taskInteger(summary, "atMs"),
    completed: taskInteger(summary, "completed"), failed: taskInteger(summary, "failed"), cancelled: taskInteger(summary, "cancelled"),
  };
}

function result<T extends string, Payload extends object>(type: T, v: number, id: string, raw: Raw, read: () => Payload) {
  return requireBoolean(raw, "ok")
    ? { type, v, id, ok: true as const, ...read() }
    : { type, v, id, ok: false as const, error: taskNonemptyString(raw, "error") };
}

export function decodeTaskQueue(type: TaskQueueMessage["type"], v: number, raw: Raw): TaskQueueMessage {
  if (type === "task_changed") return { type, v };
  const id = taskNonemptyString(raw, "id");
  switch (type) {
    case "task_notification":
      return { type, v, id, kind: taskEnum(raw, "kind", TASK_NOTIFICATION_KINDS), session: requireString(raw, "session"),
        taskReason: taskNonemptyString(raw, "taskReason"), title: requireString(raw, "title"), body: requireString(raw, "body") };
    case "task_list_request":
      return compact({ type, v, id, cwd: taskOptional(raw, "cwd", taskNonemptyString), watch: taskOptional(raw, "watch", requireBoolean), botId: taskOptional(raw, "botId", taskNonemptyString),
        missionId: taskOptional(raw, "missionId", taskNonemptyString),
        supportsTaskExecutionBot: taskOptional(raw, "supportsTaskExecutionBot", requireBoolean),
        supportsTaskFailureRecovery: taskOptional(raw, "supportsTaskFailureRecovery", requireBoolean),
        endedLimit: taskOptional(raw, "endedLimit", (obj, key) => taskInteger(obj, key, 1)),
        endedBefore: taskOptional(raw, "endedBefore", decodeListCursor),
        endedSince: taskOptional(raw, "endedSince", decodeListCursor) });
    case "task_list_response":
      return result(type, v, id, raw, () => {
        const slots = requireObject(raw["slots"], "slots");
        return compact({
          project: taskOptional(raw, "project", (obj, key) => decodeTaskProject(obj[key])),
          tasks: requireArray(raw, "tasks").map(decodeSummary),
          settings: decodeTaskSettings(raw["settings"]),
          missions: taskOptional(raw, "missions", (obj, key) => requireArray(obj, key).map((entry) => {
            const mission = requireObject(entry, key);
            return {
              id: taskNonemptyString(mission, "id"), name: taskNonemptyString(mission, "name"), purpose: requireString(mission, "purpose"),
              status: taskEnum(mission, "status", ["draft", "active", "closed"] as const),
              projectPaths: requireStringArray(mission, "projectPaths"), taskIds: requireStringArray(mission, "taskIds"),
              completedCount: taskInteger(mission, "completedCount"), totalCount: taskInteger(mission, "totalCount"),
              hasFailedTasks: requireBoolean(mission, "hasFailedTasks"),
              projectTotalCount: taskOptional(mission, "projectTotalCount", (obj, k) => taskInteger(obj, k)),
              projectCompletedCount: taskOptional(mission, "projectCompletedCount", (obj, k) => taskInteger(obj, k)),
            };
          })),
          schedules: taskOptional(raw, "schedules", (obj, key) => requireArray(obj, key).map(decodeTaskSchedule)),
          scheduleTimeZone: taskOptional(raw, "scheduleTimeZone", taskNonemptyString),
          supportsExclusiveTags: taskOptional(raw, "supportsExclusiveTags", requireBoolean),
          supportsTaskReopen: taskOptional(raw, "supportsTaskReopen", requireBoolean),
          supportsTaskReviewReopen: taskOptional(raw, "supportsTaskReviewReopen", requireBoolean),
          supportsTaskCodexSandbox: taskOptional(raw, "supportsTaskCodexSandbox", requireBoolean),
          supportsTaskExecutionBot: taskOptional(raw, "supportsTaskExecutionBot", requireBoolean),
          supportsTaskAutoMerge: taskOptional(raw, "supportsTaskAutoMerge", requireBoolean),
          supportsTaskAutoMergeReopen: taskOptional(raw, "supportsTaskAutoMergeReopen", requireBoolean),
          supportsTaskReopenDraft: taskOptional(raw, "supportsTaskReopenDraft", requireBoolean),
          supportsTaskLookup: taskOptional(raw, "supportsTaskLookup", requireBoolean),
          supportsTaskReopenExecution: taskOptional(raw, "supportsTaskReopenExecution", requireBoolean),
          supportsTaskManualCompletion: taskOptional(raw, "supportsTaskManualCompletion", requireBoolean),
          supportsTaskMergeFailureCompletion: taskOptional(raw, "supportsTaskMergeFailureCompletion", requireBoolean),
          supportsTaskFailureRecovery: taskOptional(raw, "supportsTaskFailureRecovery", requireBoolean),
          supportsTaskListPaging: taskOptional(raw, "supportsTaskListPaging", requireBoolean),
          endedTotal: taskOptional(raw, "endedTotal", (obj, key) => taskInteger(obj, key)),
          supportsTaskReviewCards: taskOptional(raw, "supportsTaskReviewCards", requireBoolean),
          supportsTaskReviewCardRequests: taskOptional(raw, "supportsTaskReviewCardRequests", requireBoolean),
          endedHasMore: taskOptional(raw, "endedHasMore", requireBoolean),
          slots: compact({
            global: decodeSlot(slots["global"], "global"),
            project: taskOptional(slots, "project", (obj, key) => decodeSlot(obj[key], key)),
            automatic: taskOptional(slots, "automatic", (obj, key) => {
              const value = requireObject(obj[key], key);
              return { limit: taskInteger(value, "limit"), reason: taskNonemptyString(value, "reason") };
            }),
          }),
          attentionByProject: requireArray(raw, "attentionByProject").map((entry) => {
            const count = requireObject(entry, "attentionByProject");
            return { project: decodeTaskProject(count["project"]), count: taskInteger(count, "count") };
          }),
          pauseReason: taskOptional(raw, "pauseReason", decodeTaskReason),
          lastSummary: taskOptional(raw, "lastSummary", (obj, key) => decodeTaskQueueSummary(obj[key])),
        });
      });
    case "task_detail_request":
      return { type, v, id, taskId: taskNonemptyString(raw, "taskId") };
    case "task_lookup_request": {
      const taskIds = requireStringArray(raw, "taskIds");
      if (taskIds.length === 0 || taskIds.length > TASK_LOOKUP_LIMIT || taskIds.some((taskId) => taskId.trim() === "")) {
        return invalidTaskField("taskIds");
      }
      return { type, v, id, taskIds };
    }
    case "task_lookup_response":
      return result(type, v, id, raw, () => ({
        tasks: requireArray(raw, "tasks").map(decodeSummary), missingIds: requireStringArray(raw, "missingIds"),
      }));
    case "task_detail_response":
      return result(type, v, id, raw, () => {
        const task = requireObject(raw["task"], "task");
        return { task: compact({ ...decodeTaskInfo(task), ...decodeTaskReviewDeck(task), prompt: requireString(task, "prompt"),
          conversationCwd: taskOptional(task, "conversationCwd", taskNonemptyString),
          canCreateWorktreeOnReopen: taskOptional(task, "canCreateWorktreeOnReopen", requireBoolean) }) };
      });
    case "task_put":
      return compact({
        type, v, id, taskId: taskOptional(raw, "taskId", taskNonemptyString),
        draft: taskOptional(raw, "draft", requireBoolean), task: decodeTaskPutFields(raw["task"]),
      });
    case "task_put_result":
      return result(type, v, id, raw, () => compact({
        task: decodeSummary(raw["task"]),
        replayed: taskOptional(raw, "replayed", (obj, key) => requireBoolean(obj, key) ? true as const : undefined),
      }));
    case "task_merge_request":
      return compact({ type, v, id, taskId: taskNonemptyString(raw, "taskId"), requestId: taskNonemptyString(raw, "requestId"),
        attempt: taskInteger(raw, "attempt"), target: taskNonemptyString(raw, "target"),
        method: taskEnum(raw, "method", ["merge", "squash"] as const),
        onConflict: taskEnum(raw, "onConflict", ["stop", "resolve"] as const), endAfter: requireBoolean(raw, "endAfter"),
        sourceHead: taskOptional(raw, "sourceHead", taskNonemptyString), targetHead: taskOptional(raw, "targetHead", taskNonemptyString),
        commitTemplate: taskOptional(raw, "commitTemplate", requireString),
        allowTargetAdvance: taskOptional(raw, "allowTargetAdvance", requireBoolean) });
    case "task_action":
      return compact({ type, v, id, taskId: taskNonemptyString(raw, "taskId"), action: taskNonemptyString(raw, "action"),
        taskIds: taskOptional(raw, "taskIds", requireStringArray), note: taskOptional(raw, "note", requireString), reviewAttempt: taskOptional(raw, "reviewAttempt", taskInteger),
        createWorktree: taskOptional(raw, "createWorktree", requireBoolean),
        deckId: taskOptional(raw, "deckId", taskNonemptyString),
        cardAnswers: taskOptional(raw, "cardAnswers", (obj, key) => requireArray(obj, key) as ReviewAnswer[]),
        draft: taskOptional(raw, "draft", requireBoolean),
        permissionMode: taskOptional(raw, "permissionMode", taskNonemptyString),
        codexSandbox: taskOptional(raw, "codexSandbox", (obj, key) => taskEnum(obj, key, TASK_CODEX_SANDBOXES)),
        autoMerge: taskOptional(raw, "autoMerge", decodeAutoMerge),
        ...decodeTaskExecutionSelection(raw) });
    case "task_merge_result":
    case "task_action_result":
      return result(type, v, id, raw, () => compact({
        taskId: taskNonemptyString(raw, "taskId"), task: taskOptional(raw, "task", (obj, key) => decodeSummary(obj[key])),
      }));
    case "task_schedule_put":
      return compact({ type, v, id, scheduleId: taskOptional(raw, "scheduleId", taskNonemptyString),
        schedule: decodeTaskSchedulePatch(raw["schedule"]) });
    case "task_schedule_remove":
      return { type, v, id, scheduleId: taskNonemptyString(raw, "scheduleId") };
    case "task_schedule_result":
      return result(type, v, id, raw, () => compact({ scheduleId: taskNonemptyString(raw, "scheduleId"),
        schedule: taskOptional(raw, "schedule", (obj, key) => decodeTaskSchedule(obj[key])) }));
    case "task_reorder":
      return { type, v, id, ids: requireStringArray(raw, "ids") };
    case "task_reorder_result":
      return result(type, v, id, raw, () => ({}));
    case "task_settings_set": {
      const patch = requireObject(raw["patch"], "patch");
      const assignment = taskOptional(patch, "assignment", (obj, key) => {
        const fields = requireObject(obj[key], key);
        return compact({
          projectPath: taskNonemptyString(fields, "projectPath"), botId: taskNullable(taskNonemptyString)(fields, "botId"),
          copy: taskOptional(fields, "copy", requireBoolean), confirmProvider: taskOptional(fields, "confirmProvider", requireBoolean),
          includeMissionProjects: taskOptional(fields, "includeMissionProjects", requireBoolean),
        });
      });
      return { type, v, id, patch: { ...decodeTaskSettingsPatch(patch), ...(assignment === undefined ? {} : { assignment }) } };
    }
    case "task_settings_result":
      return result(type, v, id, raw, () => compact({
        settings: decodeTaskSettings(raw["settings"]),
        supportsTaskAutoMerge: taskOptional(raw, "supportsTaskAutoMerge", requireBoolean),
        supportsTaskAutoMergeReopen: taskOptional(raw, "supportsTaskAutoMergeReopen", requireBoolean),
        supportsTaskReviewCards: taskOptional(raw, "supportsTaskReviewCards", requireBoolean),
      }));
  }
}
