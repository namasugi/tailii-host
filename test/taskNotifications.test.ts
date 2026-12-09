import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushEventInput } from "../src/push/pushDispatcher.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import { allowsConversationPush, nextDailySummary, taskTransitionNotice, type TaskNoticeState } from "../src/tasks/notifications.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { transitionTask } from "../src/tasks/state.js";
import { defaultTaskSettings, type Task, type TaskSettings } from "../src/tasks/types.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const now = 1_795_230_000_000;
const context = { origin: "app", requestId: "test" } as const;
const active = (id: string) => task(id, { status: "running", sessionName: `s-${id}`, sessionId: id, attempt: 1, startedAtMs: now });
const success = { status: "completed", endedAtMs: now, outcome: "success" } as const;
const failure = { status: "failed", endedAtMs: now, outcome: "error" } as const;
const cancelled = { status: "cancelled", endedAtMs: now, outcome: "interrupted" } as const;
const usage = { status: "deferred", reason: { code: "usage_limit" } } as const;
const attention = (code: string): Partial<Task> => ({ status: "attention", attention: { code, sinceMs: now } });
const queued: TaskQueue[] = [];

beforeEach(() => { vi.useFakeTimers({ now }); });
afterEach(async () => {
  for (const queue of queued.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(0);
  }
  vi.useRealTimers();
});

