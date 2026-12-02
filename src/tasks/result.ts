import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { ApiAgentLedgerStore, roundUsd } from "../apiAgent/ledger.js";
import { isConversationUuid } from "../apiAgent/workerProtocol.js";
import { gitManagedWorktreeMergeSummary, gitMergeSummary, gitWorktreeChangeSummary, isTailiiWorktreePath,
  resolveManagedWorktreeForCwd } from "../services/gitService.js";
import { canonicalPath } from "../shared/paths.js";
import { taskRecordedConversationCwd, type TaskSessionMetadata } from "./conversation.js";
import { probeTaskSession } from "./sessionProbe.js";
import type { Task, TaskResultInfo } from "./types.js";

export function singleTaskLedgerId(id: string): string {
  if (isConversationUuid(id)) return id;
  const hash = createHash("sha256").update(`tailii-task-single:${id}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function taskUsageResult(task: Readonly<Task>, ledger: ApiAgentLedgerStore): Pick<TaskResultInfo, "costUsd" | "unconfirmedCosts"> {
  const sessions = new Set(task.previousSessionIds ?? []);
  if (task.sessionId !== undefined) sessions.add(task.sessionId);
  const single = singleTaskLedgerId(task.id);
  if (task.execution.method === "api_single" || ledger.exists(single)) sessions.add(single);
  const turns = [...sessions].flatMap((id) => ledger.load(id).turns.filter((turn) => turn.taskId === task.id));
  const confirmed = turns.filter((turn) => turn.status === "done" && turn.costUsd !== undefined);
  return {
    ...(confirmed.length > 0 ? { costUsd: roundUsd(confirmed.reduce((sum, turn) => sum + turn.costUsd!, 0)) } : {}),
    ...(turns.length > confirmed.length ? { unconfirmedCosts: turns.length - confirmed.length } : {}),
  };
}

/** undefined は Git の判定不能、merge が無い結果は会話の作業先から取り込めないことを表す。 */
export async function readTaskMergeStatus(
  task: Readonly<Task>, metadata: (name: string) => Promise<TaskSessionMetadata | undefined>, automatic = false,
): Promise<Pick<TaskResultInfo, "merge" | "git"> | undefined> {
  const pinned = automatic ? task.manualCompletionWorktree : undefined;
  const recorded = pinned === undefined ? await taskRecordedConversationCwd(task, metadata) : pinned;
  const cwd = recorded === null ? undefined : recorded ?? (automatic ? task.worktreePath : undefined);
  if (cwd === undefined || !isTailiiWorktreePath(cwd)) return {};
  try { if (!(await stat(cwd)).isDirectory()) return {}; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? {} : undefined;
  }
  const worktree = await resolveManagedWorktreeForCwd(cwd);
  if (worktree === null) return undefined;
  if (canonicalPath(worktree.mainRoot) !== canonicalPath(task.project.path)) return {};
  const [merge, git] = await Promise.all([
    gitManagedWorktreeMergeSummary(worktree, automatic ? undefined : task.result?.merge?.target),
    gitWorktreeChangeSummary(worktree.entry.path),
  ]);
  // コミット数が 0 でも、未コミットの変更があれば取り込める。
  return merge === undefined || git === null ? undefined : { merge, git };
}

/** Capture completion metadata outside the serial task scheduler. */
export async function readTaskResult(
  task: Readonly<Task>, signal: AbortSignal, ledger: ApiAgentLedgerStore, conversationCwd?: string,
): Promise<TaskResultInfo> {
  signal.throwIfAborted();
  if (task.execution.method === "api_single") return taskUsageResult(task, ledger);
  const cwd = task.manualCompletionWorktree === undefined ? conversationCwd ?? task.worktreePath ?? task.cwd
    : task.manualCompletionWorktree;
  const [reply, git, merge] = await Promise.all([
    task.sessionId === undefined || task.launch?.inputAtMs === undefined || task.launch.text === undefined
      ? undefined : probeTaskSession(task, signal, false, true),
    task.project.kind === "git" && cwd !== null ? gitWorktreeChangeSummary(cwd).catch(() => null) : null,
    task.project.kind === "git" && cwd !== null ? gitMergeSummary(cwd).catch(() => undefined) : undefined,
  ]);
  signal.throwIfAborted();
  return {
    ...(reply?.replyPreview !== undefined ? { replyPreview: reply.replyPreview } : {}),
    ...(reply?.replyText !== undefined ? { replyText: reply.replyText } : {}),
    ...(git !== null ? { git } : {}),
    ...(merge !== undefined ? { merge } : {}),
    ...taskUsageResult(task, ledger),
  };
}
