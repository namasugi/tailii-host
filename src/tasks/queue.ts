import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { realpath } from "node:fs/promises";
import { folderAllowed, loadBotConfig } from "../commands/chat/chatState.js";
import type { TaskSessionIndex } from "../hub/hubProtocol.js";
import { ProtocolDecodeError } from "../protocol/common.js";
import type { TaskExecutionSelection, TaskPutFields, TaskQueueMessage } from "../protocol/taskMessages.js";
import { decodeTaskSchedule, decodeTaskSchedulePatch } from "../protocol/taskScheduleValues.js";
import { decodeTaskPutFields, decodeTaskSettings, describeTask, summarizeTask } from "../protocol/taskValues.js";
import { findTaskByPutRequest } from "./dependencies.js";
import type { SampleAdmission } from "./admission.js";
import { systemTaskClock, TaskQueueDriver, type SingleTaskOutcome, type TaskClock, type TaskConversationPort, type TaskProcessingSession } from "./driver.js";
import { executionForTask, patchTaskSettings, prepareTaskPut, type TaskReply } from "./operations.js";
import { allowsConversationPush, TaskNotifications, type SendTaskNotice, type TaskNoticeStore } from "./notifications.js";
import type { PushEventInput } from "../push/pushDispatcher.js";
import { standardize } from "../shared/paths.js";
import { resolveTaskProject } from "./project.js";
import { archiveTasks, pruneExpiredTasks } from "./retention.js";
import { applyReview, MANAGER_HOURLY_LIMIT, managerFor, managerProposals, nextReviewTime, planReviews, reviewJob, type ReviewVerdict } from "./reviews.js";
import type { StoredTaskSchedule, TaskSchedulePatch } from "./scheduleTypes.js";
import { alignTaskScheduleTimeZone, planTaskSchedules, prepareTaskSchedule, reconcileTaskSchedules, taskScheduleRequestKey } from "./schedules.js";
import { globalTaskSlots, hasActiveTaskWork, isTurnAttention, needsTaskSessionRecovery, taskSlotsForProject } from "./scheduler.js";
import { canEditTask, checkTaskAction, hasUnconfirmedTaskDelivery, isTerminalTask, transitionTask, type TaskEvent } from "./state.js";
import type { TaskStore } from "./store.js";
import { defaultTaskSettings, type Task, type TaskOperationContext, type TaskProject, type TaskResultInfo, type TaskSettings } from "./types.js";
import { taskTextPrefix } from "./text.js";

const CHANGE_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5_000;
const LOG_INTERVAL_MS = 60_000;
const RESULT_RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const;
const RESULT_BACKGROUND_RETRY_MS = 120_000;

type QueueStore = Pick<TaskStore, "readTasks" | "readSettings" | "writeTasks" | "writeSettings" | "isPaused">
  & Partial<Pick<TaskStore, "watchPause" | "readSchedules" | "writeSchedules">>;
type Success<T extends TaskQueueMessage["type"]> = Omit<Extract<TaskQueueMessage, { type: T; ok: true }>, "type" | "v" | "id" | "ok">;
type TaskSessionEvent = Exclude<TaskEvent, { type: "submit" | "start_now" | "hold" | "resume" | "cancel" | "retry" | "approve" }
  | { type: "start" | "started" | "requeue_start" | "complete" | "mark_seen" | "retry_due" }>
  | { type: "complete" | "mark_seen" };

export interface TaskQueueOptions {
  store: QueueStore;
  clock?: TaskClock;
  resolveProject?: typeof resolveTaskProject;
  processingSessions?: () => readonly TaskProcessingSession[];
  conversations?: TaskConversationPort;
  isHostReplacing?: () => boolean;
  onChanged?: () => void;
  onSessionIndexChanged?: (index: TaskSessionIndex) => void;
  log?: (message: string) => void;
  newId?: () => string;
  random?: () => number;
  recoverSession?: (task: Readonly<Task>, signal: AbortSignal, settings: Readonly<TaskSettings>) => Promise<Task | null>;
  onTransition?: (before: Task, after: Task) => void;
  readResult?: (task: Readonly<Task>, signal: AbortSignal) => Promise<TaskResultInfo>;
  runSingle?: (task: Readonly<Task>, signal: AbortSignal) => Promise<SingleTaskOutcome>;
  sampleAdmission?: SampleAdmission;
  claudePlanWaits?: () => readonly (number | undefined)[];
  botConfig?: typeof loadBotConfig;
  notifications?: { store: TaskNoticeStore; send: SendTaskNotice };
}

class TaskStorageError extends Error {}

export class TaskQueue {
  private readonly clock: TaskClock;
  private readonly resolveProject: typeof resolveTaskProject;
  private readonly driver: TaskQueueDriver;
  private readonly notifications?: TaskNotifications;
  private tasks: Task[] = [];
  private schedules: StoredTaskSchedule[] = [];
  private scheduleStorageReady = false;
  private settings = defaultTaskSettings();
  private serialTail: Promise<void> = Promise.resolve();
  private operationsInFlight = 0;
  private ready = false;
  private recovering = false;
  private recoveryAbort = new AbortController();
  private recovery?: Promise<void>;
  private sessionTasks = new Map<string, Task>();
  private conversationTasks = new Map<string, string>();
  private closing = false;
  private stopWatching?: () => void;
  private changeTimer?: () => void;
  private cancelling = new Map<string, Promise<TaskReply<Success<"task_action_result">>>>();
  private lastFailure = new Map<string, number>();
  private resultTail: Promise<void> = Promise.resolve();
  private resultPending = 0;
  private readonly resultRetries = new Map<string, { task: Task; cancel: () => void; keepsHub: boolean }>();

