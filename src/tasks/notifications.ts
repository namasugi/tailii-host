import { randomUUID } from "node:crypto";
import type { TaskQueueSummary } from "../protocol/taskMessages.js";
import type { PushEventInput } from "../push/pushDispatcher.js";
import type { TaskClock } from "./driver.js";
import { taskRetryAtMs } from "./retry.js";
import { isTurnAttention } from "./scheduler.js";
import { isTaskMcpBlocked, isUserConversationAttempt } from "./state.js";
import type { Task, TaskMergeResult, TaskSettings } from "./types.js";
import { codexLimitMessage } from "../codex/codexTurnError.js";
import { API_AGENT_ERROR_MESSAGES } from "../apiAgent/config.js";

export type TaskResultCount = "completed" | "failed" | "cancelled";

export interface TaskNoticeState {
  seen: [string, string][];
  pending: [string, TaskResultCount][];
  usageAnnounced: boolean;
  lastSummary?: TaskQueueSummary;
  announcedScheduleStops?: string[];
  dailyPending?: [string, TaskResultCount][];
  dailyAtMs?: number;
  dailyMinute?: number;
}

export interface TaskNoticeStore {
  readNoticeState(): Promise<TaskNoticeState | null>;
  writeNoticeState(state: TaskNoticeState): Promise<void>;
}

export type SendTaskNotice = (event: PushEventInput) => Promise<unknown> | void;
const USAGE_GROUP_DELAY_MS = 1_000;

export function nextDailySummary(now: number, minute: number): number {
  const current = new Date(now);
  const [year, month, day] = [current.getFullYear(), current.getMonth(), current.getDate()];
  const hour = Math.floor(minute / 60);
  const next = new Date(year, month, day, hour, minute % 60).getTime();
  return next > now ? next : new Date(year, month, day + 1, hour, minute % 60).getTime();
}

function isUsageWaiting(task: Task): boolean {
  return task.status === "deferred" && task.reason?.code === "usage_limit";
}

function isInQueue(task: Task): boolean {
  return task.status === "queued" || task.status === "starting" || task.status === "running" || isTurnAttention(task) ||
    task.attention?.code === "manager_review" ||
    (task.status === "deferred" && taskRetryAtMs(task.reason) !== undefined);
}

export function allowsConversationPush(event: PushEventInput, task: Task | undefined): boolean {
  if (event.fromTask || task === undefined ||
      (event.kind !== "turn_done" && event.kind !== "turn_error" && event.kind !== "usage_limit")) return true;
  // 完了や自己確認の後に利用者が続けたターンは、同じ名前でも通常の会話として扱う。
  if (task.result?.merge?.auto === true && task.result.merge.state === "running") return false;
  const retrying = (task.status === "deferred" && taskRetryAtMs(task.reason) !== undefined) ||
    (task.status === "queued" && task.retryCount > 0);
  return task.status !== "starting" && task.status !== "running" && !isTurnAttention(task) &&
    !isTaskMcpBlocked(task) && !isUsageWaiting(task) && !retrying;
}

function resultCount(task: Task): TaskResultCount | undefined {
  if (task.attention?.code === "self_review" && task.outcome === "error") return "failed";
  if (task.status === "completed" || task.status === "acknowledged" ||
      (task.attention?.code === "self_review" && task.outcome !== "budget_reached")) return "completed";
  if (task.status === "failed" || task.status === "cancelled") return task.status;
  return undefined;
}

const ATTENTION_BODY: Readonly<Record<string, string>> = {
  self_review: "タスクが完了し、確認を待っています。",
  failed: "タスクが失敗して止まりました。",
  budget_reached: "上限額に届いて止まりました。",
  codex_start_uncertain: "Codex の会話が作られたか確認できませんでした。",
  delivery_uncertain: "指示が届いたか確認できませんでした。",
  held_externally: "同じ会話がほかの場所で動いています。",
  result_uncertain: "タスクの実行結果を確認できませんでした。",
  auto_mode_mcp_blocked: "Claude Code のオートモードの安全確認が MCP 操作を止めました。会話で操作を確認してください。",
};

