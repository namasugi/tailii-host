import { defaultTaskSettings, type Task, type TaskProject, type TaskSettings } from "../src/tasks/types.js";

export const projectA: TaskProject = { path: "/work/a", kind: "git" };
export const projectB: TaskProject = { path: "/work/b", kind: "git" };

export function task(id: string, fields: Partial<Task> = {}): Task {
  return {
    id, title: id, cwd: projectA.path, project: projectA, priority: "medium", order: 0,
    prompt: "作業してください", execution: { method: "claude", permissionMode: "default" },
    createWorktree: true, dependsOn: [], confirmation: "none", status: "queued", attempt: 0,
    retryCount: 0, createdAtMs: 1, createdBy: "app", requestId: id, ...fields,
  };
}

export function taskMemoryStore(tasks: Task[] = [], settings: TaskSettings = defaultTaskSettings()) {
  let stopWatch: (() => void) | undefined;
  const memory = {
    tasks, settings, paused: false, writes: 0, failTasks: false, failSettings: false,
    async readTasks() { return structuredClone(memory.tasks); },
    async readSettings() { return structuredClone(memory.settings); },
    async writeTasks(next: readonly Task[]) {
      if (memory.failTasks) throw new Error("タスクの保存失敗");
      memory.tasks = structuredClone([...next]);
      memory.writes++;
    },
    async writeSettings(next: TaskSettings) {
      if (memory.failSettings) throw new Error("設定の保存失敗");
      memory.settings = structuredClone(next);
    },
    async isPaused() { return memory.paused; },
    async watchPause(callback: () => void) {
      stopWatch = callback;
      return () => { stopWatch = undefined; };
    },
    setPaused(value: boolean) {
      memory.paused = value;
      stopWatch?.();
    },
    async setPauseFile(value: boolean) { memory.setPaused(value); },
  };
  return memory;
}
