import { CODEX_START_UNCERTAIN } from "../codex/threadStart.js";
import type { ChatEventInput, ChatSessionObservation, TaskChatEvent } from "../hub/chatEventLog.js";
import type { ApiAgentErrorCode, ApiAgentTurnOutcome } from "../protocol.js";
import { usageLimitResetAt } from "../shared/usageLimitWait.js";
import { taskStartFailure, taskWorktreeForConversationCwd, type TaskLiveSession, type TaskSessionMetadata } from "./conversation.js";
import { systemTaskClock, type TaskClock } from "./driver.js";
import type { TaskQueue } from "./queue.js";
import { planTaskFailure, TASK_INITIAL_RETRY_DELAY_MS } from "./retry.js";
import { isTaskMcpBlocked, isTaskResultReview, transitionTask } from "./state.js";
import type { TaskFileState } from "./sessionProbe.js";
import { defaultTaskSettings, type Task, type TaskSettings } from "./types.js";

const BUSY_RECHECK_MS = 5_000;
const MAX_REVIEW_EVENTS = 16;

interface LifecycleOptions {
  probe(task: Readonly<Task>, signal: AbortSignal, busyOnly?: boolean): Promise<TaskFileState>;
  metadata(name: string): Promise<TaskSessionMetadata | undefined>;
  live(name: string): TaskLiveSession;
  readCodexUsageLimitResetAt?(): Promise<string | undefined>;
  record?: (entry: ChatEventInput) => void;
  log?: (message: string) => void;
  clock?: TaskClock;
}

type Observation = ChatSessionObservation & { taskId: string; attempt: number };

function usageWait(task: Task, now: number, atMs?: number): Task | null {
  if (task.status === "deferred" && task.reason?.code === "usage_limit" && (atMs === undefined || task.reason.values?.atMs === atMs)) return null;
  const reason = { code: "usage_limit", ...(atMs !== undefined ? { values: { atMs } } : {}) };
  return task.status === "deferred" && task.reason?.code === "usage_limit"
    ? { ...task, reason } : transitionTask(task, { type: "defer", reason }, now);
}

function codexUsageWait(task: Task, now: number, failedAtMs: number, resetsAt: string | undefined): Task | null {
  const previousFailure = task.reason?.values?.failedAtMs;
  if (task.status === "deferred" && task.reason?.code === "usage_limit" &&
      typeof previousFailure === "number" && previousFailure >= failedAtMs) return null;
  const resetAtMs = usageLimitResetAt(resetsAt, failedAtMs);
  const reason = { code: "usage_limit", values: {
    failedAtMs, atMs: resetAtMs ?? now + TASK_INITIAL_RETRY_DELAY_MS,
    ...(resetAtMs === undefined ? { estimated: true } : {}),
  } };
  return task.status === "deferred" && task.reason?.code === "usage_limit"
    ? { ...task, reason } : transitionTask(task, { type: "defer", reason }, now);
}

function asRunning(task: Task, now: number): Task | null {
  if (task.status === "running") return task;
  if (task.status === "starting") return transitionTask(task, { type: "started" }, now);
  return transitionTask(task, { type: "attention_cleared", to: "running" }, now)
    ?? transitionTask(task, { type: "usage_resumed" }, now);
}

function complete(task: Task, now: number): Task | null {
  const running = asRunning(task, now);
  return running === null ? null : transitionTask(running, { type: "complete" }, now);
}

function failed(task: Task, settings: Readonly<TaskSettings>, code: string, now: number): Task | null {
  const failure = { code, attempt: task.attempt, atMs: now };
  // 指摘は利用者が会話へ送信済み。自動再試行でタスクの指示文を注入しない。
  if (task.launch?.feedback) {
    const running = asRunning(task, now);
    return running === null ? null : transitionTask(running, { type: "fail", failure }, now);
  }
  const result = taskStartFailure(code);
  if (result.kind !== "failed") return null;
  const running = asRunning(task, now);
  return running === null ? null : transitionTask(running, planTaskFailure({
    failure, disposition: result.disposition,
    retryCount: task.retryCount, retryLimit: settings.retryLimit,
  }), now);
}

