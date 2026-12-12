import { taskRetryAtMs, type TaskFailureEvent } from "./retry.js";
import { taskInstructions, taskTextPrefix } from "./text.js";
import { TASK_ACTIONS, TASK_REVIEW_HISTORY_LIMIT, taskReviewRunBudgetMs, type Task, type TaskAttention, type TaskReason, type TaskReviewEntry } from "./types.js";

export function taskMergeInProgress(task: Task): boolean {
  const state = task.result?.merge?.state;
  return state === "queued" || state === "running";
}

export function isTerminalTask(task: Task): boolean {
  return task.status === "completed" || task.status === "acknowledged" || task.status === "failed" || task.status === "cancelled";
}

/** 完了したまま自動取り込みに失敗し、要対応に出ているタスク。利用者が手動で完了にできる。 */
export function hasOpenMergeFailure(task: Task): boolean {
  return (task.status === "completed" || task.status === "acknowledged") && task.result?.merge?.state === "failed" &&
    task.reviewKind === undefined && task.execution.method !== "api_single";
}

/** 作業先が残っている通常タスクの失敗を、利用者が確認または保留に戻せる。 */
function canReturnFailedTask(task: Task): boolean {
  return task.status === "failed" && task.reviewKind === undefined && task.execution.method !== "api_single" &&
    task.sessionName !== undefined && task.sessionId !== undefined && task.worktreePath !== undefined &&
    task.result?.merge?.state === undefined;
}

/** 送信が確定できず作業先が残っているときは、失敗のまま同じ会話を確認できるよう要対応に出す。 */
export function failureNeedsAttention(task: Task): boolean {
  return canReturnFailedTask(task) && task.lastFailure?.code === "not_delivered";
}

/** 起動状態を待機へ戻した後も、送信直前の保存から受領確定までは会話が動いている可能性がある。 */
export function hasUnconfirmedTaskDelivery(task: Task): boolean {
  return task.pendingDeliveryRecovery === true && !isTerminalTask(task) &&
    task.launch?.phase === "started" && task.launch.inputAtMs !== undefined;
}

export function codexUsageResumeAtMs(task: Task): number | undefined {
  if (task.execution.method !== "codex" || task.status !== "deferred" || task.reason?.code !== "usage_limit" ||
      task.sessionName === undefined || task.sessionId === undefined) return undefined;
  const atMs = task.reason.values?.["atMs"];
  return typeof atMs === "number" && Number.isFinite(atMs) ? atMs : undefined;
}

export function canEditTask(task: Task): boolean {
  return task.status === "draft" || task.status === "queued" || task.status === "deferred";
}

/** 操作の前提を契約とそろえる。起動・中止などの副作用は呼び出し側が確定させる。 */
export function checkTaskAction(task: Task, action: string): "invalid_state" | "unsupported_action" | undefined {
  const knownAction = TASK_ACTIONS.find((candidate) => candidate === action);
  if (knownAction === undefined) return "unsupported_action";
  switch (knownAction) {
    case "start_now":
    case "hold":
      return task.status === "queued" ? undefined : "invalid_state";
    case "resume":
      return task.status === "deferred" && (task.reason?.code === "held" || task.reason?.code === "budget_reached")
        ? undefined : "invalid_state";
    case "cancel":
      return task.status === "draft" || isTerminalTask(task) ? "invalid_state" : undefined;
    case "retry":
      return (task.status === "failed" || task.status === "cancelled" ||
        (task.missionClosed === true && (task.status === "completed" || task.status === "acknowledged"))) &&
        task.prompt.trim() !== "" ? undefined : "invalid_state";
    case "reopen":
      if (task.reviewKind !== undefined) return "invalid_state";
      // 確認待ち（自分の確認）は、結果を見た利用者が自分の指摘で差し戻せる。
      if (task.status === "attention") return task.attention?.code === "self_review" ? undefined : "invalid_state";
      return (task.status === "completed" || task.status === "acknowledged") &&
        (task.outcome === undefined || task.outcome === "success")
        ? undefined : "invalid_state";
    case "archive":
      if (task.reviewKind !== undefined && task.reviewApplied !== true) return "invalid_state";
      return task.status === "draft" || isTerminalTask(task) ? undefined : "invalid_state";
    case "approve":
      return task.status === "attention" && task.attention?.code === "self_review" ? undefined : "invalid_state";
    case "return_to_review":
    case "return_to_hold":
      return canReturnFailedTask(task) ? undefined : "invalid_state";
    case "complete_manually":
      if (hasOpenMergeFailure(task)) return undefined;
      return task.status === "attention" && (task.attention?.code === "held_externally" || isTaskMcpBlocked(task)) &&
        task.reviewKind === undefined && task.execution.method !== "api_single" ? undefined : "invalid_state";
  }
}

