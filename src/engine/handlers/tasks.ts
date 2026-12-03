import { randomUUID } from "node:crypto";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import { TASK_RESPONSE_TYPES, taskFailureResponse, type TaskQueueRequest, type TaskQueueResponse } from "../../protocol/taskMessages.js";
import { engineDiag, type HandlerContext, type HandlerRegistry } from "../context.js";

function requiresAutomation(message: TaskQueueRequest): boolean {
  switch (message.type) {
    case "task_put":
      return message.task.verificationPresetId !== undefined || message.task.confirmation === "manager" ||
        message.task.execution?.method === "api_single";
    case "task_schedule_put": return message.schedule.execution?.method === "api_single";
    case "task_action":
      return message.action === "manager_open" || message.action.startsWith("review_") || message.execution?.method === "api_single";
    case "task_settings_set":
      return message.patch.manager !== undefined || message.patch.dailySummaryMinute !== undefined ||
        message.patch.projectOverrides?.some((entry) => entry.manager !== undefined) === true ||
        message.patch.presets?.some((entry) => entry.execution.method === "api_single") === true;
    default: return false;
  }
}

async function forwardTaskRequest(message: TaskQueueRequest, ctx: HandlerContext): Promise<void> {
  const v = ctx.state.negotiatedVersion;
  if (ctx.state.clientKind === "cli") {
    ctx.writer.write({ ...taskFailureResponse(message, "unavailable"), v });
    return;
  }
  const usesReviewCards = (message.type === "task_put" && message.task.reviewCards !== undefined) ||
    (message.type === "task_settings_set" && message.patch.projectReviewCards !== undefined) ||
    (message.type === "task_action" && (message.deckId !== undefined || message.cardAnswers !== undefined));
  if (usesReviewCards) {
    const supported = ctx.taskReviewCardsSupported?.();
    if (supported !== true) {
      ctx.writer.write({ ...taskFailureResponse(message, supported === false ? "task_review_cards_unsupported" : "unavailable"), v });
      return;
    }
  }
  const changesTag = (message.type === "task_put" && message.task.exclusiveTag !== undefined) ||
    (message.type === "task_schedule_put" && message.schedule.exclusiveTag !== undefined);
  if (changesTag) {
    const supported = ctx.taskExclusiveTagsSupported?.();
    if (supported !== true) {
      ctx.writer.write({ ...taskFailureResponse(message, supported === false ? "exclusive_tags_unsupported" : "unavailable"), v });
      return;
    }
  }
  if (requiresAutomation(message)) {
    const supported = ctx.taskAutomationSupported?.();
    if (supported !== true) {
      ctx.writer.write({ ...taskFailureResponse(message, supported === false ? "task_automation_unsupported" : "unavailable"), v });
      return;
    }
  }
  if (message.type === "task_list_request" && message.watch !== undefined) ctx.setTaskWatch?.(message.watch);
  const id = randomUUID();
  // 中止の確認や作業先の解決に続く台帳の保存まで待ってから応答を諦める。
  const timeoutMs = message.type === "task_list_request" || message.type === "task_detail_request" ? 5_000 : message.type === "task_merge_request" ? 150_000 : 15_000;
  try {
    const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "task_queue_response" }>>(
      { type: "task_queue_request", id, payload: message }, id, timeoutMs,
    );
    if (result.type !== "task_queue_response" || result.payload.id !== message.id || result.payload.type !== TASK_RESPONSE_TYPES[message.type]) {
      throw new Error("タスク管理応答の種類または ID が一致しない");
    }
    ctx.writer.write({ ...result.payload, v });
  } catch {
    engineDiag(`タスク管理の中継に失敗 type=${message.type}`);
    ctx.writer.write({ ...taskFailureResponse(message, "unavailable"), v });
  }
}

/**
 * 解読できなかった行がタスク管理の要求で、id が読めれば失敗の応答を作る。黙って捨てるとアプリは返事を待ち続け、
 * 「登録できたか確認できませんでした」で同じ要求を送り直すしかなくなる（送り直しても同じ理由で捨てられる）。
 */
export function undecodableTaskRequestFailure(line: string, v: number): TaskQueueResponse | undefined {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return undefined; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { type, id } = raw as Record<string, unknown>;
  if (typeof type !== "string" || !Object.hasOwn(TASK_RESPONSE_TYPES, type)) return undefined;
  if (typeof id !== "string" || id.trim() === "") return undefined;
  return { type: TASK_RESPONSE_TYPES[type as keyof typeof TASK_RESPONSE_TYPES], v, id, ok: false, error: "invalid_task" };
}

export const taskHandlers: HandlerRegistry = {
  task_list_request: forwardTaskRequest,
  task_detail_request: forwardTaskRequest,
  task_lookup_request: forwardTaskRequest,
  task_merge_request: forwardTaskRequest,
  task_put: forwardTaskRequest,
  task_schedule_put: forwardTaskRequest,
  task_schedule_remove: forwardTaskRequest,
  task_action: forwardTaskRequest,
  task_reorder: forwardTaskRequest,
  task_settings_set: forwardTaskRequest,
};
