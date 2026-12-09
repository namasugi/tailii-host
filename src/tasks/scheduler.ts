import { keepsLegacyWorktreeInheritance, recordedTaskWorktrees, taskDependencySatisfied, taskWorktreePresent } from "./dependencies.js";
import { usageBrake, usageWaits, type AdmissionSample, type AutomaticSlots } from "./admission.js";
import { taskRetryAtMs } from "./retry.js";
import { codexUsageResumeAtMs, hasUnconfirmedTaskDelivery, isTaskMcpBlocked, taskMergeInProgress } from "./state.js";
import { TASK_PRIORITIES, taskNeedsWorktreeCreation, type Task, type TaskProject, type TaskReason, type TaskSettings } from "./types.js";

export interface SlotUsage {
  total: number;
  byProject: ReadonlyMap<string, number>;
}

export interface TaskSlotUsage {
  tasks: SlotUsage;
  /** タスクの実行枠にまだ入っていない処理中の会話。 */
  manual: ManualSlotUsage;
}

export interface ManualSlotUsage extends SlotUsage {
  projectBySession?: ReadonlyMap<string, string | undefined>;
}

export interface SlotCount {
  used: number;
  limit: number;
}

export interface TaskSlots {
  global: SlotCount;
  project?: SlotCount;
  automatic?: AutomaticSlots;
}

export interface TaskStartSwitches {
  pauseFile: boolean;
  hostReplacing: boolean;
}

export function isTurnAttention(task: Task): boolean {
  return task.status === "attention" && task.attention?.code !== "self_review" &&
    task.attention?.code !== "manager_review" && !isTaskMcpBlocked(task) &&
    !(task.attention?.code === "result_uncertain" && task.endedAtMs !== undefined);
}

export function needsTaskSessionRecovery(task: Task): boolean {
  return task.status === "starting" || task.status === "running" || isTurnAttention(task) ||
    (task.status === "deferred" && task.reason?.code === "usage_limit");
}

/** hub が自然終了するまで追跡するタスク。 */
export function hasActiveTaskWork(task: Task): boolean {
  return task.status === "queued" || needsTaskSessionRecovery(task) ||
    (task.attention?.code === "manager_review") ||
    (task.status === "deferred" && taskRetryAtMs(task.reason) !== undefined);
}

export function countTaskSlots(tasks: readonly Task[], settings: TaskSettings, nowMs: number,
  mergeUsesSlot: (task: Task) => boolean = taskMergeInProgress): SlotUsage {
  const byProject = new Map<string, number>();
  let total = 0;
  for (const task of tasks) {
    const active = task.status === "starting" || task.status === "running" || mergeUsesSlot(task)
      || (isTurnAttention(task) && (!settings.yieldAttentionSlots || task.attention === undefined
        || nowMs - task.attention.sinceMs < settings.attentionTimeoutMs));
    if (!active) continue;
    total++;
    byProject.set(task.project.path, (byProject.get(task.project.path) ?? 0) + 1);
  }
  return { total, byProject };
}

export function taskSlotsForProject(project: TaskProject, usage: TaskSlotUsage, settings: TaskSettings): TaskSlots & { project: SlotCount } {
  const manualProject = settings.countManualSessions ? usage.manual.byProject.get(project.path) ?? 0 : 0;
  return {
    global: globalTaskSlots(usage, settings),
    project: { used: (usage.tasks.byProject.get(project.path) ?? 0) + manualProject, limit: taskProjectLimit(project, settings) },
  };
}

export function globalTaskSlots(usage: TaskSlotUsage, settings: TaskSettings): SlotCount {
  return { used: usage.tasks.total + (settings.countManualSessions ? usage.manual.total : 0), limit: settings.globalLimit };
}

export function taskProjectLimit(project: TaskProject, settings: TaskSettings): number {
  if (project.kind === "directory") return 1;
  return settings.projectOverrides.find((entry) => entry.projectPath === project.path)?.limit ?? settings.defaultProjectLimit;
}