function mergeFailureBody(merge: TaskMergeResult): string {
  const location = merge.targetName === undefined ? "本体" : `ワークツリー ${merge.targetName}`;
  switch (merge.error) {
    case "merge_conflict": return `${merge.target} と ${merge.pathCount ?? 0} ファイルが競合しました。`;
    case "merge_target_overlap": return `${location}の未コミットの変更と ${merge.pathCount ?? 0} ファイルが重なっています。`;
    case "merge_target_staged": return `${location}にステージ済みの変更が ${merge.pathCount ?? 0} 件あります。`;
    case "merge_target_operation": return `${location}が Git の操作の途中です。`;
    case "merge_session_unavailable": return "元の会話を開けませんでした。";
    default: return "取り込みが終わりませんでした。";
  }
}

function attentionReason(task: Task): string | undefined {
  if (task.result?.merge?.state === "failed") return "merge_failed";
  if (task.result?.merge?.state === "merged" && (task.result.merge.resolvedCount ?? 0) > 0) return "merge_resolved";
  if (task.status === "failed") return "failed";
  if (task.status === "deferred" && task.reason?.code === "budget_reached") return "budget_reached";
  if (task.status === "attention" && task.attention !== undefined && Object.hasOwn(ATTENTION_BODY, task.attention.code)) {
    return task.attention.code;
  }
  return undefined;
}

export function taskTransitionNotice(before: Task, after: Task, settings: TaskSettings, cardCount?: number): PushEventInput | undefined {
  if (after.reviewKind !== undefined) return undefined;
  if (after.status === "failed" && after.lastFailure?.code !== "auto_mode_unchecked" &&
    after.lastFailure?.code !== "account_switch_required" &&
    after.confirmation === "manager" && !after.reviewApplied && !isUserConversationAttempt(after) &&
    (settings.projectOverrides.find(({ projectPath }) => projectPath === after.project.path)?.manager ?? settings.manager)?.enabled) return undefined;
  const event = { fromTask: true as const, session: after.sessionName ?? "", id: after.id, title: after.title };
  const reason = attentionReason(after);
  if (reason !== undefined && attentionReason(before) !== reason) {
    if (reason === "merge_failed" && after.result?.merge !== undefined) {
      return { ...event, session: "", kind: "task_attention", taskReason: reason,
        body: `${after.result.merge.target} へ取り込めませんでした。 ${mergeFailureBody(after.result.merge)}` };
    }
    if (reason === "merge_resolved" && after.result?.merge !== undefined) {
      return { ...event, session: "", kind: "task_attention", taskReason: reason,
        body: `${after.result.merge.resolvedCount} ファイルの競合を解決して ${after.result.merge.target} へ取り込みました。` };
    }
    const body = reason === "failed" && after.lastFailure?.code === "codex_spend_limit" ? "Codex の支出上限に達しました。"
      : reason === "failed" && after.lastFailure?.code === "account_switch_required" ? API_AGENT_ERROR_MESSAGES.account_switch_required
      : reason === "failed" && after.lastFailure?.code === "auto_mode_unchecked" ? API_AGENT_ERROR_MESSAGES.auto_mode_unchecked
      : reason === "self_review" && after.outcome === "error" ? "タスクが失敗して止まり、確認を待っています。"
      : ATTENTION_BODY[reason];
    return { ...event, kind: "task_attention", taskReason: reason,
      body: reason === "self_review" && cardCount !== undefined ? `${body} 確認カード ${cardCount} 枚` : body };
  }
  if (isUsageWaiting(after) && !isUsageWaiting(before) && settings.notificationMode === "all") {
    const atMs = after.reason?.values?.atMs;
    const date = new Date(typeof atMs === "number" ? atMs : NaN);
    const reset = after.execution.method === "codex" && after.reason?.values?.estimated !== true && Number.isFinite(date.getTime())
      ? codexLimitMessage({ errorKind: "usage_limit" }, date.toISOString()) : null;
    return { ...event, kind: "usage_limit", taskReason: "usage_limit", body: reset ?? "利用枠が戻るのを待っています。" };
  }
  if ((after.status === "completed" || after.status === "acknowledged") && resultCount(before) !== "completed" &&
      !(after.confirmation === "manager" && before.attention?.code === "manager_review") &&
      (after.notifyOnCompletion ?? settings.notificationMode === "all")) {
    return { ...event, kind: "turn_done", taskReason: "completed", body: "タスクが完了しました。" };
  }
  return undefined;
}

/** キューの直列処理から呼ぶ。通知の送達を待つ間もタスクの操作を進められる。 */
export class TaskNotifications {
  private state?: TaskNoticeState;
  private dirty = false;
  private usageTimer?: () => void;
  private dailyTimer?: () => void;
  private armedDailyAt?: number;
  private inFlight = 0;
  private closed = false;