  private constructor(private readonly options: TaskQueueOptions) {
    this.clock = options.clock ?? systemTaskClock;
    this.resolveProject = options.resolveProject ?? resolveTaskProject;
    if (options.notifications !== undefined) {
      this.notifications = new TaskNotifications({
        ...options.notifications, clock: this.clock, log: (error) => this.logFailure("通知の記録", error),
        onSummary: () => this.notifyChanged(),
        currentSettings: () => this.settings,
        scheduleStops: () => this.schedules.flatMap((schedule) => schedule.enabled || schedule.failureStopTaskId === undefined
          ? [] : [{ taskId: schedule.failureStopTaskId, title: schedule.title }]),
        hasUsageWaiting: () => this.tasks.some((task) => task.status === "deferred" && task.reason?.code === "usage_limit"),
        reviewUsage: () => {
          if (this.closing) return;
          void this.serialize(() => this.notifications!.reconcile(this.tasks, this.settings, true));
        },
      });
    }
    this.driver = new TaskQueueDriver({
      clock: this.clock, isPaused: () => options.store.isPaused(), isHostReplacing: options.isHostReplacing,
      recovering: () => this.recovering,
      processingSessions: options.processingSessions, resolveProject: this.resolveProject, conversations: options.conversations,
      sampleAdmission: options.sampleAdmission,
      runSingle: options.runSingle,
      claudePlanWaits: options.claudePlanWaits,
      random: options.random, ledger: () => ({ tasks: this.tasks, settings: this.settings }),
      reviewSchedules: async (nowMs) => {
        await this.reviewSchedules(nowMs);
        await this.registerManagerProposals(nowMs);
        const plan = planReviews(this.tasks, this.settings, nowMs, this.driver.view(this.tasks, this.settings, nowMs).reasons,
          (id) => this.cancelling.has(id));
        if (plan !== undefined) await this.saveTasks(plan);
        this.stopExpiredReviewSessions(nowMs);
      },
      nextScheduleMs: () => this.schedules.reduce<number | undefined>((nearest, schedule) => schedule.nextAtMs === undefined
        ? nearest : Math.min(nearest ?? Infinity, schedule.nextAtMs), nextReviewTime(this.tasks, this.clock.now())),
      serial: (operation) => this.serialize(operation), save: (tasks) => this.saveTasks(tasks),
      changed: () => this.notifyChanged(), logFailure: (area, error) => this.logFailure(area, error),
      cancelling: (id) => this.cancelling.has(id),
    });
  }

  static async open(options: TaskQueueOptions): Promise<TaskQueue> {
    const queue = new TaskQueue(options);
    await queue.load();
    return queue;
  }

  private async load(): Promise<void> {
    try {
      [this.tasks, this.settings] = await Promise.all([this.options.store.readTasks(), this.options.store.readSettings()]);
    } catch (error) {
      this.logFailure("台帳の読み込み", error);
      return;
    }
    if (this.options.store.readSchedules !== undefined && this.options.store.writeSchedules !== undefined) {
      try {
        this.schedules = await this.options.store.readSchedules();
        this.scheduleStorageReady = true;
        await this.syncSchedules();
      } catch (error) {
        this.logFailure("繰り返しの読み込み・復元", error);
      }
    }
    const expired = pruneExpiredTasks(this.tasks, this.clock.now());
    this.indexSessions();
    await this.notifications?.reconcile(this.tasks, this.settings);
    if (expired.removedIds.length > 0) {
      try { await this.saveTasks(expired.tasks); }
      catch (error) { this.logFailure("期限切れの掃除", error); }
    }
    await this.driver.readPauseFile();
    this.ready = true;
    for (const task of this.tasks) {
      if (task.resultCapturePending === true) this.captureResult(task);
    }
    if (this.options.recoverSession !== undefined) {
      this.recovering = true;
      this.recovery = this.restoreSessions().finally(() => {
        this.recovering = false;
        this.reconsider();
      });
    }
    try {
      this.stopWatching = await this.options.store.watchPause?.(
        () => this.reconsider(), (error) => this.logFailure("停止ファイルの監視", error),
      );
    } catch (error) {
      this.logFailure("停止ファイルの監視", error);
    }
    this.reconsider();
  }

  get hasWork(): boolean {
    return this.notifications?.hasDailyWork === true || this.schedules.some((schedule) => schedule.enabled) ||
      this.tasks.some(hasActiveTaskWork);
  }

  get busy(): boolean {
    return this.operationsInFlight > 0 || this.cancelling.size > 0 || this.recovering ||
      this.resultPending > 0 || [...this.resultRetries.values()].some((retry) => retry.keepsHub) || this.notifications?.busy === true;
  }

  allowsPush(event: PushEventInput): boolean {
    return allowsConversationPush(event, this.sessionTasks.get(event.session));
  }

  retryNoticeSave(): void {
    if (this.ready && !this.closing && this.notifications?.needsSave) {
      void this.serialize(async () => {
        if (this.notifications?.needsSave) await this.notifications.reconcile(this.tasks, this.settings);
      });
    }
  }