function attention(task: Task, code: string, now: number): Task | null {
  return transitionTask(task, { type: "needs_attention", attention: { code, sinceMs: now } }, now);
}

function unknownEndedResult(task: Task, now: number): Task | null {
  const next = attention(task, "result_uncertain", now);
  return next === null ? null : { ...next, endedAtMs: now };
}

function mcpBlocked(task: Task, now: number): Task | null {
  const running = asRunning(task, now);
  if (running === null) return null;
  const next = attention(running, "auto_mode_mcp_blocked", now);
  return next === null ? null : { ...next, endedAtMs: now };
}

function observedCompletion(task: Task, now: number, file?: TaskFileState | null): Task | null {
  if (task.reviewKind === undefined && (task.execution.method === "claude" || task.execution.method === "claude_api")) {
    if (file?.mcpBlockedByAutoMode) return mcpBlocked(task, now);
    if (task.execution.permissionMode === "auto" && task.launch?.inputAtMs !== undefined &&
        task.launch.text !== undefined && (file === null || file?.recorded === false)) return unknownEndedResult(task, now);
  }
  return complete(task, now);
}

function budgetReached(outcome?: ApiAgentTurnOutcome, error?: ApiAgentErrorCode): boolean {
  return outcome === "turn_budget_reached" || outcome === "max_turns_reached" || error === "budget_exhausted";
}

export class TaskLifecycle {
  private queue?: TaskQueue;
  private readonly clock: TaskClock;
  private readonly buffers = new Map<string, Observation[]>();
  private readonly busy = new Map<string, Observation>();
  private readonly reviewEvents = new Map<string, Observation[]>();
  private readonly handling = new Map<string, Promise<void>>();
  private readonly worktreeSyncs = new Map<string, symbol>();
  private readonly waits = new Map<string, { attempt: number; approvals: Set<string>; questions: Set<string> }>();
  private readonly abort = new AbortController();
  private busyTimer?: () => void;
  private logged = false;

  constructor(private readonly options: LifecycleOptions) { this.clock = options.clock ?? systemTaskClock; }

  attach(queue: TaskQueue): void { this.queue = queue; }

  async syncConversationWorktree(name: string, id: string, cwd: string): Promise<void> {
    const queue = this.queue;
    const task = queue?.sessionTask(name, id);
    if (queue === undefined || task === undefined || task.status === "starting") return;
    const sync = Symbol();
    this.worktreeSyncs.set(name, sync);
    try {
      const worktreePath = await taskWorktreeForConversationCwd(task, cwd);
      const meta = await this.options.metadata(name);
      if (meta?.id !== id || meta.cwd !== cwd || this.abort.signal.aborted) return;
      await queue.updateSessionTask(task.id, task.attempt, (current) => {
        if (current.sessionName !== name || current.sessionId !== id || this.worktreeSyncs.get(name) !== sync ||
            current.returnedToHold || current.worktreePath === worktreePath) return null;
        return { ...current, worktreePath };
      });
    } finally {
      if (this.worktreeSyncs.get(name) === sync) this.worktreeSyncs.delete(name);
    }
  }

  close(): void {
    this.abort.abort();
    this.busyTimer?.();
    this.busy.clear();
    this.buffers.clear();
    this.reviewEvents.clear();
  }