  constructor(private readonly options: {
    clock: TaskClock;
    store: TaskNoticeStore;
    send: SendTaskNotice;
    recordMergeNotice?: (task: Task, kind: "merge_failed" | "merge_resolved", body: string) => void;
    reviewUsage: () => void;
    onSummary: () => void;
    currentSettings: () => TaskSettings;
    hasUsageWaiting: () => boolean;
    scheduleStops?: () => readonly { taskId: string; title: string }[];
    log: (error: unknown) => void;
  }) {}

  get lastSummary(): TaskQueueSummary | undefined {
    const summary = this.state?.lastSummary;
    return summary === undefined ? undefined : { ...summary };
  }
  get busy(): boolean { return this.usageTimer !== undefined || this.inFlight > 0; }
  get hasDailyWork(): boolean { return (this.state?.dailyPending?.length ?? 0) > 0; }
  get needsSave(): boolean { return this.dirty; }

  close(): void {
    this.closed = true;
    this.usageTimer?.();
    this.usageTimer = undefined;
    this.dailyTimer?.();
  }

  transition(before: Task, after: Task, settings: TaskSettings, getCurrent: () => Task | undefined, cardCount?: number): void {
    const event = taskTransitionNotice(before, after, settings, cardCount);
    if (event === undefined) return;
    if ((event.taskReason === "merge_failed" || event.taskReason === "merge_resolved") && typeof event.body === "string") {
      this.options.recordMergeNotice?.(after, event.taskReason, event.body);
    }
    this.send({ ...event, stillValid: () => {
      const current = getCurrent();
      if (current === undefined || current.attempt !== after.attempt) return false;
      if (event.kind === "task_attention") return attentionReason(current) === event.taskReason;
      const settings = this.options.currentSettings();
      if (event.kind === "usage_limit") return isUsageWaiting(current) && settings.notificationMode === "all";
      return resultCount(current) === "completed" && (current.notifyOnCompletion ?? settings.notificationMode === "all");
    } });
  }

  proposal(task: Task, stillValid: () => boolean): void {
    this.send({ fromTask: true, kind: "task_attention", taskReason: "task_proposal", session: "", id: task.id,
      title: task.title, body: task.createdBy === "manager" ? "担当の bot からタスクの提案があります。"
        : task.opsCreated === true ? "コマンドからタスクの提案があります。" : "外部エージェントからタスクの提案があります。",
      stillValid: () => !this.closed && stillValid() });
  }

