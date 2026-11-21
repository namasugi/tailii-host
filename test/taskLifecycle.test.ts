import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEventInput, ChatSessionObservation } from "../src/hub/chatEventLog.js";
import type { TaskLiveSession } from "../src/tasks/conversation.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import { TaskQueue } from "../src/tasks/queue.js";
import type { TaskFileState } from "../src/tasks/sessionProbe.js";
import { task, taskMemoryStore } from "./taskFixtures.js";

const now = 1_795_230_000_000;
const name = "s-tsk1234567890123456";
const conversationId = "conversation";
const sent = {
  phase: "sent", generation: 1, name, sendId: "send-2", promptKind: "initial", inputAtMs: now - 1, turnAttempt: 2, text: "調べてください",
} as const;
const idle: TaskFileState = { state: "idle", exists: true, recorded: true, replied: false };
const missing: TaskFileState = { state: "not_running", exists: false, recorded: false, replied: false };
const codex = { method: "codex", permissionMode: "default" } as const;
const api = { method: "claude_api", model: "claude-sonnet", permissionMode: "default", budget: {
  turnUsd: 1, conversationUsd: 10, maxTurns: 30,
} } as const;
const active = (fields: Parameters<typeof task>[1] = {}) => task("work", {
  status: "running", sessionName: name, sessionId: conversationId, launch: sent, attempt: 2, execution: codex, ...fields,
});
const resources: { lifecycle: TaskLifecycle; queue?: TaskQueue }[] = [];

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(async () => {
  for (const { lifecycle, queue } of resources.splice(0)) {
    lifecycle.close();
    queue?.beginShutdown();
    await queue?.finishShutdown(0);
  }
  vi.useRealTimers();
});

function harness() {
  const records: ChatEventInput[] = [];
  const probe = vi.fn<(_task: unknown, _signal: AbortSignal, _busyOnly?: boolean) => Promise<TaskFileState>>(async () => idle);
  const metadata = vi.fn<(_name: string) => Promise<{ name: string; id: string; cwd: string } | undefined>>(async () => undefined);
  const live = vi.fn<(_name: string) => TaskLiveSession>(() => ({ running: false }));
  const lifecycle = new TaskLifecycle({ probe, metadata, live, record: (event) => records.push(event), clock: systemTaskClock });
  const resource: (typeof resources)[number] = { lifecycle };
  resources.push(resource);
  async function open(current: ReturnType<typeof task>, recoverSession?: Parameters<typeof TaskQueue.open>[0]["recoverSession"],
    extra: ReturnType<typeof task>[] = []) {
    const store = taskMemoryStore([current, ...extra]);
    const queue = await TaskQueue.open({ store, recoverSession, onTransition: (before, after) => lifecycle.committed(before, after) });
    lifecycle.attach(queue);
    resource.queue = queue;
    return { queue, current: () => store.tasks[0]! };
  }
  const emit = (event: ChatSessionObservation["event"], atMs = Date.now(), id = conversationId) =>
    lifecycle.receive({ session: name, conversationId: id, atMs, event });
  const settle = () => vi.advanceTimersByTimeAsync(1);
  const restore = (current: ReturnType<typeof task>) => lifecycle.restore(current, new AbortController().signal);
  return { records, probe, live, metadata, open, emit, settle, restore };
}