  receive(observation: ChatSessionObservation): void {
    const task = this.queue?.sessionTask(observation.session, observation.conversationId);
    if (task === undefined || this.abort.signal.aborted) return;
    const event = observation.event;
    if (event.type === "review_feedback_delivered") {
      if (this.matchesReviewFeedback(task, observation)) this.enqueue({ ...observation, taskId: task.id, attempt: task.attempt });
      return;
    }
    if (task.status === "attention" && task.attention?.code === "self_review" && observation.conversationId !== undefined && task.endedAtMs !== undefined &&
        observation.atMs >= task.endedAtMs && (event.type === "turn_started" || event.type === "turn_ended" || event.type === "api_agent_ended")) {
      const recent = this.reviewEvents.get(task.id) ?? [];
      if (recent.length >= MAX_REVIEW_EVENTS) recent.shift();
      recent.push({ ...observation, taskId: task.id, attempt: task.attempt });
      this.reviewEvents.set(task.id, recent);
      return;
    }
    const retired = event.type === "session_ended" && event.reason === "retired";
    if (event.type !== "conversation_opened") {
      if (task.status === "draft" || task.status === "queued" || task.status === "completed" || task.status === "acknowledged" ||
          task.status === "failed" || task.status === "cancelled" || isTaskResultReview(task) ||
          (task.attention?.code === "result_uncertain" && task.endedAtMs !== undefined) ||
          (isTaskMcpBlocked(task) && !retired) ||
          (task.status === "deferred" && task.reason?.code !== "usage_limit" && !(retired && task.reason?.code === "retry_wait"))) return;
      if (task.launch?.turnAttempt !== undefined && task.launch.turnAttempt !== task.attempt) return;
      if (task.launch?.inputAtMs !== undefined && observation.atMs < task.launch.inputAtMs) return;
      if (event.type === "message_delivered" && event.clientMessageId !== task.launch?.sendId) return;
    }
    const matched = { ...observation, taskId: task.id, attempt: task.attempt };
    if (task.status === "starting" && event.type !== "conversation_opened" && !retired) {
      if (task.launch?.inputAtMs === undefined) return;
      const buffer = this.buffers.get(task.id) ?? [];
      if (buffer.length >= 128) buffer.shift();
      buffer.push(matched);
      this.buffers.set(task.id, buffer);
      return;
    }
    this.enqueue(matched);
  }

  private matchesReviewFeedback(task: Task, observation: ChatSessionObservation): boolean {
    const event = observation.event;
    return event.type === "review_feedback_delivered" && task.status === "attention" && task.attention?.code === "self_review" &&
      task.reviewKind === undefined &&
      task.execution.method !== "api_single" && task.endedAtMs !== undefined &&
      event.inputAtMs > Math.max(task.endedAtMs, task.returnedToReviewWorktree === undefined ? 0 : task.attention.sinceMs) &&
      observation.reviewGeneration === JSON.stringify([task.id, task.attempt, task.endedAtMs]) &&
      observation.atMs >= event.inputAtMs && observation.conversationId !== undefined &&
      task.sessionId === observation.conversationId && task.sessionName === observation.session &&
      task.launch?.sendId !== event.clientMessageId && typeof observation.feedbackText === "string" &&
      observation.feedbackText.trim() !== "";
  }

  private async reopenFromFeedback(task: Task, observation: Observation, queue: TaskQueue): Promise<void> {
    const event = observation.event;
    if (event.type !== "review_feedback_delivered" || !this.matchesReviewFeedback(task, observation)) return;
    if (task.sessionId !== undefined) {
      const meta = await this.options.metadata(observation.session);
      if (meta?.id === task.sessionId) await this.syncConversationWorktree(meta.name, meta.id, meta.cwd);
    }
    const attempt = task.attempt + 1;
    const changed = await queue.updateSessionTask(task.id, task.attempt, (current) => {
      if (!this.matchesReviewFeedback(current, observation)) return null;
      return {
        ...current, status: "running", attempt, userTurnAttempt: attempt, startedAtMs: event.inputAtMs,
        endedAtMs: undefined, outcome: undefined, reason: undefined, attention: undefined,
        lastFailure: undefined, retryCount: 0, retryFromScratch: undefined,
        result: undefined, resultCapturePending: undefined, pendingDeliveryRecovery: undefined, returnedToReviewWorktree: undefined,
        reviewJobId: undefined, reviewApplied: undefined, reviewNote: undefined, reviewInstruction: undefined, reviewCardReopen: undefined,
        reviewBotId: undefined, reviewBotName: undefined, reviewOrigin: undefined, reviewRetryAtMs: undefined,
        launch: {
          phase: "sent", generation: current.launch?.generation ?? 1, name: observation.session,
          sendId: event.clientMessageId, promptKind: "continue", inputAtMs: event.inputAtMs,
          text: observation.feedbackText, turnAttempt: attempt, feedback: true,
        },
      };
    });
    if (!changed) return;
    this.waits.delete(task.id);
    this.busy.delete(task.id);
    const events = (this.reviewEvents.get(task.id) ?? []).filter((entry) =>
      entry.attempt === task.attempt && entry.conversationId === observation.conversationId && entry.atMs >= event.inputAtMs);
    this.reviewEvents.delete(task.id);
    // 短いターンは配送確認の前に終了する。新しい開始を観測できたときは、その前に遅着した終端も除く。
    const startedAtMs = events.find((entry) => entry.event.type === "turn_started")?.atMs ?? event.inputAtMs;
    for (const entry of events) if (entry.atMs >= startedAtMs) await this.handle({ ...entry, attempt });
  }

