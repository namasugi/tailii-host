import { isOpsNormalPermissionMode, opsTerminalPromptSafe } from "../ops/chatSafety.js";
import { taskInstructions, taskLaunchInstructions } from "./text.js";
import { taskCodexSandboxFor, type Task, type TaskCodexSandbox, type TaskExecution, type TaskLaunchRecord } from "./types.js";

const opsTaskHoldCauses = ["ops_permission_changed", "ops_literal_required", "ops_pending_input"] as const;

export type OpsTaskHoldCause = typeof opsTaskHoldCauses[number];

export function isOpsTaskHoldCause(code: string): code is OpsTaskHoldCause {
  return opsTaskHoldCauses.some((cause) => cause === code);
}

export function opsTaskPromptError(task: Readonly<Task>, text: string): OpsTaskHoldCause | undefined {
  return (task.execution.method === "claude" || task.execution.method === "claude_api") && !text.split("\n").every(opsTerminalPromptSafe)
    ? "ops_literal_required" : undefined;
}

function bypassesApproval(execution: TaskExecution): boolean {
  return !isOpsNormalPermissionMode(execution.permissionMode) ||
    (execution.method === "codex" && execution.codexSandbox === "danger-full-access");
}

/**
 * 通常設定を写す。Codex の sandbox は設定の将来の変更に影響されないよう明示する。
 * `allowBypass`（タスクの設定の `opsApprovalBypass`）がオンで、実行設定が承認を迂回するものなら、利用者が許可しているので
 * そのまま通す。そのタスクには通常設定の強制（`opsNormal`）も付けない。
 */
export async function normalOpsTask(task: Task, inheritedDefault: boolean, replacingExecution: boolean,
  configuredSandbox?: (cwd: string) => Promise<TaskCodexSandbox | "unrepresentable" | undefined>, allowBypass = false):
  Promise<{ ok: true; task: Task } | { ok: false; error: string }> {
  let { execution, conversationCodexSandboxes } = task;
  if (allowBypass && (bypassesApproval(execution) || (execution.method === "codex" && !replacingExecution &&
      taskCodexSandboxFor(task, task.sessionId) === "danger-full-access"))) {
    return { ok: true, task: { ...task, opsNormal: undefined } };
  }
  if (bypassesApproval(execution) && !inheritedDefault) return { ok: false, error: "approval_bypass_requires_normal_execution" };
  if (!isOpsNormalPermissionMode(execution.permissionMode)) execution = { ...execution, permissionMode: "default" };
  if (execution.method === "codex") {
    const sessionId = task.sessionId;
    const storedSandbox = taskCodexSandboxFor(task, sessionId);
    if (!replacingExecution && storedSandbox === "danger-full-access" && !inheritedDefault) {
      return { ok: false, error: "approval_bypass_requires_normal_execution" };
    }
    const selected = replacingExecution ? execution.codexSandbox : storedSandbox ?? execution.codexSandbox;
    let sandbox = selected === "danger-full-access" ? undefined : selected;
    if (sandbox === undefined) {
      if (sessionId !== undefined) {
        // 既存のスレッドや停止中の App Server の権限を、設定の既定で広げない。
        sandbox = storedSandbox === "workspace-write" ? "workspace-write" : "read-only";
      } else {
        const configured = await configuredSandbox?.(task.cwd);
        // 許可している間は、ホストの設定（制限なしや表せない設定を含む）をそのまま引き継ぐ。
        if (allowBypass && (configured === "danger-full-access" || configured === "unrepresentable")) {
          return { ok: true, task: { ...task, opsNormal: undefined } };
        }
        if (configured === "unrepresentable") return { ok: false, error: "ops_execution_settings_unavailable" };
        sandbox = configured === "workspace-write" || configured === "danger-full-access" ? "workspace-write" : "read-only";
      }
    }
    execution = { ...execution, codexSandbox: sandbox };
    if (sessionId !== undefined && conversationCodexSandboxes !== undefined &&
        Object.hasOwn(conversationCodexSandboxes, sessionId) && (replacingExecution || storedSandbox !== sandbox)) {
      const { [sessionId]: _previous, ...remaining } = conversationCodexSandboxes;
      conversationCodexSandboxes = Object.keys(remaining).length > 0 ? remaining : undefined;
    }
  }
  return { ok: true, task: { ...task, execution, conversationCodexSandboxes, opsNormal: true } };
}

export function opsTaskPreparationError(task: Readonly<Task>, launch: TaskLaunchRecord): OpsTaskHoldCause | undefined {
  return opsTaskPromptError(task, taskInstructions(task)) ?? opsTaskPromptError(task, taskLaunchInstructions(task, launch));
}

export function opsTaskStartError(task: Readonly<Task>, launch?: TaskLaunchRecord): OpsTaskHoldCause | undefined {
  if (!task.opsNormal) return undefined;
  if (bypassesApproval(task.execution) || (task.execution.method === "codex" &&
      !["read-only", "workspace-write"].includes(taskCodexSandboxFor(task, task.sessionId) ?? ""))) return "ops_permission_changed";
  return launch === undefined ? undefined : opsTaskPromptError(task, taskLaunchInstructions(task, launch));
}
