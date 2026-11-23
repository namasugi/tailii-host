import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runTask } from "../src/commands/taskCommand.js";
import type { HubLink } from "../src/hub/hubClient.js";
import type { TaskQueueResponse } from "../src/protocol/taskMessages.js";
import { TaskStore } from "../src/tasks/store.js";
import { makeTempDir } from "./helpers.js";

function harness(ownerHasTerminal: boolean, options: { supported?: boolean; disconnect?: boolean } = {}) {
  let output = "";
  let error = "";
  const pause = vi.fn(async (_paused: boolean) => {});
  const wire: TaskQueueResponse = { type: "task_put_result", id: "repeat", v: 1, ok: false, error: "bot_task_add_denied" };
  const hub: HubLink = {
    onMessage: null, onReconnect: null,
    async waitUntilReady() {
      hub.onReconnect?.({ bootId: "test", disconnectedAtMs: null, taskCommand: options.supported ?? true });
      return true;
    },
    send: vi.fn((message) => {
      if (message.type !== "task_queue_request") return false;
      if (options.disconnect) hub.onDisconnect?.();
      else hub.onMessage?.({ type: "task_queue_response", id: message.id, payload: wire });
      return true;
    }),
    close: vi.fn(),
  };
  const run = (...argv: string[]) => runTask(argv, {
    connect: () => hub, readStdin: async () => "指示\n詳細\n", setPauseFile: pause, ownerHasTerminal,
    cwd: "/work/project", write: (value) => { output += value; }, writeError: (value) => { error += value; },
  });
  return { run, hub, pause, output: () => output, error: () => error };
}

describe("タスク CLI", () => {
  it("端末で --json を付けた登録も Bot の提案として、依頼 ID と標準入力を hub に渡す", async () => {
    const t = harness(true);
    expect(await t.run("add", "--json", "--request-id", "repeat", "--cwd", "src", "--no-worktree")).toBe(5);
    expect(t.hub.send).toHaveBeenCalledWith(expect.objectContaining({
      origin: "bot", payload: { v: 1, id: "repeat", type: "task_put", draft: true,
        task: expect.objectContaining({ cwd: "/work/project/src", prompt: "指示\n詳細\n", createWorktree: false }) },
    }));
    expect(JSON.parse(t.output())).toMatchObject({ ok: false, error: "bot_task_add_denied" });
    expect(t.hub.close).toHaveBeenCalledOnce();
  });

  it("末尾に付ける文言をテンプレートで選ぶか、付けない指定を hub に渡す", async () => {
    const chosen = harness(true);
    await chosen.run("add", "--request-id", "pick", "--appendix", "report");
    expect(chosen.hub.send).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ task: expect.objectContaining({ promptAppendix: { templateId: "report" } }) }),
    }));
    const none = harness(true);
    await none.run("add", "--request-id", "none", "--no-appendix");
    expect(none.hub.send).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ task: expect.objectContaining({ promptAppendix: null }) }),
    }));
    const both = harness(true);
    expect(await both.run("add", "--appendix", "report", "--no-appendix")).toBe(2);
    expect(both.hub.send).not.toHaveBeenCalled();
  });

  it("旧版の hub には依頼元を誤って送らない", async () => {
    const t = harness(true, { supported: false });
    expect(await t.run("add", "--request-id", "repeat")).toBe(6);
    expect(t.hub.send).not.toHaveBeenCalled();
    expect(t.error()).toContain("対応していません");
  });

  it("登録の途中で切断されたら同じ依頼 ID での再試行を案内する", async () => {
    const t = harness(true, { disconnect: true });
    expect(await t.run("add", "--request-id", "repeat")).toBe(7);
    expect(t.hub.send).toHaveBeenCalledWith(expect.objectContaining({ origin: "command" }));
    expect(t.error()).toContain("--request-id repeat");
  });

  it("停止を端末からだけ操作でき、停止と解除は既存のファイルで完結する", async () => {
    const owner = harness(true);
    const bot = harness(false);
    expect(await owner.run("pause")).toBe(0);
    expect(owner.pause).toHaveBeenCalledWith(true);
    expect(owner.hub.send).not.toHaveBeenCalled();
    expect(await bot.run("resume", "--json")).toBe(5);
    expect(bot.pause).not.toHaveBeenCalled();
    const dir = makeTempDir("task-cli-pause");
    const store = new TaskStore({ dir });
    await store.setPauseFile(false);
    await store.setPauseFile(true);
    await store.setPauseFile(true);
    expect(existsSync(join(dir, "paused"))).toBe(true);
    expect(await store.isPaused()).toBe(true);
    await store.setPauseFile(false);
    expect(await store.isPaused()).toBe(false);
  });
});