describe("タスクの会話イベント", () => {
  it("マネージャー確認待ちの会話で利用者が発話したり閉じたりしても確認先を保持する", async () => {
    const h = harness();
    const { queue, current } = await h.open(active({ status: "attention", confirmation: "manager", outcome: "success",
      endedAtMs: now, attention: { code: "manager_review", sinceMs: now }, reviewJobId: "pending-review" }),
    undefined, [task("pending-review", { reviewKind: "verifier", reviewTaskIds: ["work"] })]);
    h.emit({ type: "turn_started" });
    h.emit({ type: "turn_ended", outcome: "completed" });
    h.emit({ type: "session_ended", reason: "retired" });
    await h.settle();
    expect(current()).toMatchObject({ status: "attention", reviewJobId: "pending-review", attention: { code: "manager_review" } });
    expect(await queue.applySessionEvent("work", 2, { type: "attention_cleared", to: "running" })).toBe(false);
  });
  it("設問と承認の両方を追い、解決より先に完了が届いても完了する", async () => {
    const h = harness();
    const { current } = await h.open(active());
    h.emit({ type: "approval_requested", approvalId: "a" });
    h.emit({ type: "question_asked", questionId: "q", blocking: true });
    await h.settle();
    expect(current().attention?.code).toBe("question");
    h.emit({ type: "question_resolved", questionId: "q", reason: "answered" });
    await h.settle();
    expect(current().attention?.code).toBe("approval");
    h.emit({ type: "turn_ended", outcome: "completed" });
    h.emit({ type: "approval_resolved", approvalId: "a", decision: "allow" });
    await h.settle();
    expect(current()).toMatchObject({ status: "completed", outcome: "success" });
    h.emit({ type: "conversation_opened" });
    h.emit({ type: "turn_started" });
    await h.settle();
    expect(current().status).toBe("acknowledged");
    expect(h.records.filter((e) => e.type === "task_ended")).toEqual([
      { type: "task_ended", outcome: "success", taskId: "work", attempt: 2, session: name, conversationId, agent: "codex" },
    ]);
  });

  it("古い起動時刻・古い会話 ID・利用者の別の送信を無視する", async () => {
    const h = harness();
    const { current } = await h.open(active({
      status: "attention", attention: { code: "delivery_uncertain", sinceMs: now }, launch: { ...sent, phase: "started" },
    }));
    h.emit({ type: "turn_ended", outcome: "completed" }, now - 10);
    h.emit({ type: "message_delivered", origin: "cli", clientMessageId: sent.sendId }, now, "other-conversation");
    h.emit({ type: "message_delivered", origin: "app", clientMessageId: "other-message" });
    h.emit({ type: "turn_ended", outcome: "completed" });
    await h.settle();
    expect(current().attention?.code).toBe("delivery_uncertain");
    h.emit({ type: "message_delivered", origin: "cli", clientMessageId: sent.sendId });
    await h.settle();
    expect(current()).toMatchObject({ status: "running", launch: { phase: "sent" } });
  });

  it("再試行待ちの前の会話を明示的に閉じたら、中止にして開き直さない", async () => {
    const h = harness();
    const { current } = await h.open(active());
    h.emit({ type: "session_ended", reason: "agent_exited" });
    await h.settle();
    expect(current()).toMatchObject({ status: "deferred", reason: { code: "retry_wait" } });
    h.emit({ type: "session_ended", reason: "retired" });
    await h.settle();
    expect(current()).toMatchObject({ status: "cancelled", outcome: "interrupted" });
  });

  it("Claude が busy の間は完了を保留し、空いたら自己確認へ進める", async () => {
    const h = harness();
    h.probe.mockResolvedValue({ ...idle, state: "busy" });
    const { current } = await h.open(active({ confirmation: "self", execution: { method: "claude", permissionMode: "default" } }));
    h.emit({ type: "turn_ended", outcome: "completed" });
    await h.settle();
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(current().status).toBe("running");
    await vi.advanceTimersByTimeAsync(4_998);
    expect(h.probe).toHaveBeenCalledTimes(1);
    h.probe.mockResolvedValue(idle);
    await vi.advanceTimersByTimeAsync(2);
    expect(current()).toMatchObject({ status: "attention", attention: { code: "self_review" }, outcome: "success" });
    h.emit({ type: "conversation_opened" });
    await h.settle();
    expect(current().attention?.code).toBe("self_review");
  });

  it("Claude の利用枠の待ちと再開を同じ会話で扱い、ターンの中断を中止にする", async () => {
    const h = harness();
    const { current } = await h.open(active({ execution: { method: "claude", permissionMode: "default" } }));
    h.emit({ type: "turn_ended", outcome: "failed", error: "rate_limit" });
    const observed = new Date(now);
    observed.setDate(observed.getDate() + 1);
    observed.setHours(15, 40, 0, 0);
    const resets = new Date(observed);
    resets.setMinutes(45);
    h.emit({ type: "usage_limit", state: "waiting", resumeAt: "3:45pm" }, observed.getTime());
    await h.settle();
    expect(current()).toMatchObject({ status: "deferred", reason: { code: "usage_limit", values: { atMs: resets.getTime() } } });
    h.emit({ type: "usage_limit", state: "resuming" });
    await h.settle();
    expect(current().status).toBe("deferred");
    h.emit({ type: "turn_started" });
    await h.settle();
    expect(current()).toMatchObject({ status: "running", attempt: 2, sessionId: conversationId });
    h.emit({ type: "turn_ended", outcome: "interrupted" });
    await h.settle();
    expect(current()).toMatchObject({ status: "cancelled", outcome: "interrupted" });
  });

  it.each([
    [{ type: "api_agent_ended", outcome: "turn_budget_reached" }, { status: "deferred", reason: { code: "budget_reached", values: { kind: "turn" } } }],
    [{ type: "api_agent_ended", outcome: "max_turns_reached" }, { status: "deferred", reason: { code: "budget_reached", values: { kind: "turns" } } }],
    [{ type: "api_agent_ended", error: "budget_exhausted" }, { status: "deferred", reason: { code: "budget_reached", values: { kind: "conversation" } } }],
    [{ type: "api_agent_ended", outcome: "result_unknown" }, { status: "attention", attention: { code: "result_uncertain" } }],
    [{ type: "api_agent_ended", error: "worker_failed", failureKind: "server_error" }, { status: "deferred", reason: { code: "retry_wait" } }],
    [{ type: "api_agent_ended", error: "worker_failed" }, { status: "failed", lastFailure: { code: "api_agent_failed" } }],
    [{ type: "session_ended", reason: "agent_exited" }, { status: "deferred", lastFailure: { code: "session_ended" } }],
    [{ type: "session_ended", reason: "disappeared" }, { status: "deferred", lastFailure: { code: "session_ended" } }],
    [{ type: "session_ended", reason: "killed" }, { status: "deferred", lastFailure: { code: "session_ended" } }],
    [{ type: "session_ended", reason: "retired" }, { status: "cancelled", outcome: "interrupted" }],
  ] satisfies [ChatSessionObservation["event"], object][])("終了理由 %j を区別する", async (event, expected) => {
    const h = harness();
    const { current } = await h.open(active({ execution: api }));
    h.emit(event);
    await h.settle();
    expect(current()).toMatchObject(expected);
  });
});