  committed(before: Task, after: Task): void {
    if (!isTaskResultReview(after) && !(after.launch?.feedback && before.attempt + 1 === after.attempt)) {
      this.reviewEvents.delete(after.id);
    }
    if (before.status === "starting") {
      const buffer = this.buffers.get(after.id);
      this.buffers.delete(after.id);
      for (const observation of buffer ?? []) this.enqueue(observation);
    }
    if (after.status !== "running" && after.status !== "attention") this.busy.delete(after.id);
    if (after.status === "completed" || after.status === "acknowledged" || after.status === "cancelled" ||
        after.status === "failed" || after.status === "queued" || isTaskResultReview(after)) this.waits.delete(after.id);
    const record = (event: TaskChatEvent) => this.options.record?.({
      ...event, taskId: after.id, attempt: after.attempt, session: after.sessionName, conversationId: after.sessionId,
      agent: after.execution.method === "codex" ? "codex" : "claude",
    });
    if (after.status === "running" && after.launch?.feedback && before.attempt + 1 === after.attempt) record({ type: "task_started" });
    if (before.status === "starting" && after.status === "running") {
      record({ type: "task_started" });
      if (after.launch?.inputAtMs !== undefined && after.startedAtMs !== undefined && after.launch.inputAtMs < after.startedAtMs) {
        void this.restore(after, AbortSignal.any([this.abort.signal, AbortSignal.timeout(6_000)])).then(async (restored) => {
          // 受領済みの復元で、すでに応答が記録されていた場合にも完了を取りこぼさない。
          const quotaTerminal = after.launch?.codexUsageFailedAtMs !== undefined &&
            (restored?.reason?.code === "usage_limit" || restored?.lastFailure?.code === "codex_spend_limit" ||
              restored?.status === "cancelled");
          const stopped = restored?.status === "failed" &&
            (restored.lastFailure?.code === "auto_mode_unchecked" || restored.lastFailure?.code === "account_switch_required");
          if (restored !== null && (restored.outcome === "success" || quotaTerminal || stopped || isTaskMcpBlocked(restored))) {
            await this.queue?.updateSessionTask(after.id, after.attempt, (current) => current === after ? restored : null);
          }
        }).catch(() => {});
      }
    }
    if (after.outcome === "success" && before.outcome !== "success") record({ type: "task_ended", outcome: "success" });
    if (after.status === "failed") record({ type: "task_ended", outcome: "error" });
    if (after.status === "cancelled") record({ type: "task_ended", outcome: "interrupted" });
    if (after.status === "attention" && after.attention !== undefined) record({ type: "task_attention", code: after.attention.code });
    if (after.status === "deferred" && after.reason !== undefined) record({ type: "task_deferred", code: after.reason.code });
  }

  private enqueue(observation: Observation): void {
    const key = observation.taskId;
    const work = (this.handling.get(key) ?? Promise.resolve()).then(() => this.handle(observation)).catch(() => {
      if (!this.abort.signal.aborted && !this.logged) {
        this.logged = true;
        this.options.log?.("タスク管理の会話状態を確認できませんでした");
      }
    });
    this.handling.set(key, work);
    void work.finally(() => { if (this.handling.get(key) === work) this.handling.delete(key); });
  }

