import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadBotConfig } from "../src/commands/chat/chatState.js";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { gitMergeSummary, gitWorktreeCreate } from "../src/services/gitService.js";
import { readTaskMergeStatus, readTaskResult } from "../src/tasks/result.js";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import { TaskStore } from "../src/tasks/store.js";
import { deliverTaskMerge, taskLaunchPlan } from "../src/tasks/conversation.js";
import { transitionTask } from "../src/tasks/state.js";
import { taskLaunchInstructions } from "../src/tasks/text.js";
import { TASK_RETENTION_MS } from "../src/tasks/retention.js";
import { DEFAULT_TASK_AUTO_MERGE, defaultTaskKindSettings, defaultTaskSettings, type Task, type TaskOperationContext, type TaskSettings } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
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

describe("完了タスクの取り込み", () => {
  const request = { type: "task_merge_request", v: 2, id: "rpc", requestId: "stable", taskId: "done",
    attempt: 3, target: "main", method: "merge", onConflict: "stop", endAfter: false } as const;
  const done = () => task("done", { status: "acknowledged", endedAtMs: Date.now(), attempt: 3,
    sessionName: "conversation", sessionId: "conversation-id", result: { replyPreview: "完了", merge: { target: "main", aheadCount: 2 } } });

  it("同じ依頼の同時到達をまとめ、取り込みで acknowledged の状態と試行回数を変えない", async () => {
    let resolve!: () => void;
    const waiting = new Promise<undefined>((finish) => { resolve = () => finish(undefined); });
    const deliverMerge = vi.fn<TaskQueueOptions["deliverMerge"] & {}>(() => waiting);
    const { queue, store } = await open(taskMemoryStore([done()]), { deliverMerge });
    const first = queue.merge(request);
    expect(queue.merge({ ...request, id: "other-rpc" })).toBe(first);
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalledTimes(1));
    expect(store.tasks[0]).toMatchObject({ status: "acknowledged", attempt: 3, retryCount: 0, result: { merge: { state: "running" } } });
    expect(await queue.merge({ ...request, requestId: "other", attempt: 2 })).toEqual({ ok: false, error: "invalid_state" });
    resolve();
    expect(await first).toMatchObject({ ok: true });
    await queue.finishMerge("conversation", deliverMerge.mock.calls[0]![2], { target: "main", aheadCount: 0, state: "merged" });
    expect(await queue.merge(request)).toMatchObject({ ok: true });
    expect(deliverMerge).toHaveBeenCalledTimes(1);
    expect(store.tasks[0]).toMatchObject({ status: "acknowledged", attempt: 3, retryCount: 0,
      result: { replyPreview: "完了", merge: { state: "merged", aheadCount: 0 } } });
  });

  it("取り込み先が使用中でも予約受付に進み、実行中になるまでタスク操作を止める", async () => {
    let queue!: TaskQueue;
    const deliverMerge = vi.fn<TaskQueueOptions["deliverMerge"] & {}>(async (_task, _request, id) => {
      await queue.setMergeState("conversation", id, "queued");
      return undefined;
    });
    const opened = await open(taskMemoryStore([done()]), { deliverMerge, mergeOwner: () => "other-session" });
    queue = opened.queue;
    const result = await queue.merge({ ...request, allowTargetAdvance: true, commitTemplate: "定型文" });
    expect(result).toMatchObject({ ok: true, task: { result: { merge: { state: "queued" } } } });
    const [, forwarded, id] = deliverMerge.mock.calls[0]!;
    expect(forwarded).toMatchObject({ allowTargetAdvance: true, commitTemplate: "定型文" });
    expect(await queue.list(context("queued"), projectA.path)).toMatchObject({
      slots: { global: { used: 1 }, project: { used: 1 } },
    });
    expect(await queue.merge(request)).toMatchObject({ ok: true, task: { result: { merge: { state: "queued" } } } });
    expect(await queue.action({ origin: "app", requestId: "retry" }, "done", "retry")).toEqual({ ok: false, error: "merge_session_busy" });
    expect(deliverMerge).toHaveBeenCalledTimes(1);
    await queue.setMergeState("conversation", id, "running");
    expect(opened.store.tasks[0]?.result?.merge?.state).toBe("running");
    expect(await queue.list(context("running"), projectA.path)).toMatchObject({
      slots: { global: { used: 1 }, project: { used: 1 } },
    });
    await queue.finishMerge("conversation", id, { target: "main", aheadCount: 2, error: "merge_check_stale" });
    expect(opened.store.tasks[0]?.result?.merge).toEqual({ target: "main", aheadCount: 2, error: "merge_check_stale" });
    expect(await queue.list(context("finished"), projectA.path)).toMatchObject({
      slots: { global: { used: 0 }, project: { used: 0 } },
    });
  });

  it("未配達なら以前の結果に戻して同じ依頼 ID で再試行できる", async () => {
    const deliverMerge = vi.fn<TaskQueueOptions["deliverMerge"] & {}>()
      .mockResolvedValueOnce({ error: "merge_target_busy" })
      .mockResolvedValueOnce(undefined);
    const { queue, store } = await open(taskMemoryStore([done()]), { deliverMerge });
    expect(await queue.merge({ ...request, target: "release" })).toEqual({ ok: false, error: "merge_target_busy" });
    expect(store.tasks[0]?.result).toEqual(done().result);
    expect(await queue.merge({ ...request, target: "release" })).toMatchObject({ ok: true });
    expect(deliverMerge).toHaveBeenCalledTimes(2);
  });

  it("再起動後に取り込み中を解き、Git の状態だけを非同期で取り直す", async () => {
    const original = done();
    const store = taskMemoryStore([{ ...original, mergeDeliveryId: "abandoned", result: { ...original.result,
      merge: { target: "main", aheadCount: 2, state: "running" } } }]);
    const readMerge = vi.fn(async () => ({ merge: { target: "main", aheadCount: 0 } }));
    await open(store, { readMerge });
    await vi.waitFor(() => expect(store.tasks[0]?.result?.merge).toEqual({ target: "main", aheadCount: 0 }));
    expect(store.tasks[0]?.mergeDeliveryId).toBeUndefined();
    expect(readMerge).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("外部で取り込んだ完了タスクの一覧と詳細を更新する（削除=%s）", async (remove) => {
    const repo = realpathSync(makeTempDir("task-merge-refresh"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Task Test");
    git(repo, "config", "user.email", "task@example.test");
    git(repo, "commit", "--allow-empty", "-m", "base");
    mkdirSync(join(repo, ".claude", "worktrees"), { recursive: true });
    const worktreePath = join(repo, ".claude", "worktrees", "task");
    git(repo, "worktree", "add", "-b", "work", worktreePath);
    git(worktreePath, "commit", "--allow-empty", "-m", "task change");
    const merge = await gitMergeSummary(worktreePath);
    expect(merge).toEqual({ target: "main", aheadCount: 1 });
    const draft = join(worktreePath, "draft");
    writeFileSync(draft, "作業メモ");
    const saved = { ...done(), cwd: repo, worktreePath, project: { path: repo, kind: "git" as const },
      result: { replyPreview: "完了", costUsd: 0.2, git: { uncommitted: 1, unmergedCommits: 1 }, merge } };
    const metadata = async () => undefined;
    expect(await readTaskMergeStatus(saved, metadata)).toEqual({ merge, git: saved.result.git });
    const { queue, store } = await open(taskMemoryStore([saved]), {
      resolveProject: async () => saved.project,
      readMerge: (entry) => readTaskMergeStatus(entry, metadata),
    });
    git(repo, "merge", "--ff-only", "work");
    unlinkSync(draft);
    if (remove) {
      git(repo, "worktree", "remove", worktreePath);
      git(repo, "branch", "-d", "work");
    }
    const expected = remove ? undefined : { target: "main", aheadCount: 0 };
    await queue.list(context("list-trigger"), repo);
    await vi.waitFor(() => expect(store.tasks[0]?.result?.merge).toEqual(expected));
    const list = await queue.list(context("list"), repo);
    if (!list.ok) throw new Error(list.error);
    expect(list.tasks[0]?.result?.merge).toEqual(expected);
    const detail = await queue.detail(context("detail"), saved.id);
    if (!detail.ok) throw new Error(detail.error);
    expect(detail.task.result?.merge).toEqual(expected);
    expect(detail.task.result).toMatchObject({ replyPreview: "完了", costUsd: 0.2 });
    expect(detail.task.result?.git).toEqual(remove ? saved.result.git : { uncommitted: 0, unmergedCommits: 0 });
  });
});

describe("差し戻しで権限とサンドボックスを変える", () => {
  it("同じ会話のまま次から使う権限とサンドボックスを保存し、Claude の許可モードを変えたときだけ切り替えの印を残す", async () => {
    const done = (id: string, fields: Partial<Task>) => task(id, { status: "completed", attempt: 1, outcome: "success",
      endedAtMs: Date.now(), sessionName: `s-${id}`, sessionId: `${id}-thread`, ...fields });
    const { queue, store } = await open(taskMemoryStore([
      done("codex", { execution: { method: "codex", permissionMode: "default", codexSandbox: "workspace-write" } }),
      done("claude", { execution: { method: "claude", permissionMode: "default" } }),
      done("same", { execution: { method: "claude", permissionMode: "auto" } }),
      done("other", { execution: { method: "claude", permissionMode: "default" } }),
      done("same2", { execution: { method: "claude", permissionMode: "default" } }),
      done("same3", { execution: { method: "claude", permissionMode: "default" } }),
      done("single", { execution: { method: "api_single", permissionMode: "default", provider: "openai", model: "m", budgetCents: 10 } }),
    ]));
    const row = (id: string) => store.tasks.find((entry) => entry.id === id)!;
    expect(await queue.action(context("codex"), "codex", "reopen", { reviewAttempt: 1, note: "直して",
      permissionMode: "auto", codexSandbox: "danger-full-access" })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(row("codex")).toMatchObject({ sessionId: "codex-thread",
      execution: { method: "codex", permissionMode: "auto", codexSandbox: "danger-full-access" },
      conversationCodexSandboxes: { "codex-thread": "danger-full-access" } });
    expect(row("codex").reopenPermissionMode).toBeUndefined();

    expect(await queue.action(context("claude"), "claude", "reopen", { reviewAttempt: 1, note: "直して", permissionMode: "auto" }))
      .toMatchObject({ ok: true });
    expect(row("claude")).toMatchObject({ sessionId: "claude-thread", execution: { permissionMode: "auto" }, reopenPermissionMode: "auto" });
    // 下書きへ戻したあと編集で選び直したら、切り替えはその許可モードに合わせる。
    expect(await queue.action(context("other-draft"), "other", "reopen", { reviewAttempt: 1, draft: true, permissionMode: "auto" }))
      .toMatchObject({ ok: true, task: { status: "draft" } });
    expect(row("other").reopenPermissionMode).toBe("auto");
    expect(await queue.put(context("other-edit"), { taskId: "other", task: { execution: { method: "claude", permissionMode: "plan" } } }))
      .toMatchObject({ ok: true });
    expect(row("other")).toMatchObject({ execution: { permissionMode: "plan" }, reopenPermissionMode: "plan" });
    // 会話のある Claude のタスクを、下書きへ戻して編集で権限だけ変えても、続きを送る前にそろえる。
    expect(await queue.action(context("same2-draft"), "same2", "reopen", { reviewAttempt: 1, draft: true }))
      .toMatchObject({ ok: true, task: { status: "draft" } });
    expect(row("same2").reopenPermissionMode).toBeUndefined();
    expect(await queue.put(context("edit-mode"), { taskId: "same2", task: { execution: { method: "claude", permissionMode: "acceptEdits" } } }))
      .toMatchObject({ ok: true });
    expect(row("same2").reopenPermissionMode).toBe("acceptEdits");
    // 変えていない許可モードでは切り替えない。
    expect(await queue.action(context("same"), "same", "reopen", { reviewAttempt: 1, note: "直して", permissionMode: "auto" }))
      .toMatchObject({ ok: true });
    expect(row("same").reopenPermissionMode).toBeUndefined();

    // 実行方法に合わない指定・差し戻し以外での指定は断る。
    expect(await queue.action(context("bad-sandbox"), "same3", "reopen", { reviewAttempt: 1, note: "x", codexSandbox: "read-only" }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("bad-mode"), "single", "reopen", { reviewAttempt: 1, note: "x", permissionMode: "auto" }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("not-reopen"), "codex", "cancel", { permissionMode: "auto" }))
      .toEqual({ ok: false, error: "invalid_task" });
    const { queue: empty } = await open(taskMemoryStore([]));
    expect(await empty.list(context("list"), projectA.path)).toMatchObject({ ok: true, supportsTaskReopenExecution: true });
  });
});

describe("一覧に無いタスクをまとめて引く", () => {
  it("プロジェクトをまたいで行の形で返し、無い ID と重複を分ける。bot からは引けない", async () => {
    const { queue } = await open(taskMemoryStore([
      task("a-waiting", { project: projectA, cwd: projectA.path, dependsOn: ["b-done"] }),
      task("b-done", { project: projectB, cwd: projectB.path, status: "completed", attempt: 1, outcome: "success", endedAtMs: Date.now() }),
    ]));
    const result = await queue.lookup(context("lookup"), ["b-done", "a-waiting", "gone", "b-done"]);
    if (!result.ok) throw new Error(result.error);
    expect(result.tasks.map(({ id, status }) => [id, status])).toEqual([["b-done", "completed"], ["a-waiting", "queued"]]);
    expect(result.tasks[0]).not.toHaveProperty("prompt");
    expect(result.missingIds).toEqual(["gone"]);
    expect(await queue.lookup(context("bot", "bot"), ["b-done"])).toEqual({ ok: false, error: "bot_task_operation_denied" });
  });
});

describe("自動取り込み", () => {
  it("手動完了で確認したワークツリーだけを結果に採取し、移動先へ自動取り込みを送らない", async () => {
    const repo = realpathSync(makeTempDir("task-manual-merge-source"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.name", "Task Test");
      git(repo, "config", "user.email", "task@example.test");
      git(repo, "commit", "--allow-empty", "-m", "base");
      mkdirSync(join(repo, ".claude", "worktrees"), { recursive: true });
      const approved = join(repo, ".claude", "worktrees", "approved");
      const moved = join(repo, ".claude", "worktrees", "moved");
      git(repo, "worktree", "add", "-b", "approved", approved);
      git(repo, "worktree", "add", "-b", "moved", moved);
      git(approved, "commit", "--allow-empty", "-m", "approved change");
      git(moved, "commit", "--allow-empty", "-m", "unrelated change");
      writeFileSync(join(moved, "extra.txt"), "別の作業");
      const saved = task("manual", { status: "completed", cwd: repo, project: { path: repo, kind: "git" },
        sessionName: "work", sessionId: "same", worktreePath: moved, manualCompletionWorktree: approved,
        result: { merge: { auto: true, target: "main", aheadCount: 1, state: "running" } },
      });
      const metadata = async () => ({ name: "work", id: "same", cwd: moved });
      const ledger = new ApiAgentLedgerStore(join(repo, "api-ledger"));
      const signal = AbortSignal.timeout(5_000);
      expect(await readTaskResult(saved, signal, ledger, moved)).toMatchObject({ git: { uncommitted: 0, unmergedCommits: 1 } });
      expect(await readTaskMergeStatus(saved, metadata, true)).toMatchObject({ git: { uncommitted: 0, unmergedCommits: 1 } });
      expect(await readTaskMergeStatus(saved, metadata)).toMatchObject({ git: { uncommitted: 1, unmergedCommits: 1 } });
      expect(await deliverTaskMerge(saved, { target: "main", method: "merge", onConflict: "stop", endAfter: true },
        "manual-merge", metadata)).toEqual({ error: "merge_session_changed" });
      expect(await readTaskMergeStatus({ ...saved, manualCompletionWorktree: null }, metadata, true)).toEqual({});
      expect(await readTaskResult({ ...saved, manualCompletionWorktree: null }, signal, ledger, moved)).toEqual({});
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  const config = { ...DEFAULT_TASK_AUTO_MERGE, enabled: true };
  const finished = (id: string, fields: Partial<ReturnType<typeof task>> = {}) => task(id, {
    status: "completed", endedAtMs: Date.now(), startedAtMs: Date.now() - 1000, attempt: 1, outcome: "success",
    sessionName: `session-${id}`, sessionId: `id-${id}`, autoMerge: config, ...fields,
  });
  const readMerge = async () => ({ merge: { target: "main", aheadCount: 2 }, git: { uncommitted: 0, unmergedCommits: 2 } });

  it("手動完了の自動取り込み元を調べられないときはキャッシュされた取り込み先を使わない", async () => {
    const result = { merge: { target: "cached", aheadCount: 2 } };
    const pinned = finished("manually-completed", { result, manualCompletionWorktree: "/work/approved" });
    const ordinary = finished("ordinarily-completed", { result });
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const lookup = vi.fn(async () => undefined);
    await open(taskMemoryStore([pinned, ordinary]), { readMerge: lookup, deliverMerge });
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalled());
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(deliverMerge.mock.calls.map(([entry]) => entry.id)).toEqual([ordinary.id]);
  });

  it("下書きへ設定を写し、編集中は明示的に既定へ戻すまで前の設定を保つ", async () => {
    const { queue } = await open();
    const first = { ...config, method: "squash" as const, endAfter: false };
    const save = (requestId: string, autoMerge: typeof first | typeof config) =>
      queue.setSettings(context(requestId), { projectAutoMerge: { projectPath: projectA.path, autoMerge } });
    expect(await save("initial", first)).toMatchObject({ ok: true, supportsTaskAutoMerge: true });
    expect(await queue.put(context("draft"), { draft: true, task: { ...putTask, createWorktree: true } }))
      .toMatchObject({ ok: true, task: { id: "q-1", autoMerge: first } });
    expect(await save("new", config)).toMatchObject({ ok: true });
    expect(await queue.put(context("rename"), { taskId: "q-1", task: { title: "題名" } }))
      .toMatchObject({ ok: true, task: { autoMerge: first } });
    expect(await queue.put(context("use-default"), { taskId: "q-1", task: { autoMerge: null } }))
      .toMatchObject({ ok: true, task: { autoMerge: config } });
    const omitted = await queue.put(context("no-worktree"), { taskId: "q-1", task: { createWorktree: false } });
    if (!omitted.ok) throw Error(omitted.error);
    expect(omitted.task.autoMerge).toBeUndefined();
  });

  it.each(["none", "self", "manager"] as const)("確認 %s の完了時だけ始め、タスクの完了状態と試行を保つ", async (confirmation) => {
    const row = finished("work", { status: "running", endedAtMs: undefined, outcome: undefined, confirmation });
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const { queue, store } = await open(taskMemoryStore([row]), {
      readMerge, deliverMerge, readResult: async () => ({ replyPreview: "作業の返事" }),
    });
    expect(await queue.applySessionEvent(row.id, 1, { type: "complete" })).toBe(true);
    if (confirmation !== "none") {
      expect(store.tasks[0]?.status).toBe("attention");
      expect(deliverMerge).not.toHaveBeenCalled();
      if (confirmation === "self") {
        expect(await queue.action(context("approve"), row.id, "approve")).toMatchObject({ ok: true });
      } else {
        await queue.updateSessionTask(row.id, row.attempt, (current) => ({ ...current, status: "completed", attention: undefined }));
      }
      expect(store.tasks[0]).toMatchObject({ confirmedAtMs: expect.any(Number), confirmedBy: confirmation });
    }
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalledTimes(1));
    const [candidate, request, id] = deliverMerge.mock.calls[0]!;
    expect(candidate).toMatchObject({ status: "completed", attempt: 1, result: { replyPreview: "作業の返事", merge: { auto: true } } });
    expect(request).toMatchObject({ target: "main", endAfter: true });
    expect(queue.hasWork).toBe(true);
    const lifecycle = new TaskLifecycle({ metadata: async () => undefined, live: () => ({ running: false }),
      probe: async () => ({ state: "idle", exists: true, recorded: true, replied: true }) });
    lifecycle.attach(queue);
    const before = structuredClone(store.tasks[0]);
    const observation = { session: row.sessionName!, conversationId: row.sessionId!, atMs: Date.now() };
    lifecycle.receive({ ...observation, event: { type: "turn_started" } });
    lifecycle.receive({ ...observation, event: { type: "turn_ended", outcome: "completed" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    lifecycle.close();
    expect(store.tasks[0]).toMatchObject({ status: "completed", attempt: 1, outcome: "success",
      endedAtMs: before?.endedAtMs, result: { merge: { state: "running" } } });
    await queue.finishMerge(row.sessionName!, id, { target: "main", aheadCount: 0, state: "merged", commit: "abc", mergedAtMs: 100 });
    await queue.recordMergeCleanup(row.sessionName!, id, 100, 101);
    expect(store.tasks[0]).toMatchObject({ status: "completed", attempt: 1,
      result: { replyPreview: "作業の返事", merge: { state: "merged", auto: true, commit: "abc", endedAtMs: 101 } } });
  });

  it("担当の bot から引き継いだ確認は、人が完了にしたことを保存する", async () => {
    const row = finished("self-fallback", { status: "attention", confirmation: "manager", autoMerge: undefined,
      attention: { code: "self_review", sinceMs: Date.now() } });
    const { queue, store } = await open(taskMemoryStore([row]));
    expect(await queue.action(context("approve"), row.id, "approve")).toMatchObject({
      ok: true, task: { status: "completed", confirmedAtMs: expect.any(Number), confirmedBy: "self" },
    });
    expect(await queue.action(context("reopen"), row.id, "reopen", { reviewAttempt: row.attempt, note: "直してください" }))
      .toMatchObject({ ok: true });
    expect(store.tasks[0]?.confirmedAtMs).toBeUndefined();
    expect(store.tasks[0]?.confirmedBy).toBeUndefined();
  });

  it("起動途中に結果を採取できても取り込みの送信は起動完了を待つ", async () => {
    const row = finished("pending-result", { resultCapturePending: true });
    const store = taskMemoryStore([row]);
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    store.watchPause = async () => {
      await waiting;
      return () => {};
    };
    const deliverMerge = vi.fn(async () => undefined);
    const opening = open(store, { readMerge, deliverMerge, readResult: async () => ({ replyPreview: "元の返事" }) });
    try {
      await vi.waitFor(() => expect(store.tasks[0]?.resultCapturePending).toBeUndefined());
      expect(deliverMerge).not.toHaveBeenCalled();
    } finally {
      resume();
      await opening;
    }
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalledOnce());
  });

  it("再起動で予約し直し、取り込み失敗は要対応の数に含めて以後は自動再試行しない", async () => {
    const row = finished("waiting", { mergeDeliveryId: "abandoned", result: {
      merge: { target: "main", aheadCount: 2, state: "queued", auto: true },
    } });
    const recent = finished("recent", { autoMerge: { ...config, enabled: false } });
    const store = taskMemoryStore([row, recent]);
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () =>
      ({ error: "merge_target_overlap", paths: ["readme"], pathCount: 1, targetPath: projectA.path }));
    const { queue } = await open(store, { readMerge, deliverMerge });
    await vi.waitFor(() => expect(store.tasks[0]?.result?.merge?.state).toBe("failed"));
    const listing = await queue.list(context("list"), projectA.path, undefined, undefined, { endedLimit: 1 });
    expect(listing).toMatchObject({ ok: true, endedTotal: 1,
      attentionByProject: [{ project: projectA, count: 1 }], tasks: [
        { id: row.id, status: "completed", result: { merge: { state: "failed", error: "merge_target_overlap", paths: ["readme"] } } },
        { id: recent.id },
      ] });
    const nextDeliver = vi.fn(async () => undefined);
    await open(store, { readMerge, deliverMerge: nextDeliver });
    expect(nextDeliver).not.toHaveBeenCalled();
    expect(deliverMerge).toHaveBeenCalledTimes(1);
  });

  it.each(["bad_effort", "effort_needs_model"])("自動取り込みの工数エラー %s を保持する", async (error) => {
    const row = finished("merge-effort", { execution: { ...codex, effort: "persistent" } });
    const store = taskMemoryStore([row]);
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => ({ error }));
    await open(store, { readMerge, deliverMerge });
    await vi.waitFor(() => expect(store.tasks[0]?.result?.merge).toMatchObject({ state: "failed", error }));
  });

  it("取り込み失敗を手動で完了にすると要対応から外れ、再起動でも自動で取り込み直さず、手動の取り込みと差し戻しは残る", async () => {
    const failure = { target: "main", aheadCount: 2, state: "failed" as const, auto: true,
      error: "merge_conflict", paths: ["src/a.ts"], pathCount: 1 };
    const row = finished("merge-failed", { status: "acknowledged", result: { replyPreview: "作業の返事", merge: failure } });
    const waiting = finished("still-auto");
    const store = taskMemoryStore([row]);
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const { queue } = await open(store, { readMerge, deliverMerge });
    const complete = (attempt?: number, origin: TaskOperationContext["origin"] = "app") =>
      queue.action(context(`merge-complete-${attempt}-${origin}`, origin), row.id, "complete_manually", { reviewAttempt: attempt });
    expect(await queue.list(context("before"), projectA.path)).toMatchObject({ ok: true, supportsTaskMergeFailureCompletion: true,
      attentionByProject: [{ project: projectA, count: 1 }] });
    expect(await complete()).toEqual({ ok: false, error: "invalid_state" });
    expect(await complete(2)).toEqual({ ok: false, error: "invalid_state" });
    expect(await complete(1, "ops")).toEqual({ ok: false, error: "unsupported_action" });
    expect(await complete(1, "tailii-bot")).toEqual({ ok: false, error: "unsupported_action" });
    expect(await complete(1, "bot")).toEqual({ ok: false, error: "bot_task_operation_denied" });
    expect(await complete(1)).toMatchObject({ ok: true, taskId: row.id, task: { status: "acknowledged", attempt: 1,
      mergeFailureCompletedAtMs: expect.any(Number), result: { replyPreview: "作業の返事", merge: { target: "main", aheadCount: 2 } } } });
    expect(store.tasks[0]).toMatchObject({ status: "acknowledged", endedAtMs: row.endedAtMs,
      sessionName: row.sessionName, sessionId: row.sessionId });
    expect(store.tasks[0]?.result?.merge).toEqual({ target: "main", aheadCount: 2 });
    expect(await queue.list(context("after"), projectA.path, undefined, undefined, { endedLimit: 1 }))
      .toMatchObject({ ok: true, endedTotal: 1, attentionByProject: [] });
    expect(await complete(1)).toEqual({ ok: false, error: "invalid_state" });

    // 再起動しても、手動で完了にしたタスクは自動で取り込み直さない（同じ台帳のほかのタスクは取り込む）。
    store.tasks.push(waiting);
    const nextDeliver = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const { queue: restarted } = await open(store, { readMerge, deliverMerge: nextDeliver });
    await vi.waitFor(() => expect(nextDeliver).toHaveBeenCalled());
    expect(nextDeliver.mock.calls.map(([entry]) => entry.id)).toEqual([waiting.id]);
    expect(deliverMerge).not.toHaveBeenCalled();

    // 手動の取り込みは今までどおり使える。
    expect(await restarted.merge({ type: "task_merge_request", v: 2, id: "manual", requestId: "manual", taskId: row.id,
      attempt: 1, target: "main", method: "merge", onConflict: "stop", endAfter: false })).toMatchObject({ ok: true });
    expect(nextDeliver.mock.calls.map(([entry]) => entry.id)).toEqual([waiting.id, row.id]);
    await restarted.finishMerge(row.sessionName!, nextDeliver.mock.calls[1]![2], { target: "main", aheadCount: 2 });
    expect(store.tasks.find(({ id }) => id === row.id)).toMatchObject({ mergeFailureCompletedAtMs: expect.any(Number),
      result: { merge: { target: "main", aheadCount: 2 } } });

    // 差し戻すと印は消え、次の試行の確認が通ればまた自動で取り込む。
    expect(await restarted.action(context("reopen-after-merge-failure"), row.id, "reopen", { reviewAttempt: 1, note: "直してください" }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    expect(store.tasks.find(({ id }) => id === row.id)?.mergeFailureCompletedAtMs).toBeUndefined();
  });

  it("再起動後に送信直前の記録を照合し、取り込み済みなら再送せずに片付ける", async () => {
    const checkpoint = { target: "main", branch: "work", targetHead: "base", sourceHead: "work", aheadCount: 2,
      sourcePath: `${projectA.path}/.claude/worktrees/task`, repoRoot: projectA.path, targetLocation: { kind: "none" as const } };
    const row = finished("verified", { mergeDeliveryId: "previous", mergeRequestIds: ["previous"], mergeCheckpoint: checkpoint,
      result: { merge: { target: "main", aheadCount: 2, state: "running", auto: true } } });
    const recoverVerifiedMerge = vi.fn<NonNullable<TaskQueueOptions["recoverVerifiedMerge"]>>(async () =>
      ({ target: "main", aheadCount: 0, state: "merged", commit: "checked", mergedAtMs: 100 }));
    const deliverMerge = vi.fn(async () => undefined);
    const { store } = await open(taskMemoryStore([row]), { readMerge, deliverMerge, recoverVerifiedMerge, finishRecoveredMerge: async () => true });
    await vi.waitFor(() => expect(store.tasks[0]?.result?.merge?.endedAtMs).toEqual(expect.any(Number)));
    expect(recoverVerifiedMerge).toHaveBeenCalledWith(expect.objectContaining({ id: row.id }), checkpoint);
    expect(store.tasks[0]).toMatchObject({ status: "completed", result: { merge: { state: "merged", commit: "checked" } } });
    expect(deliverMerge).not.toHaveBeenCalled();
  });
});

describe("失敗したタスクの状態を戻す", () => {
  const now = Date.now();
  let worktreePath: string;
  let worktreeProject: typeof projectA;
  beforeEach(async () => {
    const root = realpathSync(makeTempDir("task-recovery-worktree"));
    worktreeProject = { path: root, kind: "git" };
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid", "commit", "--allow-empty", "-m", "Initial");
    const created = await gitWorktreeCreate(root, "main");
    expect(created.ok).toBe(true);
    worktreePath = created.worktreePath;
  });
  afterEach(() => rmSync(worktreeProject.path, { recursive: true, force: true }));
  const failed = (id: string, fields: Partial<Task> = {}) => task(id, {
    status: "failed", confirmation: "none", outcome: "error", attempt: 4, startedAtMs: now - 1_000, endedAtMs: now,
    lastFailure: { code: "not_delivered", attempt: 4, atMs: now },
    sessionName: id, sessionId: id + "-session", worktreePath, project: worktreeProject, cwd: worktreeProject.path, ...fields,
  });

  it("送信未確認だけを要対応に残し、旧クライアントの完了ページと実際の取り込み失敗は変えない", async () => {
    const delivery = failed("delivery", { endedAtMs: now - TASK_RETENTION_MS - 1 });
    const ordinary = failed("ordinary", { lastFailure: { code: "start_failed", attempt: 4, atMs: now } });
    const noConversation = failed("no-conversation", { sessionId: undefined });
    const merge = failed("merge", { status: "completed", outcome: "success",
      result: { merge: { target: "main", aheadCount: 2, state: "failed", auto: true } } });
    const { queue } = await open(taskMemoryStore([delivery, ordinary, noConversation, merge]), {
      resolveProject: async () => worktreeProject,
    });
    const page = { endedLimit: 1, supportsTaskFailureRecovery: true };
    expect(await queue.list(context("current"), worktreeProject.path, undefined, undefined, page)).toMatchObject({
      ok: true, supportsTaskFailureRecovery: true, endedTotal: 2, endedHasMore: true,
      attentionByProject: [{ project: worktreeProject, count: 2 }],
      tasks: [{ id: delivery.id, status: "failed", failureNeedsAttention: true }, { id: merge.id }, { id: ordinary.id }],
    });
    expect(await queue.list(context("next"), worktreeProject.path, undefined, undefined, {
      ...page, endedBefore: { id: ordinary.id, endedAtMs: now },
    })).toMatchObject({ ok: true, endedTotal: 2, endedHasMore: false, tasks: [{ id: noConversation.id }] });
    expect(await queue.list(context("old"), worktreeProject.path, undefined, undefined, { endedLimit: 1 })).toMatchObject({
      ok: true, endedTotal: 3, attentionByProject: [{ count: 1 }], tasks: [{ id: merge.id }, { id: ordinary.id }],
    });
    for (const action of ["return_to_review", "return_to_hold"]) {
      for (const id of [merge.id, noConversation.id]) {
        expect(await queue.action(context(action + id), id, action, { reviewAttempt: 4 })).toEqual({ ok: false, error: "invalid_state" });
      }
    }
    expect(queue.holdsWorktree(worktreePath)).toBe(true);
    expect(await queue.action(context("archive"), delivery.id, "archive")).toMatchObject({ ok: true });
    expect(queue.holdsWorktree(worktreePath)).toBe(false);
  });

  it("同じ試行で確認待ちに戻し、利用者が完了するまで送信や取り込みを始めない", async () => {
    const reviewSubfolder = join(worktreePath, "old-cwd");
    mkdirSync(reviewSubfolder);
    const row = failed("review", {
      worktreePath: reviewSubfolder, autoMerge: { ...DEFAULT_TASK_AUTO_MERGE, enabled: true },
      launch: { phase: "started", generation: 1, name: "review", sendId: "old",
        promptKind: "initial", inputAtMs: 10, text: "送信未確認の依頼", turnAttempt: 4 },
      reviewHistory: [{ atMs: 3, attempt: 3, by: "user", verdict: "redo", note: "確認内容" }],
    });
    const start = vi.fn(async () => ({ kind: "started" as const }));
    const stop = vi.fn(async () => true);
    const readResult = vi.fn<NonNullable<TaskQueueOptions["readResult"]>>(async () => ({ git: { uncommitted: 1, unmergedCommits: 2 } }));
    const readMerge = vi.fn<NonNullable<TaskQueueOptions["readMerge"]>>(async () =>
      ({ merge: { target: "main", aheadCount: 2 }, git: { uncommitted: 1, unmergedCommits: 2 } }));
    const deliverMerge = vi.fn(async () => undefined);
    const prepareManualCompletion = vi.fn<NonNullable<NonNullable<TaskQueueOptions["conversations"]>["prepareManualCompletion"]>>()
      .mockResolvedValueOnce({ error: "task_conversation_busy" })
      .mockResolvedValueOnce({ worktreePath: projectA.path })
      .mockResolvedValue({ worktreePath });
    const { queue, store } = await open(taskMemoryStore([row]), {
      conversations: { start, stop, prepareManualCompletion }, readResult, readMerge, deliverMerge,
    });
    const restore = (requestId: string, reviewAttempt?: number, origin: TaskOperationContext["origin"] = "app") =>
      queue.action(context(requestId, origin), row.id, "return_to_review", { reviewAttempt });
    expect(await restore("missing")).toEqual({ ok: false, error: "invalid_state" });
    expect(await restore("stale", 3)).toEqual({ ok: false, error: "invalid_state" });
    expect(await restore("cli", 4, "ops")).toEqual({ ok: false, error: "unsupported_action" });
    expect(await restore("review", 4)).toMatchObject({ ok: true, task: { status: "attention", attempt: 4,
      attention: { code: "self_review" }, outcome: "error", sessionId: row.sessionId, worktreePath: reviewSubfolder } });
    expect(store.tasks[0]?.reviewHistory).toEqual(row.reviewHistory);
    expect(store.tasks[0]?.manualCompletionWorktree).toBeUndefined();
    expect(await restore("already", 4)).toEqual({ ok: false, error: "invalid_state" });
    expect(start).not.toHaveBeenCalled();
    expect(readResult).not.toHaveBeenCalled();
    expect(deliverMerge).not.toHaveBeenCalled();

    const approve = (reviewAttempt?: number) => queue.action(context("approve-" + reviewAttempt), row.id, "approve", { reviewAttempt });
    expect(await approve()).toEqual({ ok: false, error: "invalid_state" });
    expect(await approve(3)).toEqual({ ok: false, error: "invalid_state" });
    expect(await approve(4)).toEqual({ ok: false, error: "task_conversation_busy" });
    expect(await approve(4)).toEqual({ ok: false, error: "task_delivery_target_changed" });
    await queue.updateSessionTask(row.id, row.attempt, (current) => ({ ...current, worktreePath: projectA.path }));
    expect(queue.holdsWorktree(worktreePath)).toBe(true);
    const inaccessible = worktreePath + "-moved";
    renameSync(worktreePath, inaccessible);
    expect(await approve(4)).toEqual({ ok: false, error: "worktree_missing" });
    renameSync(inaccessible, worktreePath);
    expect(await queue.updateSessionTask(row.id, row.attempt, (current) => ({ ...current, worktreePath }))).toBe(true);
    expect(await approve(4)).toMatchObject({
      ok: true, task: { status: "completed", attempt: 4, outcome: "success", confirmedBy: "self", worktreePath },
    });
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalledOnce());
    expect(readResult.mock.calls[0]?.[0]).toMatchObject({ manualCompletionWorktree: worktreePath,
      launch: { inputAtMs: undefined, text: undefined, turnAttempt: undefined } });
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("保留した失敗タスクは再起動しても始まらず、明示的に再開できる", async () => {
    const row = failed("hold", { retryCount: 4, result: { replyPreview: "作業内容" },
      reviewApplied: true, reviewNote: "前の試行の判断", launch: { phase: "started", generation: 1, name: "hold", sendId: "old",
        promptKind: "initial", inputAtMs: 10, text: "送信未確認の依頼", turnAttempt: 4 },
    });
    const dependent = task("dependent", { dependsOn: [row.id], project: worktreeProject, cwd: worktreeProject.path });
    const start = vi.fn(async (next: Task) => {
      expect(taskLaunchPlan(next)).toEqual(row.launch);
      return { kind: "started" as const };
    });
    const stop = vi.fn(async () => true);
    const options = { conversations: { start, stop } };
    const { queue, store } = await open(taskMemoryStore([row, dependent]), options);
    expect(await queue.action(context("hold"), row.id, "return_to_hold", { reviewAttempt: 4 })).toMatchObject({
      ok: true, task: { status: "deferred", attempt: 4, reason: { code: "held" },
        sessionId: row.sessionId, worktreePath, result: row.result },
    });
    queue.beginShutdown();
    await queue.finishShutdown(10);
    const { queue: restarted } = await open(store, options);
    expect(await restarted.detail(context("wait"), row.id)).toMatchObject({
      task: { status: "deferred", attempt: 4, reason: { code: "held" } },
    });
    expect(await restarted.detail(context("blocked"), dependent.id)).toMatchObject({
      task: { status: "queued", reason: { code: "dependency_wait" } },
    });
    expect(start).not.toHaveBeenCalled();
    expect(await restarted.action(context("resume"), row.id, "resume")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(store.tasks.find(({ id }) => id === row.id)).toMatchObject({ attempt: 5, retryCount: 0, sessionId: row.sessionId, worktreePath,
      reviewApplied: undefined, reviewNote: undefined });
  });

  it("保留中に指示を直したら古い受領とは照合せず、同じ会話へ新しい指示を送る", async () => {
    const row = failed("edit", { launch: { phase: "started", generation: 2, name: "edit", sendId: "old",
      promptKind: "initial", inputAtMs: 10, text: "送信未確認の依頼", turnAttempt: 4 } });
    const start = vi.fn(async (next: Task) => {
      const launch = taskLaunchPlan(next);
      expect(launch).toMatchObject({ promptKind: "continue", name: row.sessionName, generation: 2 });
      expect(launch.sendId).not.toBe(row.launch?.sendId);
      expect(taskLaunchInstructions(next, launch)).toContain("修正した指示");
      expect(taskLaunchInstructions(next, launch)).not.toContain("送信未確認の依頼");
      return { kind: "started" as const };
    });
    const { queue } = await open(taskMemoryStore([row], { ...defaultTaskSettings(), paused: true }), {
      conversations: { start, stop: async () => true },
    });
    expect(await queue.action(context("hold"), row.id, "return_to_hold", { reviewAttempt: 4 })).toMatchObject({ ok: true });
    expect(await queue.put(context("provider"), { taskId: row.id, task: { execution: codex } })).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.put(context("workspace"), { taskId: row.id, task: { cwd: projectB.path } })).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.action(context("resume"), row.id, "resume")).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(await queue.put(context("instructions"), { taskId: row.id, task: { prompt: "修正した指示" } })).toMatchObject({ ok: true });
    expect(start).not.toHaveBeenCalled();
    expect(await queue.setSettings(context("unpause"), { paused: false })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.settledResults[0]).toMatchObject({ type: "fulfilled" });
  });

  it("確認待ちから保存済みの指摘で差し戻すと、新しい送信としてやり直す", async () => {
    const row = failed("redo", { reviewNote: "テストを直す", launch: { phase: "started", generation: 1, name: "redo", sendId: "old",
      promptKind: "initial", inputAtMs: 10, text: "古い指示", turnAttempt: 4 } });
    const { queue, store } = await open(taskMemoryStore([row], { ...defaultTaskSettings(), paused: true }));
    expect(await queue.action(context("review"), row.id, "return_to_review", { reviewAttempt: 4 })).toMatchObject({ ok: true });
    expect(await queue.action(context("redo"), row.id, "review_redo", { reviewAttempt: 4 })).toMatchObject({ ok: true });
    const revised = store.tasks[0]!;
    const launch = taskLaunchPlan({ ...revised, attempt: 5 });
    expect(launch.promptKind).toBe("continue");
    expect(launch.sendId).not.toBe(row.launch?.sendId);
    expect(taskLaunchInstructions(revised, launch)).toContain("テストを直す");
  });
});

describe("タスク管理の操作", () => {
  it("別の場所で作業を終えた既存タスクを同じ ID で完了し、後続には作業ツリーの待機条件を引き継ぐ", async () => {
    const worktreePath = makeTempDir("task-manual-completion");
    try {
      const previous = task("source", { status: "attention", attention: { code: "held_externally", sinceMs: Date.now() },
        attempt: 3, confirmation: "manager", sessionName: "work", sessionId: "conversation", worktreePath,
        launch: { phase: "sent", generation: 2, name: "work", sendId: "old", promptKind: "initial",
          inputAtMs: 10, text: "前の依頼", turnAttempt: 2 },
      });
      const follower = task("next", { dependsOn: [previous.id] });
      const otherAttention = task("other", { status: "attention", attention: { code: "result_uncertain", sinceMs: Date.now() } });
      const start = vi.fn(async () => ({ kind: "started" as const }));
      const stop = vi.fn(async () => true);
      const prepareManualCompletion = vi.fn()
        .mockResolvedValueOnce({ error: "task_conversation_busy" })
        .mockResolvedValueOnce({ worktreePath });
      const readResult = vi.fn<NonNullable<TaskQueueOptions["readResult"]>>(async () => ({ git: { uncommitted: 0, unmergedCommits: 0 } }));
      const { queue, store } = await open(taskMemoryStore([previous, follower, otherAttention]), {
        conversations: { start, stop, prepareManualCompletion }, readResult,
      });
      const request = (attempt?: number, origin: TaskOperationContext["origin"] = "app", id = previous.id) =>
        queue.action(context("manual-" + attempt, origin), id, "complete_manually", { reviewAttempt: attempt });
      expect(await queue.list(context("list"), projectA.path)).toMatchObject({ ok: true, supportsTaskManualCompletion: true });
      expect(await request()).toEqual({ ok: false, error: "invalid_state" });
      expect(await request(2)).toEqual({ ok: false, error: "invalid_state" });
      expect(await request(3, "ops")).toEqual({ ok: false, error: "unsupported_action" });
      expect(await request(3, "app", otherAttention.id)).toEqual({ ok: false, error: "invalid_state" });
      expect(prepareManualCompletion).not.toHaveBeenCalled();
      expect(await request(3)).toEqual({ ok: false, error: "task_conversation_busy" });
      expect(await queue.detail(context("blocked"), follower.id)).toMatchObject({ task: { reason: { code: "dependency_wait" } } });
      expect(await request(3)).toMatchObject({ ok: true, taskId: previous.id, task: { status: "completed",
        id: previous.id, attempt: 3, outcome: "success", confirmedBy: "self", sessionName: "work", sessionId: "conversation", worktreePath } });
      await vi.waitFor(() => expect(readResult).toHaveBeenCalledOnce());
      expect(readResult.mock.calls[0]?.[0]).toMatchObject({ launch: {
        generation: 2, inputAtMs: undefined, text: undefined, turnAttempt: undefined,
      }, manualCompletionWorktree: worktreePath });
      expect(readResult.mock.calls[0]?.[0].startedAtMs).toBeUndefined();
      expect(await queue.detail(context("worktree-wait"), follower.id)).toMatchObject({
        task: { reason: { code: "dependency_worktree_wait" } },
      });
      expect(store.tasks.find(({ id }) => id === previous.id)?.attention).toBeUndefined();
      expect(start).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("旧版の未起動の引き継ぎ予約を外し、実行中の worktree は保つ", async () => {
    const base = "/repo/.claude/worktrees";
    const { queue } = await open(taskMemoryStore([
      task("done", { status: "completed", endedAtMs: Date.now(), worktreePath: `${base}/done` }),
      task("source", { status: "completed", endedAtMs: Date.now(), worktreePath: `${base}/source` }),
      task("next", { status: "draft", dependsOn: ["source"], inheritWorktreeFrom: "source", worktreePath: `${base}/source` }),
      task("own", { status: "draft", worktreePath: `${base}/own` }),
      task("gone", { status: "draft", dependsOn: [], inheritWorktreeFrom: "removed",
        removedDependencies: [{ taskId: "removed", title: "t", result: "satisfied", worktreePath: `${base}/removed` }] }),
      task("active", { status: "running", inheritWorktreeFrom: "past", worktreePath: `${base}/active`, sessionId: "existing" }),
      task("cancelled", { status: "cancelled", endedAtMs: Date.now(), worktreePath: `${base}/cancelled` }),
    ]));
    expect(queue.holdsWorktree(`${base}/done`)).toBe(false);
    expect(queue.holdsWorktree(`${base}/cancelled`)).toBe(false);
    expect(queue.holdsWorktree(`${base}/source`)).toBe(false);
    expect(queue.holdsWorktree(`${base}/own`)).toBe(true);
    expect(queue.holdsWorktree(`${base}/removed`)).toBe(false);
    expect(queue.holdsWorktree(`${base}/active`)).toBe(true);
    expect(queue.holdsWorktree(`${base}/own-2`)).toBe(false);
  });

  it.each(["同じプロジェクト", "別のプロジェクト"] as const)("%sの完了した先行タスクを削除しても worktree の実体が消えるまで待つ", async (scope) => {
    const folder = makeTempDir("task-dependency-worktree");
    try {
      const worktreePath = join(folder, "worktree");
      mkdirSync(worktreePath);
      const now = Date.now();
      const crossProject = scope === "別のプロジェクト";
      const source = task("source", { status: "completed", endedAtMs: now, worktreePath });
      const next = task("next", { dependsOn: [source.id], ...(crossProject ? {
        project: projectB, cwd: projectB.path, crossProjectDependencyIds: [source.id],
      } : { inheritWorktreeFrom: source.id }) });
      const start = vi.fn(async () => ({ kind: "started" as const }));
      const { queue } = await open(taskMemoryStore([source, next]), {
        conversations: { start, stop: async () => true },
      });
      expect(await queue.list(context("list"), projectA.path)).toMatchObject({ ok: true, tasks: expect.arrayContaining([
        expect.objectContaining({ id: source.id, status: "completed", worktreePresent: true }),
      ]) });
      expect(await queue.action(context("start-now"), next.id, "start_now")).toMatchObject({ ok: true });
      expect(await queue.detail(context("waiting"), next.id)).toMatchObject({
        ok: true, task: { status: "queued", reason: { code: "dependency_worktree_wait", values: { taskId: source.id } } },
      });
      expect(await queue.action(context("archive"), source.id, "archive")).toMatchObject({ ok: true });
      expect(await queue.detail(context("still-waiting"), next.id)).toMatchObject({
        ok: true, task: { status: "queued", reason: { code: "dependency_worktree_wait", values: { taskId: source.id } } },
      });
      expect(start).not.toHaveBeenCalled();
      rmdirSync(worktreePath);
      queue.reconsider();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("先行タスクが本体に戻った後も、以前の worktree の削除を待つ", async () => {
    const folder = makeTempDir("task-previous-dependency-worktree");
    try {
      const root = join(folder, ".claude", "worktrees", "previous");
      // 古い起動記録では、現在は消えているサブフォルダを指すことがある。
      const source = task("source", { status: "running", worktreePath: join(root, "subfolder") });
      const next = task("next", { dependsOn: [source.id] });
      mkdirSync(root, { recursive: true });
      const { queue, store } = await open(taskMemoryStore([source, next]));
      expect(await queue.updateSessionTask(source.id, source.attempt, (task) => ({ ...task, worktreePath: undefined }))).toBe(true);
      expect(store.tasks[0]).toMatchObject({ previousWorktreePaths: [source.worktreePath] });
      expect(await queue.applySessionEvent(source.id, source.attempt, { type: "complete" })).toBe(true);
      expect(await queue.detail(context("waiting"), next.id)).toMatchObject({
        ok: true, task: { reason: { code: "dependency_worktree_wait" } },
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("片付けと期限切れの後も Codex 作業スレッドの権限と検証の制約を再起動で保持する", async () => {
    const now = Date.now();
    const store = new TaskStore({ dir: makeTempDir("task-archived-codex") });
    await store.writeTasks([
      task("completed", { status: "completed", endedAtMs: now, execution: { ...codex, codexSandbox: "workspace-write" },
        sessionId: "current-codex", previousSessionIds: ["previous-codex"],
        conversationCodexSandboxes: { "current-codex": "read-only", "previous-codex": "danger-full-access" } }),
      task("old-review", { status: "completed", endedAtMs: now - TASK_RETENTION_MS - 500,
        execution: codex, reviewKind: "verifier", reviewApplied: true, sessionId: "review-thread" }),
    ]);
    const onIndex = vi.fn();
    const queue = await TaskQueue.open({ store, onSessionIndexChanged: onIndex });
    queues.push(queue);
    expect((await store.readTasks()).map(({ id }) => id)).toEqual(["completed"]);
    expect(queue.codexConversationPolicy("review-thread")).toEqual({ kind: "review" });
    expect(await queue.action(context("archive"), "completed", "archive")).toEqual({ ok: true, taskId: "completed" });
    expect(await store.readTasks()).toEqual([]);
    expect(onIndex).toHaveBeenLastCalledWith({
      names: [], conversationIds: [], codexSandboxScopes: [["review-thread", "review"], ["previous-codex", "work"], ["current-codex", "work"]],
    });
    expect(queue.codexConversationPolicy("current-codex")).toEqual({ kind: "work", sandbox: "read-only" });
    expect(queue.codexConversationPolicy("previous-codex")).toEqual({ kind: "work", sandbox: "danger-full-access" });
    expect(queue.codexConversationPolicy("regular-thread")).toBeUndefined();
    await queue.recordCodexConversationSandbox("current-codex", "workspace-write");
    await queue.recordCodexConversationSandbox("review-thread", "danger-full-access");
    queue.beginShutdown();
    await queue.finishShutdown(10);

    const restored = await TaskQueue.open({ store });
    queues.push(restored);
    expect(restored.sessionIndex()).toEqual({ names: [], conversationIds: [],
      codexSandboxScopes: [["review-thread", "review"], ["previous-codex", "work"], ["current-codex", "work"]] });
    expect(restored.codexConversationPolicy("current-codex")).toEqual({ kind: "work", sandbox: "workspace-write" });
    expect(restored.codexConversationPolicy("review-thread")).toEqual({ kind: "review" });
  });

  it("Codex 会話の権限を保存できなければ、元のタスクを片付けない", async () => {
    const done = task("done", { status: "completed", execution: { ...codex, codexSandbox: "read-only" }, sessionId: "retained" });
    const store = Object.assign(taskMemoryStore([done]), {
      writeArchivedCodexConversations: vi.fn(async () => { throw new Error("disk unavailable"); }),
    });
    const { queue } = await open(store);
    expect(await queue.action(context("archive-failure"), done.id, "archive")).toEqual({ ok: false, error: "storage_failed" });
    expect(store.writes).toBe(0);
    expect(queue.codexConversationPolicy("retained")).toEqual({ kind: "work", sandbox: "read-only" });
  });

  it("Codex タスクの明示 sandbox を保存し、編集で継承へ戻せる", async () => {
    const { queue } = await open();
    const execution = { ...codex, codexSandbox: "read-only" } as const;
    const created = await queue.put(context("sandbox-create"), { draft: true, task: { ...putTask, execution } });
    expect(created).toMatchObject({ ok: true, task: { execution } });
    if (!created.ok) return;
    const taskId = created.task.id;
    expect(await queue.put(context("sandbox-title"), { taskId, task: { title: "新しい題" } }))
      .toMatchObject({ ok: true, task: { execution } });
    expect(await queue.put(context("sandbox-legacy"), { taskId, task: { execution: { ...codex, model: "other" } } }))
      .toMatchObject({ ok: true, task: { execution: { ...execution, model: "other" } } });
    expect(await queue.put(context("sandbox-invalid"), { taskId, task: {
      execution: { method: "claude", permissionMode: "default", codexSandbox: "read-only" } as unknown as typeof execution,
    } })).toEqual({ ok: false, error: "invalid_task" });
    const edited = await queue.put(context("sandbox-clear"), { taskId, task: { execution: codex, supportsTaskCodexSandbox: true } });
    expect(edited).toMatchObject({ ok: true, task: { execution: codex } });
    if (edited.ok) expect(edited.task.execution).not.toHaveProperty("codexSandbox");
    expect(await queue.list(context("sandbox-list"))).toMatchObject({ supportsTaskCodexSandbox: true });

    const preset = { id: "p", name: "読取専用", execution };
    expect(await queue.setSettings(context("preset-initial"), { presets: [preset] })).toMatchObject({ ok: true });
    const renamed = { ...preset, name: "旧版で変更", execution: codex };
    expect(await queue.setSettings(context("preset-legacy"), { presets: [renamed] })).toMatchObject({
      ok: true, settings: { presets: [{ ...renamed, execution }] },
    });
    const cleared = await queue.setSettings(context("preset-clear"), { presets: [renamed], supportsTaskCodexSandbox: true });
    expect(cleared).toMatchObject({ ok: true, settings: { presets: [renamed] } });
    if (cleared.ok) {
      expect(cleared.settings.presets[0]?.execution).not.toHaveProperty("codexSandbox");
      expect(cleared.settings).not.toHaveProperty("supportsTaskCodexSandbox");
    }
  });

  it.each(["ultra", "persistent", "future-effort"])("Codex タスクの工数 %s を保存・編集・再試行で維持する", async (effort) => {
    const execution = { ...codex, effort };
    const { queue, store } = await open(taskMemoryStore([task("failed-effort", { status: "failed", execution, endedAtMs: Date.now() })]));
    const preset = { id: "effort-preset", name: "実行設定", execution };
    expect(await queue.setSettings(context("preset"), { presets: [preset] })).toMatchObject({ ok: true });
    const created = await queue.put(context("create"), { draft: true, task: { ...putTask, presetId: preset.id } });
    expect(created).toMatchObject({ ok: true, task: { execution } });
    if (!created.ok) throw new Error("下書きを保存できない");
    expect(await queue.put(context("edit"), { taskId: created.task.id, task: { title: "編集後", execution } }))
      .toMatchObject({ ok: true, task: { title: "編集後", execution } });
    expect(await queue.action(context("retry"), "failed-effort", "retry", { execution }))
      .toMatchObject({ ok: true, task: { status: "queued", execution } });
    expect(store.tasks.map((entry) => entry.execution)).toEqual([execution, execution]);
  });

  it("明示した作業会話の権限を再起動後も会話IDごとに追跡する", async () => {
    const execution = { ...codex, codexSandbox: "read-only" } as const;
    const initial = task("sandbox-task", { status: "completed", execution, sessionId: "work-thread",
      previousSessionIds: ["old-thread", "other-old-thread"], endedAtMs: Date.now() });
    const { queue, store } = await open(taskMemoryStore([initial]));
    expect(queue.codexConversationPolicy("work-thread")).toEqual({ kind: "work", sandbox: "read-only" });
    await queue.recordCodexConversationSandbox("old-thread", "workspace-write");
    await queue.recordCodexConversationSandbox("work-thread", "danger-full-access");
    await queue.recordCodexConversationSandbox("unrelated", "danger-full-access");
    const { queue: reopened } = await open(store);
    expect(reopened.codexConversationPolicy("old-thread")).toEqual({ kind: "work", sandbox: "workspace-write" });
    expect(reopened.codexConversationPolicy("work-thread")).toEqual({ kind: "work", sandbox: "danger-full-access" });
    expect(reopened.codexConversationPolicy("other-old-thread")).toEqual({ kind: "work", sandbox: undefined });
    expect(reopened.codexConversationPolicy("unrelated")).toBeUndefined();
  });

  it.each([undefined, true])("再試行時の sandbox 省略は保存値か継承かを区別する (%s)", async (supportsTaskCodexSandbox) => {
    const execution = { ...codex, codexSandbox: "read-only" } as const;
    const initial = task("retry-sandbox", { status: "failed", execution, endedAtMs: Date.now(), sessionId: "before-retry" });
    const { queue } = await open(taskMemoryStore([initial]));
    const retried = await queue.action(context("retry"), initial.id, "retry", {
      execution: { ...codex, model: "new" }, supportsTaskCodexSandbox,
    });
    expect(retried).toMatchObject({ ok: true, task: { execution: { method: "codex", model: "new" } } });
    if (retried.ok && retried.task.execution.method === "codex") {
      expect(retried.task.execution.codexSandbox).toBe(supportsTaskCodexSandbox === true ? undefined : "read-only");
    }
    expect(queue.codexConversationPolicy("before-retry")).toEqual({ kind: "work", sandbox: "read-only" });
  });

  it("Bot は許可されたフォルダと実行設定でのみ提案でき、アプリが登録するまで始まらない", async () => {
    const allowed = makeTempDir("task-proposal");
    const outside = makeTempDir("task-proposal-outside");
    const alias = join(outside, "alias");
    symlinkSync(allowed, alias);
    const { queue } = await open(taskMemoryStore([], { ...defaultTaskSettings(), presets: [
      { id: "verification", name: "検証", execution: codex },
    ] }), { botConfig: () => ({
      ...loadBotConfig(join(allowed, "missing.json")), allowTaskAdd: true, allowedRoots: [allowed], allowedModels: ["allowed"],
    }) });
    const execution = { method: "claude", model: "allowed", permissionMode: "default" } as const;
    const fields = { cwd: alias, prompt: "Bot の提案", execution };
    expect(await queue.put(context("direct", "bot"), { task: fields })).toMatchObject({ error: "bot_task_add_denied" });
    expect(await queue.put(context("outside", "bot"), { draft: true, task: { ...fields, cwd: outside } })).toMatchObject({ error: "cwd_not_allowed" });
    expect(await queue.put(context("model", "bot"), { draft: true, task: { ...fields, execution: { ...execution, model: "other" } } }))
      .toMatchObject({ error: "model_not_allowed" });
    expect(await queue.put(context("verification-model", "bot"), { draft: true, task: { ...fields, verificationPresetId: "verification" } }))
      .toMatchObject({ error: "model_not_allowed" });
    expect(await queue.put(context("auto", "bot"), { draft: true, task: { ...fields, execution: { ...execution, permissionMode: "auto" } } }))
      .toMatchObject({ error: "auto_not_allowed" });
    const proposal = await queue.put(context("proposal", "bot"), { draft: true, task: fields });
    expect(proposal).toMatchObject({ ok: true, task: { createdBy: "bot", status: "draft", cwd: realpathSync(allowed) } });
    if (proposal.ok) {
      expect(await queue.put(context("accept"), { taskId: proposal.task.id, draft: false, task: {} }))
        .toMatchObject({ ok: true, task: { createdBy: "bot", status: "queued" } });
    }
  });
  it("Bot の提案は、種別の既定から入るサンドボックスでも「制限なし」にできない", async () => {
    const allowed = makeTempDir("task-proposal-kind");
    const codexPreset = { id: "codex", name: "Codex", execution: { method: "codex", model: "allowed", permissionMode: "default" } as const };
    const kinds = defaultTaskKindSettings().map((entry) => entry.id === "fix" ? { ...entry, codexSandbox: "danger-full-access" as const } : entry);
    const { queue } = await open(taskMemoryStore([], { ...defaultTaskSettings(), presets: [codexPreset], defaultPresetId: "codex", kinds }),
      { botConfig: () => ({ ...loadBotConfig(join(allowed, "missing.json")), allowTaskAdd: true, allowedRoots: [allowed] }) });
    const fields = { cwd: allowed, prompt: "Bot の提案" };
    expect(await queue.put(context("kind-full", "bot"), { draft: true, task: { ...fields, kind: "fix" } }))
      .toMatchObject({ ok: false, error: "bot_task_operation_denied" });
    expect(await queue.put(context("kind-read", "bot"), { draft: true, task: { ...fields, kind: "investigate" } }))
      .toMatchObject({ ok: true, task: { kind: "investigate", execution: { codexSandbox: "read-only" } } });
  });
  it("完了した同一タスクを指摘で差し戻し、古い結果・古い要求を再利用しない", async () => {
    const parent = task("parent", { status: "acknowledged", attempt: 4, outcome: "success",
      startedAtMs: Date.now() - 2_000, endedAtMs: Date.now() - 1_000,
      sessionId: "original", sessionName: "work", worktreePath: "/tmp/original",
      result: { replyPreview: "前回の結果" }, confirmation: "self", verifiedAttempt: 4,
      launch: { phase: "sent", name: "work", sendId: "old-send", generation: 2, promptKind: "initial" },
    });
    const waiting = task("waiting", { dependsOn: [parent.id] });
    const finished = task("finished", { status: "completed", dependsOn: [parent.id] });
    const { queue, store } = await open(taskMemoryStore([parent, waiting, finished]));
    const request = { reviewAttempt: 4, note: "  例外処理を直してください。  " };
    expect(await queue.action(context("bot", "bot"), parent.id, "reopen", request)).toMatchObject({
      ok: false, error: "bot_task_operation_denied",
    });
    expect(await queue.action(context("old"), parent.id, "reopen", { ...request, reviewAttempt: 3 })).toMatchObject({
      ok: false, error: "invalid_state",
    });
    expect(await queue.action(context("missing"), parent.id, "reopen", { note: request.note })).toMatchObject({
      ok: false, error: "invalid_state",
    });
    for (const note of ["  ", "😀".repeat(2_001)]) {
      expect(await queue.action(context("bad-note"), parent.id, "reopen", { reviewAttempt: 4, note })).toMatchObject({
        ok: false, error: "invalid_task",
      });
    }
    expect(store.writes).toBe(0);
    const responses = await Promise.all([1, 2].map(() => queue.action(context("same"), parent.id, "reopen", request)));
    expect(responses).toMatchObject([
      { ok: true, task: { id: parent.id, status: "queued", attempt: 4, sessionId: "original" } },
      { ok: false, error: "invalid_state" },
    ]);
    expect(store.writes).toBe(1);
    expect(store.tasks[0]).toMatchObject({
      ...parent, status: "queued", result: undefined, startedAtMs: undefined, endedAtMs: undefined,
      outcome: undefined, verifiedAttempt: undefined,
      reviewInstruction: "利用者からの指摘を確認し、作業を修正してください。\n例外処理を直してください。",
    });
    expect(await queue.list(context("list"), parent.cwd)).toMatchObject({
      ok: true, supportsTaskReopen: true,
      tasks: [{ id: parent.id, status: "queued" },
        { id: waiting.id, reason: { code: "dependency_wait" } }, { id: finished.id, status: "completed" }],
    });
  });

  it("完了タスクを下書きへ差し戻し、直した内容と指摘を登録後の試行で元の会話へ送る", async () => {
    const done = (id: string) => task(id, { status: "acknowledged", attempt: 4, outcome: "success", createdBy: "bot",
      startedAtMs: Date.now() - 2_000, endedAtMs: Date.now() - 1_000, sessionId: `${id}-thread`, sessionName: `${id}-work`,
      result: { replyPreview: "前回の結果" },
      launch: { phase: "sent", name: `${id}-work`, sendId: "old-send", generation: 1, promptKind: "initial" } });
    const waiting = task("waiting", { dependsOn: ["plain"] });
    const { queue, store } = await open(taskMemoryStore([done("plain"), done("noted"), waiting]));
    const row = (id: string) => store.tasks.find((entry) => entry.id === id)!;
    const launchText = (id: string) => taskLaunchInstructions(row(id), taskLaunchPlan(row(id)));

    // 下書きへ戻せるのは自分の指摘での差し戻しだけ。試行番号と指摘の上限は待機へ戻すときと同じ。
    expect(await queue.action(context("redo"), "plain", "review_redo", { reviewAttempt: 4, draft: true }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("old"), "plain", "reopen", { reviewAttempt: 3, draft: true }))
      .toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.action(context("long"), "plain", "reopen", { reviewAttempt: 4, draft: true, note: "あ".repeat(2_001) }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("empty"), "plain", "reopen", { reviewAttempt: 4, note: " " }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(store.writes).toBe(0);

    expect(await queue.action(context("plain"), "plain", "reopen", { reviewAttempt: 4, draft: true, note: "  " }))
      .toMatchObject({ ok: true, task: { id: "plain", status: "draft", attempt: 4, sessionId: "plain-thread" } });
    expect(row("plain")).toMatchObject({ status: "draft", result: undefined, endedAtMs: undefined, outcome: undefined,
      reviewInstruction: undefined, reopenedInstructions: "作業してください" });
    expect(row("plain").reviewHistory).toBeUndefined();
    expect(await queue.action(context("noted"), "noted", "reopen", { reviewAttempt: 4, draft: true, note: " 例外処理を直して " }))
      .toMatchObject({ ok: true, task: { id: "noted", status: "draft" } });
    expect(row("noted")).toMatchObject({ reviewInstruction: "利用者からの指摘を確認し、作業を修正してください。\n例外処理を直して",
      reviewHistory: [{ by: "user", verdict: "redo", note: "例外処理を直して", attempt: 4 }] });

    // Bot が登録したタスクでも、利用者が戻した下書きは提案に数えない。後続は先行タスクの完了を待ち直す。
    expect(await queue.list(context("list"), projectA.path)).toMatchObject({
      ok: true, supportsTaskReopenDraft: true, attentionByProject: [],
      tasks: expect.arrayContaining([expect.objectContaining({ id: "waiting", reason: expect.objectContaining({ code: "dependency_wait" }) })]),
    });

    // 設定だけの編集では内容を送り直さない。内容を直したら、登録後の試行で元の会話へ送る。
    expect(await queue.put(context("priority"), { taskId: "noted", task: { priority: "high" } })).toMatchObject({ ok: true, task: { status: "draft" } });
    expect(launchText("noted")).toBe("利用者からの指摘を確認し、作業を修正してください。\n例外処理を直して");
    // いったん直して元に戻したら、送り直さない。
    expect(await queue.put(context("revise-noted"), { taskId: "noted", task: { prompt: "一度直した内容" } })).toMatchObject({ ok: true });
    expect(await queue.put(context("restore-noted"), { taskId: "noted", task: { prompt: "作業してください" } })).toMatchObject({ ok: true });
    expect(await queue.put(context("revise"), { taskId: "plain", task: { prompt: "直した内容" } })).toMatchObject({ ok: true, task: { status: "draft" } });
    expect(await queue.put(context("register-plain"), { taskId: "plain", draft: false, task: {} }))
      .toMatchObject({ ok: true, task: { status: "queued", attempt: 4, sessionId: "plain-thread" } });
    expect(await queue.put(context("register-noted"), { taskId: "noted", draft: false, task: {} })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(taskLaunchPlan(row("plain"))).toMatchObject({ promptKind: "continue", name: "plain-work" });
    expect(launchText("plain")).toBe("タスクの内容が更新されました。次の内容で作業してください。\n\n直した内容");
    expect(launchText("noted")).toBe("利用者からの指摘を確認し、作業を修正してください。\n例外処理を直して");
    const started = transitionTask(transitionTask(row("plain"), { type: "start" }, 1)!, { type: "started" }, 2)!;
    expect(started).toMatchObject({ status: "running", attempt: 5, reopenedInstructions: undefined });
  });

  it("新しいワークツリーで下書きへ戻したタスクは、登録した時点の本体の最新を起点にし、取り直せなければ前の起点で進める", async () => {
    const root = realpathSync(makeTempDir("task-draft-worktree-base"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
    const commit = (message: string) => git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid",
      "commit", "--allow-empty", "-m", message);
    git("init", "-b", "develop");
    commit("Initial");
    const done = (id: string) => task(id, { project: { path: root, kind: "git" }, cwd: root, status: "completed",
      outcome: "success", attempt: 3, sessionName: id, sessionId: `${id}-conversation`, execution: codex });
    const memory = taskMemoryStore([done("put"), done("card"), done("gone")], { ...defaultTaskSettings(), paused: true });
    let missing = false;
    const { queue } = await open(memory, { sessionMetadata: async (name) =>
      missing && name === "gone" ? undefined : { name, id: `${name}-conversation`, cwd: root } });
    for (const id of ["put", "card", "gone"]) {
      expect(await queue.action(context(`reopen-${id}`), id, "reopen", { reviewAttempt: 3, createWorktree: true, draft: true }))
        .toMatchObject({ ok: true, task: { status: "draft" } });
    }
    const first = git("rev-parse", "HEAD");
    const row = (id: string) => memory.tasks.find((entry) => entry.id === id)!;
    expect(row("put").reopenWorktree).toMatchObject({ commit: first, branch: "develop" });
    commit("Moved on while drafted");
    const latest = git("rev-parse", "HEAD");

    // 編集画面の「登録」も、bot の提案カードの「登録」も、登録した時点の最新から作る。
    expect(await queue.put(context("register-put"), { taskId: "put", draft: false, task: {} })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(row("put").reopenWorktree).toMatchObject({ commit: latest });
    memory.tasks = memory.tasks.map((entry) => entry.id === "card" ? { ...entry, proposedByBotId: "bot" } : entry);
    const { queue: reopened } = await open(memory, { sessionMetadata: async (name) =>
      missing && name === "gone" ? undefined : { name, id: `${name}-conversation`, cwd: root } });
    expect(await reopened.action(context("register-card"), "card", "register_proposals", { taskIds: ["card"] }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    expect(row("card").reopenWorktree).toMatchObject({ commit: latest });

    // 会話の記録が見つからなくても登録は断らず、差し戻した時点の起点で進める。
    missing = true;
    expect(await reopened.put(context("register-gone"), { taskId: "gone", draft: false, task: {} })).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(row("gone").reopenWorktree).toMatchObject({ commit: first });
  });

  it("新しいワークツリーで差し戻す予定の下書きは、実行方法とプロジェクトの変更を専用のコードで断る", async () => {
    const plan = { id: "a".repeat(32), cwd: projectA.path, branch: "main", commit: "abc" };
    const { queue } = await open(taskMemoryStore([task("planned", { status: "draft", attempt: 1, sessionId: "thread", reopenWorktree: plan })]));
    expect(await queue.put(context("method"), { taskId: "planned", task: { execution: codex } }))
      .toEqual({ ok: false, error: "reopen_worktree_planned" });
    expect(await queue.put(context("project"), { taskId: "planned", task: { cwd: projectB.path } }))
      .toEqual({ ok: false, error: "reopen_worktree_planned" });
    expect(await queue.put(context("title"), { taskId: "planned", task: { title: "名前だけ変える" } }))
      .toMatchObject({ ok: true, task: { status: "draft", title: "名前だけ変える" } });
  });

  it("内容も指摘も変えずに登録し直した下書きは、元の会話に続きを頼む", () => {
    const draft = transitionTask(task("again", { status: "completed", attempt: 1, outcome: "success", sessionId: "thread", sessionName: "work",
      launch: { phase: "sent", name: "work", sendId: "old", generation: 1, promptKind: "initial" } }), { type: "reopen", note: "", draft: true }, 1)!;
    const queued = transitionTask(draft, { type: "submit" }, 2)!;
    expect(queued.status).toBe("queued");
    expect(taskLaunchInstructions(queued, taskLaunchPlan(queued))).toBe("続きから再開してください");
  });

  it("会話のない既存の完了タスクを差し戻せるが、検証ジョブは差し戻せない", async () => {
    const { queue, store } = await open(taskMemoryStore([
      task("legacy", { status: "completed" }),
      task("review", { status: "completed", reviewKind: "verifier", reviewApplied: true }),
    ]));
    expect(await queue.action(context("review"), "review", "reopen", { reviewAttempt: 0, note: "修正依頼" })).toMatchObject({
      ok: false, error: "invalid_state",
    });
    expect(await queue.action(context("legacy"), "legacy", "reopen", { reviewAttempt: 0, note: "修正依頼" })).toMatchObject({
      ok: true, task: { id: "legacy", status: "queued" },
    });
    expect(store.tasks[0]?.reviewInstruction).toContain("修正依頼");
  });

  it("確認待ち（自分の確認）のタスクを利用者の指摘で差し戻し、自動の往復回数は数えない", async () => {
    const review = task("review", { status: "attention", attempt: 2, outcome: "success",
      attention: { code: "self_review", sinceMs: 1 }, reviewRounds: 2, reviewNote: "きつねの指摘",
      reviewBotId: "fox", reviewBotName: "きつね", sessionId: "work-thread", result: { replyPreview: "前回の結果" } });
    const verifying = task("verifying", { status: "attention", attempt: 1, outcome: "success",
      attention: { code: "manager_review", sinceMs: 1 }, reviewJobId: "job" });
    const { queue, store } = await open(taskMemoryStore([review, verifying]));
    expect(await queue.action(context("verifying"), verifying.id, "reopen", { reviewAttempt: 1, note: "直して" })).toEqual({
      ok: false, error: "invalid_state",
    });
    expect(await queue.action(context("review"), review.id, "reopen", { reviewAttempt: 2, note: "  ボタンの色を戻して  " }))
      .toMatchObject({ ok: true, task: { id: review.id, status: "queued", attempt: 2 } });
    expect(store.tasks[0]).toMatchObject({
      status: "queued", attention: undefined, result: undefined, reviewRounds: 2, reviewNote: undefined,
      reviewBotId: undefined, reviewBotName: undefined, sessionId: "work-thread",
      reviewInstruction: "利用者からの指摘を確認し、作業を修正してください。\nボタンの色を戻して",
    });
    expect(await queue.list(context("list"), review.cwd)).toMatchObject({ ok: true, supportsTaskReviewReopen: true });
  });

  it("差し戻しの指摘の添付の参照行は 2,000 字に数えず、5 件まで受け付ける", async () => {
    const reference = (index: number) =>
      `- 添付ファイル: @"/Users/Local User/.tailii/uploads/task-b938130f-a081-47eb-940e-74ea54d75dd${index}-shot.jpg"`;
    const references = (count: number) => Array.from({ length: count }, (_, index) => reference(index)).join("\n");
    const { queue } = await open(taskMemoryStore([
      task("full", { status: "completed", attempt: 1 }),
      task("only", { status: "completed", attempt: 1 }),
      task("many", { status: "completed", attempt: 1 }),
    ]));
    expect(await queue.action(context("many"), "many", "reopen", { reviewAttempt: 1, note: `直して\n\n${references(6)}` }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("long"), "many", "reopen", { reviewAttempt: 1, note: `${"あ".repeat(2_001)}\n\n${references(1)}` }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.action(context("full"), "full", "reopen", { reviewAttempt: 1, note: `${"あ".repeat(2_000)}\n\n${references(5)}` }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    expect(await queue.action(context("only"), "only", "reopen", { reviewAttempt: 1, note: references(2) }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
  });

  it.each(["reopen", "review_redo"] as const)("差し戻し %s は現在の本体とコミットを指定した一度だけワークツリーを予約する", async (action) => {
    const root = realpathSync(makeTempDir("task-opt-in-worktree"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "develop");
    git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid", "commit", "--allow-empty", "-m", "Initial");
    const manual = join(root, "manual");
    git("worktree", "add", "-b", "manual", manual);
    const previous = task("work", { project: { path: root, kind: "git" }, cwd: root,
      status: action === "reopen" ? "completed" : "attention",
      attention: action === "review_redo" ? { code: "self_review", sinceMs: 1 } : undefined,
      outcome: "success", attempt: 3, sessionName: "work", sessionId: "original", execution: codex,
    });
    const memory = taskMemoryStore([previous], { ...defaultTaskSettings(), paused: true });
    let cwd = manual;
    let conversationId = "original";
    const { queue } = await open(memory, { sessionMetadata: async () => ({ name: "work", id: conversationId, cwd }) });
    const autoMerge = { ...DEFAULT_TASK_AUTO_MERGE, enabled: true, onConflict: "resolve" as const };
    const options = { reviewAttempt: 3, note: "直してください", createWorktree: true, autoMerge };
    expect(await queue.detail(context("worktree"), "work")).toMatchObject({ ok: true, task: { conversationCwd: manual } });
    expect(await queue.action(context("worktree"), "work", action, options)).toEqual({ ok: false, error: "worktree_reopen_unavailable" });
    cwd = root;
    conversationId = "different";
    const details = await queue.detail(context("other-conversation"), "work");
    expect(details.ok && details.task.canCreateWorktreeOnReopen).toBeUndefined();
    expect(await queue.action(context("other-conversation"), "work", action, options)).toEqual({ ok: false, error: "worktree_reopen_unavailable" });
    conversationId = "original";
    expect(await queue.detail(context("root"), "work")).toMatchObject({ ok: true, task: { canCreateWorktreeOnReopen: true } });
    const results = await Promise.all([1, 2].map((id) => queue.action(context(String(id)), "work", action, options)));
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, error: "invalid_state" });
    expect(memory.tasks[0]).toMatchObject({ status: "queued", sessionId: "original", autoMerge,
      reopenWorktree: { cwd: root, branch: "develop", commit: git("rev-parse", "HEAD"), id: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(await queue.put(context("rename"), { taskId: "work", task: { title: "差し戻し後の題名" } }))
      .toMatchObject({ ok: true, task: { autoMerge } });
    expect(await queue.put(context("different-method"), { taskId: "work", task: {
      execution: { method: "claude", permissionMode: "default" },
    } })).toEqual({ ok: false, error: "reopen_worktree_planned" });
  });

  it.each([
    { origin: "command", retained: true, expected: "worktree", hasSaved: true },
    { origin: "bot", retained: false, expected: "worktree" },
    { origin: "app", retained: false, createWorktree: true, expected: "worktree", noProjectDefault: true },
    { origin: "app", retained: true, createWorktree: false, expected: "main" },
    { origin: "app", retained: true, expected: undefined },
  ] as const)("取り込み済みの差し戻し先を選ぶ ($origin, $expected, retained=$retained)", async (scenario) => {
    const root = realpathSync(makeTempDir("task-reopen-merged"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "develop");
    const commit = (message: string) => git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid",
      "commit", "--allow-empty", "-m", message);
    commit("Initial");
    const old = await gitWorktreeCreate(root, git("rev-parse", "HEAD"), "b".repeat(32), "develop");
    if (!old.ok) throw new Error("テスト用 worktree を作れない");
    commit("新しい本体");
    if (!scenario.retained) git("worktree", "remove", "--force", "--force", old.worktreePath);
    const savedAutoMerge = { ...DEFAULT_TASK_AUTO_MERGE, onConflict: "resolve" as const, method: "squash" as const };
    const previous = task("work", { project: { path: root, kind: "git" }, cwd: root, status: "completed",
      ...("hasSaved" in scenario ? { autoMerge: savedAutoMerge } : {}),
      result: { merge: { target: "develop", aheadCount: 0, state: "merged", ...(scenario.retained ? {} : { endedAtMs: 1 }) } },
      outcome: "success", attempt: 3, sessionName: "work", sessionId: "original", worktreePath: old.worktreePath,
      mergeRequestIds: ["last-merge"],
    });
    const projectDefault = { ...DEFAULT_TASK_AUTO_MERGE, enabled: true };
    const manager = { enabled: true, external: true, authority: "delegate", whenUnavailable: "wait" } as const;
    const memory = taskMemoryStore([previous], { ...defaultTaskSettings(), paused: true,
      projectOverrides: [{ projectPath: root, autoMerge: "noProjectDefault" in scenario ? undefined : projectDefault, manager }] });
    let cleaning = true;
    const { queue } = await open(memory, {
      sessionMetadata: async () => ({ name: "work", id: "original", cwd: old.worktreePath }),
      botConfig: () => ({ ...loadBotConfig(), allowedRoots: [root] }),
      isMergeActive: (session, id) => cleaning && session === "work" && id === "last-merge",
    });
    expect(await queue.detail(context("detail"), "work")).toMatchObject({ ok: true, task: { canCreateWorktreeOnReopen: true } });
    const action = scenario.origin === "app" ? "reopen" : "review_redo";
    const options = { reviewAttempt: 3, note: "もう一度確認してください",
      ...("createWorktree" in scenario ? { createWorktree: scenario.createWorktree } : {}) };
    const actor = context("redo", scenario.origin);
    expect(await queue.action(actor, "work", action, options)).toEqual({ ok: false, error: "merge_session_busy" });
    cleaning = false;
    expect(await queue.action(actor, "work", action, { ...options, reviewAttempt: 2 })).toEqual({ ok: false, error: "invalid_state" });
    expect(await queue.action(actor, "work", action, options)).toMatchObject({ ok: true, task: { status: "queued" } });
    const next = memory.tasks[0]!;
    expect(next.result).toBeUndefined();
    expect(next.autoMerge).toEqual(scenario.expected !== "worktree" ? undefined :
      "hasSaved" in scenario ? savedAutoMerge : "noProjectDefault" in scenario ? DEFAULT_TASK_AUTO_MERGE : projectDefault);
    if (scenario.expected === undefined) expect(next.reopenWorktree).toBeUndefined();
    else expect(next.reopenWorktree).toMatchObject({ mergedTarget: scenario.expected, branch: "develop", commit: git("rev-parse", "HEAD"),
      cwd: scenario.retained ? old.worktreePath : root });
  });

  it("作成前の起点変更で止まった差し戻しは、明示的な再実行で起点だけを取り直す", async () => {
    const root = realpathSync(makeTempDir("task-retry-reopen-base"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "main");
    const commit = (message: string) => git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid",
      "commit", "--allow-empty", "-m", message);
    commit("Original");
    const plan = { id: "a".repeat(32), cwd: root, branch: "main", commit: git("rev-parse", "HEAD") };
    git("switch", "-c", "new-base");
    commit("New base");
    const failed = task("work", { project: { path: root, kind: "git" }, cwd: root, status: "failed", attempt: 2,
      outcome: "error", lastFailure: { code: "worktree_base_changed", attempt: 2, atMs: 1 }, reopenWorktree: plan,
      sessionName: "work", sessionId: "original", reviewInstruction: "確認時の指摘", execution: codex,
    });
    const memory = taskMemoryStore([failed], { ...defaultTaskSettings(), paused: true });
    const { queue } = await open(memory, { sessionMetadata: async () => ({ name: "work", id: "original", cwd: root }) });
    expect(await queue.action(context("retry"), "work", "retry")).toMatchObject({ ok: true, task: { status: "queued" } });
    expect(memory.tasks[0]).toMatchObject({ sessionId: "original", reviewInstruction: "確認時の指摘",
      reopenWorktree: { ...plan, branch: "new-base", commit: git("rev-parse", "HEAD") } });
    expect(memory.tasks[0]?.lastFailure).toBeUndefined();
  });

  it("終了時に採取した結果を一覧と詳細へ保存する", async () => {
    const running = task("running", { status: "running", attempt: 1, startedAtMs: Date.now() - 500 });
    const result = { replyPreview: "作業を終えました", git: { uncommitted: 2, unmergedCommits: 1 }, costUsd: 0.015 };
    const { queue, store } = await open(taskMemoryStore([running]), { readResult: async () => result });
    expect(await queue.applySessionEvent(running.id, 1, { type: "complete" })).toBe(true);
    await vi.waitFor(() => expect(store.tasks[0]?.result).toEqual(result));
    expect(await queue.detail(context("result"), running.id)).toMatchObject({ task: { status: "completed", result } });
    expect(await queue.list(context("list"), running.cwd)).toMatchObject({ tasks: [{ result }] });
  });

  it("終了記録の後に結果の保存を失敗した場合は、再起動で未採取の結果だけ復元する", async () => {
    const now = Date.now();
    const running = task("running", { status: "running", attempt: 1, startedAtMs: now - 500 });
    const old = task("before-upgrade", { status: "completed", startedAtMs: now - 2_000, endedAtMs: now - 1_000 });
    const store = taskMemoryStore([running, old]);
    const read = vi.fn(async () => {
      store.failTasks = true;
      return { replyPreview: "復元する応答" };
    });
    const { queue } = await open(store, { readResult: read });
    expect(await queue.applySessionEvent(running.id, 1, { type: "complete" })).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(store.tasks[0]).toMatchObject({ status: "completed", resultCapturePending: true });
    queue.beginShutdown();
    await queue.finishShutdown(10);
    store.failTasks = false;
    const recover = vi.fn(async () => ({ replyPreview: "復元する応答" }));
    await open(store, { readResult: recover });
    await vi.waitFor(() => expect(store.tasks[0]?.result).toEqual({ replyPreview: "復元する応答" }));
    expect(store.tasks[0]?.resultCapturePending).toBeUndefined();
    expect(recover).toHaveBeenCalledOnce();
  });

  it("短い再試行が続けて失敗した後も、hub が動いていれば採取し直す", async () => {
    const now = Date.now();
    const running = task("task", { status: "running", attempt: 1, startedAtMs: now - 500 });
    const store = taskMemoryStore([running]);
    const retries = new Map<number, () => void>();
    let failures = 4;
    const read = vi.fn(async () => {
      if (failures-- > 0) throw new Error("一時的な読み取りエラー");
      return { replyPreview: "採取できた" };
    });
    const { queue } = await open(store, { readResult: read, clock: {
      now: () => now,
      timer(delay, callback) {
        if (delay > 1_000) retries.set(delay, callback);
        return () => { retries.delete(delay); };
      },
    } });
    expect(await queue.applySessionEvent(running.id, 1, { type: "complete" })).toBe(true);
    for (const delay of [5_000, 15_000, 45_000, 120_000]) {
      await vi.waitFor(() => expect(retries.get(delay)).toBeTypeOf("function"));
      if (delay === 120_000) await vi.waitFor(() => expect(queue.busy).toBe(false));
      retries.get(delay)!();
    }
    await vi.waitFor(() => expect(store.tasks[0]?.result).toEqual({ replyPreview: "採取できた" }));
    expect(store.tasks[0]?.resultCapturePending).toBeUndefined();
  });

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
    // 再送には先に登録した行を返し、送った変更欄を入れていないことを `replayed` で知らせる。
    expect(responses[0]).not.toHaveProperty("replayed");
    expect(responses[1]).toEqual({ ...responses[0], replayed: true });
    expect(await queue.put(context("put"), { task: { ...putTask, prompt: "直した内容" } })).toEqual({ ...responses[0], replayed: true });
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

  it("空の下書きを削除し、登録したあとに下書きへ戻す操作と実行中の編集を断る", async () => {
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

  it("下書きは作った時刻ではなく、登録した時点で待機の末尾に入る", async () => {
    const paused = Object.assign(taskMemoryStore(), { paused: true });
    const { queue, store } = await open(paused);
    const order = (id: string) => store.tasks.find((entry) => entry.id === id)!.order;
    expect(await queue.put(context("draft"), { draft: true, task: putTask })).toMatchObject({ ok: true, task: { id: "q-1", status: "draft" } });
    expect(await queue.put(context("later"), { task: putTask })).toMatchObject({ ok: true, task: { id: "q-2", status: "queued" } });
    const drafted = order("q-1");
    expect(await queue.put(context("keep"), { taskId: "q-1", draft: true, task: { title: "直す" } })).toMatchObject({ ok: true });
    expect(order("q-1")).toBe(drafted);
    expect(await queue.put(context("register"), { taskId: "q-1", draft: false, task: {} })).toMatchObject({
      ok: true, task: { status: "queued" },
    });
    expect(order("q-1")).toBeGreaterThan(order("q-2"));
  });

  it("bot の提案をまとめて登録すると、選んだ順を保って待機の末尾に入る", async () => {
    const proposal = { status: "draft" as const, proposedByBotId: "bot", createWorktree: false };
    const store = Object.assign(taskMemoryStore([
      task("p-1", { ...proposal, order: 0 }), task("p-2", { ...proposal, order: 1 }),
      task("queued", { order: 2, createWorktree: false }),
    ]), { paused: true });
    const { queue } = await open(store);
    expect(await queue.action(context("submit"), "p-1", "register_proposals", { taskIds: ["p-2", "p-1"] }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    expect(store.tasks.map(({ id, order }) => [id, order])).toEqual([["p-1", 3], ["p-2", 4], ["queued", 2]]);
  });

  it("git の並列設定を既定にし、旧クライアントが引き継ぎを指定しても新しい会話に使わない", async () => {
    const settings = { ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, limit: 2 }] };
    const { queue } = await open(taskMemoryStore([
      task("source", { createWorktree: true }), task("plain", { createWorktree: false }), task("source2", { createWorktree: true }),
    ], settings));
    const automatic = await queue.put(context("auto"), { task: { ...putTask, dependsOn: ["plain", "source"] } });
    expect(automatic).toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(automatic).not.toHaveProperty("task.inheritWorktreeFrom", expect.any(String));
    expect(await queue.put(context("override"), { taskId: "q-1", task: { inheritWorktreeFrom: null } }))
      .toMatchObject({ ok: true, task: { createWorktree: true } });
    const multiple = await queue.put(context("multiple"), { task: { ...putTask, dependsOn: ["source", "source2"] } });
    expect(multiple).toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(multiple).not.toHaveProperty("task.inheritWorktreeFrom");
    const explicit = await queue.put(context("explicit"), { taskId: "q-2", task: { inheritWorktreeFrom: "source2", createWorktree: false } });
    expect(explicit).toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(explicit).not.toHaveProperty("task.inheritWorktreeFrom", expect.any(String));
    expect(await queue.put(context("bad"), { taskId: "q-2", task: { inheritWorktreeFrom: "plain" } }))
      .toEqual({ ok: false, error: "invalid_dependency" });
    expect(await queue.put(context("other"), { task: { ...putTask, cwd: projectB.path } })).toMatchObject({ task: { createWorktree: false } });
    expect(await queue.put(context("outside"), { task: { ...putTask, cwd: "/notes", createWorktree: true } }))
      .toEqual({ ok: false, error: "invalid_task" });
  });

  it("ワークツリーの既定を切り替え、個別指定と種別を優先して保存する", async () => {
    const store = taskMemoryStore([], { ...defaultTaskSettings(), defaultProjectLimit: 2,
      projectOverrides: [{ projectPath: projectB.path, limit: 1 }],
      kinds: defaultTaskKindSettings().map((entry) => entry.id === "fix" ? { ...entry, createWorktree: true } : entry),
    });
    const { queue } = await open(store);
    expect(await queue.setSettings(context("on"), { defaultWorktreeMode: "on" }))
      .toMatchObject({ ok: true, settings: { defaultWorktreeMode: "on" } });
    const inOtherProject = { ...putTask, cwd: projectB.path };
    expect(await queue.put(context("command", "command"), { task: inOtherProject }))
      .toMatchObject({ ok: true, task: { id: "q-1", createWorktree: true } });
    expect(await queue.put(context("kind-off"), { task: { ...putTask, kind: "investigate" } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(await queue.put(context("manual-on"), { task: { ...putTask, kind: "investigate", createWorktree: true } }))
      .toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(await queue.put(context("directory"), { task: { ...putTask, cwd: "/notes", kind: "fix" } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    const execution = { method: "api_single", provider: "openai", model: "gpt-6-luna", budgetCents: 50, permissionMode: "default" } as const;
    expect(await queue.put(context("api-single"), { task: { ...putTask, execution } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(await queue.put(context("api-single-explicit"), { task: { ...putTask, execution, createWorktree: true } }))
      .toEqual({ ok: false, error: "invalid_task" });

    expect(await queue.setSettings(context("off"), { defaultWorktreeMode: "off" }))
      .toMatchObject({ ok: true, settings: { defaultWorktreeMode: "off" } });
    expect(await queue.put(context("off-default"), { task: putTask }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(await queue.put(context("kind-on"), { task: { ...putTask, kind: "fix" } }))
      .toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(await queue.put(context("manual-off"), { task: { ...putTask, kind: "fix", createWorktree: false } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(await queue.put(context("edit"), { taskId: "q-1", task: { title: "変更" } }))
      .toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(await queue.put(context("move"), { taskId: "q-1", task: { cwd: projectA.path } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });

    expect(await queue.setSettings(context("auto"), { defaultWorktreeMode: "auto" }))
      .toMatchObject({ ok: true, settings: { defaultWorktreeMode: "auto" } });
    expect(await queue.put(context("auto-parallel"), { task: putTask }))
      .toMatchObject({ ok: true, task: { createWorktree: true } });
    expect(await queue.put(context("auto-serial"), { task: inOtherProject }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
    expect(store.settings.defaultWorktreeMode).toBe("auto");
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

  it("完了確認の既定はプロジェクトごとに保存し、種別・明示値・保存済みタスクを優先する", async () => {
    const settings = { ...defaultTaskSettings(), kinds: defaultTaskKindSettings().map((entry) =>
      entry.id === "fix" ? { ...entry, confirmation: "manager" as const } : entry) };
    const { queue, store } = await open(taskMemoryStore([], settings));
    expect(await queue.setSettings(context("missing-manager"), {
      projectConfirmation: { projectPath: projectA.path, confirmation: "manager" },
    })).toEqual({ ok: false, error: "manager_disabled" });
    expect(await queue.setSettings(context("set-a"), {
      projectConfirmation: { projectPath: projectA.path, confirmation: "self" },
    })).toMatchObject({ ok: true, settings: { supportsProjectConfirmation: true,
      projectOverrides: [{ projectPath: projectA.path, defaultConfirmation: "self" }] } });
    expect(await queue.put(context("automatic-kind"), { task: { ...putTask, kind: "feature" } }))
      .toMatchObject({ ok: true, task: { id: "q-1", confirmation: "self" } });
    expect(await queue.put(context("unavailable-kind"), { task: { ...putTask, kind: "fix" } }))
      .toMatchObject({ ok: true, task: { confirmation: "self" } });
    expect(await queue.put(context("explicit"), { task: { ...putTask, confirmation: "none" } }))
      .toMatchObject({ ok: true, task: { confirmation: "none" } });
    expect(await queue.put(context("other-project"), { task: { ...putTask, cwd: projectB.path } }))
      .toMatchObject({ ok: true, task: { confirmation: "none" } });
    await queue.setSettings(context("none"), { projectConfirmation: { projectPath: projectA.path, confirmation: "none" } });
    expect(await queue.put(context("kind"), { task: { ...putTask, kind: "cleanup" } }))
      .toMatchObject({ ok: true, task: { confirmation: "self" } });
    expect(await queue.put(context("edit"), { taskId: "q-1", task: { title: "変える" } }))
      .toMatchObject({ ok: true, task: { confirmation: "self" } });
    await queue.setSettings(context("reset"), { projectConfirmation: { projectPath: projectA.path, confirmation: null } });
    expect(store.settings.projectOverrides).toEqual([]);
  });

  it("旧クライアントの個別設定全置換と担当の無効化で完了確認の既定を失わない", async () => {
    const manager = { enabled: true, authority: "propose", whenUnavailable: "self" } as const;
    const { queue, store } = await open(taskMemoryStore([], { ...defaultTaskSettings(), manager }));
    await queue.setSettings(context("none-with-manager"), { projectConfirmation: { projectPath: projectA.path, confirmation: "none" } });
    expect(await queue.put(context("skips-manager"), { task: putTask })).toMatchObject({ task: { confirmation: "none" } });
    await queue.setSettings(context("manager"), { projectConfirmation: { projectPath: projectA.path, confirmation: "manager" } });
    expect(await queue.put(context("automatic"), { task: putTask })).toMatchObject({ task: { confirmation: "manager" } });
    await queue.setSettings(context("manager-off"), { manager: { ...manager, enabled: false } });
    expect(await queue.put(context("manager-unavailable"), { task: putTask })).toMatchObject({ task: { confirmation: "self" } });
    await queue.setSettings(context("old-client-omits-field"), { projectOverrides: [{ projectPath: projectA.path, limit: 3 }] });
    expect(store.settings.projectOverrides).toEqual([{ projectPath: projectA.path, limit: 3, defaultConfirmation: "manager" }]);
    await queue.setSettings(context("old-client-omits-row"), { projectOverrides: [] });
    expect(store.settings.projectOverrides).toEqual([{ projectPath: projectA.path, defaultConfirmation: "manager" }]);
    await queue.setSettings(context("manager-back"), { manager });
    expect(await queue.put(context("uses-saved"), { task: putTask })).toMatchObject({ task: { confirmation: "manager" } });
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