export function taskPauseReason(settings: TaskSettings, switches: TaskStartSwitches): TaskReason | undefined {
  if (switches.hostReplacing) return { code: "host_replacing" };
  if (settings.paused || switches.pauseFile) return { code: "paused" };
  return undefined;
}

export function isWaitingForTaskStart(task: Task): boolean {
  return task.status === "queued" || codexUsageResumeAtMs(task) !== undefined ||
    (task.status === "deferred" && taskRetryAtMs(task.reason) !== undefined);
}

function effectivePriorities(waiting: readonly Task[]): Map<string, number> {
  const byId = new Map(waiting.map((task) => [task.id, task]));
  const effective = new Map<string, number>();
  // 上の優先度からたどれば、一度決まった優先度で下の優先度から再訪する必要がない。
  for (const [rank, priority] of TASK_PRIORITIES.entries()) {
    const pending = waiting.filter((task) => task.priority === priority);
    while (pending.length > 0) {
      const task = pending.pop()!;
      if (effective.has(task.id)) continue;
      effective.set(task.id, rank);
      for (const id of task.dependsOn) {
        const dependency = byId.get(id);
        if (dependency !== undefined) pending.push(dependency);
      }
    }
  }
  return effective;
}

function dependencyReason(task: Task, byId: ReadonlyMap<string, Task>, worktreePresent: (path: string) => boolean): TaskReason | undefined {
  let firstWaiting: TaskReason | undefined;
  let firstMissing: TaskReason | undefined;
  let firstWorktree: TaskReason | undefined;
  for (const taskId of task.dependsOn) {
    const dependency = byId.get(taskId);
    const removed = dependency === undefined ? task.removedDependencies?.find((entry) => entry.taskId === taskId) : undefined;
    const record = dependency ?? removed;
    if (record === undefined) {
      firstMissing ??= { code: "dependency_missing", values: { taskId } };
      continue;
    }
    const values = { taskId, title: record.title };
    if (removed?.result === "failed" || dependency?.status === "failed" || dependency?.status === "cancelled") {
      return { code: "dependency_failed", values };
    }
    if (dependency !== undefined && !taskDependencySatisfied(dependency)) {
      firstWaiting ??= { code: "dependency_wait", values };
      continue;
    }
    if (task.inheritWorktreeFrom === taskId && keepsLegacyWorktreeInheritance(task)) continue;
    if (firstWorktree === undefined && recordedTaskWorktrees(record).some(worktreePresent)) {
      firstWorktree = { code: "dependency_worktree_wait", values };
    }
  }
  return firstMissing ?? firstWaiting ?? firstWorktree;
}

