import { CODEX_SESSION_START_TIMEOUT_MS, CODEX_START_UNCERTAIN } from "../codex/threadStart.js";
import { cacheTaskProjects, resolveTaskProject } from "./project.js";
import { ADMISSION_INTERVAL_MS, AutomaticCapacity, type AdmissionSample, type AutomaticSlots, type SampleAdmission } from "./admission.js";
import { pruneExpiredTasks } from "./retention.js";
import { planTaskFailure, taskRetryAtMs, type TaskFailureDisposition } from "./retry.js";
import { countTaskSlots, isTurnAttention, isWaitingForTaskStart, selectNextTask, taskPauseReason, type ManualSlotUsage } from "./scheduler.js";
import { codexUsageResumeAtMs, hasUnconfirmedTaskDelivery, isUserConversationAttempt, transitionTask } from "./state.js";
import { taskUsageResumeLaunch } from "./conversation.js";
import { taskNeedsWorktreeCreation, type Task, type TaskLaunchRecord, type TaskResultInfo, type TaskSettings } from "./types.js";

const START_TIMEOUT_MS = 60_000;
const DELIVERY_TIMEOUT_MS = 120_000;
const MAX_TIMER_MS = 2_147_483_647;

export interface TaskClock {
  now(): number;
  timer(delayMs: number, callback: () => void): () => void;
}

