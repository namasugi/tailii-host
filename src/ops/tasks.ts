import { isAbsolute } from "node:path";
import { requireObject, ProtocolDecodeError } from "../protocol/common.js";
import { decodeTaskExecutionSelection, decodeTaskPutFields } from "../protocol/taskValues.js";
import type { TaskExecutionSelection, TaskPutFields } from "../protocol/taskMessages.js";
import type { TaskQueue, TaskOpsMutationCheck, TaskOpsTarget } from "../tasks/queue.js";
import type { TaskReply } from "../tasks/operations.js";
import { TASK_STATUSES, type TaskOperationContext } from "../tasks/types.js";
import type { OpsArgs, OpsHandler, OpsResult } from "./contract.js";
import type { OpsRecovery } from "./ledger.js";

const reasons: Record<string, string> = {
  approval_bypass_requires_normal_execution: "ツール承認が働く実行設定またはプリセットを指定してください。",
  ops_permission_changed: "タスクの実効設定を確認できません。通常の許可モードとサンドボックスを選び直してください。",
  ops_execution_settings_unavailable: "継承する Codex のサンドボックスをタスクに保存できません。--codex-sandbox かプリセットで選んでください。",
  ops_literal_required: "端末の制御コマンドとして解釈されない本文と定型文を指定してください。モデルは --model で指定できます。",
  ops_pending_input: "会話の入力欄に未送信の入力が残っています。会話を確認してからタスクを再開してください。",
  invalid_state: "この状態のタスクでは指定の操作を実行できません。",
  invalid_cwd: "既存の作業フォルダを指定してください。",
};

function failure(error: string): OpsResult {
  if (["storage_failed", "unavailable", "cancel_failed"].includes(error)) return { status: "execution_failed", reason: error };
  const reason = Object.hasOwn(reasons, error) ? reasons[error] : undefined;
  return { status: error, ...(reason === undefined ? {} : { reason }) };
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

const taskFields = new Set([
  "cwd", "prompt", "notBeforeMs", "title", "priority", "kind", "kindInstruction", "confirmation", "exclusiveTag", "createWorktree",
  "promptAppendix", "presetId", "execution",
]);
const allowedArguments: Record<string, readonly string[]> = {
  "task.list": ["cwd", "state"], "task.settings": [], "task.show": ["taskId"],
  "task.create": ["task", "draft"], "task.edit": ["taskId", "task"], "task.register": ["taskId"], "task.cancel": ["taskId"],
  "task.resume": ["taskId"], "task.retry": ["taskId", "execution", "presetId"],
};

export function createOpsTaskHandler(queue: TaskQueue): OpsHandler {
  return async (operation, args, requestId) => {
    if (!Object.hasOwn(allowedArguments, operation) ||
        Object.keys(args).some((key) => !allowedArguments[operation]!.includes(key))) return failure("invalid_arguments");
    const context: TaskOperationContext = { origin: "ops", requestId: requestId ?? operation };
    const taskId = stringArg(args.taskId);
    if (!["task.list", "task.settings", "task.create"].includes(operation) && taskId === undefined) return failure("invalid_arguments");
    if (operation === "task.list" || operation === "task.settings") {
      const cwd = stringArg(args.cwd);
      if (args.cwd !== undefined && (cwd === undefined || !isAbsolute(cwd))) return failure("invalid_arguments");
      const state = args.state;
      if (state !== undefined && state !== "held" && !TASK_STATUSES.some((status) => status === state)) return failure("invalid_arguments");
      const result = await queue.list(context, cwd);
      if (!result.ok) return failure(result.error);
      if (operation === "task.settings") return { status: "ok", settings: result.settings, pauseReason: result.pauseReason };
      return { status: "ok", project: result.project, slots: result.slots, pauseReason: result.pauseReason,
        tasks: result.tasks.filter((task) => state === undefined || state === task.status ||
          (state === "held" && task.status === "deferred" && task.reason?.code === "held")) };
    }
    if (operation === "task.show") {
      const result = await queue.detail(context, taskId!);
      return result.ok ? { status: "ok", task: result.task } : failure(result.error);
    }
    if (requestId === undefined) return failure("invalid_arguments");

    let mutate: (check: TaskOpsMutationCheck) => Promise<TaskReply<{ task?: { id: string } }>>;
    try {
      if (operation === "task.create" || operation === "task.edit" || operation === "task.register") {
        let fields: TaskPutFields = {};
        if (operation !== "task.register") {
          const raw = requireObject(args.task, "task");
          if (Object.keys(raw).some((key) => !taskFields.has(key)) ||
              (operation === "task.edit" && Object.keys(raw).length === 0)) return failure("invalid_arguments");
          fields = decodeTaskPutFields(raw);
          if (fields.cwd !== undefined && !isAbsolute(fields.cwd)) return failure("invalid_cwd");
          if (fields.prompt !== undefined && Buffer.byteLength(fields.prompt) > 256 * 1024) return failure("invalid_task");
          if (operation === "task.create" && (fields.cwd === undefined ||
              (args.draft !== undefined && typeof args.draft !== "boolean"))) return failure("invalid_arguments");
        }
        if (operation === "task.create" && args.draft !== true && !fields.prompt?.trim()) return failure("invalid_task");
        if (operation === "task.create" && fields.prompt === undefined) fields.prompt = "";
        const draft = operation === "task.create" ? args.draft === true : operation === "task.register" ? false : undefined;
        mutate = (check) => queue.put(context, { taskId, draft, task: fields }, check, operation === "task.register");
      } else {
        const action = operation.slice("task.".length);
        const selection: TaskExecutionSelection = action === "retry" ? decodeTaskExecutionSelection(args) : {};
        mutate = (check) => queue.action(context, taskId!, action, selection, false, check);
      }
    } catch (error) {
      if (error instanceof ProtocolDecodeError) return failure("invalid_task");
      throw error;
    }

    let target: TaskOpsTarget | undefined;
    const preview = await mutate({ capture: (resolved) => { target = resolved; } });
    if (!preview.ok) return failure(preview.error);
    if (target === undefined) return failure("unavailable");
    const expected: TaskOpsTarget = target;
    return {
      target: { taskId: preview.task?.id ?? taskId, cwd: expected.cwd, projectPath: expected.project?.path,
        directoryIdentity: expected.identity, attempt: expected.task?.attempt, taskStatus: expected.task?.status,
        execution: expected.execution },
      apply: async () => {
        const result = await mutate({ expected });
        return result.ok ? { status: "completed", task: result.task } : failure(result.error);
      },
    };
  };
}

export function createOpsTaskRecovery(queue: TaskQueue): OpsRecovery {
  return async (operation, target, requestId) => {
    const taskId = stringArg(target.taskId);
    if (!["task.create", "task.edit", "task.register"].includes(operation) || taskId === undefined) return undefined;
    const task = await queue.opsTaskByRequest(requestId, taskId);
    return task === undefined ? undefined : { status: "completed", task };
  };
}