  private async restoreSessions(): Promise<void> {
    const recovering = this.tasks.filter(needsTaskSessionRecovery);
    for (let offset = 0; offset < recovering.length; offset += 4) {
      if (this.closing) break;
      await Promise.all(recovering.slice(offset, offset + 4).map(async (task) => {
        try {
          const signal = AbortSignal.any([AbortSignal.timeout(6_000), this.recoveryAbort.signal]);
          const restore = this.options.recoverSession!;
          let listener: ReturnType<typeof addAbortListener> | undefined;
          const deadline = new Promise<never>((_, reject) => {
            listener = addAbortListener(signal, () => reject(signal.reason));
          });
          const next = await Promise.race([
            deadline, Promise.resolve().then(() => restore(structuredClone(task), signal, this.settings)),
          ]).finally(() => listener?.[Symbol.dispose]());
          if (next !== null) await this.updateSessionTask(task.id, task.attempt, (current) => current === task ? next : null);
        } catch (error) {
          if (this.closing) return;
          this.logFailure("会話の復元", error);
          await this.updateSessionTask(task.id, task.attempt, (current) => current === task ? {
            ...current, status: "attention", reason: undefined,
            attention: { code: "result_uncertain", sinceMs: this.clock.now() },
          } : null);
        }
      }));
    }
  }

  sessionTask(name: string, conversationId?: string): Task | undefined {
    const task = this.sessionTasks.get(name);
    return task !== undefined && (conversationId === undefined || task.sessionId === conversationId) ? task : undefined;
  }

  sessionIndex(): TaskSessionIndex {
    return { names: [...this.sessionTasks].map(([name, task]) => [name, task.id]), conversationIds: [...this.conversationTasks] };
  }

  reconsider(): void {
    if (this.ready && !this.closing) this.driver.requestReview();
  }

  async list(context: TaskOperationContext, cwd?: string): Promise<TaskReply<Success<"task_list_response">>> {
    return this.handle<Success<"task_list_response">>(context, "一覧", async () => {
      const precedingChanges = this.serialTail;
      let project: TaskProject | undefined;
      if (cwd !== undefined) {
        project = await this.project(cwd);
        if (project === undefined) return { ok: false, error: "invalid_cwd" };
      }
      await precedingChanges;
      if (context.origin === "bot") {
        const roots = project === undefined ? undefined : this.externalManagerRoots(project);
        if (project === undefined || roots === undefined) return { ok: false, error: "bot_task_operation_denied" };
        const settings = defaultTaskSettings();
        return { ok: true, project, tasks: this.tasks.filter((task) => task.project.path === project.path &&
          task.reviewKind === undefined && folderAllowed(task.worktreePath ?? task.cwd, roots)).map(summarizeTask),
        settings, slots: { global: { used: 0, limit: settings.globalLimit } }, attentionByProject: [] };
      }
      const view = this.driver.view(this.tasks, this.settings);
      const attentionByProject = new Map<string, { project: TaskProject; count: number }>();
      for (const task of this.tasks) {
        if (task.reviewKind !== undefined || (task.status !== "attention" &&
            !(task.status === "draft" && (task.createdBy === "bot" || task.createdBy === "manager")))) continue;
        const entry = attentionByProject.get(task.project.path);
        if (entry === undefined) attentionByProject.set(task.project.path, { project: { ...task.project }, count: 1 });
        else entry.count++;
      }
      return {
        ok: true, project,
        supportsExclusiveTags: true,
        tasks: project === undefined ? [] : this.tasks.filter((task) => task.project.path === project.path).map((task) =>
          summarizeTask({ ...task, reason: task.status === "queued" ? view.reasons.get(task.id) : task.reason })),
        ...(this.scheduleStorageReady ? {
          schedules: project === undefined ? [] : this.schedules.filter((schedule) =>
            schedule.project.path === project.path).map(decodeTaskSchedule),
          scheduleTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        } : {}),
        settings: this.publicSettings(),
        slots: {
          ...(project === undefined ? { global: globalTaskSlots(view.usage, this.settings) } : taskSlotsForProject(project, view.usage, this.settings)),
          ...(view.automatic === undefined ? {} : { automatic: view.automatic }),
        },
        attentionByProject: [...attentionByProject.values()], pauseReason: view.pauseReason,
        lastSummary: this.notifications?.lastSummary,
      };
    });
  }

  async detail(context: TaskOperationContext, taskId: string): Promise<TaskReply<Success<"task_detail_response">>> {
    return this.handle<Success<"task_detail_response">>(context, "詳細", async () => {
      await this.serialTail;
      const task = this.find(taskId);
      if (context.origin === "bot" && (task === undefined || !this.externalManagerCanRead(task))) {
        return { ok: false, error: "bot_task_operation_denied" };
      }
      if (task === undefined) return { ok: false, error: "not_found" };
      const reason = task.status === "queued" ? this.driver.view(this.tasks, this.settings).reasons.get(task.id) : task.reason;
      return { ok: true, task: describeTask({ ...task, reason }) };
    });
  }