describe("hub の再起動の照合", () => {
  it("起動依頼の前後を区別し、メタがあれば起動済みへ進めて受領照会へ渡す", async () => {
    const h = harness();
    const starting = active({ status: "starting", sessionName: undefined, sessionId: undefined,
      launch: { ...sent, phase: "starting", inputAtMs: undefined } });
    expect(await h.restore(starting)).toMatchObject({ status: "queued", launch: { phase: "starting" } });
    expect(h.metadata).not.toHaveBeenCalled();
    const requested = { ...starting, launch: { ...starting.launch!, requested: true } };
    expect(await h.restore(requested)).toMatchObject({ status: "queued", launch: { phase: "starting" } });
    h.metadata.mockResolvedValue({ name, id: conversationId, cwd: "/work" });
    expect(await h.restore(requested)).toMatchObject({ status: "queued", sessionName: name, sessionId: conversationId, launch: { phase: "started" } });
    expect(await h.restore(active({ status: "starting", launch: { ...sent, phase: "started" } }))).toMatchObject({
      status: "queued", launch: { phase: "started", sendId: sent.sendId },
    });
    expect(await h.restore(active({ status: "starting", attempt: 3 }))).toMatchObject({
      status: "queued", launch: { phase: "sent", turnAttempt: 2 },
    });
    expect(h.probe).not.toHaveBeenCalled();
  });

  it("送信済みの起動から、実行中・設問・承認・完了・消滅を照合する", async () => {
    const h = harness();
    const current = active({ status: "starting" });
    h.live.mockReturnValueOnce({ running: true });
    h.probe.mockResolvedValueOnce({ ...idle, state: "busy" });
    expect(await h.restore(current)).toMatchObject({ status: "running" });
    h.live.mockReturnValueOnce({ running: false, questionId: "q" });
    expect(await h.restore(current)).toMatchObject({ status: "attention", attention: { code: "question" } });
    h.probe.mockResolvedValueOnce({ ...idle, approvalId: "a" });
    expect(await h.restore(current)).toMatchObject({ status: "attention", attention: { code: "approval" } });
    h.probe.mockResolvedValueOnce({ ...idle, replied: true });
    expect(await h.restore(current)).toMatchObject({ status: "completed", outcome: "success" });
    h.probe.mockResolvedValueOnce(missing);
    expect(await h.restore(current)).toMatchObject({ status: "failed", lastFailure: { code: "session_missing" } });
  });

  it("再起動前に中断・失敗したターンは、途中の返答が残っていても完了にしない", async () => {
    const h = harness();
    h.probe.mockResolvedValueOnce({ ...idle, replied: true, terminal: { outcome: "interrupted" } });
    expect(await h.restore(active())).toMatchObject({ status: "cancelled" });
    h.probe.mockResolvedValueOnce({ ...idle, replied: true, terminal: { outcome: "failed", error: "server_error" } });
    expect(await h.restore(active())).toMatchObject({ status: "deferred", lastFailure: { code: "server_error" } });
    h.probe.mockResolvedValueOnce({ ...idle, replied: true, state: "busy" });
    expect(await h.restore(active())).toMatchObject({ status: "deferred", lastFailure: { code: "session_ended" } });
  });

  it("復元の照合は起動を待たせず、解決まで台帳の照合中として扱う", async () => {
    const h = harness();
    let finish!: (task: ReturnType<typeof task>) => void;
    const { queue, current } = await h.open(active({ status: "starting" }), () => new Promise((resolve) => { finish = resolve; }));
    expect(queue.busy).toBe(true);
    expect(current().status).toBe("starting");
    finish(active({ status: "running" }));
    await h.settle();
    expect(queue.busy).toBe(false);
    expect(current().status).toBe("running");
  });
});