export type TaskEvent = TaskFailureEvent
  | { type: "submit" | "start_now" | "hold" | "resume" | "cancel" | "retry" | "approve" | "complete_manually" | "return_to_review" | "return_to_hold" }
  | { type: "start" | "started" | "requeue_start" | "complete" | "mark_seen" | "retry_due" }
  | { type: "reopen"; note: string; instruction?: string; by?: "user" | "manager"; draft?: boolean }
  | { type: "needs_attention"; attention: TaskAttention }
  | { type: "usage_resumed" }
  | { type: "attention_cleared"; to: "starting" | "running" }
  | { type: "defer"; reason: TaskReason; outcome?: "budget_reached" };

function inFlight(task: Task): boolean {
  return task.status === "starting" || task.status === "running"
    || (task.status === "attention" && !isTaskResultReview(task));
}

export function taskReviewCardRequest(task: Readonly<Task>): Task["reviewCardRequest"] {
  const request = task.reviewCardRequest;
  return request?.attempt === task.attempt && request.sessionName === task.sessionName && request.sessionId === task.sessionId ?
    request : undefined;
}

export function isTaskResultReview(task: Task): boolean {
  return task.status === "attention" && (task.attention?.code === "self_review" || task.attention?.code === "manager_review");
}

export function isTaskMcpBlocked(task: Readonly<Task>): boolean {
  return task.status === "attention" && task.attention?.code === "auto_mode_mcp_blocked";
}

/**
 * 確認待ちの会話で利用者が発言して始まった試行。確認待ちに入った後の確認者は利用者なので、
 * この試行の結果には bot の判断も検証も付けない。差し戻しとリトライは試行の番号が進むので、ここに当たらない。
 */
export function isUserConversationAttempt(task: Readonly<Task>): boolean {
  return task.userTurnAttempt !== undefined && task.userTurnAttempt === task.attempt;
}

/** 確認のやり取りを履歴へ足す。今の判断が後で上書き・消去されても読めるようにする。空の文は足さない。 */
export function recordTaskReview(task: Task, entry: Omit<TaskReviewEntry, "attempt">): Task {
  const note = taskTextPrefix(entry.note.trim(), 2_000);
  if (note === "") return task;
  return { ...task, reviewHistory: [...task.reviewHistory ?? [], { ...entry, note, attempt: task.attempt }].slice(-TASK_REVIEW_HISTORY_LIMIT) };
}

function queued(task: Task): Task {
  return { ...task, status: "queued", reason: undefined, attention: undefined, outcome: undefined,
    endedAtMs: undefined, confirmedAtMs: undefined, confirmedBy: undefined, result: undefined, resultCapturePending: undefined,
    manualCompletionWorktree: undefined, mergeFailureCompletedAtMs: undefined, returnedToReviewWorktree: undefined, returnedToHold: undefined };
}

