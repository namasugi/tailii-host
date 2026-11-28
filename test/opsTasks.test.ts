import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpsTaskHandler, createOpsTaskRecovery } from "../src/ops/tasks.js";
import { parseOpsTaskArgs } from "../src/ops/taskArgs.js";
import type { OpsArgs, OpsPlan } from "../src/ops/contract.js";
import type { TaskConversationPort } from "../src/tasks/driver.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { decodeStoredTasks } from "../src/tasks/store.js";
import { defaultTaskSettings, type Task } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const app = { origin: "app", requestId: "app-request" } as const;

async function open(input: Task[] = [], cwd = realpathSync(makeTempDir("ops-tasks")), conversations?: TaskConversationPort) {
  const project = { path: cwd, kind: "directory" as const };
  const store = taskMemoryStore(input.map((task) => ({ ...task, cwd, project, createWorktree: false })), {
    ...defaultTaskSettings(), paused: true,
    defaultPresetId: "auto",
    presets: [
      { id: "auto", name: "自動", execution: { method: "codex", permissionMode: "auto", codexSandbox: "danger-full-access" } },
      { id: "normal", name: "通常", execution: { method: "claude", permissionMode: "default" } },
    ],
  });
  const queue = await TaskQueue.open({ store, conversations, configuredCodexSandbox: async () => "read-only",
    resolveProject: async (cwd) => ({ path: cwd, kind: "directory" }) });
  queues.push(queue);
  const handler = createOpsTaskHandler(queue);
  const apply = async (verb: string, args: OpsArgs, requestId = `ops-${verb}`) => {
    const result = await handler(`task.${verb}`, args, requestId);
    return "apply" in result ? (result as OpsPlan).apply() : result;
  };
  return { queue, cwd, store, handler, apply };
}

afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
});

describe("ops のタスク操作", () => {
  it("既定の承認迂回を通常設定に置き換え、出力指定にかかわらず明示した場合だけ下書きにする", async () => {
    const { apply, cwd, queue, store } = await open();
    const first = await apply("create", await parseOpsTaskArgs("task.create", ["--cwd", cwd, "--prompt", "本文"]), "queued");
    expect(first).toMatchObject({ status: "completed", task: { status: "queued",
      execution: { method: "codex", permissionMode: "default", codexSandbox: "read-only" } } });
    expect(await apply("create", { task: { cwd, prompt: "本文", presetId: "auto" }, draft: false }, "explicit"))
      .toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    const draft = await apply("create", { task: { cwd, prompt: "本文" }, draft: true }, "draft");
    expect(draft).toMatchObject({ status: "completed", task: { status: "draft" } });
    const taskId = store.tasks.find((task) => task.status === "draft")!.id;
    expect(await apply("retry", { taskId })).toMatchObject({ status: "invalid_state" });
    expect(await apply("register", { taskId })).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(await apply("list", { cwd, state: "queued" })).toMatchObject({ status: "ok", tasks: [
      { id: store.tasks[0]!.id, reason: { code: "paused" } }, { id: taskId, reason: { code: "paused" } },
    ] });
    expect(await apply("settings", {})).toMatchObject({ status: "ok", settings: { presets: [{ id: "auto" }, { id: "normal" }] } });
    expect(await createOpsTaskRecovery(queue)("task.register", { taskId }, "ops-register"))
      .toMatchObject({ status: "completed", task: { id: taskId } });
    const restored = decodeStoredTasks(JSON.parse(JSON.stringify(store.tasks)), []);
    expect(restored.every((task) => task.opsNormal === true && task.execution.permissionMode === "default")).toBe(true);
  });

  it("旧タスクの保存済みの迂回設定を拒否し、設定を選び直した再試行だけ新しい会話にする", async () => {
    const unsafe = { method: "claude", permissionMode: "auto" } as const;
    const { apply, store } = await open([
      task("old-draft", { status: "draft", execution: unsafe }),
      task("old-held", { status: "deferred", reason: { code: "held" }, execution: unsafe }),
      task("old-failed", { status: "failed", execution: unsafe, sessionName: "old", sessionId: "old-id", attempt: 1 }),
    ]);
    expect(await apply("edit", { taskId: "old-held", task: { prompt: "変更" } })).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(await apply("register", { taskId: "old-draft" })).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(await apply("resume", { taskId: "old-held" })).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(await apply("retry", { taskId: "old-failed" })).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(store.tasks.every((row) => row.opsNormal === undefined && row.execution.permissionMode === "auto")).toBe(true);
    expect(await apply("edit", { taskId: "old-held", task: { prompt: "変更", presetId: "normal" } }))
      .toMatchObject({ status: "completed", task: { status: "deferred", promptPreview: "変更" } });
    expect(await apply("resume", { taskId: "old-held" })).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(await apply("retry", { taskId: "old-failed", presetId: "normal" })).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(store.tasks.find(({ id }) => id === "old-failed")).toMatchObject({ retryFromScratch: true,
      previousSessionIds: ["old-id"], sessionId: undefined, execution: { method: "claude", permissionMode: "default" } });
  });

  it("付加する制御コマンドを検出し、後から変わった本文を保留して編集と再開で回復する", async () => {
    const cwd = realpathSync(makeTempDir("ops-task-hold"));
    const start = vi.fn<TaskConversationPort["start"]>(async () => ({ kind: "started", sessionId: "sent", sessionName: "session" }));
    const { queue, apply, store } = await open([], cwd, { start, stop: async () => true });
    expect(await apply("create", { draft: false, task: { cwd, prompt: "普通の本文", presetId: "normal",
      promptAppendix: { text: "/model haiku" } } }, "unsafe-appendix")).toMatchObject({ status: "ops_literal_required" });
    expect(await apply("create", { draft: false, task: { cwd, prompt: "普通の本文", presetId: "normal" } }, "safe")).toMatchObject({ status: "completed" });
    const taskId = store.tasks[0]!.id;
    expect(await queue.put(app, { taskId, task: { promptAppendix: { text: "/model haiku" } } })).toMatchObject({ ok: true });
    await queue.setSettings(app, { paused: false });
    await vi.waitFor(() => expect(store.tasks[0]).toMatchObject({ status: "deferred", reason: { code: "held", values: { cause: "ops_literal_required" } } }));
    expect(start).not.toHaveBeenCalled();
    expect(await apply("list", { state: "held" })).toMatchObject({ tasks: [{ id: taskId, reason: { values: { cause: "ops_literal_required" } } }] });
    expect(await apply("show", { taskId })).toMatchObject({ task: { reason: { values: { cause: "ops_literal_required" } } } });
    expect(await apply("edit", { taskId, task: { promptAppendix: null } })).toMatchObject({ task: { status: "deferred" } });
    expect(start).not.toHaveBeenCalled();
    expect(await apply("resume", { taskId })).toMatchObject({ status: "completed", task: { status: "queued" } });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it("受付後にアプリから変更された同じタスクに古い編集を適用しない", async () => {
    const { queue, handler } = await open([task("existing", { status: "draft" })]);
    const plan = await handler("task.edit", { taskId: "existing", task: { title: "古い編集" } }, "was-pending") as OpsPlan;
    await queue.put(app, { taskId: "existing", task: { title: "アプリの編集" } });
    expect(await plan.apply()).toMatchObject({ status: "target_changed" });
    expect(await handler("task.show", { taskId: "existing" })).toMatchObject({ task: { title: "アプリの編集" } });
  });
});
