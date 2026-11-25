import { createHash } from "node:crypto";
import { ApiAgentLedgerStore, roundUsd } from "../apiAgent/ledger.js";
import { isConversationUuid } from "../apiAgent/workerProtocol.js";
import { gitMergeSummary, gitWorktreeChangeSummary } from "../services/gitService.js";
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

/** Capture completion metadata outside the serial task scheduler. */
export async function readTaskResult(
  task: Readonly<Task>, signal: AbortSignal, ledger: ApiAgentLedgerStore, conversationCwd?: string,
): Promise<TaskResultInfo> {
  signal.throwIfAborted();
  if (task.execution.method === "api_single") return taskUsageResult(task, ledger);
  const cwd = conversationCwd ?? task.worktreePath ?? task.cwd;
  const [reply, git, merge] = await Promise.all([
    task.sessionId === undefined || task.launch?.inputAtMs === undefined || task.launch.text === undefined
      ? undefined : probeTaskSession(task, signal, false, true),
    task.project.kind === "git" ? gitWorktreeChangeSummary(cwd).catch(() => null) : null,
    task.project.kind === "git" ? gitMergeSummary(cwd).catch(() => undefined) : undefined,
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