  private async handle(observation: Observation): Promise<void> {
    if (this.abort.signal.aborted) return;
    const { taskId, attempt, session, conversationId, event } = observation;
    const queue = this.queue;
    const snapshot = queue?.sessionTask(session, conversationId);
    if (queue === undefined || snapshot?.id !== taskId || snapshot.attempt !== attempt) return;
    if (event.type === "review_feedback_delivered") {
      await this.reopenFromFeedback(snapshot, observation, queue);
      return;
    }
    if (isTaskResultReview(snapshot) || (snapshot.launch?.feedback && (conversationId === undefined ||
        observation.atMs < (snapshot.launch.inputAtMs ?? 0)))) return;
    if (event.type === "turn_started") this.busy.delete(taskId);
    if (event.type === "turn_ended" && event.outcome !== "completed") this.busy.delete(taskId);
    if (event.type === "usage_limit" && event.state === "waiting") this.busy.delete(taskId);
    if (event.type === "session_ended") this.busy.delete(taskId);
    const completed = event.type === "turn_ended" && event.outcome === "completed";
    const terminalClaude = snapshot.execution.method === "claude";
    if (completed && terminalClaude) {
      const file = await this.options.probe(snapshot, this.abort.signal, true).catch(() => null);
      if (file === null || file.state === "busy" || this.options.live(session).running) {
        this.busy.set(taskId, observation);
        this.watchBusy();
        return;
      }
    }
    const inspectMcpDenial = completed && snapshot.reviewKind === undefined &&
      (terminalClaude || snapshot.execution.method === "claude_api") &&
      snapshot.launch?.inputAtMs !== undefined && snapshot.launch.text !== undefined;
    const mcpResult = inspectMcpDenial
      ? await this.options.probe(snapshot, this.abort.signal).catch(() => null)
      : undefined;
    const codexUsage = snapshot.execution.method === "codex" && event.type === "turn_ended" &&
      event.outcome === "failed" && event.error === "codex_usage_limit";
    const reset = codexUsage ? await this.options.readCodexUsageLimitResetAt?.().catch(() => undefined) : undefined;
    const now = this.clock.now();
    await queue.updateSessionTask(taskId, attempt, (task, settings) => {
      if (task.sessionName !== session || (conversationId !== undefined && task.sessionId !== conversationId)) return null;
      if (event.type === "conversation_opened") return transitionTask(task, { type: "mark_seen" }, now);
      if (isTaskResultReview(task)) return null;
      if (event.type === "session_ended" && event.reason === "retired" &&
          (task.status === "starting" || task.status === "running" || task.status === "attention" ||
            (task.status === "deferred" && (task.reason?.code === "usage_limit" || task.reason?.code === "retry_wait")))) {
        return transitionTask(task, { type: "cancel" }, now);
      }
      if (task.status !== "running" && task.status !== "attention" &&
          !(task.status === "deferred" && task.reason?.code === "usage_limit")) return null;
      if (task.launch?.inputAtMs !== undefined && observation.atMs < task.launch.inputAtMs) return null;
      const failedAtMs = task.reason?.values?.failedAtMs;
      if (task.execution.method === "codex" && task.status === "deferred" && task.reason?.code === "usage_limit" &&
          ((typeof failedAtMs === "number" && observation.atMs <= failedAtMs) || event.type === "session_ended")) return null;
      if (isTaskMcpBlocked(task) || (task.attention?.code === "result_uncertain" && task.endedAtMs !== undefined)) return null;
      if (event.type === "message_delivered") {
        if (task.launch === undefined || task.launch.sendId !== event.clientMessageId || task.launch.phase === "sent") return null;
        const running = asRunning(task, now);
        return running === null ? null : { ...running, pendingDeliveryRecovery: undefined,
          launch: { ...task.launch, phase: "sent", turnAttempt: attempt } };
      }
      // 利用者の別のターンで、不明だった配送や他所での起動を解決したことにしない。
      if (task.attention?.code === "held_externally" || task.attention?.code === CODEX_START_UNCERTAIN ||
          (task.attention?.code === "delivery_uncertain" && task.launch?.phase !== "sent")) return null;
      switch (event.type) {
        case "turn_started":
          // Codex の処理中は送信確認前に立つ。手動続行は実際の turn/started で確認する。
          if (task.execution.method === "codex" && task.status === "deferred") return null;
          return asRunning(task, now);
        case "codex_turn_started": return task.execution.method === "codex" ? asRunning(task, now) : null;
        case "turn_ended":
          if (event.outcome === "completed") return observedCompletion(task, now, mcpResult);
          if (event.outcome === "interrupted") return transitionTask(task, { type: "cancel" }, now);
          if (event.error === "rate_limit" && task.execution.method === "claude") return usageWait(task, now);
          if (codexUsage) {
            if (task.execution.method !== "codex") return null;
            if (task.sessionName !== undefined && task.sessionId !== undefined) return codexUsageWait(task, now, observation.atMs, reset);
          }
          if (event.error === "api_agent_failed") return null; // 終了理由は同じ判定点から届く api_agent_ended を使う。
          return failed(task, settings, event.error ?? "turn_failed", now);
        case "api_agent_ended":
          if (event.outcome === "success" && event.error === undefined) return null; // 既存の 3 秒待ちで completed が届く。
          if (budgetReached(event.outcome, event.error)) {
            return transitionTask(task, { type: "defer", reason: { code: "budget_reached",
              values: { kind: event.error === "budget_exhausted" ? "conversation" : event.outcome === "max_turns_reached" ? "turns" : "turn" },
            }, outcome: "budget_reached" }, now);
          }
          if (event.outcome === "result_unknown") return unknownEndedResult(task, now);
          if (event.outcome === "interrupted") return transitionTask(task, { type: "cancel" }, now);
          return failed(task, settings, event.failureKind ?? (event.error === "worker_failed" ? "api_agent_failed" : event.error ?? "api_agent_failed"), now);
        case "usage_limit": return event.state === "waiting" ? usageWait(task, now, usageLimitResetAt(event.resumeAt, observation.atMs))
          : event.state === "resumed" ? transitionTask(task, { type: "usage_resumed" }, now) : null;
        case "question_asked":
        case "question_resolved":
        case "approval_requested":
        case "approval_resolved":
          return this.updateWait(task, event, now);
        case "session_ended":
          return failed(task, settings, "session_ended", now);
      }
    });
  }

