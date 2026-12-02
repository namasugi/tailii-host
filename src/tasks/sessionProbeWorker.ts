import { parentPort, workerData } from "node:worker_threads";
import { conversationState, findCodexRollout, findTranscript, readCodexRolloutSnapshot, readReply, readTranscriptLines } from "../commands/chat/chatState.js";
import { findTrailingTurnEndMarker } from "../chat/transcriptTailer.js";
import { isChatEventErrorKind } from "../hub/chatEventLog.js";
import { listPendingApprovals, pendingPlanApprovalId } from "../approval/approvalMailbox.js";
import type { TaskFileState, TaskProbeInput } from "./sessionProbe.js";
import { taskTextPrefix } from "./text.js";

export function readTaskFiles(input: TaskProbeInput): TaskFileState {
  const id = input.sessionId;
  const empty: TaskFileState = { state: "not_running", exists: false, recorded: false, replied: false };
  if (id === undefined) return empty;
  if (input.method === "claude") empty.state = conversationState(id);
  if (input.busyOnly) return empty;
  // プランの承認待ち（受け渡し口には載らない印, plan-approval-wait）も、hub の再起動後にタスクを「承認待ち」へ戻す材料にする。
  const approvalId = input.sessionName === undefined ? undefined
    : listPendingApprovals(input.sessionName)[0]?.id ?? pendingPlanApprovalId(input.sessionName);
  const launch = input.launch;
  const after = launch?.inputAtMs !== undefined && launch.text !== undefined
    ? { sentAtMs: launch.inputAtMs, text: launch.text, ...(input.method === "codex" ? { clientId: launch.sendId } : {}) }
    : undefined;
  const endedAt = input.replyEndedAtMs;
  const read = (lines: Parameters<typeof readReply>[0]) => endedAt === undefined ? readReply(lines, after)
    : readReply(lines.filter((line) => line.atMs > 0 && line.atMs <= endedAt), after, { lastAssistantInWindow: launch?.feedback !== true });
  const result = (reply: ReturnType<typeof readReply>): Pick<TaskFileState, "replyPreview" | "replyText"> => {
    if (endedAt === undefined || after === undefined || reply.reply === null) return {};
    const text = reply.reply.trim();
    return {
      replyPreview: taskTextPrefix(text, 500) || undefined,
      replyText: input.includeFullReply ? taskTextPrefix(text, 16_000) || undefined : undefined,
    };
  };
  if (input.method === "codex") {
    const file = findCodexRollout(id);
    if (file === null) return { ...empty, approvalId };
    const roll = readCodexRolloutSnapshot(file, true);
    // 自動続行は毎回同じ本文になる。同じ文章を利用者が送った場合も、受領は送信 ID で確認する。
    const hasResumeInput = launch?.codexUsageFailedAtMs === undefined || roll.lines.some(
      (line) => line.role === "user" && line.clientId === launch.sendId,
    );
    const reply = hasResumeInput ? read(roll.lines) : { found: false, reply: null };
    const terminal = reply.found && roll.terminal !== undefined && after !== undefined && roll.terminal.atMs >= after.sentAtMs
      ? roll.terminal : undefined;
    let latestUserAtMs = 0;
    for (const line of roll.lines) {
      if (line.role === "user") latestUserAtMs = Math.max(latestUserAtMs, line.atMs);
    }
    return { state: roll.busy ? "busy" : "idle", exists: true, recorded: reply.found, replied: reply.reply !== null,
      ...result(reply), approvalId, terminal, latestUserAtMs, ...(roll.busy ? { busyCodexRollout: file } : {}) };
  }
  const transcript = findTranscript(id, { cwdHint: input.cwd, resolveCwd: false });
  if (transcript === null) return { ...empty, approvalId };
  const reply = read(readTranscriptLines(transcript.file, true));
  const end = reply.found && after !== undefined ? findTrailingTurnEndMarker(transcript.file) : null;
  const terminal = end !== null && after !== undefined && end.atMs >= after.sentAtMs ? {
    outcome: end.outcome, error: end.outcome === "failed" && isChatEventErrorKind(end.error) ? end.error : undefined,
  } : undefined;
  return { ...empty, exists: true, recorded: reply.found, replied: reply.reply !== null, ...result(reply), approvalId, terminal };
}

if (parentPort !== null) parentPort.postMessage(readTaskFiles(workerData as TaskProbeInput));
