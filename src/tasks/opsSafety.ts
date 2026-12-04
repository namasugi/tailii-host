import { isOpsNormalPermissionMode, opsTerminalPromptSafe } from "../ops/chatSafety.js";
import { taskInstructions, taskLaunchInstructions } from "./text.js";
import { taskCodexSandboxFor, type Task, type TaskCodexSandbox, type TaskExecution, type TaskLaunchRecord } from "./types.js";

export function opsTaskPromptError(task: Readonly<Task>, text: string): "ops_literal_required" | undefined {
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
 * そのまま通す。
 * 確かめるのはコマンドで操作した時点だけ。その後に利用者がアプリで変えた設定は、利用者の判断としてそのまま動かす。
 */
export async function normalOpsTask(task: Task, inheritedDefault: boolean, replacingExecution: boolean,
  configuredSandbox?: (cwd: string) => Promise<TaskCodexSandbox | "unrepresentable" | undefined>, allowBypass = false):
  Promise<{ ok: true; task: Task } | { ok: false; error: string }> {
  let { execution, conversationCodexSandboxes } = task;
  if (allowBypass && (bypassesApproval(execution) || (execution.method === "codex" && !replacingExecution &&
      taskCodexSandboxFor(task, task.sessionId) === "danger-full-access"))) {
    return { ok: true, task };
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
          return { ok: true, task };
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
  return { ok: true, task: { ...task, execution, conversationCodexSandboxes } };
}

export function opsTaskPreparationError(task: Readonly<Task>, launch: TaskLaunchRecord): "ops_literal_required" | undefined {
  return opsTaskPromptError(task, taskInstructions(task)) ?? opsTaskPromptError(task, taskLaunchInstructions(task, launch));
}
