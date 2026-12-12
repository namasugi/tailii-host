import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import { systemTaskClock, type TaskConversationPort } from "../src/tasks/driver.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import { DEFAULT_TASK_AUTO_MERGE, defaultTaskSettings, REVIEW_DEADLINE_MS } from "../src/tasks/types.js";
import { projectA, projectB, task, taskMemoryStore } from "./taskFixtures.js";

const now = 1_000_000;
const context = { origin: "app" as const, requestId: "req" };
const queues: TaskQueue[] = [];
const advance = (ms = 1) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers({ now }); });
afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    const done = queue.finishShutdown(20);
    await advance(20);
    await done;
  }
  vi.useRealTimers();
});

async function open(store = taskMemoryStore(), options: Partial<TaskQueueOptions> = {}) {
  const queue = await TaskQueue.open({
    store, clock: { ...systemTaskClock, now: () => Date.now() },
    resolveProject: async (cwd) => cwd === projectB.path ? projectB : projectA, ...options,
  });
  queues.push(queue);
  return queue;
}

function port(start: TaskConversationPort["start"] = async (entry, options) =>
  options.beginDelivery() ? { kind: "started", sessionName: entry.id } : { kind: "requeue" }): TaskConversationPort {
  return { start: vi.fn(start), stop: vi.fn(async () => true) };
}