export function selectNextTask(input: {
  tasks: readonly Task[];
  usage: TaskSlotUsage;
  settings: TaskSettings;
  nowMs: number;
  switches: TaskStartSwitches;
  admission?: AdmissionSample;
  automatic?: AutomaticSlots;
  claudeWaits?: readonly (number | undefined)[];
}): { next: Task | undefined; reasons: Map<string, TaskReason> } {
  const { tasks, usage, settings, nowMs, switches, admission = {}, automatic } = input;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const waiting = tasks.filter(isWaitingForTaskStart);
  const priorities = effectivePriorities(waiting);
  waiting.sort((a, b) => priorities.get(a.id)! - priorities.get(b.id)!
    || a.order - b.order || a.createdAtMs - b.createdAtMs);

  const reasons = new Map<string, TaskReason>();
  const worktrees = new Map<string, boolean>();
  const worktreePresent = (path: string): boolean => {
    const cached = worktrees.get(path);
    if (cached !== undefined) return cached;
    const present = taskWorktreePresent(path);
    worktrees.set(path, present);
    return present;
  };
  const retryByMethod = new Map<Task["execution"]["method"], number>();
  const taggedOwners = new Map<string, Set<string>>();
  for (const task of tasks) {
    // 会話が再開し得る間や受領照合中は、実行枠を譲ってもタグを保持する。
    if (task.exclusiveTag !== undefined && (needsTaskSessionRecovery(task) || hasUnconfirmedTaskDelivery(task) ||
        (task.status === "queued" && task.launch?.codexUsageFailedAtMs !== undefined && task.launch.phase === "started"))) {
      const owners = taggedOwners.get(task.exclusiveTag) ?? new Set<string>();
      owners.add(task.id);
      taggedOwners.set(task.exclusiveTag, owners);
    }
    if (task.status === "deferred" && !isWaitingForTaskStart(task) && task.reason !== undefined) reasons.set(task.id, task.reason);
    const atMs = task.status === "deferred" ? taskRetryAtMs(task.reason) : undefined;
    if (atMs !== undefined && atMs > nowMs) {
      const method = task.execution.method;
      retryByMethod.set(method, Math.min(atMs, retryByMethod.get(method) ?? Infinity));
    }
  }
  const paused = taskPauseReason(settings, switches);
  const planWaits = usageWaits(tasks, nowMs, input.claudeWaits ?? []);
  let next: Task | undefined;
  for (const task of waiting) {
    const retryAtMs = task.status === "deferred" ? taskRetryAtMs(task.reason) : undefined;
    const startNow = task.status === "queued" && task.startNow === true;
    const { global, project } = taskSlotsForProject(task.project, usage, settings);
    const countedSessions = usage.manual.projectBySession;
    if (settings.countManualSessions && (task.exclusiveTag !== undefined || task.launch?.codexUsageFailedAtMs !== undefined) &&
        hasUnconfirmedTaskDelivery(task) &&
        task.sessionName !== undefined && countedSessions?.has(task.sessionName)) {
      // 受領照合で既に動いている自分の会話に戻るとき、その枠を再び要求しない。
      global.used--;
      if (countedSessions.get(task.sessionName) === task.project.path) project.used--;
    }
    let reason = paused;
    if (retryAtMs !== undefined && retryAtMs > nowMs) reason = task.reason;
    if ((codexUsageResumeAtMs(task) ?? -Infinity) > nowMs) reason = task.reason;
    reason ??= dependencyReason(task, byId, worktreePresent);
    if (reason === undefined && !startNow && task.notBeforeMs !== undefined && task.notBeforeMs > nowMs) {
      reason = { code: "not_before", values: { atMs: task.notBeforeMs } };
    }
    const method = task.execution.method;
    const resumeAt = retryByMethod.get(method);
    if (reason === undefined && retryAtMs === undefined && resumeAt !== undefined && (task.attempt === 0 || task.retryFromScratch)) {
      reason = { code: "execution_retry_wait", values: { method, atMs: resumeAt } };
    }
    if (reason === undefined && task.exclusiveTag !== undefined) {
      const owners = taggedOwners.get(task.exclusiveTag);
      if (owners !== undefined && (owners.size > 1 || !owners.has(task.id))) {
        reason = { code: "exclusive_tag", values: { tag: task.exclusiveTag } };
      }
    }
    if (reason === undefined) {
      reason = planWaits.get(method) ?? usageBrake(task, settings, admission, nowMs);
    }
    if (reason === undefined && project.used >= project.limit) reason = { code: "project_limit", values: { ...project } };
    if (reason === undefined && !startNow && automatic !== undefined) {
      if (taskNeedsWorktreeCreation(task) && admission.host?.diskLow.has(task.project.path)) {
        reason = { code: "worktree_disk_low" };
      } else if (global.used >= automatic.limit) {
        reason = { code: "host_capacity", values: { limit: automatic.limit, reason: automatic.reason } };
      }
    } else if (reason === undefined && !startNow && global.used >= global.limit) {
      reason = { code: "global_limit", values: { ...global } };
    }
    if (reason !== undefined) reasons.set(task.id, reason);
    else if (next === undefined) next = task;
    else reasons.set(task.id, { code: "queue_order" });
  }
  // やり直し時刻を過ぎた持ち越しは、呼び出し側で retry_due を反映してから開始する。
  return { next, reasons };
}
