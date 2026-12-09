import { taskFailureResponse, type TaskQueueRequest, type TaskQueueResponse } from "../protocol/taskMessages.js";
import type { TaskQueue } from "../tasks/queue.js";
import type { TaskOrigin } from "../tasks/types.js";
import { encodeHubMessage, type HubClientMessage, type TaskSessionIndex } from "./hubProtocol.js";

export class TaskHubRelay {
  private readonly watchers = new Map<object, (line: string) => void>();
  private readonly indexClients = new Map<object, (line: string) => void>();
  private indexLine?: string;
  private queue?: TaskQueue;

  constructor(private readonly log: (message: string) => void = () => {}) {}

  attach(queue: TaskQueue): void { this.queue = queue; }

  disconnect(client: object): void {
    this.watchers.delete(client);
    this.indexClients.delete(client);
  }

  connectIndex(client: object, write: (line: string) => void): void {
    this.indexClients.set(client, write);
    if (this.indexLine !== undefined) write(this.indexLine);
  }

  updateIndex(index: TaskSessionIndex): void {
    const line = encodeHubMessage({ type: "task_session_index", ...index });
    this.indexLine = index.names.length > 0 || index.conversationIds.length > 0 || (index.codexSandboxScopes?.length ?? 0) > 0 ? line : undefined;
    for (const [client, write] of this.indexClients) {
      try { write(line); }
      catch { this.disconnect(client); }
    }
  }

  changed(): void {
    const line = encodeHubMessage({ type: "task_queue_changed" });
    for (const [client, write] of this.watchers) {
      try { write(line); }
      catch (error) {
        this.disconnect(client);
        this.log(`タスク管理の購読先への書き込みに失敗: ${String(error)}`);
      }
    }
  }

  async handle(
    client: object, write: (line: string) => void,
    message: Extract<HubClientMessage, { type: "task_queue_request" | "task_queue_watch" }>,
  ): Promise<void> {
    if (message.type === "task_queue_watch") {
      this.watch(client, write, message.enabled);
      return;
    }
    const { payload } = message;
    // 購読だけを受信順に確定させる。Git を待つ古い一覧応答から購読を復活させない。
    const origin = message.origin ?? "app";
    if (origin === "app" && payload.type === "task_list_request" && payload.watch !== undefined) this.watch(client, write, payload.watch);
    let response: TaskQueueResponse;
    try {
      response = this.queue === undefined ? taskFailureResponse(payload, "unavailable") : await dispatch(this.queue, payload, origin);
    } catch (error) {
      this.log(`タスク管理の中継に失敗: ${String(error)}`);
      response = taskFailureResponse(payload, "unavailable");
    }
    try { write(encodeHubMessage({ type: "task_queue_response", id: message.id, payload: response })); }
    catch { this.disconnect(client); }
  }

  private watch(client: object, write: (line: string) => void, enabled: boolean): void {
    if (enabled) this.watchers.set(client, write);
    else this.watchers.delete(client);
  }
}

async function dispatch(queue: TaskQueue, message: TaskQueueRequest, origin: TaskOrigin): Promise<TaskQueueResponse> {
  const { id, v } = message;
  if (origin === "bot") {
    const proposal = message.type === "task_put" && message.taskId === undefined && message.draft === true;
    const externalManager = message.type === "task_detail_request" ||
      (message.type === "task_list_request" && message.cwd !== undefined && message.watch !== true) ||
      (message.type === "task_action" && ["review_pass", "review_redo", "review_ask"].includes(message.action));
    if (!proposal && !externalManager) return taskFailureResponse(message, "bot_task_operation_denied");
  }
  const context = { origin, requestId: id };
  switch (message.type) {
    case "task_list_request": return { type: "task_list_response", id, v, ...await queue.list(context, message.cwd, message.botId, message.missionId,
      { endedLimit: message.endedLimit, endedBefore: message.endedBefore, endedSince: message.endedSince,
        supportsTaskExecutionBot: message.supportsTaskExecutionBot, supportsTaskFailureRecovery: message.supportsTaskFailureRecovery }) };
    case "task_detail_request": return { type: "task_detail_response", id, v, ...await queue.detail(context, message.taskId) };
    case "task_lookup_request": return { type: "task_lookup_response", id, v, ...await queue.lookup(context, message.taskIds) };
    case "task_put": return { type: "task_put_result", id, v, ...await queue.put(context, message) };
    case "task_merge_request": return { type: "task_merge_result", id, v, ...await queue.merge(message) };
    case "task_action": return { type: "task_action_result", id, v, ...await queue.action(context, message.taskId, message.action, message) };
    case "task_schedule_put": return { type: "task_schedule_result", id, v, ...await queue.putSchedule(context, message) };
    case "task_schedule_remove": return { type: "task_schedule_result", id, v, ...await queue.removeSchedule(context, message.scheduleId) };
    case "task_reorder": return { type: "task_reorder_result", id, v, ...await queue.reorder(context, message.ids) };
    case "task_settings_set": return { type: "task_settings_result", id, v, ...await queue.setSettings(context, message.patch) };
  }
}