describe.each(["all", "attention_only"] as const)("タスクの通知設定 %s", (notificationMode) => {
  const settings = { ...defaultTaskSettings(), notificationMode };
  const before = active("job");

  it.each(["approval", "question"] as const)("%s は現在の会話の経路で知らせる", (kind) => {
    expect(allowsConversationPush({ kind, session: before.sessionName! }, before)).toBe(true);
    expect(taskTransitionNotice(before, { ...before, ...attention(kind) }, settings)).toBeUndefined();
  });

  it("Codex の使用量上限は会話の通知と重ねず、タスク単体通知には既知の回復時刻を載せる", () => {
    const event = { kind: "usage_limit", session: before.sessionName! } as const;
    expect(allowsConversationPush(event, before)).toBe(false);
    expect(allowsConversationPush(event, undefined)).toBe(true);
    const codex = { ...before, execution: { method: "codex", permissionMode: "default" } } as const;
    const waiting = { ...codex, ...usage, reason: { ...usage.reason, values: { atMs: new Date(2026, 10, 26, 15, 30).getTime() } } };
    const notice = taskTransitionNotice(codex, waiting, settings);
    if (notificationMode === "all") expect(notice).toMatchObject({ ...event, fromTask: true, body: expect.stringContaining("15時30分") });
    else expect(notice).toBeUndefined();
    expect(taskTransitionNotice(codex, { ...codex, ...failure,
      lastFailure: { code: "codex_spend_limit", attempt: 1, atMs: now } }, settings)?.body).toBe("Codex の支出上限に達しました。");
  });

  it("安全確認できなかった操作は担当に委任していてもタスクの通知に理由を載せる", () => {
    const failed = { ...before, ...failure, confirmation: "manager" as const,
      lastFailure: { code: "auto_mode_unchecked", attempt: 1, atMs: now } };
    expect(taskTransitionNotice(before, failed, {
      ...settings, manager: { enabled: true, authority: "delegate", whenUnavailable: "pass" },
    })).toMatchObject({ kind: "task_attention", taskReason: "failed",
      body: "自動モードの安全確認ができなかったため、一部の操作を実行できませんでした。" });
  });

  it.each([
    [attention("self_review"), "self_review"],
    [failure, "failed"],
    [{ status: "deferred", reason: { code: "budget_reached" } }, "budget_reached", "上限額に届いて止まりました。"],
    [attention("delivery_uncertain"), "delivery_uncertain"],
    [attention("held_externally"), "held_externally", "同じ会話がほかの場所で動いています。"],
    [attention("result_uncertain"), "result_uncertain"],
    [attention("auto_mode_mcp_blocked"), "auto_mode_mcp_blocked",
      "Claude Code のオートモードの安全確認が MCP 操作を止めました。会話で操作を確認してください。"],
  ] satisfies [Partial<Task>, string, string?][])("判断が要る状態 %j を知らせる", (patch, reason, body) => {
    expect(taskTransitionNotice(before, { ...before, ...patch }, settings)).toMatchObject({
      kind: "task_attention", taskReason: reason, ...(body === undefined ? {} : { body }),
    });
  });

  it.each([undefined, true, false])("完了はタスクごとの設定 %s で既定を上書きする", (notifyOnCompletion) => {
    const notice = taskTransitionNotice(before, { ...before, ...success, notifyOnCompletion }, settings);
    expect(notice?.kind).toBe((notifyOnCompletion ?? notificationMode === "all") ? "turn_done" : undefined);
  });

  it("自動取り込みで失敗と競合の解決だけを知らせる", () => {
    const source: Task = { ...before, ...success, result: {
      merge: { state: "running", auto: true, target: "main", aheadCount: 1 },
    } };
    expect(allowsConversationPush({ kind: "turn_done", session: before.sessionName! }, source)).toBe(false);
    const merged: Task = { ...source, result: { merge: { state: "merged", auto: true, target: "main", aheadCount: 0 } } };
    expect(taskTransitionNotice(source, merged, settings)).toBeUndefined();
    for (const auto of [true, false]) {
      expect(taskTransitionNotice(source, { ...merged, result: {
        merge: { ...merged.result!.merge!, auto, resolvedCount: 1, resolvedPaths: ["file"] },
      } }, settings)).toMatchObject({
        kind: "task_attention", taskReason: "merge_resolved", id: source.id, session: "",
        body: "1 ファイルの競合を解決して main へ取り込みました。",
      });
    }
    const stopped: Task = { ...source, result: { merge: {
      ...source.result!.merge!, state: "failed", error: "merge_conflict", pathCount: 1, paths: ["file"],
    } } };
    expect(taskTransitionNotice(source, stopped, settings)).toMatchObject({
      kind: "task_attention", taskReason: "merge_failed", id: source.id, session: "", body: expect.stringContaining("1 ファイル"),
    });
    expect(taskTransitionNotice(stopped, stopped, settings)).toBeUndefined();
    // 取り込み失敗を利用者が手動で完了にしても、完了や取り込みの知らせを重ねない。
    const completedManually = transitionTask(stopped, { type: "complete_manually" }, now)!;
    expect(completedManually.mergeFailureCompletedAtMs).toBe(now);
    expect(taskTransitionNotice(stopped, completedManually, settings)).toBeUndefined();
  });

  it("自己確認に承認したときは完了通知を重ねない", () => {
    expect(taskTransitionNotice({ ...before, ...success, ...attention("self_review") }, { ...before, ...success }, settings)).toBeUndefined();
  });

  it("個別の利用枠通知は全件モードだけに出す", () => {
    expect(taskTransitionNotice(before, { ...before, ...usage }, settings)?.kind).toBe(notificationMode === "all" ? "usage_limit" : undefined);
  });

  it.each([
    { status: "starting" }, { status: "running" }, cancelled,
    { status: "deferred", reason: { code: "retry_wait", values: { atMs: now + 30_000 } } },
  ] satisfies Partial<Task>[])("開始・再試行・中止 %j には個別通知を出さない", (patch) => {
    expect(taskTransitionNotice({ ...before, status: "queued" }, { ...before, ...patch }, settings)).toBeUndefined();
  });
});

function harness(initial: Task[], patch: Partial<TaskSettings> = {}) {
  const taskStore = taskMemoryStore(initial, { ...defaultTaskSettings(), ...patch });
  const notices: PushEventInput[] = [];
  let state: TaskNoticeState | null = null;
  const noticeStore = {
    readNoticeState: async () => structuredClone(state),
    writeNoticeState: async (next: TaskNoticeState) => { state = structuredClone(next); },
  };
  async function open() {
    const queue = await TaskQueue.open({ store: taskStore, resolveProject: async () => projectA,
      notifications: { store: noticeStore, send: (event) => { notices.push(event); } },
      clock: { ...systemTaskClock, now: () => Date.now() },
    });
    queued.push(queue);
    return queue;
  }
  return { open, notices, taskStore, noticeStore };
}

async function change(queue: TaskQueue, id: string, patch: Partial<Task>, attempt = 1) {
  expect(await queue.updateSessionTask(id, attempt, (task) => ({ ...task, ...patch }))).toBe(true);
}

