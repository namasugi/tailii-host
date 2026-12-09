import { Worker } from "node:worker_threads";
import type { ConversationState } from "../commands/chat/chatState.js";
import type { Task, TaskLaunchRecord } from "./types.js";

export interface TaskFileState {
  state: ConversationState;
  exists: boolean;
  recorded: boolean;
  replied: boolean;
  terminal?: { outcome: "completed" | "failed" | "interrupted"; error?: string; atMs?: number };
  latestUserAtMs?: number;
  busyCodexRollout?: string;
  approvalId?: string;
  replyPreview?: string;
  replyText?: string;
  mcpBlockedByAutoMode?: true;
}

export interface TaskProbeInput {
  method: Task["execution"]["method"];
  sessionId?: string;
  sessionName?: string;
  cwd: string;
  launch?: TaskLaunchRecord;
  busyOnly?: boolean;
  replyEndedAtMs?: number;
  includeFullReply?: boolean;
}

/** 既存の同期の会話ログ読み取りを、hub の event loop の外で期限つきで使う。 */
export function probeTaskSession(task: Readonly<Task>, signal: AbortSignal, busyOnly = false, includeReply = false,
  fullReply = task.reviewKind !== undefined): Promise<TaskFileState> {
  signal.throwIfAborted();
  const input: TaskProbeInput = {
    method: task.execution.method, sessionId: task.sessionId, sessionName: task.sessionName,
    cwd: task.worktreePath ?? task.cwd, launch: busyOnly ? undefined : task.launch, busyOnly,
    replyEndedAtMs: includeReply ? task.endedAtMs : undefined,
    includeFullReply: includeReply && fullReply,
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./sessionProbeWorker.js", import.meta.url), { workerData: input });
    let settled = false;
    const finish = (error: unknown, value?: TaskFileState): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      void worker.terminate().catch(() => {});
      if (value !== undefined) resolve(value);
      else reject(error);
    };
    const abort = () => finish(signal.reason);
    const timeout = setTimeout(() => finish(new Error("会話の記録の確認が時間切れ")), 4_000);
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (value: TaskFileState) => finish(undefined, value));
    worker.once("error", finish);
    worker.once("exit", () => finish(new Error("会話の記録を確認できない")));
    if (signal.aborted) abort();
  });
}
