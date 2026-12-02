import { createHash } from "node:crypto";
import { nextCronFireMs } from "../sessions/cronSchedule.js";
import { defaultTaskPresetId, prepareTaskPut, type TaskReply } from "./operations.js";
import type { StoredTaskSchedule, TaskSchedulePatch, TaskScheduleResult, TaskScheduleRule } from "./scheduleTypes.js";
import { isTerminalTask } from "./state.js";
import { taskKindSettingsFor, type Task, type TaskOperationContext, type TaskProject, type TaskSettings } from "./types.js";

export const MISS_GRACE_MS = 60_000;
export const FAILURE_LIMIT = 3;

export function nextTaskScheduleMs(rule: TaskScheduleRule, afterMs: number): number | undefined {
  const day = rule.frequency === "monthly" ? rule.day : "*";
  const weekday = rule.frequency === "weekly" ? rule.weekday : rule.frequency === "weekdays" ? "1-5" : "*";
  return nextCronFireMs(`${rule.minute} ${rule.hour} ${day} * ${weekday}`, afterMs, true) ?? undefined;
}

export function taskScheduleRequestKey(context: TaskOperationContext): string {
  return `${context.origin}:${context.requestId}`;
}

export function prepareTaskSchedule(input: {
  fields: TaskSchedulePatch;
  previous?: StoredTaskSchedule;
  id: string;
  context: TaskOperationContext;
  project: TaskProject;
  cwd: string;
  settings: TaskSettings;
  nowMs: number;
}): TaskReply<{ schedule: StoredTaskSchedule }> {
  const { fields, previous, id, context, project, cwd, settings, nowMs } = input;
  const rule = fields.rule ?? previous?.rule;
  if (rule === undefined) return { ok: false, error: "invalid_task" };
  const enabled = fields.enabled ?? previous?.enabled ?? true;
  const reenabled = enabled && previous?.enabled === false;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sameRule = previous !== undefined && rule.frequency === previous.rule.frequency &&
    rule.hour === previous.rule.hour && rule.minute === previous.rule.minute &&
    rule.weekday === previous.rule.weekday && rule.day === previous.rule.day;
  const keepNextAt = sameRule && !reenabled && previous.timeZone === timeZone;
  const convertingBotSchedule = previous?.tailiiBotId !== undefined && fields.executionBotId !== undefined;
  const previousExecution = convertingBotSchedule ? undefined : previous?.execution;
  const snapshot = prepareTaskPut({
    id, context, tasks: [], settings, project, cwd, nowMs,
    fields: {
      title: fields.title === undefined ? previous?.title : fields.title,
      prompt: fields.prompt ?? previous?.prompt,
      priority: fields.priority ?? previous?.priority,
      execution: fields.presetId !== undefined ? fields.execution : fields.execution ?? previousExecution,
      executionBotId: fields.executionBotId === undefined ? previous?.executionBotId : fields.executionBotId,
      presetId: fields.presetId,
      supportsTaskCodexSandbox: fields.supportsTaskCodexSandbox,
      createWorktree: fields.createWorktree ?? (!convertingBotSchedule && project.path === previous?.project.path ? previous.createWorktree : undefined),
      exclusiveTag: fields.exclusiveTag === undefined ? previous?.exclusiveTag : fields.exclusiveTag,
      // 写しの組み立ては毎回「新規」なので、編集で省略した文言は今の値を明示して保つ。
      promptAppendix: fields.promptAppendix !== undefined || previous === undefined ? fields.promptAppendix : previous.promptAppendix ?? null,
      // 種別を変えない編集では指示の写しを保つ。種別を変えたとき・新規は設定の文言を写す。
      kind: fields.kind !== undefined ? fields.kind : previous?.kind,
      kindInstruction: fields.kindInstruction !== undefined ? fields.kindInstruction
        : previous !== undefined && (fields.kind === undefined || fields.kind === previous.kind) ? previous.kindInstruction ?? null : undefined,
    },
    previousExecution,
  });
  if (!snapshot.ok) return snapshot;
  const { title, prompt, promptAppendix, kind, kindInstruction, priority, execution, createWorktree, exclusiveTag } = snapshot.task;
  const presetId = fields.presetId ?? (fields.execution !== undefined ? undefined :
    previous === undefined || convertingBotSchedule
      ? defaultTaskPresetId(project, settings, kind === undefined ? undefined : taskKindSettingsFor(settings, kind).presetId) ?? undefined
      : previous.presetId);
  return { ok: true, schedule: {
    ...previous,
    tailiiBotId: convertingBotSchedule ? undefined : fields.tailiiBotId ?? previous?.tailiiBotId,
    executionBotId: snapshot.task.executionBotId,
    id, title, prompt, promptAppendix, kind, kindInstruction, priority, execution, presetId, createWorktree, exclusiveTag, cwd, project, rule, enabled,
    missed: fields.missed ?? previous?.missed ?? "run_once",
    nextAtMs: enabled ? (keepNextAt ? previous.nextAtMs : undefined) ?? nextTaskScheduleMs(rule, nowMs) : undefined,
    timeZone,
    consecutiveFailures: reenabled ? 0 : previous?.consecutiveFailures ?? 0,
    disabledReason: reenabled || (convertingBotSchedule && previous.disabledReason === "bot_unassigned")
      ? undefined : previous?.disabledReason,
    failureStopTaskId: reenabled ? undefined : previous?.failureStopTaskId,
    putRequests: [...previous?.putRequests ?? [], taskScheduleRequestKey(context)],
  } };
}