describe("タスクの通知の集計", () => {
  it("MCP 操作の拒否で要対応になっても、完了通知や完了件数は増えない", async () => {
    const h = harness([active("blocked")]);
    const queue = await h.open();
    const blocked = { ...attention("auto_mode_mcp_blocked"), endedAtMs: now };
    await change(queue, "blocked", blocked);
    await change(queue, "blocked", blocked);
    expect(h.notices).toMatchObject([{ kind: "task_attention", taskReason: "auto_mode_mcp_blocked", id: "blocked", fromTask: true }]);
    expect(queue.allowsPush({ kind: "turn_done", session: "s-blocked" })).toBe(false);
    expect(await queue.list(context)).toMatchObject({ lastSummary: undefined });
  });

  it("毎日のまとめはホスト再起動とタスク整理をまたぎ、変更した時刻に一度だけ届く", async () => {
    const minute = 7 * 60;
    const h = harness([active("done"), active("error")], { notifyWhenQueueEnds: false, dailySummaryMinute: minute });
    const first = await h.open();
    await change(first, "done", success);
    await change(first, "error", failure);
    expect((await first.action(context, "error", "archive")).ok).toBe(true);
    await first.setSettings(context, { dailySummaryMinute: minute + 30 });
    const at = nextDailySummary(now, minute + 30);
    expect(await h.noticeStore.readNoticeState()).toMatchObject({ dailyAtMs: at, dailyPending: [["done", "completed"], ["error", "failed"]] });
    first.beginShutdown();
    await first.finishShutdown(0);
    const second = await h.open();
    await vi.advanceTimersByTimeAsync(at - now - 1);
    expect(h.notices.filter((event) => event.kind === "task_summary")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.notices.filter((event) => event.kind === "task_summary")).toMatchObject([
      { title: "毎日のタスクまとめ", body: "1 件完了・1 件失敗" },
    ]);
    second.beginShutdown();
    await second.finishShutdown(0);
    await h.open();
    expect(h.notices.filter((event) => event.kind === "task_summary")).toHaveLength(1);
  });

  it("件数が 0 なら送らず、時刻指定の待機がなくなった時だけ前回以降の件数を 1 通にする", async () => {
    const h = harness([
      active("done"), active("error"),
      task("future", { notBeforeMs: now + 600_000 }),
      task("draft", { status: "draft" }),
      task("held", { status: "deferred", reason: { code: "held" } }),
    ]);
    const queue = await h.open();
    expect(h.notices).toEqual([]);
    await change(queue, "done", { ...success, ...attention("self_review") });
    await change(queue, "error", failure);
    expect(h.notices.filter((event) => event.kind === "task_summary")).toHaveLength(0);
    expect((await queue.action(context, "future", "cancel")).ok).toBe(true);
    const summaries = () => h.notices.filter((event) => event.kind === "task_summary");
    expect(summaries()).toMatchObject([{ taskReason: "queue_ended", body: "1 件完了・1 件失敗・1 件中止" }]);
    const lastSummary = { id: summaries()[0]!.id, atMs: now, completed: 1, failed: 1, cancelled: 1 };
    expect(await queue.list(context)).toMatchObject({ lastSummary });
    expect(await queue.list(context, projectA.path)).toMatchObject({ lastSummary });
    expect((await queue.action(context, "done", "approve")).ok).toBe(true);
    expect((await queue.action(context, "error", "archive")).ok).toBe(true);
    expect(summaries()).toHaveLength(1);
    queue.beginShutdown();
    await queue.finishShutdown(0);
    const reopened = await h.open();
    expect(summaries()).toHaveLength(1);
    expect(await reopened.list(context)).toMatchObject({ lastSummary });
  });

  it("まとめを切った期間に終わったタスクを、設定を戻した後のまとめに含めない", async () => {
    const h = harness([active("old")], { notifyWhenQueueEnds: false });
    const queue = await h.open();
    await change(queue, "old", success);
    await queue.setSettings(context, { notifyWhenQueueEnds: true });
    expect(h.notices).toEqual([]);
    expect(await queue.list(context)).toMatchObject({ lastSummary: undefined });
  });

  it("結果不明でも終了時刻が確定したターンは、ほかの完了のまとめを止めない", async () => {
    const h = harness([active("done"), active("unknown")]);
    const queue = await h.open();
    await change(queue, "done", success);
    expect(h.notices).toEqual([]);
    await change(queue, "unknown", { ...attention("result_uncertain"), endedAtMs: now });
    expect(h.notices).toMatchObject([
      { kind: "task_attention", taskReason: "result_uncertain" },
      { kind: "task_summary", body: "1 件完了" },
    ]);
    expect(queue.allowsPush({ kind: "turn_done", session: "s-unknown" })).toBe(true);
  });

  it("タスクを保存した直後の入れ替えでも結果を集計し、次のバッチとは混ぜない", async () => {
    const h = harness([active("first"), task("next", { status: "draft" })]);
    const firstHub = await h.open();
    firstHub.beginShutdown();
    await firstHub.finishShutdown(0);
    await h.taskStore.writeTasks([{ ...h.taskStore.tasks[0]!, ...success }, h.taskStore.tasks[1]!]);
    const secondHub = await h.open();
    const summaries = () => h.notices.filter((event) => event.kind === "task_summary");
    expect(summaries()).toMatchObject([{ body: "1 件完了" }]);
    await change(secondHub, "next", { ...failure, attempt: 1 }, 0);
    expect(summaries()).toMatchObject([{ body: "1 件完了" }, { body: "1 件失敗" }]);
    expect(summaries()[0]?.id).not.toBe(summaries()[1]?.id);
  });

  it("利用枠は待機に入った件数をまとめ、同じ待ちが続く間と再起動で重ねない", async () => {
    const h = harness([active("a"), active("b")]);
    const queue = await h.open();
    await change(queue, "a", usage);
    await change(queue, "b", usage);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.notices).toMatchObject([{ kind: "task_summary", taskReason: "usage_limit", title: "利用枠待ち", body: "2 件のタスクは利用枠が戻るのを待っています。" }]);
    queue.beginShutdown();
    await queue.finishShutdown(0);
    const reopened = await h.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.notices).toHaveLength(1);
    await change(reopened, "a", { status: "running", reason: undefined });
    await change(reopened, "b", { status: "running", reason: undefined });
    await change(reopened, "b", usage);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.notices).toHaveLength(2);
  });

  it("再試行中の生の turn_error を見送り、上限に届いたとき 1 回だけ知らせる", async () => {
    const h = harness([active("job")], { retryLimit: 1, notifyWhenQueueEnds: false });
    const queue = await h.open();
    const lifecycle = new TaskLifecycle({
      live: () => ({ running: false }), metadata: async () => undefined,
      probe: async () => ({ state: "idle", exists: true, recorded: true, replied: true }),
      clock: { ...systemTaskClock, now: () => Date.now() },
    });
    lifecycle.attach(queue);
    const raw = { kind: "turn_error", session: "s-job" } as const;
    function fail() {
      expect(queue.allowsPush(raw)).toBe(false);
      lifecycle.receive({ session: raw.session, conversationId: "job", atMs: Date.now(),
        event: { type: "turn_ended", outcome: "failed", error: "server_error" } });
    }
    try {
      fail();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.taskStore.tasks[0]?.reason?.code).toBe("retry_wait");
      expect(queue.allowsPush(raw)).toBe(false);
      expect(h.notices).toEqual([]);
      await change(queue, "job", { status: "running", attempt: 2, reason: undefined });
      fail();
      fail();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.taskStore.tasks[0]?.status).toBe("failed");
      expect(h.notices).toMatchObject([{ kind: "task_attention", taskReason: "failed" }]);
      expect(queue.allowsPush(raw)).toBe(true);
      expect(queue.allowsPush({ kind: "turn_done", session: "other" })).toBe(true);
    } finally { lifecycle.close(); }
  });

  it("Claude の登録簿が busy の間は完了もまとめも出さない", async () => {
    const h = harness([active("job")], { notificationMode: "all" });
    const queue = await h.open();
    let busy = true;
    const lifecycle = new TaskLifecycle({
      live: () => ({ running: false }), metadata: async () => undefined,
      probe: async () => ({ state: busy ? "busy" : "idle", exists: true, recorded: true, replied: true }),
      clock: { ...systemTaskClock, now: () => Date.now() },
    });
    lifecycle.attach(queue);
    try {
      expect(queue.allowsPush({ kind: "turn_done", session: "s-job" })).toBe(false);
      lifecycle.receive({ session: "s-job", conversationId: "job", atMs: Date.now(),
        event: { type: "turn_ended", outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.notices).toEqual([]);
      busy = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.notices.map((event) => event.kind)).toEqual(["turn_done", "task_summary"]);
      expect(queue.allowsPush({ kind: "turn_done", session: "s-job" })).toBe(true);
    } finally { lifecycle.close(); }
  });
});
