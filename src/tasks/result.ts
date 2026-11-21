import { ApiAgentLedgerStore, roundUsd } from "../apiAgent/ledger.js";
import { gitWorktreeChangeSummary } from "../services/gitService.js";
import { probeTaskSession } from "./sessionProbe.js";
import type { Task, TaskResultInfo } from "./types.js";

/** Capture completion metadata outside the serial task scheduler. */
export async function readTaskResult(task: Readonly<Task>, signal: AbortSignal, ledger: ApiAgentLedgerStore): Promise<TaskResultInfo> {
  const [reply, git] = await Promise.all([
    task.sessionId === undefined || task.launch?.inputAtMs === undefined || task.launch.text === undefined
      ? undefined : probeTaskSession(task, signal, false, true),
    task.project.kind === "git" ? gitWorktreeChangeSummary(task.worktreePath ?? task.cwd).catch(() => null) : null,
  ]);
  signal.throwIfAborted();
  const sessions = new Set(task.previousSessionIds ?? []);
  if (task.sessionId !== undefined) sessions.add(task.sessionId);
  const turns = [...sessions].flatMap((id) => ledger.load(id).turns.filter((turn) => turn.taskId === task.id));
  const confirmed = turns.filter((turn) => turn.status === "done" && turn.costUsd !== undefined);
  return {
    ...(reply?.replyPreview !== undefined ? { replyPreview: reply.replyPreview } : {}),
    ...(git !== null ? { git } : {}),
    ...(confirmed.length > 0 ? { costUsd: roundUsd(confirmed.reduce((sum, turn) => sum + turn.costUsd!, 0)) } : {}),
    ...(turns.length > confirmed.length ? { unconfirmedCosts: turns.length - confirmed.length } : {}),
  };
}
