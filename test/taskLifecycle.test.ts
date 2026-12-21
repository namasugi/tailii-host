import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEventInput, ChatSessionObservation } from "../src/hub/chatEventLog.js";
import type { TaskLiveSession } from "../src/tasks/conversation.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import { TaskQueue } from "../src/tasks/queue.js";
import type { TaskFileState } from "../src/tasks/sessionProbe.js";
import { task, taskMemoryStore } from "./taskFixtures.js";
import { readCodexRolloutSnapshot } from "../src/commands/chat/chatState.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import limits from "./fixtures/codex-limit-notifications.json";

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
  const clock = { ...systemTaskClock, now: () => Date.now() };
  const records: ChatEventInput[] = [];
  const probe = vi.fn<(_task: unknown, _signal: AbortSignal, _busyOnly?: boolean) => Promise<TaskFileState>>(async () => idle);
  const metadata = vi.fn<(_name: string) => Promise<{ name: string; id: string; cwd: string } | undefined>>(async () => undefined);
  const live = vi.fn<(_name: string) => TaskLiveSession>(() => ({ running: false }));
  const readCodexUsageLimitResetAt = vi.fn<() => Promise<string | undefined>>(async () => undefined);
  const lifecycle = new TaskLifecycle({ probe, metadata, live, readCodexUsageLimitResetAt,
    record: (event) => records.push(event), clock });
  const resource: (typeof resources)[number] = { lifecycle };
  resources.push(resource);
  async function open(current: ReturnType<typeof task>, recoverSession?: Parameters<typeof TaskQueue.open>[0]["recoverSession"],
    extra: ReturnType<typeof task>[] = [], settings = defaultTaskSettings()) {
    const store = taskMemoryStore([current, ...extra], settings);
    const queue = await TaskQueue.open({ store, clock, recoverSession, sessionMetadata: metadata,
      onTransition: (before, after) => lifecycle.committed(before, after) });
    lifecycle.attach(queue);
    resource.queue = queue;
    return { queue, current: () => store.tasks[0]! };
  }
  const emit = (event: ChatSessionObservation["event"], atMs = Date.now(), id = conversationId) =>
    lifecycle.receive({ session: name, conversationId: id, atMs, event });
  const feedback = (inputAtMs: number, id = conversationId, clientMessageId = "owner-feedback",
    reviewGeneration = JSON.stringify(["work", 2, now - 2_000])) =>
    lifecycle.receive({ session: name, conversationId: id, atMs: inputAtMs + 30, feedbackText: "この点を直してください", reviewGeneration,
      event: { type: "review_feedback_delivered", inputAtMs, clientMessageId } });
  const settle = () => vi.advanceTimersByTimeAsync(1);
  const restore = (current: ReturnType<typeof task>) => lifecycle.restore(current, new AbortController().signal);
  return { records, probe, live, metadata, readCodexUsageLimitResetAt, open, emit, feedback, settle, restore, lifecycle };
}