/** null は無効な遷移。入力を変えず、同じ値から同じ遷移を得る。 */
export function transitionTask(task: Task, event: TaskEvent, nowMs: number): Task | null {
  switch (event.type) {
    case "submit":
      return task.status === "draft" ? queued(task) : null;
    case "start_now":
      return checkTaskAction(task, event.type) === undefined ? { ...task, startNow: true } : null;
    case "hold":
      return checkTaskAction(task, event.type) === undefined
        ? { ...task, status: "deferred", startNow: undefined, reason: { code: "held" } } : null;
    case "resume":
      if (checkTaskAction(task, event.type) !== undefined) return null;
      return task.returnedToHold
        ? { ...queued(task), returnedToHold: true, reviewApplied: undefined, reviewRounds: undefined, reviewNote: undefined,
          reviewBotId: undefined, reviewBotName: undefined, reviewOrigin: undefined }
        : queued(task);
    case "start":
      return task.status === "queued" || (codexUsageResumeAtMs(task) ?? Infinity) <= nowMs
        ? { ...task, status: "starting", reason: undefined, startNow: undefined, attempt: task.attempt + 1, startedAtMs: nowMs,
          ...(task.reviewKind !== undefined ? { reviewDeadlineMs: nowMs + taskReviewRunBudgetMs(task.execution), reviewWaitingForQuota: undefined } : {}) } : null;
    case "started":
      return task.status === "starting"
        ? { ...task, status: "running", pendingDeliveryRecovery: undefined, reopenWorktree: undefined,
          reopenedInstructions: undefined, returnedToHold: undefined } : null;
    case "requeue_start": {
      if (task.status !== "starting") return null;
      const awaitingReceipt = task.launch?.phase === "started" && task.launch.inputAtMs !== undefined;
      return { ...queued(task), returnedToHold: task.returnedToHold, pendingDeliveryRecovery: awaitingReceipt ? true : undefined,
        ...(task.reviewKind !== undefined && !awaitingReceipt ? { reviewDeadlineMs: undefined } : {}) };
    }
    case "needs_attention":
      if (!inFlight(task) || event.attention.code === "self_review") return null;
      // 同じ待ちの再掲で枠を譲る時刻が後ろにずれないようにする。
      if (task.attention?.code === event.attention.code && task.attention.sinceMs <= event.attention.sinceMs) return task;
      return { ...task, status: "attention", attention: event.attention };
    case "attention_cleared":
      return task.status === "attention" && !isTaskResultReview(task)
        ? { ...task, status: event.to, attention: undefined, ...(event.to === "running" ? { returnedToHold: undefined } : {}) } : null;
    case "usage_resumed":
      return task.status === "deferred" && task.reason?.code === "usage_limit"
        ? { ...task, status: "running", reason: undefined, returnedToHold: undefined } : null;
    case "defer":
      return inFlight(task)
        ? { ...task, status: "deferred", attention: undefined, reason: event.reason, outcome: event.outcome } : null;
    case "retry_scheduled":
      return inFlight(task) && event.failure.attempt === task.attempt && taskRetryAtMs(event.reason) !== undefined
        ? { ...task, status: "deferred", attention: undefined, retryCount: task.retryCount + 1, lastFailure: event.failure, reason: event.reason,
          ...(task.reviewKind !== undefined ? { reviewDeadlineMs: undefined } : {}) } : null;
    case "retry_due": {
      const atMs = taskRetryAtMs(task.reason);
      return task.status === "deferred" && atMs !== undefined && atMs <= nowMs
        ? { ...queued(task), returnedToHold: task.returnedToHold } : null;
    }
    case "fail":
      return inFlight(task) && event.failure.attempt === task.attempt
        ? { ...task, status: "failed", reason: undefined, attention: undefined, endedAtMs: nowMs, outcome: "error",
          lastFailure: event.failure, pendingDeliveryRecovery: undefined, returnedToHold: undefined } : null;
    case "complete":
      if (task.status !== "running") return null;
      return task.confirmation !== "none" || task.verificationPresetId !== undefined
        ? { ...task, status: "attention", attention: {
          code: !isUserConversationAttempt(task) && (task.confirmation === "manager" || task.verificationPresetId !== undefined)
            ? "manager_review" : "self_review", sinceMs: nowMs,
        }, endedAtMs: nowMs, outcome: "success" }
        : { ...task, status: "completed", endedAtMs: nowMs, outcome: "success" };
    case "return_to_review":
    case "return_to_hold": {
      if (!canReturnFailedTask(task)) return null;
      const retained = { ...task, startNow: undefined, pendingDeliveryRecovery: undefined, resultCapturePending: undefined,
        confirmedAtMs: undefined, confirmedBy: undefined, reviewJobId: undefined, reviewRetryAtMs: undefined };
      if (event.type === "return_to_hold") {
        return { ...retained, status: "deferred", reason: { code: "held" }, attention: undefined,
          endedAtMs: undefined, outcome: undefined, retryCount: 0, returnedToHold: true };
      }
      return { ...retained, status: "attention", reason: undefined, attention: { code: "self_review", sinceMs: nowMs },
        returnedToReviewWorktree: task.worktreePath, outcome: "error" };
    }
    case "approve":
      if (checkTaskAction(task, event.type) !== undefined) return null;
      return task.returnedToReviewWorktree !== undefined
        ? { ...task, status: "completed", attention: undefined, outcome: "success", endedAtMs: nowMs, confirmedAtMs: nowMs, confirmedBy: "self",
          returnedToReviewWorktree: undefined, manualCompletionWorktree: task.returnedToReviewWorktree,
          // 送信が確認できなかった試行の返答は採取せず、記録してあるワークツリーを調べる。
          launch: task.launch === undefined ? undefined : { ...task.launch, inputAtMs: undefined, text: undefined, turnAttempt: undefined } }
        : { ...task, status: "completed", attention: undefined };
    case "complete_manually":
      if (checkTaskAction(task, event.type) !== undefined) return null;
      if (hasOpenMergeFailure(task)) {
        // 完了の状態・確認・会話・ワークツリーはそのまま。失敗の記録だけを外し、この試行では自動で取り込み直さない。
        // 取り込みたくなったら、手動の取り込み（task_merge_request）は今までどおり使える。
        const { target, aheadCount } = task.result!.merge!;
        return { ...task, mergeFailureCompletedAtMs: nowMs, mergeDeliveryId: undefined, mergeCheckpoint: undefined,
          result: { ...task.result, merge: { target, aheadCount } } };
      }
      return { ...task, status: "completed", attention: undefined, reason: undefined, startNow: undefined,
        endedAtMs: nowMs, outcome: "success", manualCompletionWorktree: task.worktreePath ?? null,
        confirmedAtMs: nowMs, confirmedBy: "self", result: undefined, resultCapturePending: undefined,
        pendingDeliveryRecovery: undefined, reopenWorktree: undefined, reopenedInstructions: undefined,
        mergeDeliveryId: undefined, mergeCheckpoint: undefined, returnedToHold: undefined,
        // 会話は引き継ぐが、タスクからの送信を照合した結果として過去の返答を採取しない。
        launch: task.launch === undefined ? undefined : { ...task.launch, inputAtMs: undefined, text: undefined, turnAttempt: undefined } };
    case "mark_seen":
      return task.status === "completed" ? { ...task, status: "acknowledged" } : null;
    case "cancel":
      return checkTaskAction(task, event.type) === undefined
        ? { ...task, status: "cancelled", reason: undefined, attention: undefined, startNow: undefined, endedAtMs: nowMs,
          outcome: "interrupted", pendingDeliveryRecovery: undefined, returnedToReviewWorktree: undefined, returnedToHold: undefined } : null;
    case "reopen":
      if (checkTaskAction(task, event.type) !== undefined) return null;
      // 下書きへ戻す差し戻しは、利用者が登録するまで始めない。指摘は空でもよい（空の指摘は履歴にも足さない）。
      return { ...queued(recordTaskReview(task, { atMs: nowMs, by: event.by ?? "user", verdict: "redo", note: event.note })),
        ...(event.draft === true ? { status: "draft" as const } : {}),
        reopenedInstructions: event.draft === true ? taskInstructions(task) : undefined,
        startedAtMs: undefined, startNow: undefined, notBeforeMs: undefined, retryCount: 0,
        lastFailure: undefined, pendingDeliveryRecovery: undefined, retryFromScratch: undefined,
        // 以前の受領印は、新しい試行の起動計画に使わない。再開先と会話世代はそのまま引き継ぐ。
        launch: task.launch === undefined ? undefined : { ...task.launch, phase: "sent" },
        // 確認待ちからの差し戻しは、会話から送る指摘と同じく自動の往復回数に数えず、今の回数も保つ。
        reviewRounds: task.status === "attention" ? task.reviewRounds : undefined,
        reviewApplied: undefined, reviewJobId: undefined, reviewNote: undefined,
        reviewBotId: undefined, reviewBotName: undefined, reviewOrigin: undefined, reviewRetryAtMs: undefined,
        verifiedAttempt: undefined,
        reviewCardReopen: undefined,
        reviewInstruction: event.instruction === undefined && event.note === "" ? undefined :
          `利用者からの指摘を確認し、作業を修正してください。\n${event.instruction ?? event.note}` };
    case "retry":
      return checkTaskAction(task, event.type) === undefined ? { ...queued(task), retryCount: 0, pendingDeliveryRecovery: undefined,
        reviewRounds: undefined, reviewApplied: undefined, reviewJobId: undefined,
        reviewCardReopen: task.reopenWorktree !== undefined ? task.reviewCardReopen : undefined,
        reviewInstruction: task.reopenWorktree !== undefined ? task.reviewInstruction : undefined,
        reviewNote: undefined, reviewBotId: undefined, reviewBotName: undefined, reviewOrigin: undefined, reviewRetryAtMs: undefined, missionClosed: undefined } : null;
  }
}