  async put(context: TaskOperationContext, input: { taskId?: string; draft?: boolean; task: TaskPutFields }): Promise<TaskReply<Success<"task_put_result">>> {
    return this.handle(context, "登録・編集", () => this.serialize(async () => {
      if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
      const bot = context.origin === "bot" ? (this.options.botConfig ?? loadBotConfig)() : undefined;
      if (bot !== undefined && (bot.allowTaskAdd !== true || input.taskId !== undefined || input.draft !== true)) {
        return { ok: false, error: "bot_task_add_denied" };
      }
      const replay = findTaskByPutRequest(this.tasks, context);
      if (replay !== undefined) return { ok: true, task: summarizeTask(replay) };
      const previous = input.taskId === undefined ? undefined : this.find(input.taskId);
      if (input.taskId !== undefined && previous === undefined) return { ok: false, error: "not_found" };
      if (previous !== undefined && !canEditTask(previous)) return { ok: false, error: "invalid_state" };
      let fields: TaskPutFields;
      try {
        fields = decodeTaskPutFields(input.task);
      } catch (error) {
        if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_task" };
        throw error;
      }
      let cwd = fields.cwd ?? previous?.cwd;
      if (cwd === undefined) return { ok: false, error: "invalid_cwd" };
      if (bot !== undefined) {
        const actual = await realpath(standardize(cwd)).catch(() => undefined);
        if (actual === undefined || !folderAllowed(actual, bot.allowedRoots)) return { ok: false, error: "cwd_not_allowed" };
        cwd = actual;
      }
      const project = fields.cwd === undefined && previous !== undefined ? previous.project : await this.project(cwd);
      if (project === undefined) return { ok: false, error: "invalid_cwd" };
      if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
      const result = prepareTaskPut({
        fields, previous, context, id: previous?.id ?? (this.options.newId ?? randomUUID)(), project, cwd,
        draft: input.draft, tasks: this.tasks, settings: this.settings, nowMs: this.clock.now(),
      });
      if (!result.ok) return result;
      if (bot !== undefined) {
        const { permissionMode } = result.task.execution;
        if (result.task.createWorktree && !folderAllowed(project.path, bot.allowedRoots)) return { ok: false, error: "cwd_not_allowed" };
        if ((permissionMode === "auto" || permissionMode === "dontAsk") && !bot.allowAuto) return { ok: false, error: "auto_not_allowed" };
        if (bot.allowedModels !== undefined) {
          const allowed = (model: string | undefined) => model !== undefined && bot.allowedModels!.includes(model);
          const verifier = result.task.verificationPresetId;
          if (!allowed(result.task.execution.model) || (verifier !== undefined &&
              !allowed(this.settings.presets.find((preset) => preset.id === verifier)?.execution.model))) {
            return { ok: false, error: "model_not_allowed" };
          }
        }
      }
      await this.saveTasks(previous === undefined ? [...this.tasks, result.task] : this.replace(result.task));
      return { ok: true, task: summarizeTask(result.task) };
    }));
  }

  async putSchedule(context: TaskOperationContext, input: { scheduleId?: string; schedule: TaskSchedulePatch }): Promise<TaskReply<Success<"task_schedule_result">>> {
    return this.handle(context, "繰り返しの登録・編集", () => this.serialize(async () => {
      if (this.mutationsStopped() || !this.scheduleStorageReady) return { ok: false, error: "unavailable" };
      await this.syncSchedules();
      const replay = this.schedules.find((entry) => entry.putRequests?.includes(taskScheduleRequestKey(context)));
      if (replay !== undefined) return { ok: true, scheduleId: replay.id, schedule: decodeTaskSchedule(replay) };
      const previous = this.schedules.find((entry) => entry.id === input.scheduleId);
      if (input.scheduleId !== undefined && previous === undefined) return { ok: false, error: "not_found" };
      let fields: TaskSchedulePatch;
      try { fields = decodeTaskSchedulePatch(input.schedule); }
      catch (error) {
        if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_task" };
        throw error;
      }
      const cwd = fields.cwd ?? previous?.cwd;
      if (cwd === undefined) return { ok: false, error: "invalid_cwd" };
      const project = fields.cwd === undefined && previous !== undefined ? previous.project : await this.project(cwd);
      if (project === undefined) return { ok: false, error: "invalid_cwd" };
      if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
      const result = prepareTaskSchedule({
        fields, previous, id: previous?.id ?? (this.options.newId ?? randomUUID)(), context,
        project, cwd, settings: this.settings, nowMs: this.clock.now(),
      });
      if (!result.ok) return result;
      const schedule = result.schedule;
      await this.saveSchedules(previous === undefined ? [...this.schedules, schedule]
        : this.schedules.map((entry) => entry.id === schedule.id ? schedule : entry));
      return { ok: true, scheduleId: schedule.id, schedule: decodeTaskSchedule(schedule) };
    }));
  }

  async removeSchedule(context: TaskOperationContext, scheduleId: string): Promise<TaskReply<Success<"task_schedule_result">>> {
    return this.handle<Success<"task_schedule_result">>(context, "繰り返しの削除", () => this.serialize(async () => {
      if (this.mutationsStopped() || !this.scheduleStorageReady) return { ok: false, error: "unavailable" };
      const schedules = this.schedules.filter((entry) => entry.id !== scheduleId);
      if (schedules.length !== this.schedules.length) await this.saveSchedules(schedules);
      return { ok: true, scheduleId };
    }));
  }

