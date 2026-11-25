import { compact, requireBoolean, requireObject, requireString } from "./common.js";
import {
  decodeTaskExecution, decodeTaskExecutionSelection, decodeTaskProject, decodePromptAppendixInput, decodeTaskPromptAppendix, invalidTaskField, taskEnum,
  taskExclusiveTag, taskInteger, taskKind, taskKindInstruction, taskNonemptyString, taskNullable, taskOptional,
} from "./taskValues.js";
import {
  TASK_SCHEDULE_FREQUENCIES, TASK_SCHEDULE_MISSED_OPTIONS, TASK_SCHEDULE_RESULTS, type TaskSchedule,
  type TaskSchedulePatch, type TaskScheduleRule,
} from "../tasks/scheduleTypes.js";
import { TASK_PRIORITIES } from "../tasks/types.js";

function decodeRule(value: unknown): TaskScheduleRule {
  const raw = requireObject(value, "rule");
  const frequency = taskEnum(raw, "frequency", TASK_SCHEDULE_FREQUENCIES);
  const hour = taskInteger(raw, "hour", 0, 23);
  const minute = taskInteger(raw, "minute", 0, 59);
  const weekday = taskOptional(raw, "weekday", (obj, key) => taskInteger(obj, key, 1, 7));
  const day = taskOptional(raw, "day", (obj, key) => taskInteger(obj, key, 1, 31));
  if (frequency === "weekly" && weekday === undefined) return invalidTaskField("weekday");
  if (frequency === "monthly" && day === undefined) return invalidTaskField("day");
  return compact({ frequency, hour, minute,
    weekday: frequency === "weekly" ? weekday : undefined,
    day: frequency === "monthly" ? day : undefined,
  });
}

export function decodeTaskSchedulePatch(value: unknown): TaskSchedulePatch {
  const raw = requireObject(value, "schedule");
  return compact({
    ...decodeTaskExecutionSelection(raw),
    executionBotId: taskOptional(raw, "executionBotId", taskNullable(taskNonemptyString)),
    tailiiBotId: taskOptional(raw, "tailiiBotId", taskNonemptyString),
    title: raw["title"] === null ? null : taskOptional(raw, "title", requireString),
    prompt: taskOptional(raw, "prompt", requireString),
    cwd: taskOptional(raw, "cwd", taskNonemptyString),
    priority: taskOptional(raw, "priority", (obj, key) => taskEnum(obj, key, TASK_PRIORITIES)),
    createWorktree: taskOptional(raw, "createWorktree", requireBoolean),
    exclusiveTag: raw["exclusiveTag"] === null ? null : taskOptional(raw, "exclusiveTag", taskExclusiveTag),
    rule: taskOptional(raw, "rule", (obj, key) => decodeRule(obj[key])),
    enabled: taskOptional(raw, "enabled", requireBoolean),
    missed: taskOptional(raw, "missed", (obj, key) => taskEnum(obj, key, TASK_SCHEDULE_MISSED_OPTIONS)),
    promptAppendix: raw["promptAppendix"] === null ? null : taskOptional(raw, "promptAppendix", decodePromptAppendixInput),
    kind: taskOptional(raw, "kind", taskNullable(taskKind)),
    kindInstruction: taskOptional(raw, "kindInstruction", taskNullable(taskKindInstruction)),
  });
}

export function decodeTaskSchedule(value: unknown): TaskSchedule {
  const raw = requireObject(value, "schedule");
  return compact({
    tailiiBotId: taskOptional(raw, "tailiiBotId", taskNonemptyString),
    projectless: taskOptional(raw, "projectless", requireBoolean),
    executionBotId: taskOptional(raw, "executionBotId", taskNonemptyString),
    id: taskNonemptyString(raw, "id"), title: requireString(raw, "title"),
    prompt: taskNonemptyString(raw, "prompt"), cwd: taskNonemptyString(raw, "cwd"),
    project: decodeTaskProject(raw["project"]), priority: taskEnum(raw, "priority", TASK_PRIORITIES),
    execution: decodeTaskExecution(raw["execution"]), presetId: taskOptional(raw, "presetId", taskNonemptyString),
    createWorktree: requireBoolean(raw, "createWorktree"), exclusiveTag: taskOptional(raw, "exclusiveTag", taskExclusiveTag),
    promptAppendix: taskOptional(raw, "promptAppendix", decodeTaskPromptAppendix),
    kind: taskOptional(raw, "kind", taskKind),
    kindInstruction: taskOptional(raw, "kindInstruction", taskKindInstruction),
    rule: decodeRule(raw["rule"]),
    enabled: requireBoolean(raw, "enabled"), missed: taskEnum(raw, "missed", TASK_SCHEDULE_MISSED_OPTIONS),
    nextAtMs: taskOptional(raw, "nextAtMs", taskInteger),
    lastResult: taskOptional(raw, "lastResult", (obj, key) => {
      const result = requireObject(obj[key], key);
      return compact({
        kind: taskEnum(result, "kind", TASK_SCHEDULE_RESULTS), atMs: taskInteger(result, "atMs"),
        taskId: taskOptional(result, "taskId", taskNonemptyString),
      });
    }),
    consecutiveFailures: taskInteger(raw, "consecutiveFailures"),
    disabledReason: taskOptional(raw, "disabledReason", (obj, key) => taskEnum(obj, key, ["consecutive_failures", "bot_unassigned"] as const)),
  });
}