  async reconcile(tasks: readonly Task[], settings: TaskSettings, flushUsage = false): Promise<void> {
    if (this.closed) return;
    try {
      if (this.state === undefined) {
        const stored = await this.options.store.readNoticeState();
        // M4 導入前に終わったタスクを、初回のまとめに入れない。
        this.state = stored ?? {
          seen: tasks.flatMap((task) => {
            const result = resultCount(task);
            return result === undefined ? [] : [[task.id, `${task.attempt}:${result}`]];
          }),
          pending: [], usageAnnounced: false,
        };
        this.dirty = stored === null;
      }

      const previous = this.state;
      const scheduleStops = this.options.scheduleStops?.() ?? [];
      const announcedScheduleStops = new Set(previous.announcedScheduleStops);
      const unannouncedStops = scheduleStops.filter(({ taskId }) => !announcedScheduleStops.has(taskId));
      const ids = new Set(tasks.map((task) => task.id));
      const seen = new Map(previous.seen.filter(([id]) => ids.has(id)));
      const pending = new Map(previous.pending);
      const dailyMinute = settings.dailySummaryMinute;
      const dailyEnabled = dailyMinute != null;
      const daily = new Map(dailyEnabled ? previous.dailyPending : []);
      for (const task of tasks) {
        if (task.reviewKind !== undefined) continue;
        const result = resultCount(task);
        if (result === undefined) continue;
        const marker = `${task.attempt}:${result}`;
        if (seen.get(task.id) === marker) continue;
        seen.set(task.id, marker);
        pending.set(task.id, result);
        if (dailyEnabled) daily.set(task.id, result);
      }

      const usageCount = tasks.filter(isUsageWaiting).length;
      const usageAnnounced = usageCount > 0 && previous.usageAnnounced;
      const groupUsage = settings.notificationMode === "attention_only" && usageCount > 0 && !usageAnnounced;
      if (!groupUsage) {
        this.usageTimer?.();
        this.usageTimer = undefined;
      } else if (!flushUsage) {
        this.usageTimer ??= this.options.clock.timer(USAGE_GROUP_DELAY_MS, () => {
          this.usageTimer = undefined;
          this.options.reviewUsage();
        });
      }
      const announceUsage = groupUsage && flushUsage;
      let newSummary: TaskQueueSummary | undefined;
      const now = this.options.clock.now();
      const scheduled = previous.dailyMinute === undefined || previous.dailyMinute === dailyMinute ? previous.dailyAtMs : undefined;
      let dailyAtMs = dailyEnabled && daily.size > 0 ? scheduled ?? nextDailySummary(now, dailyMinute) : undefined;
      let dailySummary = false;
      if (dailyAtMs !== undefined && now >= dailyAtMs) {
        dailySummary = true;
        newSummary = { id: randomUUID(), atMs: now, completed: 0, failed: 0, cancelled: 0 };
        for (const count of daily.values()) newSummary[count]++;
      }
      const drained = pending.size > 0 && !tasks.some(isInQueue);
      if (drained && settings.notifyWhenQueueEnds && !dailySummary) {
        newSummary = { id: randomUUID(), atMs: this.options.clock.now(), completed: 0, failed: 0, cancelled: 0 };
        for (const result of pending.values()) newSummary[result]++;
      }
      const observed = { ...previous, seen: [...seen], pending: [...pending], usageAnnounced,
        dailyPending: daily.size > 0 ? [...daily] : undefined, dailyAtMs, dailyMinute: dailyMinute ?? undefined };
      if (dailySummary) dailyAtMs = undefined;
      const next = {
        ...observed, pending: drained ? [] : observed.pending,
        usageAnnounced: announceUsage || usageAnnounced, lastSummary: newSummary ?? previous.lastSummary,
        announcedScheduleStops: scheduleStops.length > 0 ? scheduleStops.map(({ taskId }) => taskId) : undefined,
        dailyPending: dailySummary ? undefined : observed.dailyPending, dailyAtMs,
      };
      this.armDaily(next.dailyAtMs, now);
      const changed = this.dirty || JSON.stringify(next) !== JSON.stringify(previous);
      if (!changed) return;
      try {
        // 先に記録を確定し、送信の途中で hub が落ちても次の hub から同じまとめを送らない。
        await this.options.store.writeNoticeState(next);
      } catch (error) {
        this.state = observed;
        throw error;
      }
      this.state = next;
      this.dirty = false;
      for (const { taskId, title } of unannouncedStops) {
        const session = tasks.find((task) => task.id === taskId)?.sessionName ?? "";
        this.send({ fromTask: true, kind: "task_attention", taskReason: "schedule_stopped", session, id: taskId,
          title, body: "タスクが3回続けて失敗したため、繰り返しを無効にしました。",
          stillValid: () => !this.closed && this.options.scheduleStops?.().some((entry) => entry.taskId === taskId) === true });
      }
      if (announceUsage) {
        this.send({ fromTask: true, kind: "task_summary", taskReason: "usage_limit", session: "", id: randomUUID(),
          title: "利用枠待ち", body: `${usageCount} 件のタスクは利用枠が戻るのを待っています。`,
          stillValid: () => this.options.hasUsageWaiting() && this.options.currentSettings().notificationMode === "attention_only" });
      }
      if (newSummary !== undefined) {
        this.options.onSummary();
        const { id, completed, failed, cancelled } = newSummary;
        const counts = [completed > 0 ? `${completed} 件完了` : "", failed > 0 ? `${failed} 件失敗` : "",
          cancelled > 0 ? `${cancelled} 件中止` : ""];
        this.send({ fromTask: true, kind: "task_summary", taskReason: "queue_ended", session: "", id,
          title: dailySummary ? "毎日のタスクまとめ" : "タスクのまとめ", body: counts.filter(Boolean).join("・") });
      }
    } catch (error) {
      this.dirty = true;
      this.options.log(error);
    }
  }

  private armDaily(at: number | undefined, now: number): void {
    if (this.armedDailyAt === at) return;
    this.dailyTimer?.();
    this.armedDailyAt = at;
    this.dailyTimer = at === undefined ? undefined : this.options.clock.timer(Math.max(0, at - now), () => {
      this.armedDailyAt = undefined;
      this.dailyTimer = undefined;
      this.options.reviewUsage();
    });
  }

  private send(event: PushEventInput): void {
    if (this.closed) return;
    this.inFlight++;
    void Promise.resolve().then(() => this.options.send(event)).catch(this.options.log).finally(() => { this.inFlight--; });
  }
}