  private updateWait(task: Task, event: Extract<ChatSessionObservation["event"], {
    type: "question_asked" | "question_resolved" | "approval_requested" | "approval_resolved";
  }>, now: number): Task | null {
    let waits = this.waits.get(task.id);
    if (waits?.attempt !== task.attempt) {
      waits = { attempt: task.attempt, approvals: new Set(), questions: new Set() };
      this.waits.set(task.id, waits);
    }
    if (event.type === "question_asked") waits.questions.add(event.questionId);
    if (event.type === "approval_requested") waits.approvals.add(event.approvalId);
    if (event.type === "question_resolved") waits.questions.delete(event.questionId);
    if (event.type === "approval_resolved") waits.approvals.delete(event.approvalId);
    if (waits.questions.size > 0) return attention(task, "question", now);
    if (waits.approvals.size > 0) return attention(task, "approval", now);
    if ((event.type === "question_resolved" && task.attention?.code === "question") ||
        (event.type === "approval_resolved" && task.attention?.code === "approval")) return asRunning(task, now);
    return null;
  }

  private watchBusy(): void {
    if (this.abort.signal.aborted || this.busyTimer !== undefined) return;
    this.busyTimer = this.clock.timer(BUSY_RECHECK_MS, () => {
      this.busyTimer = undefined;
      const pending = [...this.busy.values()];
      this.busy.clear();
      for (const event of pending) this.enqueue(event);
    });
  }

