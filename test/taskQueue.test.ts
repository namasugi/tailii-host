import { afterEach, describe, expect, it } from "vitest";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import { TASK_RETENTION_MS } from "../src/tasks/retention.js";
import { defaultTaskSettings, type TaskOperationContext, type TaskSettings } from "../src/tasks/types.js";
import { projectA, projectB, task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const context = (requestId: string, origin: TaskOperationContext["origin"] = "app"): TaskOperationContext => ({ origin, requestId });
const putTask = { cwd: projectA.path, prompt: "指示\n詳細" };
const codex = { method: "codex", permissionMode: "default", model: "codex-model" } as const;

async function open(store = taskMemoryStore(), options: Partial<TaskQueueOptions> = {}) {
  let id = 0;
  const queue = await TaskQueue.open({
    store, newId: () => `q-${++id}`,
    resolveProject: async (cwd) => {
      if (cwd === "/missing") throw new Error("フォルダが無い");
      if (cwd.startsWith(projectA.path)) return projectA;
      if (cwd.startsWith(projectB.path)) return projectB;
      return { path: cwd, kind: "directory" };
    },
    ...options,
  });
  queues.push(queue);
  return { queue, store };
}

afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
});

describe("タスク管理の操作", () => {
  it("排他タグを正規化して保存し、既存のタグを部分編集で保持・解除できる", async () => {
    const { queue, store } = await open();
    expect(await queue.list(context("capability"))).toMatchObject({ supportsExclusiveTags: true });
    expect(await queue.put(context("put"), { task: { ...putTask, exclusiveTag: " か\u3099 " } }))
      .toMatchObject({ ok: true, task: { exclusiveTag: "が" } });
    expect(await queue.put(context("retain"), { taskId: "q-1", task: { title: "編集" } }))
      .toMatchObject({ ok: true, task: { exclusiveTag: "が" } });
    const cleared = await queue.put(context("clear"), { taskId: "q-1", task: { exclusiveTag: null } });
    expect(cleared).toMatchObject({ ok: true });
    expect(cleared).not.toHaveProperty("task.exclusiveTag");
    expect(store.tasks[0]?.exclusiveTag).toBeUndefined();
    expect(await queue.put(context("blank"), { task: { ...putTask, exclusiveTag: "  " } }))
      .toEqual({ ok: false, error: "invalid_task" });
  });

  it("利用枠待ちの会話からタグが先に外れるのを防ぐ", async () => {
    const waiting = task("usage", { status: "deferred", reason: { code: "usage_limit" }, exclusiveTag: "device" });
    const { queue } = await open(taskMemoryStore([waiting]));
    expect(await queue.put(context("remove"), { taskId: waiting.id, task: { exclusiveTag: null } }))
      .toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.put(context("change"), { taskId: waiting.id, task: { exclusiveTag: "simulator" } }))
      .toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.put(context("title"), { taskId: waiting.id, task: { title: "題名を変更" } }))
      .toMatchObject({ ok: true, task: { exclusiveTag: "device" } });
  });

  it("受領待ちのタグは保留中も保持し、中止が確認できたときに解放する", async () => {
    const owner = task("owner", { exclusiveTag: "device", sessionName: "session", sessionId: "conversation", pendingDeliveryRecovery: true,
      launch: { phase: "started", generation: 1, name: "session", sendId: "send", promptKind: "initial", inputAtMs: 1 } });
    const waiter = task("waiter", { project: projectB, cwd: projectB.path, exclusiveTag: "device" });
    const stop = async () => false;
    const { queue } = await open(taskMemoryStore([owner, waiter], { ...defaultTaskSettings(), paused: true }), {
      conversations: { start: async () => ({ kind: "started" }), stop },
    });
    expect(await queue.action(context("hold"), owner.id, "hold")).toMatchObject({ ok: true, task: { status: "deferred" } });
    await queue.setSettings(context("resume"), { paused: false });
    expect(await queue.list(context("waiting"), projectB.path)).toMatchObject({ tasks: [{ id: waiter.id, reason: { code: "exclusive_tag" } }] });
    expect(await queue.put(context("clear"), { taskId: owner.id, task: { exclusiveTag: null } }))
      .toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.action(context("cancel"), owner.id, "cancel")).toEqual({ ok: false, error: "cancel_failed" });
    expect(await queue.detail(context("detail"), owner.id)).toMatchObject({ task: { status: "deferred", exclusiveTag: "device" } });
  });

  it("同時の登録と編集の再送を、依頼元と ID で 1 回だけ保存する", async () => {
    const { queue, store } = await open();
    const request = { task: putTask };
    const responses = await Promise.all([queue.put(context("put"), request), queue.put(context("put"), request)]);
    expect(responses[0]).toEqual(responses[1]);
    expect(store.tasks).toHaveLength(1);
    expect(store.writes).toBe(1);
    const id = store.tasks[0]!.id;
    await queue.put(context("put", "command"), request);
    await queue.put(context("edit"), { taskId: id, task: { title: "変更" } });
    await queue.put(context("edit"), { taskId: id, task: { title: "再適用しない" } });
    expect(store.tasks.map((entry) => entry.createdBy)).toEqual(["app", "command"]);
    expect(store.tasks[0]).toMatchObject({ title: "変更", requestId: "put" });
    expect(store.writes).toBe(3);
  });

  it("空の下書きを捨て、登録したあとに下書きへ戻す操作と実行中の編集を断る", async () => {
    const { queue, store } = await open(taskMemoryStore([task("running", { status: "running", attempt: 1 })]));
    expect(await queue.put(context("draft"), { draft: true, task: { ...putTask, prompt: "" } })).toMatchObject({
      ok: true, task: { status: "draft", createWorktree: false },
    });
    expect(await queue.action(context("cancel"), "q-1", "cancel")).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.put(context("empty"), { taskId: "q-1", draft: false, task: {} })).toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("discard"), "q-1", "archive")).toEqual({ ok: true, taskId: "q-1" });
    expect(await queue.detail(context("detail"), "q-1")).toEqual({ ok: false, error: "not_found" });
    expect(await queue.put(context("draft2"), { draft: true, task: putTask })).toMatchObject({ ok: true, task: { status: "draft" } });
    expect(await queue.put(context("submit"), { taskId: "q-2", draft: false, task: {} })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(await queue.put(context("regress"), { taskId: "q-2", draft: true, task: {} })).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.put(context("edit"), { taskId: "running", task: { title: "別" } })).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.action(context("stop"), "running", "cancel")).toEqual({ ok: false, error: "cancel_failed" });
    expect(store.tasks.map((entry) => entry.status)).toEqual(["running", "queued"]);
  });

  it("git の並列設定を既定にし、直接の worktree 先行が 1 件のときに引き継ぐ", async () => {
    const settings = { ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, limit: 2 }] };
    const { queue } = await open(taskMemoryStore([
      task("source", { createWorktree: true }), task("plain", { createWorktree: false }), task("source2", { createWorktree: true }),
    ], settings));
    expect(await queue.put(context("auto"), { task: { ...putTask, dependsOn: ["plain", "source"] } })).toMatchObject({
      ok: true, task: { createWorktree: true, inheritWorktreeFrom: "source" },
    });
    expect(await queue.put(context("override"), { taskId: "q-1", task: { inheritWorktreeFrom: null } })).toMatchObject({
      ok: true, task: { inheritWorktreeFrom: null },
    });
    const multiple = await queue.put(context("multiple"), { task: { ...putTask, dependsOn: ["source", "source2"] } });
    expect(multiple).toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(multiple).not.toHaveProperty("task.inheritWorktreeFrom");
    expect(await queue.put(context("explicit"), { taskId: "q-2", task: { inheritWorktreeFrom: "source2", createWorktree: false } }))
      .toMatchObject({ ok: true, task: { inheritWorktreeFrom: "source2", createWorktree: false } });
    expect(await queue.put(context("bad"), { taskId: "q-2", task: { inheritWorktreeFrom: "plain" } }))
      .toEqual({ ok: false, error: "invalid_dependency" });
    expect(await queue.put(context("other"), { task: { ...putTask, cwd: projectB.path } })).toMatchObject({ task: { createWorktree: false } });
    expect(await queue.put(context("outside"), { task: { ...putTask, cwd: "/notes", createWorktree: true } }))
      .toEqual({ ok: false, error: "invalid_task" });
  });

  it("依存の輪とプロジェクトをまたぐ依存を保存前に断る", async () => {
    const { queue, store } = await open(taskMemoryStore([
      task("first"), task("second", { dependsOn: ["first"] }), task("other", { project: projectB, cwd: projectB.path }),
    ]));
    expect(await queue.put(context("cycle"), { taskId: "first", task: { dependsOn: ["second"] } }))
      .toEqual({ ok: false, error: "dependency_cycle" });
    expect(await queue.put(context("different"), { taskId: "first", task: { dependsOn: ["other"] } }))
      .toEqual({ ok: false, error: "invalid_dependency" });
    expect(await queue.put(context("move"), { taskId: "first", task: { cwd: projectB.path } }))
      .toEqual({ ok: false, error: "invalid_dependency" });
    expect(store.writes).toBe(0);
  });

  it("同じ優先度で指定された位置だけを並べ替え、不正な配列を断る", async () => {
    const { queue, store } = await open(taskMemoryStore([
      task("a", { order: 2 }), task("b", { order: 3 }), task("c", { order: 4 }), task("high", { priority: "high" }),
    ]));
    expect(await queue.reorder(context("reorder"), ["c", "a"])).toEqual({ ok: true });
    expect(store.tasks.filter((entry) => entry.priority === "medium").sort((a, b) => a.order - b.order).map((entry) => entry.id))
      .toEqual(["c", "b", "a"]);
    expect(await queue.reorder(context("duplicate"), ["c", "c"])).toEqual({ ok: false, error: "invalid_order" });
    expect(await queue.reorder(context("priority"), ["c", "high"])).toEqual({ ok: false, error: "invalid_order" });
  });

  it("プリセットの更新と登録済みの設定を分離し、実行を指定したやり直しを新規会話として保存する", async () => {
    const { queue, store } = await open(taskMemoryStore([
      task("failed", { status: "failed", sessionName: "previous", sessionId: "p", worktreePath: "/old", attempt: 3, retryCount: 2 }),
    ]));
    await queue.setSettings(context("presets"), { presets: [{ id: "build", name: "実装", execution: codex }], defaultPresetId: "build" });
    await queue.put(context("registered"), { task: putTask });
    await queue.setSettings(context("changed"), { presets: [{ id: "build", name: "実装", execution: { ...codex, model: "other" } }] });
    expect(await queue.action(context("both"), "failed", "retry", { presetId: "build", execution: codex }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("missing"), "failed", "retry", { presetId: "missing" }))
      .toEqual({ ok: false, error: "preset_not_found" });
    expect(await queue.action(context("retry"), "failed", "retry", { presetId: "build" })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(store.tasks[0]).toMatchObject({
      execution: { model: "other" }, retryFromScratch: true, attempt: 3, retryCount: 0, sessionName: undefined, worktreePath: undefined,
    });
    expect(store.tasks[1]?.execution.model).toBe("codex-model");
  });

  it("設定は部分変更し、未知の拡張欄を台帳に保持して公開時に落とす", async () => {
    const settings: TaskSettings = Object.assign(defaultTaskSettings(), {
      future: true, presets: [{ id: "p", name: "旧", execution: { ...codex, futureEffort: "x" }, futurePreset: 1 }],
      defaultPresetId: "p", projectOverrides: [{ projectPath: projectA.path, limit: 2, future: 1 }],
    });
    const { queue, store } = await open(taskMemoryStore([], settings));
    expect(await queue.setSettings(context("dangling"), { presets: [] })).toEqual({ ok: false, error: "invalid_settings" });
    const result = await queue.setSettings(context("patch"), {
      retryLimit: 0, paused: true, presets: [{ id: "p", name: "新", execution: codex }],
      projectOverrides: [{ projectPath: projectA.path }],
    });
    expect(result).toMatchObject({ ok: true, settings: { globalLimit: 2, retryLimit: 0, paused: true } });
    expect(result).not.toHaveProperty("settings.future");
    expect(store.settings).toMatchObject({ future: true, presets: [{ futurePreset: 1, execution: { futureEffort: "x" } }],
      projectOverrides: [{ future: 1 }] });
    expect(store.settings.projectOverrides[0]?.limit).toBeUndefined();
  });

  it("保存に失敗したタスクや設定を公開せず、再送で回復する", async () => {
    const { queue, store } = await open(taskMemoryStore([task("original")]));
    store.failTasks = true;
    store.failSettings = true;
    expect(await queue.put(context("edit"), { taskId: "original", task: { title: "変更" } })).toEqual({ ok: false, error: "storage_failed" });
    expect(await queue.setSettings(context("patch"), { globalLimit: 5 })).toEqual({ ok: false, error: "storage_failed" });
    expect(await queue.detail(context("detail"), "original")).toMatchObject({ task: { title: "original" } });
    expect(await queue.list(context("list"))).toMatchObject({ settings: { globalLimit: 2 } });
    store.failTasks = false;
    expect(await queue.put(context("edit"), { taskId: "original", task: { title: "変更" } })).toMatchObject({ task: { title: "変更" } });
  });

  it("起動時に掃除し、フォルダ選択なしでも要対応の件数と全体枠を返す", async () => {
    const time = Date.now();
    const { queue, store } = await open(taskMemoryStore([
      task("old", { status: "failed", endedAtMs: time - TASK_RETENTION_MS - 1 }),
      task("review", { status: "attention", attention: { code: "self_review", sinceMs: time } }),
      task("question", { status: "attention", project: projectB, attention: { code: "question", sinceMs: time } }),
      task("failed", { status: "failed", endedAtMs: time }),
    ]));
    const result = await queue.list(context("badges"));
    expect(result).toMatchObject({ ok: true, tasks: [], slots: { global: { used: 1, limit: 2 } }, attentionByProject: [
      { project: projectA, count: 1 }, { project: projectB, count: 1 },
    ] });
    expect(result).not.toHaveProperty("slots.project");
    expect(await queue.list(context("subfolder"), projectA.path + "/nested")).toMatchObject({
      project: projectA, tasks: [{ id: "review" }, { id: "failed" }],
    });
    expect(store.tasks.map((entry) => entry.id)).toEqual(["review", "question", "failed"]);
  });
});