export const systemTaskClock: TaskClock = {
  now: Date.now,
  timer(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export type StartedSession = Pick<Task, "sessionName" | "sessionId" | "worktreePath">;
export interface TaskStartContext {
  signal: AbortSignal;
  inheritedWorktreePath?: string;
  inheritedWorktreeTask?: Readonly<Task>;
  /** 最初の入力を渡す直前に呼ぶ。false なら入力せず戻る。 */
  beginDelivery(): boolean;
  checkpoint(record: TaskLaunchRecord, session?: StartedSession): Promise<boolean>;
}

export type TaskStartResult =
  | ({ kind: "started" } & StartedSession)
  | ({ kind: "attention"; code: "delivery_uncertain" | "held_externally" | typeof CODEX_START_UNCERTAIN } & StartedSession)
  | { kind: "failed"; code: string; disposition: TaskFailureDisposition; deliveryRejected?: true }
  | { kind: "deferred"; code: "budget_reached" | "usage_limit" }
  | { kind: "cancelled" }
  | { kind: "single" }
  | { kind: "requeue" };

export type SingleTaskOutcome =
  | { kind: "finished" | "incomplete"; result: TaskResultInfo }
  | { kind: "failed"; code: string }
  | { kind: "uncertain" | "cancelled" };

export interface TaskConversationPort {
  start(task: Readonly<Task>, options: TaskStartContext): Promise<TaskStartResult>;
  stop(task: Readonly<Task>, signal: AbortSignal, verifyConversation?: boolean): Promise<boolean>;
  prepareManualCompletion?(task: Readonly<Task>, signal: AbortSignal): Promise<
    { worktreePath: string | undefined } | { error: "task_conversation_busy" | "invalid_state" }>;
}

export interface TaskProcessingSession {
  name: string;
  cwd?: string;
}

interface DriverOptions {
  clock: TaskClock;
  isPaused(): Promise<boolean>;
  isHostReplacing?: () => boolean;
  recovering?: () => boolean;
  mergeUsesSlot(task: Task): boolean;
  processingSessions?: () => readonly TaskProcessingSession[];
  sampleAdmission?: SampleAdmission;
  runSingle?: (task: Readonly<Task>, signal: AbortSignal) => Promise<SingleTaskOutcome>;
  claudePlanWaits?: () => readonly (number | undefined)[];
  resolveProject: typeof resolveTaskProject;
  conversations?: TaskConversationPort;
  random?: () => number;
  ledger(): { tasks: readonly Task[]; settings: TaskSettings };
  reviewSchedules?: (nowMs: number) => Promise<void>;
  nextScheduleMs?: () => number | undefined;
  serial<T>(operation: () => Promise<T>): Promise<T>;
  save(tasks: Task[]): Promise<void>;
  changed(): void;
  logFailure(area: string, error: unknown): void;
  cancelling(taskId: string): boolean;
}

interface TaskLaunch {
  task: Task;
  startNow?: boolean;
  inheritedWorktreePath?: string;
  inheritedWorktreeTask?: Readonly<Task>;
  abort: AbortController;
  deliveryBegun: boolean;
  result: Promise<void>;
}

export class TaskQueueDriver {
  private readonly resolveManualProject: typeof resolveTaskProject;
  private processingProjects: ReadonlyMap<string, string | undefined> = new Map();
  private pauseFile = false;
  private hostReplacing = false;
  private closing = false;
  private closed = false;
  private reviewTimer?: () => void;
  private timeTimer?: () => void;
  private reviewing = false;
  private reviewAgain = false;
  private viewKey?: string;
  private launch?: TaskLaunch;
  private unsavedLaunch?: { flight: TaskLaunch; result: TaskStartResult };
  private admission: AdmissionSample = {};
  private capacity = new AutomaticCapacity();
  private automatic?: AutomaticSlots;
  private readonly singleRuns = new Map<string, { abort: AbortController; settled: Promise<void> }>();
  private readonly singleResults = new Map<string, { attempt: number; result: SingleTaskOutcome }>();

  constructor(private readonly options: DriverOptions) {
    this.resolveManualProject = cacheTaskProjects(options.resolveProject, () => options.clock.now());
  }

  async readPauseFile(): Promise<void> {
    try {
      this.pauseFile = await this.options.isPaused();
    } catch (error) {
      this.pauseFile = true;
      this.options.logFailure("停止ファイル", error);
    }
  }

  view(tasks: readonly Task[], settings: TaskSettings, nowMs = this.options.clock.now()) {
    const usage = this.slotUsage(tasks, settings, nowMs);
    const switches = { pauseFile: this.pauseFile, hostReplacing: this.hostReplacing || this.closing };
    const automatic = settings.globalLimitMode === "auto" ? this.automatic ??
      (tasks.some(isWaitingForTaskStart) ? { limit: 0, reason: "measuring" } : { limit: 1, reason: "idle" }) : undefined;
    const decision = selectNextTask({ tasks, settings, nowMs, usage, switches, admission: this.admission, automatic,
      claudeWaits: this.options.claudePlanWaits?.() });
    if (decision.next !== undefined && (this.launch !== undefined || tasks.some((task) => task.status === "starting"))) {
      decision.reasons.set(decision.next.id, { code: "queue_order" });
    }
    return { ...decision, usage, automatic, pauseReason: taskPauseReason(settings, switches) };
  }

  requestReview(): void {
    if (this.closing) return;
    if (this.reviewing) {
      this.reviewAgain = true;
      return;
    }
    this.reviewTimer ??= this.options.clock.timer(0, () => {
      this.reviewTimer = undefined;
      this.reviewing = true;
      void this.review().catch((error) => this.options.logFailure("見直し", error)).finally(() => {
        this.reviewing = false;
        if (this.reviewAgain) {
          this.reviewAgain = false;
          this.requestReview();
        }
      });
    });
  }

  private async sampleProcessingProjects(): Promise<ReadonlyMap<string, string | undefined>> {
    const taskSessions = this.taskSessionNames(this.options.ledger().tasks);
    const sessions = (this.options.processingSessions?.() ?? []).filter(({ name }) => !taskSessions.has(name));
    const projectByCwd = new Map<string, string>();
    const entries = [...new Set(sessions.flatMap(({ cwd }) => cwd === undefined ? [] : [cwd]))];
    // 多数の会話を戻す起動直後でも、同時に起こす Git 子プロセスを抑える。
    for (let offset = 0; offset < entries.length; offset += 4) {
      await Promise.all(entries.slice(offset, offset + 4).map(async (cwd) => {
        try {
          const { path } = await this.resolveManualProject(cwd);
          projectByCwd.set(cwd, path);
        } catch (error) {
          this.options.logFailure("処理中の会話のプロジェクト解決", error);
        }
      }));
      if (this.closing) break;
    }
    return new Map(sessions.map(({ name, cwd }) => [name, cwd === undefined ? undefined : projectByCwd.get(cwd)]));
  }

  private taskSessionNames(tasks: readonly Task[]): Set<string | undefined> {
    return new Set(tasks.filter((task) =>
      task.status === "starting" || task.status === "running" || isTurnAttention(task) || this.options.mergeUsesSlot(task) ||
      (task.status === "deferred" && task.reason?.code === "usage_limit")).map((task) => task.sessionName));
  }

  private slotUsage(tasks: readonly Task[], settings: TaskSettings, nowMs: number) {
    // 測定中に会話がタスクや取り込みへ移ったときも手動会話と二重に数えない。
    const taskSessions = this.taskSessionNames(tasks);
    const projectBySession = new Map<string, string | undefined>();
    const byProject = new Map<string, number>();
    for (const [name, project] of this.processingProjects) {
      if (taskSessions.has(name)) continue;
      projectBySession.set(name, project);
      if (project !== undefined) byProject.set(project, (byProject.get(project) ?? 0) + 1);
    }
    const manual: ManualSlotUsage = { total: projectBySession.size, byProject, projectBySession };
    return { tasks: countTaskSlots(tasks, settings, nowMs, this.options.mergeUsesSlot), manual };
  }

  private async review(): Promise<void> {
    const input = this.options.ledger();
    const waiting = input.tasks.filter(isWaitingForTaskStart);
    const [processingProjects, , sample] = await Promise.all([
      this.sampleProcessingProjects(), this.readPauseFile(),
      waiting.length > 0 ? this.options.sampleAdmission?.(waiting, input.settings, this.options.clock.now()).catch((error) => {
        this.options.logFailure("開始条件の測定", error);
        return {};
      }) : undefined,
    ]);
    await this.options.serial(async () => {
      if (this.closing) return;
      this.hostReplacing = this.options.isHostReplacing?.() === true;
      if (this.hostReplacing) this.abortUndeliveredLaunch();
      this.processingProjects = processingProjects;
      if (this.unsavedLaunch !== undefined) {
        await this.finishLaunch(this.unsavedLaunch.flight, this.unsavedLaunch.result);
        this.unsavedLaunch = undefined;
      }
      const nowMs = this.options.clock.now();
      let scheduleRetryMs: number | undefined;
      try {
        await this.saveSingleResults(nowMs);
        this.admission = this.options.ledger().settings === input.settings ? sample ?? {} : {};
        if (!this.options.recovering?.()) await this.options.reviewSchedules?.(nowMs);
      }
      catch (error) {
        this.options.logFailure("繰り返しの見直し", error);
        scheduleRetryMs = nowMs + 60_000;
      }
      const { tasks, settings } = this.options.ledger();
      this.admission = settings === input.settings ? sample ?? {} : {};
      if (settings.globalLimitMode === "auto") {
        const usage = this.slotUsage(tasks, settings, nowMs);
        const used = usage.tasks.total + (settings.countManualSessions ? usage.manual.total : 0);
        this.automatic = this.admission.host === undefined ? undefined :
          this.capacity.measure(this.admission.host, settings.globalLimit, used, nowMs);
      } else {
        if (this.automatic !== undefined) this.capacity = new AutomaticCapacity();
        this.automatic = undefined;
      }
      const expired = pruneExpiredTasks(tasks, nowMs);
      let due = false;
      const updated = expired.tasks.map((task) => {
        const next = transitionTask(task, { type: "retry_due" }, nowMs);
        if (next !== null) due = true;
        return next ?? task;
      });
      // 保存が失敗した場合も、周期 tick から再度見直せるようにする。
      this.armTimeTimer(updated, settings, nowMs, scheduleRetryMs);
      if (due || expired.removedIds.length > 0) await this.options.save(updated);

      const view = this.view(updated, settings, nowMs);
      const manual = view.usage.manual;
      const key = JSON.stringify([
        view.usage.tasks.total, [...view.usage.tasks.byProject].sort(),
        settings.countManualSessions ? [manual.total, [...manual.byProject].sort()] : null,
        view.pauseReason, view.automatic, [...view.reasons],
      ]);
      if (key !== this.viewKey) {
        this.viewKey = key;
        this.options.changed();
      }
      const task = view.next;
      if (task === undefined || (task.execution.method !== "api_single" && this.options.conversations === undefined) || this.launch !== undefined ||
          updated.some((entry) => entry.status === "starting") || this.stoppingHost() || this.options.recovering?.() ||
          this.options.cancelling(task.id)) return;
      if (this.options.sampleAdmission !== undefined &&
          (settings.globalLimitMode === "auto" || (settings.minPlanRemainingPercent ?? 0) > 0 ||
            (settings.dailyBudgetUsd ?? 0) > 0) &&
          (settings !== input.settings || !waiting.some((candidate) => candidate.id === task.id && tasks.includes(candidate)))) {
        // 測定中に追加・編集されたタスクには、それ以前の測定値で開始を許可しない。
        this.requestReview();
        return;
      }

      const starting = transitionTask(task, { type: "start" }, nowMs)!;
      const resumingUsage = codexUsageResumeAtMs(task) !== undefined;
      if (resumingUsage) {
        starting.launch = taskUsageResumeLaunch(starting, task.reason?.values?.failedAtMs, nowMs);
        // 利用枠の回復後の続きは、止まっていた試行と同じ扱いにする。利用者の発言から始まった試行なら、結果は利用者が確認する。
        if (isUserConversationAttempt(task)) starting.userTurnAttempt = starting.attempt;
      }
      const inherited = this.inheritedWorktree(task, updated);
      await this.options.save(updated.map((entry) => entry.id === task.id ? starting : entry));
      this.capacity.started(nowMs);
      if (this.stoppingHost()) {
        // starting の保存中に終了が始まった場合も、会話の窓口へ渡す前に予約を戻す。
        const queued = resumingUsage ? task : { ...transitionTask(starting, { type: "requeue_start" }, nowMs)!, startNow: task.startNow };
        await this.options.save(updated.map((entry) => entry.id === task.id ? queued : entry));
        return;
      }
      // 実行は直列化の区画から出しておく。起動先の engine は同じ hub に要求を返せる。
      this.runLaunch(starting, inherited, task.startNow);
    });
  }

  private inheritedWorktree(task: Task, tasks: readonly Task[]): Pick<TaskLaunch, "inheritedWorktreePath" | "inheritedWorktreeTask"> {
    const id = task.inheritWorktreeFrom;
    if (id == null || task.crossProjectDependencyIds?.includes(id)) return {};
    const source = tasks.find((entry) => entry.id === id && entry.project.path === task.project.path);
    return {
      inheritedWorktreeTask: source,
      inheritedWorktreePath: source?.worktreePath ?? task.removedDependencies?.find((entry) => entry.taskId === id)?.worktreePath,
    };
  }

  private armTimeTimer(tasks: readonly Task[], settings: TaskSettings, nowMs: number, scheduleRetryMs?: number): void {
    this.timeTimer?.();
    this.timeTimer = undefined;
    const nextScheduleMs = scheduleRetryMs ?? this.options.nextScheduleMs?.();
    let nearest = nextScheduleMs !== undefined && nextScheduleMs > nowMs ? nextScheduleMs : Infinity;
    if (this.admission.budget !== undefined && this.admission.budget.resetAtMs > nowMs) {
      nearest = Math.min(nearest, this.admission.budget.resetAtMs);
    }
    for (const at of this.options.claudePlanWaits?.() ?? []) {
      if (at !== undefined && at > nowMs) nearest = Math.min(nearest, at);
    }
    for (const task of tasks) {
      let at: number | undefined;
      if (task.status === "queued" && !task.startNow) at = task.notBeforeMs;
      if (task.status === "deferred") at = taskRetryAtMs(task.reason);
      if (task.status === "deferred" && task.reason?.code === "usage_limit" && typeof task.reason.values?.atMs === "number") {
        at = task.reason.values.atMs;
      }
      if (isTurnAttention(task) && settings.yieldAttentionSlots && task.attention !== undefined) {
        at = task.attention.sinceMs + settings.attentionTimeoutMs;
      }
      if (at !== undefined && at > nowMs) nearest = Math.min(nearest, at);
    }
    if ((settings.globalLimitMode === "auto" || (settings.minPlanRemainingPercent ?? 0) > 0 ||
        (settings.dailyBudgetUsd ?? 0) > 0) && tasks.some(isWaitingForTaskStart)) {
      nearest = Math.min(nearest, nowMs + ADMISSION_INTERVAL_MS);
    }
    if (nearest !== Infinity) {
      const wait = Math.max(0, nearest - this.options.clock.now());
      this.timeTimer = this.options.clock.timer(Math.min(wait, MAX_TIMER_MS), () => {
        this.timeTimer = undefined;
        this.requestReview();
      });
    }
  }

  private stoppingHost(): boolean {
    return this.closing || this.options.isHostReplacing?.() === true;
  }

  private runLaunch(task: Task, inherited: Pick<TaskLaunch, "inheritedWorktreePath" | "inheritedWorktreeTask">, startNow: boolean | undefined): void {
    const flight: TaskLaunch = { task, ...inherited, startNow, abort: new AbortController(), deliveryBegun: false, result: Promise.resolve() };
    this.launch = flight;
    flight.result = Promise.resolve().then(() => this.startWithDeadline(flight)).then((result) => this.options.serial(async () => {
      try { await this.finishLaunch(flight, result); }
      catch (error) {
        if (!this.closed) this.unsavedLaunch = { flight, result };
        throw error;
      }
    })).catch((error) => this.options.logFailure("起動結果", error)).finally(() => {
      if (this.launch === flight) this.launch = undefined;
      if (this.unsavedLaunch === undefined) this.requestReview();
    });
  }

  private async startWithDeadline(flight: TaskLaunch): Promise<TaskStartResult> {
    const { options } = this;
    const signal = flight.abort.signal;
    let cancelTimeout: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    let setDeadline: ((waitMs: number) => void) | undefined;
    const beginDelivery = (): boolean => {
      if (signal.aborted || this.stoppingHost() || options.cancelling(flight.task.id)) return false;
      const current = options.ledger().tasks.find((task) => task.id === flight.task.id);
      if (current?.status !== "starting" || current.attempt !== flight.task.attempt) return false;
      flight.deliveryBegun = true;
      // chat と同じ配送待ちと受領照会の時間を、起動の時間と別に確保する。
      setDeadline?.(DELIVERY_TIMEOUT_MS);
      return true;
    };
    if (this.stoppingHost() || signal.aborted) return { kind: "requeue" };
    if (flight.task.execution.method === "api_single") {
      return this.options.runSingle === undefined ? { kind: "failed", code: "unavailable", disposition: "permanent" } : { kind: "single" };
    }
    const freshCodex = flight.task.execution.method === "codex" && flight.task.sessionId === undefined;
    const failedStart = (code: string): TaskStartResult => {
      if (flight.deliveryBegun) return { kind: "attention", code: "delivery_uncertain" };
      const current = options.ledger().tasks.find((task) => task.id === flight.task.id);
      if (freshCodex && current?.launch?.phase === "starting" && current.launch.requested) {
        return { kind: "attention", code: CODEX_START_UNCERTAIN };
      }
      return { kind: "failed", code, disposition: "retryable" };
    };
    try {
      return await Promise.race([
        Promise.resolve().then(() => options.conversations!.start(structuredClone(flight.task), {
          signal, inheritedWorktreePath: flight.inheritedWorktreePath, beginDelivery,
          inheritedWorktreeTask: flight.inheritedWorktreeTask,
          checkpoint: (record, session) => this.checkpoint(flight, record, session),
        })),
        new Promise<TaskStartResult>((resolve) => {
          onAbort = () => resolve({ kind: "requeue" });
          signal.addEventListener("abort", onAbort, { once: true });
          // アプリと同じ worktree 作成には 150 秒の別予算を与える。
          const workspaceMs = taskNeedsWorktreeCreation(flight.task) ? 150_000 : 0;
          setDeadline = (waitMs) => {
            cancelTimeout?.();
            cancelTimeout = options.clock.timer(waitMs, () => {
              resolve(failedStart("start_timeout"));
              flight.abort.abort();
            });
          };
          const startupMs = freshCodex ? CODEX_SESSION_START_TIMEOUT_MS + 30_000 : START_TIMEOUT_MS;
          setDeadline(startupMs + workspaceMs + (flight.task.reopenWorktree !== undefined ? 120_000 : 0));
        }),
      ]);
    } catch (error) {
      options.logFailure("会話の起動", error);
      flight.abort.abort();
      return failedStart("start_failed");
    } finally {
      cancelTimeout?.();
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  private checkpoint(flight: TaskLaunch, record: TaskLaunchRecord, session?: StartedSession): Promise<boolean> {
    return this.options.serial(async () => {
      if (this.closed || (flight.abort.signal.aborted && record.phase !== "sent")) return false;
      if (!flight.deliveryBegun && this.stoppingHost()) return false;
      const { tasks } = this.options.ledger();
      const task = tasks.find((entry) => entry.id === flight.task.id);
      if (task?.status !== "starting" || task.attempt !== flight.task.attempt) return false;
      await this.options.save(tasks.map((entry) => entry === task ? {
        ...task, ...session, launch: record, retryFromScratch: undefined,
        pendingDeliveryRecovery: record.phase === "sent" ? undefined : task.pendingDeliveryRecovery,
      } : entry));
      return true;
    });
  }

  private async finishLaunch(flight: TaskLaunch, result: TaskStartResult): Promise<void> {
    if (this.closed) return;
    const { tasks, settings } = this.options.ledger();
    const task = tasks.find((entry) => entry.id === flight.task.id);
    if (task?.status !== "starting" || task.attempt !== flight.task.attempt) return;
    const nowMs = this.options.clock.now();
    const recoveringTaggedDelivery = flight.task.exclusiveTag !== undefined && hasUnconfirmedTaskDelivery(flight.task);
    const receiptStored = task.launch?.phase === "sent" && task.launch.turnAttempt === task.attempt;
    let next: Task | null;
    if (receiptStored) {
      // 受領照合では新規送信を始めない。終了の合図が先に届いても、受領済みなら実行中として引き継ぐ。
      // 送る前に許可モードをそろえ終えているので、切り替えの印も消す。
      next = transitionTask({ ...task, reopenPermissionMode: undefined }, { type: "started" }, nowMs);
    } else if (!flight.deliveryBegun && (this.stoppingHost() || (result.kind === "requeue" && this.options.cancelling(task.id)))) {
      next = transitionTask(task, { type: "requeue_start" }, nowMs);
      if (next !== null) next = { ...next, startNow: flight.startNow };
    } else if (result.kind === "single") {
      next = transitionTask(task, { type: "started" }, nowMs);
    } else if (result.kind === "started" || result.kind === "attention" || (result.kind === "requeue" && flight.deliveryBegun)) {
      const session = result.kind === "requeue" ? task : {
        ...task, sessionName: result.sessionName ?? task.sessionName, sessionId: result.sessionId ?? task.sessionId,
        worktreePath: "worktreePath" in result ? result.worktreePath : task.worktreePath,
      };
      next = result.kind === "started"
        ? transitionTask({ ...session, retryFromScratch: undefined, reopenPermissionMode: undefined }, { type: "started" }, nowMs)
        : transitionTask(session, { type: "needs_attention", attention: {
          code: result.kind === "attention" ? result.code : "delivery_uncertain", sinceMs: nowMs,
        } }, nowMs);
    } else if (result.kind === "deferred") {
      next = transitionTask(task, { type: "defer", reason: { code: result.code },
        ...(result.code === "budget_reached" ? { outcome: result.code } : {}) }, nowMs);
    } else if (result.kind === "cancelled") {
      next = transitionTask(task, { type: "cancel" }, nowMs);
    } else {
      const failure = result.kind === "failed" ? this.failure(task, settings, result.code, result.disposition, nowMs)
        : this.failure(task, settings, "start_failed", "retryable", nowMs);
      // 受領を照合できない間はタグを保持し、本文を渡さず拒否したことが確定した場合は失敗にする。
      const deliveryRejected = result.kind === "failed" && result.deliveryRejected === true;
      next = recoveringTaggedDelivery && failure.type === "fail" && !deliveryRejected
        ? transitionTask(task, { type: "needs_attention", attention: { code: "delivery_uncertain", sinceMs: nowMs } }, nowMs)
        : transitionTask(task, failure, nowMs);
    }
    if (next !== null) {
      await this.options.save(tasks.map((entry) => entry.id === task.id ? next : entry));
      if (result.kind === "single" && next.status === "running") this.startSingle(next);
    }
  }

  async cancelSingle(taskId: string): Promise<boolean> {
    const run = this.singleRuns.get(taskId);
    run?.abort.abort();
    await run?.settled;
    return true;
  }

  private startSingle(task: Task): void {
    const abort = new AbortController();
    const settled = Promise.resolve().then(() => {
      if (this.stoppingHost() || this.options.cancelling(task.id)) abort.abort();
      return this.options.runSingle!(task, abort.signal);
    })
      .catch((): SingleTaskOutcome => ({ kind: "uncertain" }))
      .then((result) => {
        this.singleResults.set(task.id, { attempt: task.attempt,
          result: this.closing && result.kind === "cancelled" ? { kind: "uncertain" } : result });
      })
      .finally(() => { this.singleRuns.delete(task.id); this.requestReview(); });
    this.singleRuns.set(task.id, { abort, settled });
  }

  private async saveSingleResults(now: number): Promise<void> {
    for (const [id, { attempt, result }] of this.singleResults) {
      if (this.options.cancelling(id)) continue;
      const { tasks } = this.options.ledger();
      const task = tasks.find((entry) => entry.id === id);
      if (task?.attempt === attempt && task.status === "running") {
        const next = result.kind === "finished" ? { ...transitionTask(task, { type: "complete" }, now)!, result: result.result }
          : result.kind === "incomplete" ? { ...task, status: "attention" as const, outcome: "budget_reached" as const,
            attention: { code: "self_review", sinceMs: now }, endedAtMs: now, result: result.result,
            reviewNote: (result.result.replyText ?? result.result.replyPreview)
              ? "出力が上限に達しました。途中までの回答を確認してください。"
              : "本文が出る前に出力の上限に達しました。" }
          : result.kind === "failed" ? transitionTask(task, { type: "fail", failure: { code: result.code, atMs: now, attempt } }, now)!
          : result.kind === "cancelled" ? transitionTask(task, { type: "cancel" }, now)!
          : { ...task, status: "attention" as const, attention: { code: "result_uncertain", sinceMs: now }, endedAtMs: now };
        await this.options.save(tasks.map((entry) => entry.id === id ? next : entry));
      }
      this.singleResults.delete(id);
    }
  }

  private failure(task: Task, settings: TaskSettings, code: string, disposition: TaskFailureDisposition, atMs: number) {
    return planTaskFailure({
      failure: { code, attempt: task.attempt, atMs }, disposition,
      retryCount: task.retryCount, retryLimit: settings.retryLimit, random: this.options.random,
    });
  }

  private abortUndeliveredLaunch(): void {
    if (this.launch?.deliveryBegun === false) this.launch.abort.abort();
  }

  beginShutdown(): void {
    this.closing = true;
    this.reviewTimer?.();
    this.timeTimer?.();
    this.abortUndeliveredLaunch();
    for (const run of this.singleRuns.values()) run.abort.abort();
  }

  async finishShutdown(timeoutMs: number): Promise<void> {
    let cancel: (() => void) | undefined;
    try {
      const running = Array.from(this.singleRuns.values(), (run) => run.settled);
      if (this.launch !== undefined) running.push(this.launch.result);
      if (running.length > 0) await Promise.race([
        Promise.allSettled(running),
        new Promise<void>((resolve) => { cancel = this.options.clock.timer(timeoutMs, resolve); }),
      ]);
      await this.options.serial(async () => {
        try { await this.saveSingleResults(this.options.clock.now()); }
        catch (error) { this.options.logFailure("終了時の API 単発結果", error); }
        const pending = this.unsavedLaunch;
        if (pending === undefined) return;
        try { await this.finishLaunch(pending.flight, pending.result); }
        catch (error) { this.options.logFailure("終了時の起動結果", error); }
      });
    } finally {
      cancel?.();
      this.closed = true;
      this.launch?.abort.abort();
    }
  }
}