  async restore(task: Readonly<Task>, signal: AbortSignal, settings: Readonly<TaskSettings> = defaultTaskSettings()): Promise<Task | null> {
    const now = this.clock.now();
    if (task.execution.method === "api_single") {
      return task.status === "starting" ? transitionTask(task, { type: "requeue_start" }, now) : unknownEndedResult(task, now);
    }
    const launch = task.launch;
    if (task.status === "starting" && (launch?.phase !== "sent" || launch.turnAttempt !== task.attempt)) {
      // Codex の作成応答は、再開ポートで台帳の試行 ID と突き合わせる。
      const meta = task.execution.method !== "codex" && launch?.phase === "starting" && launch.requested && !task.retryFromScratch
        ? await this.options.metadata(launch.name) : undefined;
      const restored = meta === undefined ? task : {
        ...task, sessionName: meta.name, sessionId: meta.id,
        launch: { ...launch!, phase: "started" as const },
      };
      return transitionTask(restored, { type: "requeue_start" }, now);
    }
    if (isTaskMcpBlocked(task) || task.attention?.code === "held_externally" || task.attention?.code === "delivery_uncertain" ||
      task.attention?.code === CODEX_START_UNCERTAIN) return null;
    const live = task.sessionName === undefined ? { running: false } : this.options.live(task.sessionName);
    const running = asRunning(task, now);
    if (running === null) return null;
    if (live.questionId !== undefined) return attention(running, "question", now);
    const file = await this.options.probe(task, signal);
    if (!live.running && (live.apiError === "auto_mode_unchecked" || live.apiError === "account_switch_required") && (!launch?.feedback || file.recorded)) {
      return failed(running, settings, live.apiError, now);
    }
    if (file.approvalId !== undefined) return attention(running, "approval", now);
    if (file.state === "waiting" && task.attention?.code === "question") return attention(running, "question", now);
    const failedAtMs = task.reason?.values?.failedAtMs;
    if (task.execution.method === "codex" && task.status === "deferred" && task.reason?.code === "usage_limit" &&
        typeof failedAtMs === "number" && !live.running && file.exists &&
        (file.latestUserAtMs ?? 0) <= failedAtMs && (file.terminal?.atMs ?? 0) <= failedAtMs) {
      // 終端の保存が遅れても、台帳で確定した待機と回復時刻を古い rollout で上書きしない。
      return null;
    }
    if (file.state === "busy") {
      // Codex の処理は旧 hub の controller と一緒に終わる。rollout に開始だけ残っても生存の根拠にしない。
      return task.execution.method === "codex" && !live.running ? failed(running, settings, "session_ended", now) : running;
    }
    if (live.running && (task.execution.method !== "claude" || file.state !== "idle" || !file.replied)) return running;
    if (launch?.feedback && !file.recorded) return unknownEndedResult(running, now);
    if (!launch?.feedback && budgetReached(live.apiOutcome, live.apiError)) {
      return transitionTask(running, { type: "defer", reason: { code: "budget_reached" }, outcome: "budget_reached" }, now);
    }
    if (!launch?.feedback && live.apiOutcome === "interrupted") return transitionTask(running, { type: "cancel" }, now);
    if (live.apiOutcome === "success" && (!launch?.feedback || file.recorded && file.replied)) {
      return observedCompletion(running, now, file);
    }
    if (!launch?.feedback && (live.apiOutcome === "result_unknown" || (live.apiUnconfirmed ?? 0) > 0)) return unknownEndedResult(running, now);
    if (file.terminal?.outcome === "interrupted") return transitionTask(running, { type: "cancel" }, now);
    if (file.terminal?.outcome === "failed") {
      if (task.execution.method === "claude" && file.terminal.error === "rate_limit") return usageWait(task, now);
      if (task.execution.method === "codex" && task.sessionName !== undefined && task.sessionId !== undefined &&
          file.terminal.error === "codex_usage_limit") {
        const reset = await this.options.readCodexUsageLimitResetAt?.().catch(() => undefined);
        return codexUsageWait(task, now, file.terminal.atMs ?? now, reset);
      }
      return failed(running, settings, file.terminal.error ?? "turn_failed", now);
    }
    if (task.status === "deferred" && task.reason?.code === "usage_limit" && !file.replied && (file.exists || file.state !== "not_running")) return null;
    if (task.reviewKind === undefined && file.mcpBlockedByAutoMode) return mcpBlocked(running, now);
    if (file.replied || file.terminal?.outcome === "completed") return observedCompletion(running, now, file);
    if (!file.exists && file.state === "not_running") {
      return transitionTask(running, { type: "fail", failure: { code: "session_missing", attempt: task.attempt, atMs: now } }, now);
    }
    return attention(running, "result_uncertain", now);
  }
}