  async action(context: TaskOperationContext, taskId: string, action: string,
    selection: TaskExecutionSelection & { note?: string; reviewAttempt?: number } = {}, reviewTimedOut = false): Promise<TaskReply<Success<"task_action_result">>> {
    return this.handle(context, "操作", async () => {
      type ActionReply = TaskReply<Success<"task_action_result">>;
      const decision = await this.serialize(async (): Promise<ActionReply | { pending: Promise<ActionReply> }> => {
        if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
        if (action === "manager_open") return this.openManager(context, taskId, selection.note);
        if (action === "archive" || action === "retry") {
          if (this.find(taskId)?.scheduleId !== undefined) await this.syncSchedules();
        }
        const task = this.find(taskId);
        const isReview = action === "review_pass" || action === "review_redo" || action === "review_ask";
        if (context.origin === "bot" && (!isReview || task === undefined || !this.externalManagerCanRead(task) ||
            task.attention?.code !== "manager_review" || task.reviewJobId !== undefined ||
            (task.verificationPresetId !== undefined && task.outcome === "success" && task.verifiedAttempt !== task.attempt))) {
          return { ok: false, error: "bot_task_operation_denied" };
        }
        if (task === undefined) return { ok: false, error: "not_found" };
        if (isReview) {
          if (context.origin === "bot" && selection.reviewAttempt === undefined) return { ok: false, error: "review_attempt_required" };
          if (selection.reviewAttempt !== undefined && selection.reviewAttempt !== task.attempt) return { ok: false, error: "invalid_state" };
          if (task.attention?.code !== "self_review" && task.attention?.code !== "manager_review") {
            return { ok: false, error: "invalid_state" };
          }
          const delegated = context.origin !== "bot" || managerFor(this.settings, task.project.path)?.authority === "delegate";
          const next = applyReview(task, action.slice("review_".length) as ReviewVerdict,
            selection.note ?? task.reviewNote ?? "", delegated, this.clock.now());
          await this.saveTasks(this.replace(next));
          return { ok: true, taskId, task: summarizeTask(next) };
        }
        const error = checkTaskAction(task, action);
        if (error !== undefined) return { ok: false, error };
        const changedExecution = selection.execution !== undefined || selection.presetId !== undefined;
        if (changedExecution && action !== "retry") return { ok: false, error: "invalid_task" };
        if (action === "archive") {
          await this.saveTasks(archiveTasks(this.tasks, new Set([taskId])));
          return { ok: true, taskId };
        }
        if (action === "cancel" && (needsTaskSessionRecovery(task) ||
            ((task.exclusiveTag !== undefined || task.reviewKind !== undefined) && hasUnconfirmedTaskDelivery(task)))) {
          if (this.options.conversations === undefined && task.execution.method !== "api_single") return { ok: false, error: "cancel_failed" };
          const existing = this.cancelling.get(taskId);
          if (existing !== undefined) return { pending: existing };
          // 入力を渡す直前の確認からも中止の予約が見えるよう、予約だけを直列化の中で確定する。
          const pending = Promise.resolve().then(() => this.stopTask(task, reviewTimedOut)).finally(() => {
            this.cancelling.delete(taskId);
            this.reconsider();
          });
          this.cancelling.set(taskId, pending);
          return { pending };
        }
        let candidate = task;
        if (changedExecution) {
          const result = executionForTask(selection, task.project, this.settings);
          if (!result.ok) return result;
          candidate = { ...task, execution: result.execution, retryFromScratch: true,
            previousSessionIds: task.sessionId === undefined ? task.previousSessionIds : [...task.previousSessionIds ?? [], task.sessionId],
            sessionName: undefined, sessionId: undefined, worktreePath: undefined,
            ...(result.execution.method === "api_single" ? { createWorktree: false, inheritWorktreeFrom: undefined } : {}) };
        }
        const next = transitionTask(candidate, { type: action as "start_now" | "hold" | "resume" | "cancel" | "retry" | "approve" }, this.clock.now())!;
        await this.saveTasks(this.replace(next));
        return { ok: true, taskId, task: summarizeTask(next) };
      });
      return "pending" in decision ? decision.pending : decision;
    });
  }

  private async openManager(context: TaskOperationContext, cwd: string, question?: string): Promise<TaskReply<Success<"task_action_result">>> {
    if (context.origin === "bot") return { ok: false, error: "bot_task_operation_denied" };
    const project = await this.project(cwd);
    if (project === undefined) return { ok: false, error: "invalid_cwd" };
    const found = this.tasks.find((task) => task.reviewKind === "manager" && task.project.path === project.path &&
      task.requestId === context.requestId && (task.reviewTaskIds?.length ?? 0) === 0);
    if (found !== undefined) return { ok: true, taskId: found.id, task: summarizeTask(found) };
    const config = managerFor(this.settings, project.path);
    if (!config?.enabled || config.external) return { ok: false, error: "manager_disabled" };
    const note = question?.trim();
    const now = this.clock.now();
    const target = { project, cwd } as Task;
    const job = reviewJob(this.tasks, [target], this.settings, now, "manager", context.requestId,
      taskTextPrefix(note || "利用者が会話を開きました。できることを短く伝えてください。", 9_000));
    if (job === undefined) return { ok: false, error: "preset_not_found" };
    if (!note) {
      const recent = this.tasks.filter((task) => task.reviewKind === "manager" && task.project.path === project.path &&
        task.sessionId !== undefined && !task.reviewFallbackUsed && JSON.stringify(task.execution) === JSON.stringify(job.execution))
        .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
      if (recent !== undefined) return { ok: true, taskId: recent.id, task: summarizeTask(recent) };
    }
    if (this.tasks.filter((task) => task.reviewKind === "manager" && task.reviewTaskIds?.length === 0 &&
        task.project.path === project.path && task.createdAtMs >= now - 3_600_000).length >= MANAGER_HOURLY_LIMIT) {
      return { ok: false, error: "manager_hourly_limit" };
    }
    job.reviewIsGreeting = !note;
    await this.saveTasks([...this.tasks, job]);
    return { ok: true, taskId: job.id, task: summarizeTask(job) };
  }

  private externalManagerRoots(project: TaskProject): readonly string[] | undefined {
    const config = managerFor(this.settings, project.path);
    if (!config?.enabled || config.external !== true) return undefined;
    const roots = (this.options.botConfig ?? loadBotConfig)().allowedRoots;
    return folderAllowed(project.path, roots) ? roots : undefined;
  }

  private externalManagerCanRead(task: Task): boolean {
    const roots = this.externalManagerRoots(task.project);
    return roots !== undefined && task.reviewKind === undefined && folderAllowed(task.worktreePath ?? task.cwd, roots);
  }

