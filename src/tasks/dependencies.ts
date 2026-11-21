import type { Task, TaskOperationContext } from "./types.js";

export function taskDependencySatisfied(task: Task): boolean {
  return task.status === "acknowledged" || task.status === "completed";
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
    (task.createdBy === request.origin && task.requestId === request.requestId)
    || task.putRequests?.some((entry) => entry.origin === request.origin && entry.requestId === request.requestId),
  );
}
