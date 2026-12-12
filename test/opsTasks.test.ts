import { realpathSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpsTaskHandler, createOpsTaskRecovery } from "../src/ops/tasks.js";
import { parseOpsTaskArgs } from "../src/ops/taskArgs.js";
import type { OpsArgs, OpsPlan } from "../src/ops/contract.js";
import type { TaskConversationPort } from "../src/tasks/driver.js";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import type { PushEventInput } from "../src/push/pushDispatcher.js";
import { taskLaunchPlan } from "../src/tasks/conversation.js";
import { taskLaunchInstructions } from "../src/tasks/text.js";
import { decodeStoredTasks } from "../src/tasks/store.js";
import { defaultTaskSettings, type Task } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const app = { origin: "app", requestId: "app-request" } as const;

async function open(input: Task[] = [], cwd = realpathSync(makeTempDir("ops-tasks")), conversations?: TaskConversationPort,
  extra: Partial<TaskQueueOptions> = {}) {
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
    resolveProject: async (cwd) => ({ path: cwd, kind: "directory" }), ...extra });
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
  it.each(["ultra", "persistent"])("ops task が Codex の --effort %s を保存し、再試行へ渡す", async (effort) => {
    const { apply, cwd } = await open([task("failed", { status: "failed", endedAtMs: Date.now() })]);
    const flags = ["--agent", "codex", "--effort", effort];
    const create = await parseOpsTaskArgs("task.create", ["--cwd", cwd, "--prompt", "本文", ...flags]);
    const retry = await parseOpsTaskArgs("task.retry", ["failed", ...flags]);
    expect(await apply("create", create)).toMatchObject({ status: "completed", task: { execution: { method: "codex", effort } } });
    expect(await apply("retry", retry)).toMatchObject({ status: "completed", task: { execution: { method: "codex", effort } } });
  });
  it("確認カードのオンとオフを区別し、両方の指定を拒む", async () => {
    const { apply, cwd } = await open();
    const args = ["--cwd", cwd, "--prompt", "本文"];
    expect(await apply("create", await parseOpsTaskArgs("task.create", [...args, "--no-review-cards"]), "without"))
      .toMatchObject({ status: "completed", task: { reviewCards: false } });
    await expect(parseOpsTaskArgs("task.create", [...args, "--review-cards", "--no-review-cards"]))
      .rejects.toThrow("併用できません");
  });

  it("既定の承認迂回を通常設定に置き換え、出力指定にかかわらず明示した場合だけ下書きにする", async () => {
    const { apply, cwd, queue, store } = await open();
    const first = await apply("create", await parseOpsTaskArgs("task.create", ["--cwd", cwd, "--prompt", "本文", "--review-cards"]), "queued");
    expect(first).toMatchObject({ status: "completed", task: { status: "queued", reviewCards: true,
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
    expect(restored.every((task) => task.execution.permissionMode === "default")).toBe(true);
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
    expect(store.tasks.every((row) => row.execution.permissionMode === "auto")).toBe(true);
    expect(await apply("edit", { taskId: "old-held", task: { prompt: "変更", presetId: "normal" } }))
      .toMatchObject({ status: "completed", task: { status: "deferred", promptPreview: "変更" } });
    expect(await apply("resume", { taskId: "old-held" })).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(await apply("retry", { taskId: "old-failed", presetId: "normal" })).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(store.tasks.find(({ id }) => id === "old-failed")).toMatchObject({ retryFromScratch: true,
      previousSessionIds: ["old-id"], sessionId: undefined, execution: { method: "claude", permissionMode: "default" } });
  });

  it("付加する制御コマンドはコマンドからは断り、アプリで足したものは利用者の判断としてそのまま送る", async () => {
    const cwd = realpathSync(makeTempDir("ops-task-hold"));
    const start = vi.fn<TaskConversationPort["start"]>(async () => ({ kind: "started", sessionId: "sent", sessionName: "session" }));
    const { queue, apply, store } = await open([], cwd, { start, stop: async () => true });
    expect(await apply("create", { draft: false, task: { cwd, prompt: "普通の本文", presetId: "normal",
      promptAppendix: { text: "/model haiku" } } }, "unsafe-appendix")).toMatchObject({ status: "ops_literal_required" });
    expect(await apply("create", { draft: false, task: { cwd, prompt: "普通の本文", presetId: "normal" } }, "safe")).toMatchObject({ status: "completed" });
    const taskId = store.tasks[0]!.id;
    expect(await queue.put(app, { taskId, task: { promptAppendix: { text: "/model haiku" } } })).toMatchObject({ ok: true });
    await queue.setSettings(app, { paused: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it("先行タスクを登録と編集で指定し、別プロジェクトや輪になる指定は断る", async () => {
    const { apply, cwd, store } = await open([task("first", { execution: { method: "claude", permissionMode: "default" } })]);
    const created = await apply("create", await parseOpsTaskArgs("task.create",
      ["--cwd", cwd, "--prompt", "後続", "--preset", "normal", "--depends-on", "first"]), "with-dependency");
    expect(created).toMatchObject({ status: "completed", task: { status: "queued", dependsOn: ["first"] } });
    const taskId = store.tasks.find((row) => row.id !== "first")!.id;
    expect(await parseOpsTaskArgs("task.edit", [taskId, "--depends-on", "a, b", "--depends-on", "c"]))
      .toMatchObject({ taskId, task: { dependsOn: ["a", "b", "c"] } });
    expect(await parseOpsTaskArgs("task.edit", [taskId, "--no-depends-on"])).toMatchObject({ task: { dependsOn: [] } });
    await expect(parseOpsTaskArgs("task.edit", [taskId, "--depends-on", "a", "--no-depends-on"])).rejects.toThrow("併用");
    await expect(parseOpsTaskArgs("task.edit", [taskId, "--depends-on", "a,a"])).rejects.toThrow("重複");
    expect(await apply("edit", { taskId, task: { dependsOn: ["missing"] } }, "missing")).toMatchObject({ status: "invalid_dependency" });
    expect(await apply("edit", { taskId: "first", task: { dependsOn: [taskId] } }, "cycle")).toMatchObject({ status: "dependency_cycle" });
    expect(await apply("edit", await parseOpsTaskArgs("task.edit", [taskId, "--no-depends-on"]), "clear"))
      .toMatchObject({ status: "completed", task: { dependsOn: [] } });
  });

  it("完了タスクを指摘つきで差し戻し、--draft では下書きへ戻して登録で待機に入れる", async () => {
    const normal = { method: "claude", permissionMode: "default" } as const;
    const done = (id: string, fields: Partial<Task> = {}) => task(id, { status: "completed", attempt: 2, outcome: "success",
      endedAtMs: Date.now(), execution: normal, ...fields });
    const { apply, store } = await open([done("now"), done("later"), done("stale"),
      done("unsafe", { execution: { method: "claude", permissionMode: "auto" } }), task("waiting", { execution: normal })]);
    await expect(parseOpsTaskArgs("task.reopen", ["now"])).rejects.toThrow("指摘");
    await expect(parseOpsTaskArgs("task.reopen", ["now", "--note", "直して", "--attempt", "x"])).rejects.toThrow("試行番号");
    expect(await parseOpsTaskArgs("task.reopen", ["later", "--draft"])).toEqual({ taskId: "later", draft: true });

    expect(await apply("reopen", await parseOpsTaskArgs("task.reopen", ["now", "--note", "例外処理を直して"]), "now"))
      .toMatchObject({ status: "completed", task: { id: "now", status: "queued", attempt: 2 } });
    expect(store.tasks.find(({ id }) => id === "now")).toMatchObject({
      reviewInstruction: "利用者からの指摘を確認し、作業を修正してください。\n例外処理を直して" });

    expect(await apply("reopen", { taskId: "later", draft: true }, "later")).toMatchObject({ status: "completed", task: { status: "draft" } });
    expect(await apply("edit", { taskId: "later", task: { prompt: "直した内容", dependsOn: ["now"] } }, "later-edit"))
      .toMatchObject({ status: "completed", task: { status: "draft", dependsOn: ["now"] } });
    expect(await apply("register", { taskId: "later" }, "later-register")).toMatchObject({ status: "completed", task: { status: "queued" } });
    const later = store.tasks.find(({ id }) => id === "later")!;
    expect(later.attempt).toBe(2);
    // 会話の記録が無いタスクは、今の内容を最初の指示としてそのまま送る。
    expect(taskLaunchInstructions(later, taskLaunchPlan(later))).toBe("直した内容");

    expect(await apply("reopen", { taskId: "stale", note: "直して", reviewAttempt: 1 }, "stale")).toMatchObject({ status: "invalid_state" });
    expect(await apply("reopen", { taskId: "waiting", note: "直して" }, "waiting")).toMatchObject({ status: "invalid_state" });
    expect(await apply("reopen", { taskId: "unsafe", draft: true }, "unsafe")).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    const unsafe = store.tasks.find(({ id }) => id === "unsafe")!;
    expect([unsafe.status, unsafe.execution.permissionMode]).toEqual(["completed", "auto"]);
  });

  it("設定で許可している間だけ、承認を迂回する実行設定のタスクをそのまま登録・編集・差し戻しできる", async () => {
    const unsafe = { method: "codex", permissionMode: "auto", codexSandbox: "danger-full-access" } as const;
    const { apply, cwd, queue, store } = await open([
      task("held", { status: "deferred", reason: { code: "held" }, execution: unsafe }),
      task("done", { status: "completed", attempt: 1, outcome: "success", endedAtMs: Date.now(), execution: unsafe }),
      task("first", { execution: unsafe }),
    ]);
    const row = (id: string) => store.tasks.find((entry) => entry.id === id)!;
    // コマンドや bot からは切り替えられない。アプリで利用者が決める。
    for (const origin of ["ops", "bot", "command", "tailii-bot"] as const) {
      expect(await queue.setSettings({ origin, requestId: `allow-${origin}` }, { opsApprovalBypass: true }))
        .toEqual({ ok: false, error: "invalid_settings" });
    }
    expect(await apply("edit", { taskId: "held", task: { dependsOn: ["first"] } }, "off"))
      .toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(await queue.setSettings(app, { opsApprovalBypass: true })).toMatchObject({ ok: true, settings: { opsApprovalBypass: true } });

    expect(await apply("edit", { taskId: "held", task: { dependsOn: ["first"] } }, "on-edit"))
      .toMatchObject({ status: "completed", task: { status: "deferred", dependsOn: ["first"], execution: unsafe } });
    expect(await apply("reopen", { taskId: "done", draft: true }, "on-reopen")).toMatchObject({ status: "completed", task: { status: "draft" } });
    expect(await apply("register", { taskId: "done" }, "on-register")).toMatchObject({ status: "completed", task: { status: "queued", execution: unsafe } });
    // 既定のプリセットと明示したプリセットを置き換えずに使う。
    expect(await apply("create", { task: { cwd, prompt: "既定" }, draft: false }, "on-default"))
      .toMatchObject({ status: "completed", task: { status: "queued", execution: unsafe } });
    expect(await apply("create", { task: { cwd, prompt: "明示", presetId: "auto" }, draft: false }, "on-explicit"))
      .toMatchObject({ status: "completed", task: { execution: unsafe } });
    // 通常の実行設定は、許可している間もそのまま使う。
    expect(await apply("create", { task: { cwd, prompt: "通常", presetId: "normal" }, draft: false }, "on-normal"))
      .toMatchObject({ status: "completed", task: { execution: { method: "claude", permissionMode: "default" } } });

    expect(await queue.setSettings(app, { opsApprovalBypass: false })).toMatchObject({ ok: true, settings: { opsApprovalBypass: false } });
    expect(await apply("resume", { taskId: "held" }, "off-again")).toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(row("held").status).toBe("deferred");
  });

  it("確認待ちに判断を返し、差し戻すときだけ実効設定を確かめる", async () => {
    const normal = { method: "claude", permissionMode: "default" } as const;
    const unsafe = { method: "claude", permissionMode: "auto" } as const;
    const waiting = (id: string, fields: Partial<Task> = {}) => task(id, { status: "attention", attempt: 2, outcome: "success",
      endedAtMs: Date.now(), attention: { code: "self_review", sinceMs: 1 }, confirmation: "self", execution: normal, ...fields });
    const { apply, store } = await open([waiting("pass"), waiting("redo", { reviewNote: "保存済みの指摘" }),
      waiting("ask", { attention: { code: "manager_review", sinceMs: 1 }, confirmation: "manager" }),
      waiting("unsafe-pass", { execution: unsafe }), waiting("unsafe-redo", { execution: unsafe, reviewNote: "指摘" }), waiting("stale")]);
    const row = (id: string) => store.tasks.find((entry) => entry.id === id)!;
    await expect(parseOpsTaskArgs("task.review", ["pass"])).rejects.toThrow("どれか 1 つ");
    await expect(parseOpsTaskArgs("task.review", ["pass", "--pass", "--ask"])).rejects.toThrow("どれか 1 つ");
    expect(await parseOpsTaskArgs("task.review", ["redo", "--redo", "--attempt", "2", "--note", "理由"]))
      .toEqual({ taskId: "redo", note: "理由", reviewAttempt: 2, verdict: "redo" });

    expect(await apply("review", { taskId: "pass", verdict: "pass" }, "pass")).toMatchObject({ status: "completed", task: { status: "completed" } });
    expect(await apply("review", { taskId: "redo", verdict: "redo" }, "redo")).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(row("redo")).toMatchObject({ reviewInstruction: expect.stringContaining("保存済みの指摘") });
    expect(await apply("review", { taskId: "ask", verdict: "ask", note: "利用者に見てほしい" }, "ask"))
      .toMatchObject({ status: "completed", task: { status: "attention", attention: { code: "self_review" } } });
    expect(await apply("review", { taskId: "stale", verdict: "pass", reviewAttempt: 1 }, "stale")).toMatchObject({ status: "invalid_state" });
    expect(await apply("review", { taskId: "pass", verdict: "pass" }, "again")).toMatchObject({ status: "invalid_state" });
    // 通すだけなら実行は始まらないので、承認を迂回する設定のタスクでも受け付ける。差し戻しは断る。
    expect(await apply("review", { taskId: "unsafe-pass", verdict: "pass" }, "unsafe-pass")).toMatchObject({ status: "completed", task: { status: "completed" } });
    expect(await apply("review", { taskId: "unsafe-redo", verdict: "redo" }, "unsafe-redo"))
      .toMatchObject({ status: "approval_bypass_requires_normal_execution" });
    expect(row("unsafe-redo").status).toBe("attention");
    expect(await apply("review", { taskId: "pass", verdict: "maybe" }, "bad")).toMatchObject({ status: "invalid_arguments" });
  });

  it("停止ファイルで新しいタスクの開始を止め、自動取り込みと検証の指定を登録に渡し、下書きを提案として数える", async () => {
    const { apply, cwd, queue, store } = await open();
    expect(await parseOpsTaskArgs("task.pause", [])).toEqual({});
    await expect(parseOpsTaskArgs("task.pause", ["extra"])).rejects.toThrow("タスク ID");
    expect(await apply("pause", {}, "pause")).toEqual({ status: "completed", pauseFile: true });
    expect(store.paused).toBe(true);
    expect(await apply("unpause", {}, "unpause")).toEqual({ status: "completed", pauseFile: false });
    expect(store.paused).toBe(false);

    await expect(parseOpsTaskArgs("task.create", ["--prompt", "本文", "--auto-merge", "--no-auto-merge"])).rejects.toThrow("併用");
    await expect(parseOpsTaskArgs("task.create", ["--prompt", "本文", "--verify", "x", "--no-verify"])).rejects.toThrow("--verify");
    expect(await parseOpsTaskArgs("task.create", ["--cwd", cwd, "--prompt", "本文", "--no-auto-merge", "--verify", "normal"]))
      .toMatchObject({ task: { autoMerge: false, verificationPresetId: "normal" } });
    expect(await parseOpsTaskArgs("task.edit", ["id", "--no-verify"])).toMatchObject({ task: { verificationPresetId: null } });
    expect(await apply("create", { task: { cwd, prompt: "検証つき", verificationPresetId: "normal" }, draft: true }, "verified"))
      .toMatchObject({ status: "completed", task: { status: "draft", verificationPresetId: "normal" } });
    expect(await apply("create", { task: { cwd, prompt: "検証なし", verificationPresetId: "missing" }, draft: true }, "bad-verify"))
      .toMatchObject({ status: "verification_preset_invalid" });
    // コマンドで作った下書きは、利用者の登録を待つ提案として要対応に数える。待機に入れたものは数えない。
    expect(await apply("create", { task: { cwd, prompt: "待機" }, draft: false }, "queued")).toMatchObject({ status: "completed" });
    expect(await queue.list(app, cwd)).toMatchObject({ ok: true, attentionByProject: [{ count: 1 }] });
    expect(await apply("register", { taskId: store.tasks[0]!.id }, "register")).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(await queue.list(app, cwd)).toMatchObject({ ok: true, attentionByProject: [] });
  });

  it("頼んだとおりにならない確認の判断は受け付けず、空の指摘で保存済みの指摘を上書きしない", async () => {
    const normal = { method: "claude", permissionMode: "default" } as const;
    const waiting = (id: string, fields: Partial<Task> = {}) => task(id, { status: "attention", attempt: 2, outcome: "success",
      endedAtMs: Date.now(), attention: { code: "self_review", sinceMs: 1 }, confirmation: "self", execution: normal, ...fields });
    const { apply, store } = await open([waiting("limit", { reviewNote: "指摘", reviewRounds: 2 }),
      waiting("failed-pass", { outcome: "error" }), waiting("failed-ask", { outcome: "error" }), waiting("keep", { reviewNote: "保存済みの指摘" })]);
    const row = (id: string) => store.tasks.find((entry) => entry.id === id)!;
    expect(await apply("review", { taskId: "limit", verdict: "redo" }, "limit")).toMatchObject({ status: "review_redo_limit" });
    expect(await apply("review", { taskId: "failed-pass", verdict: "pass" }, "failed-pass")).toMatchObject({ status: "invalid_state" });
    expect(await apply("review", { taskId: "failed-ask", verdict: "ask" }, "failed-ask")).toMatchObject({ status: "invalid_state" });
    expect(["limit", "failed-pass", "failed-ask"].map((id) => row(id).status)).toEqual(["attention", "attention", "attention"]);
    expect(await apply("review", { taskId: "keep", verdict: "redo", note: "  " }, "keep")).toMatchObject({ status: "completed", task: { status: "queued" } });
    expect(row("keep").reviewInstruction).toContain("保存済みの指摘");
  });

  it("コマンドで作ったタスクでも、アプリで変えた実行設定のまま始め、以前の印は読み捨てる", async () => {
    const start = vi.fn<TaskConversationPort["start"]>(async () => ({ kind: "started", sessionId: "sent", sessionName: "session" }));
    const unrestricted = { method: "codex", permissionMode: "default", codexSandbox: "danger-full-access" } as const;
    // 以前のホストが付けた印（opsNormal）が残る保存データ。
    const stored = { ...task("held", { status: "deferred", reason: { code: "held", values: { cause: "ops_permission_changed" } },
      opsCreated: true, execution: unrestricted }), opsNormal: true };
    const [restored] = decodeStoredTasks(JSON.parse(JSON.stringify([stored])), []);
    expect(restored).not.toHaveProperty("opsNormal");
    const { queue } = await open([restored!], undefined, { start, stop: async () => true });
    expect(await queue.action(app, "held", "resume")).toMatchObject({ ok: true, task: { status: "queued" } });
    await queue.setSettings(app, { paused: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]![0]).toMatchObject({ id: "held", execution: unrestricted });
  });

  it("許可している間は、Codex のホストの設定（制限なしを含む）を置き換えずに引き継ぐ", async () => {
    const inherit = { method: "codex", permissionMode: "default" } as const;
    for (const [configured, allowed] of [["danger-full-access", true], ["unrepresentable", true], ["danger-full-access", false]] as const) {
      const { apply, cwd, queue, store } = await open([], undefined, undefined, { configuredCodexSandbox: async () => configured });
      if (allowed) await queue.setSettings(app, { opsApprovalBypass: true });
      const result = await apply("create", { task: { cwd, prompt: "本文", execution: inherit }, draft: false }, `inherit-${configured}`);
      if (allowed) {
        expect(result).toMatchObject({ status: "completed" });
        expect(store.tasks[0]?.execution).toEqual(inherit);
      } else {
        expect(result).toMatchObject({ status: "completed", task: { execution: { ...inherit, codexSandbox: "workspace-write" } } });
      }
    }
  });

  it("コマンドで作った下書きは提案として知らせ、待機に入れた登録と下書きに戻したタスクは知らせない", async () => {
    const notices: PushEventInput[] = [];
    const noticeStore = { readNoticeState: async () => null, writeNoticeState: async () => {} };
    const { apply, cwd } = await open([task("done", { status: "completed", attempt: 1, outcome: "success", endedAtMs: Date.now(),
      execution: { method: "claude", permissionMode: "default" } })], undefined, undefined,
    { notifications: { store: noticeStore, send: (event) => { notices.push(event); } } });
    await apply("create", { task: { cwd, prompt: "下書き" }, draft: true }, "draft");
    await apply("create", { task: { cwd, prompt: "待機" }, draft: false }, "queued");
    await apply("reopen", { taskId: "done", draft: true }, "reopen");
    await vi.waitFor(() => expect(notices.filter((event) => event.taskReason === "task_proposal")).toHaveLength(1));
    expect(notices.find((event) => event.taskReason === "task_proposal")).toMatchObject({ body: "コマンドからタスクの提案があります。" });
  });

  it("受付後にアプリから変更された同じタスクに古い編集を適用しない", async () => {
    const { queue, handler } = await open([task("existing", { status: "draft" })]);
    const plan = await handler("task.edit", { taskId: "existing", task: { title: "古い編集" } }, "was-pending") as OpsPlan;
    await queue.put(app, { taskId: "existing", task: { title: "アプリの編集" } });
    expect(await plan.apply()).toMatchObject({ status: "target_changed" });
    expect(await handler("task.show", { taskId: "existing" })).toMatchObject({ task: { title: "アプリの編集" } });
  });
});