  private async registerManagerProposals(now: number): Promise<void> {
    if (this.mutationsStopped()) return;
    const settled = this.tasks.filter((job) => job.reviewKind === "manager" && job.reviewTaskIds?.length === 0 &&
      job.endedAtMs !== undefined && !job.resultCapturePending && !job.reviewApplied);
    if (settled.length === 0) return;
    const tasks = [...this.tasks];
    for (const job of settled) {
      const config = managerFor(this.settings, job.project.path);
      const proposals = config?.enabled && !config.external && job.outcome === "success" && !job.reviewIsGreeting
        ? managerProposals(job) : [];
      const used = tasks.filter((task) => task.createdBy === "manager" && task.project.path === job.project.path &&
        task.createdAtMs > now - 3_600_000).length;
      const ids = (key: string) => `${job.id}-plan-${key}`;
      const batch: Task[] = [];
      let reviewNote: string | undefined;
      if (used + proposals.length > MANAGER_HOURLY_LIMIT) reviewNote = "1時間あたりの提案上限に達しました。";
      else for (const { key, title, prompt, priority, after } of proposals) {
        const id = ids(key);
        // 確認に使う実行プリセットや作業先は利用者の設定から決める。
        const prepared = prepareTaskPut({ fields: { title, prompt, priority, dependsOn: after.map(ids) },
          context: { origin: "manager", requestId: id }, id, project: job.project, cwd: job.project.path,
          draft: config?.authority !== "delegate" || job.reviewMayDelegate !== true,
          tasks: [...tasks, ...batch], settings: this.settings, nowMs: now });
        if (!prepared.ok) {
          reviewNote = "タスクの提案を登録できませんでした。";
          break;
        }
        batch.push({ ...prepared.task, reviewOrigin: job.id });
      }
      if (reviewNote === undefined) tasks.push(...batch);
      tasks[tasks.findIndex(({ id }) => id === job.id)] = { ...job, reviewApplied: true, reviewNote };
    }
    await this.saveTasks(tasks);
  }

  private stopExpiredReviewSessions(now: number): void {
    for (const task of this.tasks) {
      if (task.reviewDeadlineMs === undefined || task.reviewDeadlineMs > now || this.cancelling.has(task.id) ||
          (!needsTaskSessionRecovery(task) && !hasUnconfirmedTaskDelivery(task))) continue;
      void this.action({ origin: "command", requestId: `review-timeout-${task.id}` }, task.id, "cancel", {}, true);
    }
  }

  async reorder(context: TaskOperationContext, ids: readonly string[]): Promise<TaskReply<Success<"task_reorder_result">>> {
    return this.handle(context, "並べ替え", () => this.serialize(async () => {
      if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
      if (ids.length === 0 || new Set(ids).size !== ids.length) return { ok: false, error: "invalid_order" };
      const byId = new Map(this.tasks.map((task) => [task.id, task]));
      const ordered: Task[] = [];
      for (const id of ids) {
        const task = byId.get(id);
        if (task === undefined) return { ok: false, error: "not_found" };
        if (task.status !== "queued" || (ordered[0] !== undefined &&
            (task.project.path !== ordered[0].project.path || task.priority !== ordered[0].priority))) {
          return { ok: false, error: "invalid_order" };
        }
        ordered.push(task);
      }
      const group = this.tasks.filter((task) => task.project.path === ordered[0]!.project.path && task.priority === ordered[0]!.priority)
        .sort((a, b) => a.order - b.order || a.createdAtMs - b.createdAtMs);
      const selected = new Set(ids);
      let index = 0;
      const order = new Map(group.map((task, position) => [selected.has(task.id) ? ordered[index++]!.id : task.id, position]));
      await this.saveTasks(this.tasks.map((task) => order.has(task.id) ? { ...task, order: order.get(task.id)! } : task));
      return { ok: true };
    }));
  }

  async setSettings(context: TaskOperationContext, patch: Partial<TaskSettings>): Promise<TaskReply<Success<"task_settings_result">>> {
    return this.handle(context, "設定", () => this.serialize(async () => {
      if (this.mutationsStopped()) return { ok: false, error: "unavailable" };
      if (this.options.sampleAdmission === undefined &&
          (patch.globalLimitMode !== undefined || patch.minPlanRemainingPercent !== undefined || patch.dailyBudgetUsd !== undefined)) {
        return { ok: false, error: "unavailable" };
      }
      const result = patchTaskSettings(this.settings, patch);
      if (!result.ok) return result;
      try { await this.options.store.writeSettings(result.settings); }
      catch (error) { throw new TaskStorageError("設定を保存できない", { cause: error }); }
      this.settings = result.settings;
      await this.notifications?.reconcile(this.tasks, this.settings);
      this.changed();
      return { ok: true, settings: this.publicSettings() };
    }));
  }

  private publicSettings(): TaskSettings {
    const settings = decodeTaskSettings(this.settings);
    return this.options.sampleAdmission === undefined ? settings : {
      globalLimitMode: "manual", dailySummaryMinute: null,
      manager: { enabled: false, authority: "propose", whenUnavailable: "self" }, ...settings,
    };
  }

  /** 古い試行の遅着イベントが、やり直した後の状態を変えないようにする。 */
  async applySessionEvent(taskId: string, attempt: number, event: TaskSessionEvent): Promise<boolean> {
    return this.updateSessionTask(taskId, attempt, (task) => transitionTask(task, event, this.clock.now()));
  }

  async updateSessionTask(taskId: string, attempt: number, update: (task: Task, settings: TaskSettings) => Task | null): Promise<boolean> {
    if (!this.ready || this.closing) return false;
    try {
      return await this.serialize(async () => {
        if (this.closing) return false;
        const task = this.find(taskId);
        if (task === undefined || task.attempt !== attempt) return false;
        const next = update(task, this.settings);
        if (next === null) return false;
        if (next !== task) await this.saveTasks(this.replace(next));
        return true;
      });
    } catch (error) {
      this.logFailure("会話の状態", error);
      return false;
    }
  }

