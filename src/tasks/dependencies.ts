import { lstatSync } from "node:fs";
import type { RemovedTaskDependency, Task, TaskOperationContext } from "./types.js";

export function taskDependencySatisfied(task: Task): boolean {
  return task.status === "acknowledged" || task.status === "completed";
}

export function taskWorktreePresent(path: string): boolean {
  // 旧版の起動記録に作業サブフォルダが入っていれば、管理する worktree の根を調べる。
  const marker = "/.claude/worktrees/";
  const start = path.lastIndexOf(marker);
  const subfolder = start === -1 ? -1 : path.indexOf("/", start + marker.length);
  try {
    lstatSync(subfolder === -1 ? path : path.slice(0, subfolder));
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

export function recordedTaskWorktrees(task: Task | RemovedTaskDependency): readonly string[] {
  const previous = task.previousWorktreePaths ?? [];
  return task.worktreePath === undefined ? previous : [...previous, task.worktreePath];
}

/** 旧版がすでに開いた会話や、開く要求を送った会話は同じ場所で照合する。 */
export function keepsLegacyWorktreeInheritance(task: Task): boolean {
  return task.inheritWorktreeFrom != null && !task.retryFromScratch &&
    (task.sessionId !== undefined || task.launch?.requested === true);
}

/** 編集後の辺から自分へ戻れるか。別の場所にある既存の輪にも追跡を止められる。 */
export function wouldIntroduceTaskCycle(tasks: readonly Task[], taskId: string, dependsOn: readonly string[]): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const pending = [...dependsOn];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === taskId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) pending.push(dependency);
  }
  return false;
}

/** 同じ ID を別の窓口が使っても、相手の操作として再生しない。 */
export function findTaskByPutRequest(tasks: readonly Task[], request: TaskOperationContext): Task | undefined {
  return tasks.find((task) =>
    ((task.opsCreated ? "ops" : task.createdBy) === request.origin && task.requestId === request.requestId)
    || task.putRequests?.some((entry) => entry.origin === request.origin && entry.requestId === request.requestId),
  );
}