function taskScheduleOccurrenceId(scheduleId: string, atMs: number): string {
  return `scheduled-${createHash("sha256").update(JSON.stringify([scheduleId, atMs])).digest("hex")}`;
}

export function updateOccurrence(
  schedule: StoredTaskSchedule, atMs: number, kind: TaskScheduleResult["kind"], taskId?: string,
): StoredTaskSchedule {
  return {
    ...schedule, nextAtMs: nextTaskScheduleMs(schedule.rule, atMs),
    activeTaskId: taskId ?? schedule.activeTaskId,
    lastResult: { kind, atMs, taskId },
  };
}

/** 台帳を先に確定した回を復元し、その回の最終結果を繰り返し設定に 1 度だけ反映する。 */
export function reconcileTaskSchedules(schedules: StoredTaskSchedule[], tasks: readonly Task[]): StoredTaskSchedule[] {
  if (schedules.length === 0) return schedules;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let changed = false;
  const updated = schedules.map((schedule) => {
    const persisted = schedule.nextAtMs === undefined ? undefined
      : byId.get(taskScheduleOccurrenceId(schedule.id, schedule.nextAtMs));
    let next = persisted === undefined ? schedule
      : updateOccurrence(schedule, persisted.createdAtMs, "queued", persisted.id);
    const active = next.activeTaskId === undefined ? undefined : byId.get(next.activeTaskId);
    if (active !== undefined && isTerminalTask(active)) {
      const kind = active.status === "failed" || active.status === "cancelled" ? active.status : "completed";
      const atMs = active.endedAtMs ?? active.createdAtMs;
      const consecutiveFailures = kind === "failed" ? next.consecutiveFailures + 1 : 0;
      const disable = consecutiveFailures >= FAILURE_LIMIT;
      next = {
        ...next, activeTaskId: undefined, consecutiveFailures,
        lastResult: (next.lastResult?.atMs ?? 0) <= atMs ? { kind, atMs, taskId: active.id } : next.lastResult,
        ...(disable ? { enabled: false, nextAtMs: undefined, disabledReason: "consecutive_failures",
          failureStopTaskId: active.id } as const : {}),
      };
    }
    changed ||= next !== schedule;
    return next;
  });
  return changed ? updated : schedules;
}

/** 旧時刻で既に作った回を復元した後に、新しい現地時刻の予定へ合わせる。 */
export function alignTaskScheduleTimeZone(schedules: StoredTaskSchedule[], nowMs: number): StoredTaskSchedule[] {
  if (schedules.length === 0) return schedules;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let changed = false;
  const updated = schedules.map((schedule) => {
    if (schedule.timeZone === timeZone) return schedule;
    changed = true;
    // ゾーンを保存していない旧形式では、既に保存されている次回時刻を採用する。
    const recalculate = schedule.enabled && schedule.timeZone !== undefined;
    return { ...schedule, timeZone, nextAtMs: recalculate ? nextTaskScheduleMs(schedule.rule, nowMs) : schedule.nextAtMs };
  });
  return changed ? updated : schedules;
}

export function planTaskSchedules(
  schedules: StoredTaskSchedule[], tasks: readonly Task[], settings: TaskSettings, nowMs: number,
  managerAvailable?: (projectPath: string) => boolean,
): { schedules: StoredTaskSchedule[]; tasks: Task[] } {
  // 下書きに戻した回は、利用者が登録するまで動かないので、次の回を止めない（重なりとして飛ばさない）。
  const active = new Set(tasks.filter((task) => task.scheduleId !== undefined && !isTerminalTask(task) && task.status !== "draft")
    .map((task) => task.scheduleId));
  const pending: Task[] = [];
  let changed = false;
  const updated = schedules.map((schedule) => {
    if (schedule.tailiiBotId !== undefined) return schedule;
    const atMs = schedule.nextAtMs;
    if (!schedule.enabled || atMs === undefined || atMs > nowMs) return schedule;
    changed = true;
    if (active.has(schedule.id)) return updateOccurrence(schedule, nowMs, "skipped_overlap");
    if (schedule.missed === "skip" && nowMs - atMs >= MISS_GRACE_MS) return updateOccurrence(schedule, nowMs, "skipped_missed");

    const id = taskScheduleOccurrenceId(schedule.id, atMs);
    const result = prepareTaskPut({
      fields: { title: schedule.title, prompt: schedule.prompt, priority: schedule.priority,
        execution: schedule.execution, executionBotId: schedule.executionBotId, createWorktree: schedule.createWorktree, exclusiveTag: schedule.exclusiveTag,
        promptAppendix: schedule.promptAppendix ?? null, kind: schedule.kind, kindInstruction: schedule.kindInstruction ?? null },
      context: { origin: "app", requestId: id }, id, project: schedule.project, cwd: schedule.cwd,
      tasks: [...tasks, ...pending], settings, nowMs, managerAvailable: managerAvailable?.(schedule.project.path),
    });
    // 保存時と同じ固定の設定で組み立てる。ここで失敗する場合は予定を進めず台帳の問題として扱う。
    if (!result.ok) throw new Error(`繰り返しからタスクを作成できない: ${schedule.id} (${result.error})`);
    pending.push({ ...result.task, scheduleId: schedule.id, scheduleOccurrenceMs: atMs });
    return updateOccurrence(schedule, nowMs, "queued", id);
  });
  return { schedules: changed ? updated : schedules, tasks: pending };
}
