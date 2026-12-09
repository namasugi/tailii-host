import { taskDependencySatisfied } from "./dependencies.js";
import { failureNeedsAttention, isTerminalTask, taskMergeInProgress, taskReviewCardRequest } from "./state.js";
import type { RemovedTaskDependency, Task } from "./types.js";

export const TASK_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** 片付けと期限切れで同じ処理を使い、残っている後続へ結果を引き継ぐ。 */
export function archiveTasks(tasks: readonly Task[], ids: ReadonlySet<string>): Task[] {
  const removed = new Map<string, RemovedTaskDependency>();
  for (const task of tasks) {
    if (!ids.has(task.id) || (task.status !== "draft" && !isTerminalTask(task))) continue;
    removed.set(task.id, { taskId: task.id, title: task.title, result: taskDependencySatisfied(task) ? "satisfied" : "failed",
      ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
      ...(task.previousWorktreePaths !== undefined ? { previousWorktreePaths: task.previousWorktreePaths } : {}) });
  }
  return tasks.filter((task) => !removed.has(task.id)).map((task) => {
    const records = new Map(task.removedDependencies?.map((entry) => [entry.taskId, entry]));
    let changed = false;
    for (const id of task.dependsOn) {
      const entry = removed.get(id);
      if (entry === undefined) continue;
      records.set(id, entry);
      changed = true;
    }
    return changed ? { ...task, removedDependencies: [...records.values()] } : task;
  });
}

export function pruneExpiredTasks(tasks: readonly Task[], nowMs: number): { tasks: Task[]; removedIds: string[] } {
  const cutoff = nowMs - TASK_RETENTION_MS;
  const expired = tasks.flatMap((task) =>
    isTerminalTask(task) && !taskMergeInProgress(task) && !failureNeedsAttention(task) &&
      taskReviewCardRequest(task)?.creating !== true && task.endedAtMs !== undefined && task.endedAtMs <= cutoff
      ? [{ id: task.id, endedAtMs: task.endedAtMs }] : []);
  expired.sort((a, b) => a.endedAtMs - b.endedAtMs);
  const removedIds = expired.map((task) => task.id);
  return { tasks: archiveTasks(tasks, new Set(removedIds)), removedIds };
}