describe("タスク管理の駆動", () => {
  it("Codex の準備は 60 秒でやり直さず、応答期限の後も作成結果不明のまま止める", async () => {
    const store = taskMemoryStore([task("slow-codex", { createWorktree: false,
      execution: { method: "codex", permissionMode: "default" } })]);
    const conversations = port(async (_entry, context) => {
      expect(await context.checkpoint({ phase: "starting", generation: 1, name: "waiting", sendId: "send",
        promptKind: "initial", requested: true })).toBe(true);
      await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { kind: "requeue" };
    });
    await open(store, { conversations });
    await advance(125_000);
    expect(store.tasks[0]).toMatchObject({ status: "starting", retryCount: 0 });
    await advance(420_000);
    expect(store.tasks[0]).toMatchObject({ status: "attention", attention: { code: "codex_start_uncertain" },
      retryCount: 0, launch: { requested: true } });
    expect(conversations.start).toHaveBeenCalledOnce();
  });

  it("工数が既定の Codex 検証を 10 分で止めず、24 時間の追加枠を過ぎたら止める", async () => {
    const target = task("source", { status: "attention", outcome: "success", attempt: 1, confirmation: "self",
      attention: { code: "manager_review", sinceMs: now }, verificationPresetId: "codex" });
    const execution = { method: "codex", permissionMode: "default" } as const;
    const store = taskMemoryStore([target], {
      ...defaultTaskSettings(), presets: [{ id: "codex", name: "検証", execution }],
    });
    const conversations = port();
    const queue = await open(store, { conversations });
    await advance(10);
    const verification = store.tasks.find((entry) => entry.reviewKind === "verifier")!;
    expect(verification).toMatchObject({ status: "running", execution: { method: "codex" } });
    expect(verification.execution.effort).toBeUndefined();
    await advance(REVIEW_DEADLINE_MS);
    queue.reconsider();
    await advance(10);
    expect(conversations.stop).not.toHaveBeenCalled();
    expect(store.tasks.find((entry) => entry.id === verification.id)?.status).toBe("running");
    const deadline = verification.startedAtMs! + REVIEW_DEADLINE_MS + 24 * 60 * 60_000;
    vi.setSystemTime(deadline);
    queue.reconsider();
    await advance(10);
    expect(conversations.stop).toHaveBeenCalledOnce();
    expect(store.tasks.find((entry) => entry.id === verification.id)?.status).toBe("cancelled");
  });

  it("自動取り込みは結果採取から取り込み完了まで起動枠を保つ", async () => {
    const first = task("first", { status: "running", attempt: 1, startedAtMs: now - 100,
      sessionName: "session", sessionId: "conversation", autoMerge: { ...DEFAULT_TASK_AUTO_MERGE, enabled: true } });
    const store = taskMemoryStore([first, task("waiting", { project: projectB, cwd: projectB.path })],
      { ...defaultTaskSettings(), globalLimit: 1 });
    let finishCapture!: () => void;
    let finishCheck!: () => void;
    let mergeActive = false;
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => {
      mergeActive = true;
      return undefined;
    });
    const conversations = port();
    const queue = await open(store, { conversations, deliverMerge, isMergeActive: () => mergeActive,
      readResult: async () => {
        await new Promise<void>((resolve) => { finishCapture = resolve; });
        return { replyPreview: "完了" };
      },
      readMerge: async (_task, automatic) => {
        if (automatic) await new Promise<void>((resolve) => { finishCheck = resolve; });
        return { merge: { target: "main", aheadCount: 1 } };
      },
    });
    const expectOccupied = async () => {
      expect(await queue.list(context, projectA.path)).toMatchObject({
        slots: { global: { used: 1 }, project: { used: 1 } },
      });
      expect(conversations.start).not.toHaveBeenCalled();
    };

    await advance(20);
    await expectOccupied();
    expect(await queue.applySessionEvent(first.id, 1, { type: "complete" })).toBe(true);
    await advance(20);
    expect(store.tasks[0]).toMatchObject({ status: "completed", resultCapturePending: true });
    await expectOccupied();
    finishCapture();
    await advance(20);
    expect(deliverMerge).not.toHaveBeenCalled();
    await expectOccupied();
    finishCheck();
    await advance(20);
    expect(deliverMerge).toHaveBeenCalledOnce();
    await expectOccupied();
    await queue.finishMerge("session", deliverMerge.mock.calls[0]![2], { target: "main", aheadCount: 0, state: "merged" });
    await advance(20);
    await expectOccupied();
    mergeActive = false;
    queue.reconsider();
    await advance(20);
    expect(conversations.start).toHaveBeenCalledOnce();
    expect(store.tasks[1]?.status).toBe("running");
  });

  it("同じ取り込み先の予約を待つタスクも起動枠を保ち、変更なしの判定で解放する", async () => {
    const autoMerge = { ...DEFAULT_TASK_AUTO_MERGE, enabled: true };
    const done = (id: string) => task(id, { status: "completed", endedAtMs: now, attempt: 1, autoMerge,
      sessionName: id, sessionId: `session-${id}` });
    const store = taskMemoryStore([done("first"), done("second"),
      task("waiting", { project: projectB, cwd: projectB.path })], { ...defaultTaskSettings(), globalLimit: 2 });
    let releaseFirst!: () => void;
    const conversations = port();
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async ({ id }) => {
      if (id === "second") return { error: "merge_nothing_to_do" };
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      return undefined;
    });
    const queue = await open(store, { conversations, deliverMerge, readMerge: async () => ({ merge: { target: "main", aheadCount: 1 } }) });
    await advance(20);
    expect(deliverMerge.mock.calls.map(([entry]) => entry.id)).toEqual(["first"]);
    expect(store.tasks[1]?.result?.merge).toBeUndefined();
    expect(await queue.list(context, projectA.path)).toMatchObject({
      slots: { global: { used: 2 }, project: { used: 2 } },
    });
    expect(conversations.start).not.toHaveBeenCalled();
    releaseFirst();
    await advance(20);
    expect(deliverMerge.mock.calls.map(([entry]) => entry.id)).toEqual(["first", "second"]);
    expect(store.tasks[1]?.result?.merge?.state).toBeUndefined();
    expect(conversations.start).toHaveBeenCalledOnce();
    expect(store.tasks[2]?.status).toBe("running");
  });

  it("取り込み前の確認で変更が無ければ起動枠を解放する", async () => {
    const done = task("done", { status: "completed", endedAtMs: now, attempt: 1, sessionName: "session",
      sessionId: "conversation", autoMerge: { ...DEFAULT_TASK_AUTO_MERGE, enabled: true } });
    const store = taskMemoryStore([done, task("waiting")], { ...defaultTaskSettings(), globalLimit: 1 });
    let finishCheck!: () => void;
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const conversations = port();
    const queue = await open(store, { conversations, deliverMerge, readMerge: async (_task, automatic) => {
      if (automatic) await new Promise<void>((resolve) => { finishCheck = resolve; });
      return { merge: { target: "main", aheadCount: 0 }, git: { uncommitted: 0, unmergedCommits: 0 } };
    } });
    await advance(20);
    expect(await queue.list(context, projectA.path)).toMatchObject({ slots: { global: { used: 1 }, project: { used: 1 } } });
    expect(conversations.start).not.toHaveBeenCalled();
    finishCheck();
    await advance(20);
    expect(deliverMerge).not.toHaveBeenCalled();
    expect(conversations.start).toHaveBeenCalledOnce();
    expect(store.tasks[1]?.status).toBe("running");
  });

  it("送信中の再起動では受領照合だけを先に進め、照合に失敗しても同じタグを解放しない", async () => {
    const first = task("first", { status: "starting", attempt: 1, exclusiveTag: "device", priority: "low",
      sessionName: "session", sessionId: "conversation", launch: { phase: "started", generation: 1,
        name: "session", sendId: "send", promptKind: "initial", inputAtMs: now - 1, turnAttempt: 1 } });
    const waiting = task("waiting", { project: projectB, cwd: projectB.path, priority: "highest", exclusiveTag: "device" });
    const store = taskMemoryStore([first, waiting], { ...defaultTaskSettings(), globalLimit: 1, retryLimit: 1 });
    let stillRunning = true;
    const lifecycle = new TaskLifecycle({ live: () => ({ running: true }), metadata: async () => undefined,
      probe: async () => ({ state: "busy", exists: true, recorded: true, replied: false }), record: () => {} });
    const start = vi.fn<TaskConversationPort["start"]>()
      .mockResolvedValueOnce({ kind: "failed", code: "engine_unavailable", disposition: "retryable" })
      .mockResolvedValueOnce({ kind: "failed", code: "engine_unavailable", disposition: "retryable" })
      .mockResolvedValue({ kind: "started" });
    try {
      const queue = await open(store, { recoverSession: (entry, signal) => lifecycle.restore(entry, signal),
        processingSessions: () => stillRunning ? [{ name: "session", cwd: projectA.path }] : [],
        conversations: { start, stop: async () => { stillRunning = false; return true; } } });
      await advance(20);
      expect(start.mock.calls.map(([entry]) => entry.id)).toEqual(["first"]);
      expect(store.tasks[0]).toMatchObject({ status: "deferred", reason: { code: "retry_wait" } });
      expect(await queue.list(context, projectB.path)).toMatchObject({ tasks: [{ id: "waiting", reason: { code: "execution_retry_wait" } }] });
      const retryAt = store.tasks[0]?.reason?.values?.["atMs"] as number;
      await advance(retryAt - Date.now() + 20);
      expect(start.mock.calls.map(([entry]) => entry.id)).toEqual(["first", "first"]);
      expect(store.tasks[0]).toMatchObject({ status: "attention", attention: { code: "delivery_uncertain" } });
      expect(await queue.list(context, projectB.path)).toMatchObject({ tasks: [{ id: "waiting", reason: { code: "exclusive_tag" } }] });
      expect(await queue.action(context, first.id, "cancel")).toMatchObject({ ok: true });
      await advance(20);
      expect(start.mock.calls.map(([entry]) => entry.id)).toEqual(["first", "first", "waiting"]);
    } finally { lifecycle.close(); }
  });

  it("受領を確定した時点で停止が始まっても実行中のタスクとタグを保存する", async () => {
    const launched = task("first", { exclusiveTag: "device", attempt: 1, pendingDeliveryRecovery: true,
      sessionName: "session", sessionId: "conversation", launch: { phase: "started", generation: 1,
        name: "session", sendId: "send", promptKind: "initial", inputAtMs: now - 1, turnAttempt: 1 } });
    const store = taskMemoryStore([launched, task("other", { exclusiveTag: "device" })]);
    const conversations = port(async (entry, options) => {
      expect(await options.checkpoint({ ...entry.launch!, phase: "sent", turnAttempt: entry.attempt })).toBe(true);
      await new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { kind: "started" };
    });
    const queue = await open(store, { conversations });
    await advance(20);
    expect(store.tasks[0]).toMatchObject({ status: "starting", launch: { phase: "sent", turnAttempt: 2 } });
    queue.beginShutdown();
    await queue.finishShutdown(20);
    expect(store.tasks[0]).toMatchObject({ status: "running", exclusiveTag: "device", pendingDeliveryRecovery: undefined });
    expect(store.tasks[1]?.status).toBe("queued");
  });

  it.each([
    ["bad_effort", "permanent", 1],
    ["effort_needs_model", "permanent", 1],
    ["model_list_unavailable", "retryable", 0],
    ["model_list_unavailable", "retryable", 1],
  ] as const)("復旧した Codex 配送が %s (%s) で拒否されたら再試行の上限 %s に従いタグを解放する", async (code, disposition, retryLimit) => {
    const restored = task("first", { exclusiveTag: "device", attempt: 1, pendingDeliveryRecovery: true,
      execution: { method: "codex", permissionMode: "default", effort: "persistent" },
      sessionName: "session", sessionId: "conversation", launch: { phase: "started", generation: 1,
        name: "session", sendId: "send", promptKind: "initial", inputAtMs: now - 1, turnAttempt: 1 } });
    const store = taskMemoryStore([restored, task("next", { exclusiveTag: "device" })], { ...defaultTaskSettings(), retryLimit });
    const conversations = port(async (entry, options) => {
      expect(options.beginDelivery()).toBe(true);
      return entry.id === restored.id ? { kind: "failed", code, disposition, deliveryRejected: true }
        : { kind: "started" };
    });
    await open(store, { conversations });
    await advance(20);
    if (disposition === "retryable" && retryLimit > 0) {
      expect(store.tasks[0]).toMatchObject({ status: "deferred", reason: { code: "retry_wait" }, lastFailure: { code } });
      expect(store.tasks[1]?.status).toBe("queued");
      const retryAtMs = store.tasks[0]?.reason?.values?.["atMs"] as number;
      await advance(retryAtMs - Date.now() + 20);
    }
    expect(store.tasks[0]).toMatchObject({ status: "failed", lastFailure: { code }, pendingDeliveryRecovery: undefined });
    expect(store.tasks[1]?.status).toBe("running");
    expect(conversations.stop).not.toHaveBeenCalled();
  });

  it("起動を台帳に保存してから 1 件ずつ渡し、起動中は他案件を渡さない", async () => {
    const store = taskMemoryStore([task("first"), task("second", { project: projectB })]);
    let finish!: () => void;
    const seen: string[] = [];
    const conversations = port(async (entry, options) => {
      expect(store.tasks.find(({ id }) => id === entry.id)?.status).toBe("starting");
      expect(options.beginDelivery()).toBe(true);
      seen.push(entry.id);
      if (entry.id === "first") await new Promise<void>((resolve) => { finish = resolve; });
      return { kind: "started", sessionName: entry.id };
    });
    const queue = await open(store, { conversations });
    await advance();
    queue.reconsider();
    await advance(25);
    expect(seen).toEqual(["first"]);
    finish();
    await advance(10);
    expect(seen).toEqual(["first", "second"]);
    expect(store.tasks.map(({ status }) => status)).toEqual(["running", "running"]);
  });

  it("開始時刻と再試行時刻を 1 本のタイマーで順に見直す", async () => {
    const store = taskMemoryStore([
      task("scheduled", { notBeforeMs: now + 500, project: projectB }),
      task("retry", { status: "deferred", attempt: 1, retryCount: 1, reason: { code: "retry_wait", values: { atMs: now + 300 } } }),
    ]);
    const conversations = port();
    await open(store, { conversations });
    await advance(299);
    expect(conversations.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await advance(2);
    expect(conversations.start).toHaveBeenCalledTimes(1);
    expect(store.tasks[1]).toMatchObject({ status: "running", attempt: 2 });
    await advance(200);
    expect(conversations.start).toHaveBeenCalledTimes(2);
    expect(store.tasks[0]?.status).toBe("running");
  });

  it("Codex の制限明けはキュー停止を守り、続行の受領前の起動を保存してから同じ会話に渡す", async () => {
    const waiting = task("quota", { status: "deferred", execution: { method: "codex", permissionMode: "default" },
      attempt: 1, userTurnAttempt: 1, sessionName: "session", sessionId: "thread", exclusiveTag: "device",
      reason: { code: "usage_limit", values: { atMs: now + 200, failedAtMs: now - 1 } },
      launch: { phase: "sent", generation: 1, name: "session", sendId: "initial", promptKind: "initial", turnAttempt: 1 },
    });
    const store = taskMemoryStore([waiting], { ...defaultTaskSettings(), paused: true });
    const ready = Promise.withResolvers<void>();
    const conversations = port(async (entry, options) => {
      expect(store.tasks[0]?.launch?.sendId).toBe(entry.launch?.sendId);
      expect(options.beginDelivery()).toBe(true);
      await ready.promise;
      await options.checkpoint({ ...entry.launch!, phase: "sent", turnAttempt: entry.attempt });
      return { kind: "started" };
    });
    const queue = await open(store, { conversations });
    await advance(220);
    expect(conversations.start).not.toHaveBeenCalled();
    await queue.setSettings(context, { paused: false });
    await advance(10);
    expect(conversations.start).toHaveBeenCalledOnce();
    expect(store.tasks[0]).toMatchObject({
      status: "starting", sessionName: waiting.sessionName, sessionId: waiting.sessionId, attempt: 2, retryCount: 0,
      // 利用者の発言から始まった試行の続きなので、結果を利用者が確認する印も新しい試行へ引き継ぐ。
      userTurnAttempt: 2,
      launch: { phase: "started", promptKind: "continue", codexUsageFailedAtMs: now - 1 },
    });
    expect(store.tasks[0]?.launch?.sendId).not.toBe("initial");
    ready.resolve();
    await advance(10);
    expect(store.tasks[0]).toMatchObject({ status: "running", launch: { phase: "sent", turnAttempt: 2 } });
    const firstResume = store.tasks[0]?.launch?.sendId;
    await queue.applySessionEvent("quota", 2, { type: "defer", reason: {
      code: "usage_limit", values: { atMs: Date.now() + 500, failedAtMs: Date.now() },
    } });
    await advance(550);
    expect(conversations.start).toHaveBeenCalledTimes(2);
    expect(store.tasks[0]).toMatchObject({ status: "running", attempt: 3, retryCount: 0,
      sessionId: waiting.sessionId, launch: { phase: "sent", turnAttempt: 3 } });
    expect(store.tasks[0]?.launch?.sendId).not.toBe(firstResume);
  });

  it("10 分応答が無いときに枠を譲り、自己確認が始まった行は直ちに枠から外す", async () => {
    const store = taskMemoryStore([
      task("question", { status: "attention", attention: { code: "question", sinceMs: now }, attempt: 1 }),
      task("self", { status: "attention", attention: { code: "self_review", sinceMs: now }, project: projectB }),
      task("next"), task("in-b", { project: projectB }),
    ]);
    const conversations = port();
    const queue = await open(store, { conversations });
    await advance(2);
    expect(store.tasks[3]?.status).toBe("running");
    expect(store.tasks[2]?.status).toBe("queued");
    await advance(599_999);
    expect(store.tasks[2]?.status).toBe("running");
    expect(await queue.applySessionEvent("question", 0, { type: "attention_cleared", to: "running" })).toBe(false);
    expect(await queue.applySessionEvent("question", 1, { type: "attention_cleared", to: "running" })).toBe(true);
    expect(await queue.list(context)).toMatchObject({ slots: { global: { used: 3, limit: 2 } } });
  });

  it("設定と停止ファイルを併用し、変更があるたびに見直す", async () => {
    const store = taskMemoryStore([task("next")], { ...defaultTaskSettings(), paused: true });
    store.paused = true;
    const conversations = port();
    const queue = await open(store, { conversations });
    await advance();
    await queue.setSettings(context, { paused: false });
    await advance(2);
    expect(conversations.start).not.toHaveBeenCalled();
    expect(await queue.list(context)).toMatchObject({ pauseReason: { code: "paused" }, settings: { paused: false } });
    store.setPaused(false);
    await advance(2);
    expect(conversations.start).toHaveBeenCalledTimes(1);
  });

  it("入れ替え中は起動せず、入力前に入れ替えが来た起動は待機に戻す", async () => {
    let replacing = true;
    let signal: AbortSignal | undefined;
    let beginDelivery: (() => boolean) | undefined;
    const store = taskMemoryStore([task("next", { startNow: true })]);
    const conversations = port(async (_, options) => {
      signal = options.signal;
      beginDelivery = options.beginDelivery;
      return new Promise(() => {});
    });
    const queue = await open(store, { conversations, isHostReplacing: () => replacing });
    await advance();
    expect(conversations.start).not.toHaveBeenCalled();
    expect(await queue.list(context)).toMatchObject({ pauseReason: { code: "host_replacing" } });
    replacing = false;
    queue.reconsider();
    await advance();
    expect(store.tasks[0]?.status).toBe("starting");
    replacing = true;
    expect(beginDelivery?.()).toBe(false);
    queue.reconsider();
    await advance(2);
    expect(signal?.aborted).toBe(true);
    expect(store.tasks[0]).toMatchObject({ status: "queued", startNow: true });
  });

  it("入力が始まっていた起動の結果を、終了手順中でも保存する", async () => {
    let finish!: () => void;
    const conversations = port(async (_, options) => {
      expect(options.beginDelivery()).toBe(true);
      await new Promise<void>((resolve) => { finish = resolve; });
      return { kind: "started", sessionId: "session-id" };
    });
    const store = taskMemoryStore([task("next")]);
    const queue = await open(store, { conversations });
    await advance();
    queue.beginShutdown();
    const drained = queue.finishShutdown(20);
    finish();
    await drained;
    expect(store.tasks[0]).toMatchObject({ status: "running", sessionId: "session-id" });
    expect(await queue.put(context, { task: { cwd: projectA.path, prompt: "追加" } })).toEqual({ ok: false, error: "unavailable" });
  });

  it("起動予約の保存中に終了へ入ったら、窓口へ渡す前に待機に戻す", async () => {
    const store = taskMemoryStore([task("next", { startNow: true })]);
    const original = store.writeTasks;
    let finishSave!: () => void;
    store.writeTasks = async (tasks) => {
      if (tasks[0]?.status === "starting") await new Promise<void>((resolve) => { finishSave = resolve; });
      await original(tasks);
    };
    const conversations = port();
    const queue = await open(store, { conversations });
    await advance();
    queue.beginShutdown();
    const finished = queue.finishShutdown(20);
    finishSave();
    await finished;
    expect(conversations.start).not.toHaveBeenCalled();
    expect(store.tasks[0]).toMatchObject({ status: "queued", startNow: true });
  });

  it("失敗した起動結果を保存し直しても、同じ会話を 2 回始めない", async () => {
    const store = taskMemoryStore([task("next")]);
    const conversations = port(async (_, options) => {
      expect(options.beginDelivery()).toBe(true);
      store.failTasks = true;
      return { kind: "started", sessionName: "started" };
    });
    const queue = await open(store, { conversations });
    await advance(10);
    expect(store.tasks[0]?.status).toBe("starting");
    store.failTasks = false;
    queue.reconsider();
    await advance(5);
    expect(store.tasks[0]).toMatchObject({ status: "running", sessionName: "started" });
    expect(conversations.start).toHaveBeenCalledTimes(1);
  });

  it("起動が入力前に時間切れなら再試行を予約し、入力後なら配送不明にする", async () => {
    const start = port(async (entry, options) => {
      if (entry.id === "after") expect(options.beginDelivery()).toBe(true);
      return new Promise(() => {});
    });
    const store = taskMemoryStore([
      task("before", { createWorktree: false }),
      task("after", { project: projectB, createWorktree: false, execution: { method: "codex", permissionMode: "default" } }),
    ]);
    await open(store, { conversations: start, random: () => 0.5 });
    await advance(60_002);
    expect(store.tasks[0]).toMatchObject({ status: "deferred", reason: { code: "retry_wait" } });
    expect(store.tasks[1]?.status).toBe("starting");
    await advance(120_000);
    expect(store.tasks[1]).toMatchObject({ status: "attention", attention: { code: "delivery_uncertain" } });
  });

  it("窓口なしでも時刻の遷移を保存し、待機のまま仕事として数える", async () => {
    const store = taskMemoryStore([task("future", { status: "deferred", reason: { code: "retry_wait", values: { atMs: now + 10 } } })]);
    const queue = await open(store);
    expect(queue.hasWork).toBe(true);
    await advance(12);
    expect(store.tasks[0]?.status).toBe("queued");
    expect(queue.hasWork).toBe(true);
    expect(store.writes).toBe(1);
  });

  it("処理中の手動会話のプロジェクトを覚え、タスク自身の会話と重複して数えない", async () => {
    const resolveProject = vi.fn(async () => projectA);
    const store = taskMemoryStore([
      task("already", { status: "running", sessionName: "task-session" }),
      task("manual-blocked", { project: projectB }),
    ]);
    const sessions = [{ name: "task-session", cwd: "/not-looked-up" }, { name: "manual", cwd: "/linked-worktree" }];
    const conversations = port();
    const queue = await open(store, { processingSessions: () => sessions, conversations, resolveProject });
    await advance(3);
    expect(await queue.list(context)).toMatchObject({ slots: { global: { used: 2, limit: 2 } } });
    queue.reconsider();
    await advance(2);
    expect(resolveProject.mock.calls).toEqual([["/linked-worktree"]]);
    await queue.setSettings(context, { countManualSessions: false });
    await advance(2);
    expect(conversations.start).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("完了タスクの取り込みターンは 1 枠だけ使う（手動会話の集計=%s）", async (countManualSessions) => {
    const done = task("done", { status: "completed", endedAtMs: now, sessionName: "merge-session", sessionId: "merge-id" });
    const store = taskMemoryStore([done], { ...defaultTaskSettings(), globalLimit: 1, countManualSessions });
    const queue = await open(store, { deliverMerge: async () => undefined,
      processingSessions: () => [{ name: "merge-session", cwd: projectA.path }] });
    await advance(5);
    expect(await queue.list(context)).toMatchObject({ slots: { global: { used: countManualSessions ? 1 : 0, limit: 1 } } });
    expect(await queue.merge({ type: "task_merge_request", v: 1, id: "merge", requestId: "merge",
      taskId: done.id, attempt: 0, target: "main", method: "merge", onConflict: "stop", endAfter: false }))
      .toMatchObject({ ok: true });
    const expected = { slots: { global: { used: 1, limit: 1 }, project: { used: 1 } } };
    expect(await queue.list(context, projectA.path)).toMatchObject(expected);
    await advance(5);
    expect(await queue.list(context, projectA.path)).toMatchObject(expected);
  });

  it("動いている会話の中止は窓口で確定してから 1 回だけ保存する", async () => {
    let stop!: (value: boolean) => void;
    const conversations = port();
    conversations.stop = vi.fn(() => new Promise((resolve) => { stop = resolve; }));
    const store = taskMemoryStore([task("running", { status: "running", attempt: 1 })]);
    const queue = await open(store, { conversations });
    const first = queue.action(context, "running", "cancel");
    const second = queue.action({ ...context, requestId: "2" }, "running", "cancel");
    await advance();
    expect(store.tasks[0]?.status).toBe("running");
    expect(conversations.stop).toHaveBeenCalledTimes(1);
    stop(true);
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(store.tasks[0]?.status).toBe("cancelled");
  });
});
