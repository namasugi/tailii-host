import { parentPort, workerData } from "node:worker_threads";
import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { conversationState, findCodexRollout, findTranscript, normalizeForReplyMatch, readCodexRolloutSnapshot, readReply,
  readTranscriptLines, utteranceOrigin } from "../commands/chat/chatState.js";
import { findTrailingTurnEndMarker } from "../chat/transcriptTailer.js";
import { isChatEventErrorKind } from "../hub/chatEventLog.js";
import { listPendingApprovals, pendingPlanApprovalId } from "../approval/approvalMailbox.js";
import type { TaskFileState, TaskProbeInput } from "./sessionProbe.js";
import { taskTextPrefix } from "./text.js";

const RECENT_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/** タスクの発話と同じターンで、自動モードの分類器に拒否されたままの MCP 操作を調べる。 */
function readClaudeTaskTranscript(file: string, after: { sentAtMs: number; text: string }, startOffset?: number) {
  const prompt = normalizeForReplyMatch(after.text);
  type Call = { name: string; input: unknown; started: number };
  const calls = new Map<string, Call>();
  const blocked = new Map<Call, number>();
  let sequence = 0;
  let started = false;
  let ended = false;
  let hasPriorRecord = false;
  const lines = readTranscriptLines(file, true, { startOffset, observeRecord: (record, utterance) => {
    if (ended) return;
    if (!started && !hasPriorRecord && typeof record["timestamp"] === "string") {
      hasPriorRecord = Date.parse(record["timestamp"]) < after.sentAtMs;
    }
    const type = record["type"];
    const content = (record["message"] as { content?: unknown } | undefined)?.content;
    const blocks = Array.isArray(content) ? content.filter((part: unknown): part is Record<string, unknown> =>
      typeof part === "object" && part !== null) : [];
    const toolResult = type === "user" && blocks.some((part) => part["type"] === "tool_result");
    if (!toolResult && utterance?.role === "user" && record["isCompactSummary"] !== true &&
        utteranceOrigin(record["origin"], utterance.text).kind === "human") {
      if (!started) {
        started = utterance.atMs >= after.sentAtMs && normalizeForReplyMatch(utterance.text) === prompt;
        return;
      }
      // 処理中の queued_command は同じターンへ吸収される。端末の新しい発話は別のターン。
      if (type === "user") ended = true;
    }
    if (!started || ended) return;
    if (type === "system" && record["subtype"] === "turn_duration") {
      ended = true;
      return;
    }
    for (const part of blocks) {
      if (type === "assistant" && part["type"] === "tool_use" && typeof part["id"] === "string" &&
          typeof part["name"] === "string" && part["name"].startsWith("mcp__")) {
        calls.set(part["id"], { name: part["name"], input: part["input"], started: ++sequence });
      }
      if (type !== "user" || part["type"] !== "tool_result" || typeof part["tool_use_id"] !== "string") continue;
      const call = calls.get(part["tool_use_id"]);
      if (call === undefined) continue;
      calls.delete(part["tool_use_id"]);
      if (part["is_error"] === true) {
        if (record["toolDenialKind"] === "automode-blocked") blocked.set(call, ++sequence);
      } else {
        // 拒否の後に同じ操作を呼び直せたときだけ解消する。並列の別の呼び出しの成功は再試行とみなさない。
        for (const [denied, deniedAt] of blocked) {
          if (deniedAt < call.started && denied.name === call.name && isDeepStrictEqual(denied.input, call.input)) {
            blocked.delete(denied);
          }
        }
      }
    }
  } });
  return { lines, coversLaunch: hasPriorRecord && started, mcpBlockedByAutoMode: blocked.size > 0 ? true as const : undefined };
}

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
  const lookForMcpDenial = after !== undefined && (input.method === "claude" || input.method === "claude_api");
  // 日常の完了判定で長い履歴の全体を読み直さない。起点が窓の外なら従来どおり全体で照合する。
  const size = lookForMcpDenial && endedAt === undefined ? statSync(transcript.file).size : 0;
  const recent = size > RECENT_TRANSCRIPT_BYTES && after !== undefined
    ? readClaudeTaskTranscript(transcript.file, after, size - RECENT_TRANSCRIPT_BYTES) : undefined;
  const { lines, mcpBlockedByAutoMode } = recent?.coversLaunch ? recent
    : lookForMcpDenial ? readClaudeTaskTranscript(transcript.file, after)
    : { lines: readTranscriptLines(transcript.file, true), mcpBlockedByAutoMode: undefined };
  const reply = read(lines);
  const end = reply.found && after !== undefined ? findTrailingTurnEndMarker(transcript.file) : null;
  const terminal = end !== null && after !== undefined && end.atMs >= after.sentAtMs ? {
    outcome: end.outcome, error: end.outcome === "failed" && isChatEventErrorKind(end.error) ? end.error : undefined,
  } : undefined;
  return { ...empty, exists: true, recorded: reply.found, replied: reply.reply !== null, ...result(reply), approvalId, terminal,
    mcpBlockedByAutoMode };
}

if (parentPort !== null) parentPort.postMessage(readTaskFiles(workerData as TaskProbeInput));