  beginShutdown(): void {
    this.closing = true;
    this.recoveryAbort.abort();
    try { this.stopWatching?.(); }
    catch (error) { this.logFailure("停止ファイルの監視解除", error); }
    this.changeTimer?.();
    for (const retry of this.resultRetries.values()) retry.cancel();
    this.resultRetries.clear();
    this.driver.beginShutdown();
    this.notifications?.close();
  }

  async finishShutdown(timeoutMs: number): Promise<void> {
    await this.driver.finishShutdown(timeoutMs);
    await this.recovery;
    await Promise.allSettled(this.cancelling.values());
    await this.serialTail;
  }

  private async stopTask(task: Task, reviewTimedOut: boolean): Promise<TaskReply<Success<"task_action_result">>> {
    const controller = new AbortController();
    let cancelTimeout: (() => void) | undefined;
    try {
      const stopped = await Promise.race([
        task.execution.method === "api_single" ? this.driver.cancelSingle(task.id) :
          this.options.conversations!.stop(structuredClone(task), controller.signal),
        new Promise<boolean>((resolve) => {
          cancelTimeout = this.clock.timer(STOP_TIMEOUT_MS, () => { resolve(false); controller.abort(); });
        }),
      ]);
      if (!stopped) return { ok: false, error: "cancel_failed" };
    } catch (error) {
      this.logFailure("会話の中止", error);
      return { ok: false, error: "cancel_failed" };
    } finally {
      cancelTimeout?.();
    }
    return this.serialize(async () => {
      const current = this.find(task.id);
      if (current === undefined || current.attempt !== task.attempt) return { ok: false, error: "invalid_state" };
      if (current.status === "cancelled") {
        if (reviewTimedOut && current.reviewTimedOut !== true) await this.saveTasks(this.replace({ ...current, reviewTimedOut: true }));
        return { ok: true, taskId: current.id, task: summarizeTask(current) };
      }
      const next = transitionTask(current, { type: "cancel" }, this.clock.now());
      if (next === null) return { ok: false, error: "invalid_state" };
      if (reviewTimedOut) next.reviewTimedOut = true;
      await this.saveTasks(this.replace(next));
      return { ok: true, taskId: task.id, task: summarizeTask(next) };
    });
  }

  private find(id: string): Task | undefined { return this.tasks.find((task) => task.id === id); }

  private replace(task: Task): Task[] { return this.tasks.map((entry) => entry.id === task.id ? task : entry); }

  private async project(cwd: string): Promise<TaskProject | undefined> {
    try { return await this.resolveProject(cwd); }
    catch { return undefined; }
  }

  private mutationsStopped(): boolean {
    return this.closing || this.options.isHostReplacing?.() === true;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    this.operationsInFlight++;
    const pending = this.serialTail.then(operation).finally(() => { this.operationsInFlight--; });
    this.serialTail = pending.then(() => {}, () => {});
    return pending;
  }

  private async handle<T extends object>(context: TaskOperationContext, area: string, operation: () => Promise<TaskReply<T>>): Promise<TaskReply<T>> {
    if (!this.ready || this.closing) return { ok: false, error: "unavailable" };
    if (context.requestId.trim() === "") return { ok: false, error: "invalid_task" };
    try {
      return await operation();
    } catch (error) {
      this.logFailure(area, error);
      return { ok: false, error: error instanceof TaskStorageError ? "storage_failed" : "unavailable" };
    }
  }

  private async reviewSchedules(nowMs: number): Promise<void> {
    if (!this.scheduleStorageReady || this.mutationsStopped()) return;
    await this.syncSchedules(nowMs);
    const plan = planTaskSchedules(this.schedules, this.tasks, this.settings, nowMs);
    if (plan.schedules === this.schedules) return;
    // タスクを先に確定する。カーソル保存前に中断しても、同じ予定回の ID で台帳から復元できる。
    if (plan.tasks.length > 0) await this.saveTasks([...this.tasks, ...plan.tasks]);
    await this.saveSchedules(plan.schedules);
  }

  private async syncSchedules(nowMs = this.clock.now()): Promise<void> {
    const schedules = alignTaskScheduleTimeZone(reconcileTaskSchedules(this.schedules, this.tasks), nowMs);
    if (schedules !== this.schedules) await this.saveSchedules(schedules);
  }

  private async saveSchedules(schedules: StoredTaskSchedule[]): Promise<void> {
    try { await this.options.store.writeSchedules!(schedules); }
    catch (error) { throw new TaskStorageError("繰り返しを保存できない", { cause: error }); }
    this.schedules = schedules;
    await this.notifications?.reconcile(this.tasks, this.settings);
    this.changed();
  }

