import { parentPort, workerData } from "node:worker_threads";
import { conversationState, findCodexRollout, findTranscript, readCodexRolloutSnapshot, readReply, readTranscriptLines } from "../commands/chat/chatState.js";
import { findTrailingTurnEndMarker } from "../chat/transcriptTailer.js";
import { isChatEventErrorKind } from "../hub/chatEventLog.js";
import { listPendingApprovals } from "../approval/approvalMailbox.js";
import type { TaskFileState, TaskProbeInput } from "./sessionProbe.js";

export function readTaskFiles(input: TaskProbeInput): TaskFileState {
  const id = input.sessionId;
  const empty: TaskFileState = { state: "not_running", exists: false, recorded: false, replied: false };
  if (id === undefined) return empty;
  if (input.method === "claude") empty.state = conversationState(id);
  if (input.busyOnly) return empty;
  const approvalId = input.sessionName === undefined ? undefined : listPendingApprovals(input.sessionName)[0]?.id;
  const launch = input.launch;
  const after = launch?.inputAtMs !== undefined && launch.text !== undefined
    ? { sentAtMs: launch.inputAtMs, text: launch.text, ...(input.method === "codex" ? { clientId: launch.sendId } : {}) }
    : undefined;
  if (input.method === "codex") {
    const file = findCodexRollout(id);
    if (file === null) return { ...empty, approvalId };
    const roll = readCodexRolloutSnapshot(file, true);
    const reply = readReply(roll.lines, after);
    const terminal = reply.found && roll.terminal !== undefined && after !== undefined && roll.terminal.atMs >= after.sentAtMs
      ? { outcome: roll.terminal.outcome, error: roll.terminal.outcome === "failed" ? "codex_turn_failed" : undefined } : undefined;
    return { state: roll.busy ? "busy" : "idle", exists: true, recorded: reply.found, replied: reply.reply !== null, approvalId, terminal };
  }
  const transcript = findTranscript(id, { cwdHint: input.cwd, resolveCwd: false });
  if (transcript === null) return { ...empty, approvalId };
  const reply = readReply(readTranscriptLines(transcript.file, true), after);
  const end = reply.found && after !== undefined ? findTrailingTurnEndMarker(transcript.file) : null;
  const terminal = end !== null && after !== undefined && end.atMs >= after.sentAtMs ? {
    outcome: end.outcome, error: end.outcome === "failed" && isChatEventErrorKind(end.error) ? end.error : undefined,
  } : undefined;
  return { ...empty, exists: true, recorded: reply.found, replied: reply.reply !== null, approvalId, terminal };
}

if (parentPort !== null) parentPort.postMessage(readTaskFiles(workerData as TaskProbeInput));
