import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runTask } from "../src/commands/taskCommand.js";
import type { HubLink } from "../src/hub/hubClient.js";
import type { TaskQueueResponse } from "../src/protocol/taskMessages.js";
import { TaskStore } from "../src/tasks/store.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";

function harness(ownerHasTerminal: boolean, options: { supported?: boolean; disconnect?: boolean; wire?: (id: string) => TaskQueueResponse } = {}) {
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
      else hub.onMessage?.({ type: "task_queue_response", id: message.id, payload: options.wire?.(message.payload.id) ?? wire });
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

  it("自動取り込みのオンとオフを指定でき、同時指定は断る", async () => {
    for (const enabled of [true, false]) {
      const cli = harness(true);
      await cli.run("add", "--request-id", "merge", enabled ? "--auto-merge" : "--no-auto-merge");
      expect(cli.hub.send).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
        task: expect.objectContaining({ autoMerge: enabled, createWorktree: undefined }),
      }) }));
    }
    const cli = harness(true);
    expect(await cli.run("add", "--auto-merge", "--no-auto-merge")).toBe(2);
    expect(cli.hub.send).not.toHaveBeenCalled();
  });

  it("定型文を選ぶか、付けない指定を hub に渡す", async () => {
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

  it("種別と、種別の指示を付けない指定を hub に渡し、知らない種別を断る", async () => {
    const chosen = harness(true);
    await chosen.run("add", "--request-id", "kind", "--kind", "investigate", "--no-kind-instruction");
    expect(chosen.hub.send).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ task: expect.objectContaining({ kind: "investigate", kindInstruction: null }) }),
    }));
    const plain = harness(true);
    await plain.run("add", "--request-id", "plain");
    const sent = vi.mocked(plain.hub.send).mock.calls[0]![0] as { payload: { task: Record<string, unknown> } };
    expect(sent.payload.task["kind"]).toBeUndefined();
    expect(sent.payload.task["kindInstruction"]).toBeUndefined();
    for (const args of [["--kind", "chore"], ["--no-kind-instruction"]]) {
      const bad = harness(true);
      expect(await bad.run("add", ...args)).toBe(2);
      expect(bad.hub.send).not.toHaveBeenCalled();
    }
  });

  it("一覧と詳細に種別の名前を出し、--json には kind を載せる", async () => {
    const row = { id: "t1", title: "原因を探す", cwd: "/work/project", project: { path: "/work/project", kind: "git" as const }, priority: "medium" as const,
      order: 0, execution: { method: "claude" as const, permissionMode: "default" as const }, createWorktree: false, dependsOn: [],
      confirmation: "none" as const, status: "queued" as const, attempt: 0, createdAtMs: 1, createdBy: "command" as const, requestId: "r",
      kind: "investigate" as const, promptPreview: "原因", promptTruncated: false };
    const list = harness(true, { wire: (id) => ({ type: "task_list_response", v: 1, id, ok: true, tasks: [row, { ...row, id: "t2", kind: undefined }],
      settings: { ...defaultTaskSettings() }, slots: { global: { used: 0, limit: 2 } }, attentionByProject: [] }) });
    expect(await list.run("list")).toBe(0);
    expect(list.output()).toBe("t1\tqueued\t[調査] 原因を探す\nt2\tqueued\t原因を探す\n");
    const detail = harness(true, { wire: (id) => ({ type: "task_detail_response", v: 1, id, ok: true, task: { ...row, prompt: "原因" } }) });
    expect(await detail.run("show", "t1")).toBe(0);
    expect(detail.output().startsWith("種別: 調査\n{")).toBe(true);
    const json = harness(false, { wire: (id) => ({ type: "task_detail_response", v: 1, id, ok: true, task: { ...row, prompt: "原因" } }) });
    expect(await json.run("show", "t1", "--json")).toBe(0);
    expect(JSON.parse(json.output())).toMatchObject({ task: { kind: "investigate" } });
  });

  it.each([false, true])("取り込み後の差し戻しに試行番号と指摘を渡す (Bot=%s)", async (bot) => {
    const t = harness(!bot, { wire: (id) => ({ type: "task_action_result", id, v: 1, ok: true, taskId: "task" }) });
    expect(await t.run("review", "task", "--redo", "--attempt", "3", "--note", "見直してください", ...(bot ? ["--json"] : []))).toBe(0);
    expect(t.hub.send).toHaveBeenCalledWith(expect.objectContaining({ origin: bot ? "bot" : "command",
      payload: expect.objectContaining({ type: "task_action", action: "review_redo", taskId: "task",
        reviewAttempt: 3, note: "見直してください" }),
    }));
  });

  it("旧版の hub には依頼元を誤って送らない", async () => {
    const t = harness(true, { supported: false });
    expect(await t.run("add", "--request-id", "repeat")).toBe(6);
    expect(t.hub.send).not.toHaveBeenCalled();
    expect(t.error()).toContain("ホストを更新するとタスクコマンドを使えます");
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