  private async saveTasks(tasks: Task[]): Promise<void> {
    if (tasks.length < this.tasks.length) await this.syncSchedules();
    const before = new Map(this.tasks.map((task) => [task.id, task]));
    tasks = tasks.map((task) => task.reviewKind === undefined && task.status === "failed" && task.confirmation === "manager" &&
      !task.reviewApplied && managerFor(this.settings, task.project.path)?.enabled
      ? { ...task, status: "attention", attention: { code: "manager_review", sinceMs: task.endedAtMs ?? this.clock.now() } }
      : task);
    if (this.options.readResult !== undefined) {
      tasks = tasks.map((task) => task.result === undefined &&
        task.endedAtMs !== undefined && task.startedAtMs !== undefined &&
        before.get(task.id)?.endedAtMs !== task.endedAtMs ? { ...task, resultCapturePending: true } : task);
    }
    try { await this.options.store.writeTasks(tasks); }
    catch (error) { throw new TaskStorageError("タスクを保存できない", { cause: error }); }
    // 保存が完了してから公開すれば、読み取りも失敗した変更を一時的に観測しない。
    this.tasks = tasks;
    for (const [id, retry] of this.resultRetries) {
      if (this.matchesResultCapture(retry.task) !== undefined) continue;
      retry.cancel();
      this.resultRetries.delete(id);
    }
    this.indexSessions();
    const previousStops = this.schedules;
    if (tasks.some((task) => task.scheduleId !== undefined && isTerminalTask(task) && before.get(task.id) !== task)) {
      try { await this.syncSchedules(); }
      catch (error) { this.logFailure("繰り返しの結果保存", error); }
    }
    for (const task of tasks) {
      const previous = before.get(task.id);
      if (previous === undefined && task.status === "draft" && (task.createdBy === "manager" || task.createdBy === "bot")) {
        this.notifications?.proposal(task, () => this.find(task.id)?.status === "draft");
      }
      if (previous !== undefined && previous !== task) {
        const stopped = previousStops !== this.schedules && this.schedules.some((schedule) =>
          schedule.failureStopTaskId === task.id && !previousStops.some((entry) => entry.failureStopTaskId === task.id));
        if (!stopped) {
          this.notifications?.transition(previous, task, this.settings, () => this.find(task.id));
        }
      }
      if (previous !== undefined && previous.status !== task.status) {
        try { this.options.onTransition?.(previous, task); }
        catch (error) { this.logFailure("状態変更の記録", error); }
      }
      if (task.resultCapturePending === true && previous?.resultCapturePending !== true) {
        this.captureResult(task);
      }
    }
    await this.notifications?.reconcile(tasks, this.settings);
    this.changed();
  }

  private captureResult(task: Task, retryCount = 0): void {
    const read = this.options.readResult;
    if (read === undefined || this.closing) return;
    this.resultPending++;
    this.resultTail = this.resultTail.then(async () => {
      if (this.closing || !this.matchesResultCapture(task)) return;
      const result = await read(task, AbortSignal.any([this.recoveryAbort.signal, AbortSignal.timeout(12_000)]));
      await this.serialize(async () => {
        const current = this.matchesResultCapture(task);
        if (this.closing || current === undefined) return;
        await this.saveTasks(this.replace({ ...current, resultCapturePending: undefined,
          result: Object.keys(result).length === 0 ? undefined : result }));
      });
    }).catch((error) => {
      if (this.closing || this.matchesResultCapture(task) === undefined) return;
      this.logFailure("タスク結果の取得・保存", error);
      const keepsHub = retryCount < RESULT_RETRY_DELAYS_MS.length;
      // hub が動いている間は採取を続ける。長引く場合は採取待ちを台帳に残してアイドル終了できる。
      const cancel = this.clock.timer(RESULT_RETRY_DELAYS_MS[retryCount] ?? RESULT_BACKGROUND_RETRY_MS, () => {
        this.resultRetries.delete(task.id);
        this.captureResult(task, keepsHub ? retryCount + 1 : retryCount);
      });
      this.resultRetries.set(task.id, { task, cancel, keepsHub });
    }).finally(() => { this.resultPending--; });
  }

  private matchesResultCapture(task: Task): Task | undefined {
    const current = this.find(task.id);
    return current?.resultCapturePending === true && current.attempt === task.attempt && current.endedAtMs === task.endedAtMs
      ? current : undefined;
  }

  private indexSessions(): void {
    const previousNames = this.sessionTasks;
    const previousIds = this.conversationTasks;
    this.sessionTasks = new Map();
    this.conversationTasks = new Map();
    const conversationOwners = new Map<string, Task>();
    const ownsTurn = (task: Task) => needsTaskSessionRecovery(task) || hasUnconfirmedTaskDelivery(task);
    const index = (map: Map<string, Task>, key: string, task: Task) => {
      const previous = map.get(key);
      // 待機中のマネージャーが同じ会話を使う予定でも、実行中のターンが終わるまで所有者は交代しない。
      if (previous === undefined || !ownsTurn(previous) || ownsTurn(task)) map.set(key, task);
    };
    for (const task of this.tasks) {
      if (task.sessionName !== undefined) index(this.sessionTasks, task.sessionName, task);
      if (task.sessionId !== undefined) index(conversationOwners, task.sessionId, task);
      for (const id of task.previousSessionIds ?? []) this.conversationTasks.set(id, task.id);
    }
    for (const [id, task] of conversationOwners) this.conversationTasks.set(id, task.id);
    if (previousNames.size !== this.sessionTasks.size || previousIds.size !== this.conversationTasks.size ||
        [...this.sessionTasks].some(([name, task]) => previousNames.get(name)?.id !== task.id) ||
        [...this.conversationTasks].some(([id, taskId]) => previousIds.get(id) !== taskId)) {
      try { this.options.onSessionIndexChanged?.(this.sessionIndex()); }
      catch (error) { this.logFailure("会話の索引の通知", error); }
    }
  }

  private changed(): void {
    this.notifyChanged();
    this.reconsider();
  }

  private notifyChanged(): void {
    if (this.closing || this.options.onChanged === undefined) return;
    this.changeTimer ??= this.clock.timer(CHANGE_INTERVAL_MS, () => {
      this.changeTimer = undefined;
      try { this.options.onChanged?.(); }
      catch (error) { this.logFailure("変更通知", error); }
    });
  }

  private logFailure(area: string, error: unknown): void {
    const nowMs = this.clock.now();
    const last = this.lastFailure.get(area);
    if (last !== undefined && nowMs - last < LOG_INTERVAL_MS) return;
    this.lastFailure.set(area, nowMs);
    const reason = error instanceof TaskStorageError ? error.cause : error;
    try { this.options.log?.(`タスク管理の${area}に失敗: ${String(reason)}`); }
    catch { /* 記録先の障害が操作の結果を変えないようにする。 */ }
  }
}