describe("タスクの会話イベント", () => {
  it("台帳を再起動するときに同じ起動名の Codex メタデータだけでは会話を採用しない", async () => {
    const h = harness();
    h.metadata.mockResolvedValue({ name, id: "unrelated", cwd: "/work/a" });
    const pending = active({ status: "starting", sessionName: undefined, sessionId: undefined,
      launch: { phase: "starting", generation: 1, name, sendId: "dispatch-one", promptKind: "initial", requested: true } });
    const { current, queue } = await h.open(pending, (entry, signal) => h.lifecycle.restore(entry, signal));
    await h.settle();
    expect(current()).toMatchObject({ status: "queued", launch: { phase: "starting", requested: true, sendId: "dispatch-one" } });
    expect(current().sessionId).toBeUndefined();
    expect(queue.sessionTask(name, "unrelated")).toBeUndefined();
    expect(h.metadata).not.toHaveBeenCalled();
    await expect(h.restore({ ...pending, status: "attention",
      attention: { code: "codex_start_uncertain", sinceMs: now } })).resolves.toBeNull();
  });

  it("persistent で 24 時間近く経過しても実行中の Codex ターンを維持する", async () => {
    const h = harness();
    const startedAtMs = now - (24 * 60 - 1) * 60_000;
    const current = active({ startedAtMs, execution: { ...codex, effort: "persistent" }, launch: { ...sent, inputAtMs: startedAtMs } });
    h.live.mockReturnValue({ running: true });
    h.probe.mockResolvedValue({ ...idle, state: "busy" });
    expect(await h.restore(current)).toMatchObject({ status: "running", startedAtMs });
  });

  it("失敗から確認待ちに戻す前の発話を、新しい確認の指摘として扱わない", async () => {
    const h = harness();
    const original = active({ status: "failed", outcome: "error", endedAtMs: now - 2_000,
      worktreePath: "/work/a/.claude/worktrees/original",
      lastFailure: { code: "not_delivered", atMs: now - 2_000, attempt: 2 },
    });
    const { queue, current } = await h.open(original, undefined, [
      task("inactive-shared-session", { status: "completed", sessionName: name, sessionId: conversationId }),
    ]);
    expect(await queue.action({ origin: "app", requestId: "recover" }, original.id, "return_to_review", { reviewAttempt: 2 }))
      .toMatchObject({ ok: true });
    expect(queue.sessionTask(name, conversationId)?.id).toBe(original.id);
    h.feedback(now - 1_000);
    await h.settle();
    expect(current()).toMatchObject({ status: "attention", attempt: 2 });
    h.feedback(now + 20, conversationId, "new-feedback");
    await h.settle();
    expect(current()).toMatchObject({ status: "running", attempt: 3, returnedToReviewWorktree: undefined });
  });

  it.each([{ method: "claude", permissionMode: "auto" } as const, api])(
    "MCP 操作の自動モード拒否は完了・再試行・自動取り込みへ進めない ($method)", async (execution) => {
      const h = harness();
      h.probe.mockResolvedValue({ ...idle, replied: true, mcpBlockedByAutoMode: true });
      const started = active({ execution, confirmation: "none", autoMerge: { enabled: true }, startedAtMs: now - 1 });
      const { queue, current } = await h.open(started, undefined, [task("dependent", { dependsOn: ["work"] })]);
      h.emit({ type: "turn_ended", outcome: "completed" });
      await h.settle();
      expect(current()).toMatchObject({ status: "attention", attention: { code: "auto_mode_mcp_blocked" }, attempt: 2, retryCount: 0 });
      expect(current().outcome).toBeUndefined();
      expect(current().result?.merge).toBeUndefined();
      expect(h.records.some((record) => record.type === "task_ended")).toBe(false);
      expect(queue.allowsPush({ kind: "turn_done", session: name })).toBe(false);
      h.emit({ type: "turn_started" });
      h.emit({ type: "turn_ended", outcome: "completed" });
      await h.settle();
      expect(current().attention?.code).toBe("auto_mode_mcp_blocked");
      if (execution.method === "claude_api") h.live.mockReturnValue({ running: false, apiOutcome: "success" });
      expect(await h.restore(started)).toMatchObject({ status: "attention", attention: { code: "auto_mode_mcp_blocked" } });
      expect(await h.restore(current())).toBeNull();
    });

  it.each(["auto", "default"] as const)("完了時に会話ログの読み取りが時間切れでも再走しない (%s)", async (permissionMode) => {
    const h = harness();
    h.probe.mockImplementation(async (_task, _signal, busyOnly) => {
      if (busyOnly) return idle;
      throw new Error("会話の記録の確認が時間切れ");
    });
    const { current } = await h.open(active({ confirmation: "none", execution: { method: "claude", permissionMode } }));
    h.emit({ type: "turn_ended", outcome: "completed" });
    await h.settle();
    expect(current()).toMatchObject(permissionMode === "auto"
      ? { status: "attention", attention: { code: "result_uncertain" }, endedAtMs: now }
      : { status: "completed", outcome: "success", endedAtMs: now });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("Claude API の成功だけでは自動モードのタスクの結果を復元しない", async () => {
    const h = harness();
    h.probe.mockResolvedValue(missing);
    h.live.mockReturnValue({ running: false, apiOutcome: "success" });
    expect(await h.restore(active({ execution: { ...api, permissionMode: "auto" } }))).toMatchObject({
      status: "attention", attention: { code: "result_uncertain" }, endedAtMs: now,
    });
  });

  it("既存の削除済みツリーを詳細で本体へ戻し、同じ会話へ指摘しても台帳に残さない", async () => {
    const root = await mkdtemp(join(tmpdir(), "task-lifecycle-worktree-"));
    try {
      const h = harness();
      const worktreePath = join(root, ".claude/worktrees/deleted");
      const { queue, current } = await h.open(active({ status: "attention", confirmation: "self", outcome: "success",
        cwd: root, project: { kind: "git", path: root }, worktreePath, endedAtMs: now - 2_000,
        attention: { code: "self_review", sinceMs: now - 2_000 },
      }));
      h.metadata.mockResolvedValue({ name, id: conversationId, cwd: root });
      const detail = await queue.detail({ origin: "app", requestId: "result" }, "work");
      expect(detail).toMatchObject({ ok: true, task: { cwd: root, conversationCwd: root, status: "attention" } });
      if (detail.ok) expect(detail.task.worktreePath).toBeUndefined();
      expect(current().worktreePath).toBe(worktreePath);
      h.feedback(now - 50);
      await vi.waitFor(() => expect(current().attempt).toBe(3));
      expect(current()).toMatchObject({ status: "running", worktreePath: undefined });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("別フォルダに移っても確認待ちは維持し、継承対象でない移動先は Git 画面だけに返す", async () => {
    const root = await mkdtemp(join(tmpdir(), "task-lifecycle-worktree-"));
    try {
      const h = harness();
      const worktreePath = join(root, ".claude/worktrees/old");
      const manual = join(root, "manual");
      await mkdir(manual);
      const { queue, current } = await h.open(active({ status: "attention", confirmation: "self", outcome: "success",
        cwd: root, project: { kind: "git", path: root }, worktreePath, endedAtMs: now - 2_000,
        attention: { code: "self_review", sinceMs: now - 2_000 },
      }));
      h.metadata.mockResolvedValue({ name, id: conversationId, cwd: manual });
      await h.lifecycle.syncConversationWorktree(name, conversationId, root);
      expect(current().worktreePath).toBe(worktreePath);
      await h.lifecycle.syncConversationWorktree(name, conversationId, manual);
      expect(current()).toMatchObject({ status: "attention", worktreePath: undefined });
      expect(await queue.detail({ origin: "app", requestId: "manual" }, "work"))
        .toMatchObject({ ok: true, task: { cwd: root, conversationCwd: manual } });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("確認待ちへの実配送を別試行として保存し、早い完了を再確認に戻す", async () => {
    const h = harness();
    const { queue, current } = await h.open(active({ status: "attention", confirmation: "self", outcome: "success",
      endedAtMs: now - 2_000, attention: { code: "self_review", sinceMs: now - 2_000 },
      result: { replyPreview: "前回の回答" }, reviewRounds: 2 }), undefined, [task("dependent", { dependsOn: ["work"] })]);
    h.emit({ type: "message_delivered", origin: "app", clientMessageId: "ordinary-unverified" });
    h.feedback(now - 3_000);
    h.feedback(now - 10, "wrong-conversation");
    h.feedback(now - 10, conversationId, sent.sendId);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 2, status: "attention", result: { replyPreview: "前回の回答" } });

    const inputAt = now - 500;
    h.emit({ type: "turn_ended", outcome: "completed" }, now - 600);
    h.emit({ type: "turn_ended", outcome: "failed", error: "connection_error" }, inputAt);
    h.emit({ type: "turn_started" }, inputAt + 1);
    h.emit({ type: "turn_ended", outcome: "completed" }, inputAt + 2);
    h.feedback(inputAt);
    h.feedback(inputAt);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 3, status: "attention", attention: { code: "self_review" },
      reviewRounds: 2, outcome: "success", launch: { phase: "sent", turnAttempt: 3, sendId: "owner-feedback",
        inputAtMs: inputAt, text: "この点を直してください", feedback: true } });
    expect(current().result).toBeUndefined();
    expect(await queue.detail({ origin: "app", requestId: "blocked" }, "dependent"))
      .toMatchObject({ ok: true, task: { reason: { code: "dependency_wait" } } });
    expect(h.records.filter((event) => event.type === "task_started")).toHaveLength(1);
  });

  it("タスクの保存待ち中に更新された確認世代へ古い配送を適用しない", async () => {
    const h = harness();
    const { queue, current } = await h.open(active({ status: "attention", confirmation: "self", outcome: "success",
      endedAtMs: now - 2_000, attention: { code: "self_review", sinceMs: now - 2_000 } }));
    const update = queue.updateSessionTask("work", 2, (task) => ({ ...task, endedAtMs: now - 1_000 }));
    h.feedback(now - 100);
    expect(await update).toBe(true);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 2, endedAtMs: now - 1_000, attention: { code: "self_review" } });
    h.feedback(now - 100, conversationId, "new-review-feedback", JSON.stringify(["work", 2, now - 1_000]));
    await h.settle();
    expect(current()).toMatchObject({ attempt: 3, status: "running", launch: { sendId: "new-review-feedback" } });
  });

  it("再開後に古い API 完了を採らず、指摘の応答が残っていれば再確認へ戻る", async () => {
    const h = harness();
    const pending = active({ confirmation: "self", execution: api, attempt: 3, launch: {
      ...sent, sendId: "owner-feedback", turnAttempt: 3, feedback: true,
    } });
    h.live.mockReturnValue({ running: false, apiOutcome: "success" });
    h.probe.mockResolvedValue({ ...idle, recorded: false });
    expect(await h.restore(pending)).toMatchObject({ status: "attention", attention: { code: "result_uncertain" } });
    h.probe.mockResolvedValue({ ...idle, recorded: true, replied: true });
    expect(await h.restore(pending)).toMatchObject({ status: "attention", attention: { code: "self_review" } });
  });

  it("利用者が送信した指摘の失敗を自動再送せず、元の担当確認方法を保つ", async () => {
    const h = harness();
    const { current } = await h.open(active({ status: "attention", confirmation: "manager", outcome: "success",
      endedAtMs: now - 2_000, attention: { code: "self_review", sinceMs: now - 2_000 } }));
    h.feedback(now - 10);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 3, confirmation: "manager", status: "running" });
    h.emit({ type: "turn_ended", outcome: "failed", error: "connection_error" }, now + 100);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 3, status: "failed", retryCount: 0 });
  });

  it("確認待ちの会話で利用者が発言して進んだ結果は、担当や検証の確認方法でも利用者の確認へ戻す", async () => {
    const h = harness();
    const judged = { atMs: now - 2_000, attempt: 2, by: "bot" as const, name: "きつね", verdict: "ask" as const, note: "確認してください。" };
    const { current } = await h.open(active({ status: "attention", confirmation: "manager", verificationPresetId: "verify",
      outcome: "success", endedAtMs: now - 2_000, attention: { code: "self_review", sinceMs: now - 2_000 },
      reviewNote: judged.note, reviewBotName: judged.name, reviewHistory: [judged] }));
    const inputAt = now - 500;
    h.emit({ type: "turn_started" }, inputAt + 1);
    h.emit({ type: "turn_ended", outcome: "completed" }, inputAt + 2);
    h.feedback(inputAt);
    await h.settle();
    expect(current()).toMatchObject({ attempt: 3, userTurnAttempt: 3, confirmation: "manager", verificationPresetId: "verify",
      status: "attention", attention: { code: "self_review" }, outcome: "success" });
    // 会話での発言で今の判断の欄は消えるが、履歴には残る。
    expect(current().reviewNote).toBeUndefined();
    expect(current().reviewHistory).toEqual([judged]);
  });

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

  it("Codex の利用枠は回復時刻まで待ち、同じ会話の実際のターンで手動続行を認める", async () => {
    const h = harness();
    const resetsAt = now + 15 * 60_000;
    h.readCodexUsageLimitResetAt.mockResolvedValue(new Date(resetsAt).toISOString());
    const { current } = await h.open(active());
    h.emit({ type: "turn_ended", outcome: "failed", error: "codex_usage_limit" });
    await h.settle();
    expect(current()).toMatchObject({ status: "deferred", reason: { code: "usage_limit", values: { atMs: resetsAt } } });
    h.emit({ type: "turn_started" });
    h.emit({ type: "turn_ended", outcome: "failed", error: "codex_usage_limit" }, now);
    await h.settle();
    expect(current().status).toBe("deferred");
    h.emit({ type: "codex_turn_started" });
    await h.settle();
    expect(current()).toMatchObject({ status: "running", attempt: 2, sessionId: conversationId });
    h.emit({ type: "turn_ended", outcome: "failed", error: "codex_usage_limit" });
    await h.settle();
    h.emit({ type: "message_delivered", origin: "app", clientMessageId: "manual-turn" });
    await h.settle();
    expect(current()).toMatchObject({ status: "deferred", reason: { code: "usage_limit" } });
  });

  it("Codex の支出上限は自動再試行せず、支出上限を失敗理由に保存する", async () => {
    const h = harness();
    const { current } = await h.open(active());
    h.emit({ type: "turn_ended", outcome: "failed", error: "codex_spend_limit" });
    await h.settle();
    expect(current()).toMatchObject({ status: "failed", retryCount: 0, lastFailure: { code: "codex_spend_limit" } });
    expect(h.readCodexUsageLimitResetAt).not.toHaveBeenCalled();
  });

  it.each(["auto_mode_unchecked", "account_switch_required"] as const)("%s は担当に委任していても失敗のまま記録し、自動再試行しない", async (code) => {
    const h = harness();
    const { current } = await h.open(active({ execution: api, confirmation: "manager" }), undefined, [], {
      ...defaultTaskSettings(), manager: { enabled: true, authority: "delegate", whenUnavailable: "pass" },
    });
    h.emit({ type: "api_agent_ended", outcome: "failed", error: code, failureKind: code });
    await h.settle();
    expect(current()).toMatchObject({ status: "failed", retryCount: 0, lastFailure: { code } });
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
  it.each([{ ...idle, replied: true }, { ...idle, state: "busy" as const }])(
    "明示的な安全確認失敗は会話ログの返答や古い処理中状態より優先する", async (file) => {
      const h = harness();
      h.probe.mockResolvedValue(file);
      h.live.mockReturnValue({ running: false, apiOutcome: "failed", apiError: "auto_mode_unchecked", apiUnconfirmed: 1 });
      expect(await h.restore(active({ execution: api }))).toMatchObject({
        status: "failed", retryCount: 0, lastFailure: { code: "auto_mode_unchecked" },
      });
    },
  );

  it("起動依頼の前後を区別し、メタがあれば起動済みへ進めて受領照会へ渡す", async () => {
    const h = harness();
    const starting = active({ status: "starting", sessionName: undefined, sessionId: undefined,
      execution: { method: "claude", permissionMode: "default" },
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

  it("再起動前の Codex の使用量上限を保存済みの会話ログから待機へ移す", async () => {
    const root = await mkdtemp(join(tmpdir(), "task-lifecycle-rollout-"));
    try {
      const rollout = join(root, "rollout.jsonl");
      await writeFile(rollout, JSON.stringify({ ...limits.usageRollout, timestamp: new Date(now - 1).toISOString() }) + "\n");
      const h = harness();
      h.probe.mockResolvedValueOnce({ ...idle, terminal: readCodexRolloutSnapshot(rollout).terminal });
      const waiting = await h.restore(active());
      expect(waiting).toMatchObject({ status: "deferred", reason: {
        code: "usage_limit", values: { atMs: now + 30_000, estimated: true },
      } });
      h.probe.mockResolvedValueOnce({ ...idle, terminal: readCodexRolloutSnapshot(rollout).terminal });
      expect(await h.restore(waiting!)).toBeNull();
      h.probe.mockResolvedValueOnce({ ...idle, state: "busy" });
      expect(await h.restore(waiting!)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("送信を受領済みの API 作業は復元時にもアカウント確認で失敗と確定する", async () => {
    const h = harness();
    const pending = active({ status: "starting", execution: api });
    const { current } = await h.open(pending, async () => {
      h.live.mockReturnValue({ running: false, apiOutcome: "failed", apiError: "account_switch_required" });
      return { ...pending, status: "running", startedAtMs: now };
    });
    await h.settle();
    expect(current()).toMatchObject({
      status: "failed", retryCount: 0, lastFailure: { code: "account_switch_required" },
    });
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
