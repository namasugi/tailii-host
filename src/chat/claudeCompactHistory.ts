import { constants, type Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { PROTOCOL_V1, type ControlMessage } from "../protocol.js";
import { locateClaudeTranscript } from "../sessions/claudeTranscriptLocator.js";
import { isCompactSummaryRecord } from "../shared/compactSummary.js";
import { systemNoticeText } from "../shared/systemNotice.js";
import { ClaudeCompactRecovery } from "./claudeCompactRecovery.js";

const REAL_SESSION_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MIN_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const MAX_TAIL_BYTES = 128 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const LINE_FEED = 0x0a;
const METADATA_TYPES = new Set([
  "api-request", "api-request-blob", "api-request-route", "api-request-shape", "artifact-autoreact-ledger",
  "atis-latch", "ai-title", "call-started", "data-flow-records", "file-history-delta", "last-prompt", "mode",
  "permission-mode", "queue-operation", "session-owner",
]);
const INTERNAL_ATTACHMENT_TYPES = new Set([
  "auto_mode_rules", "compact_file_reference", "date", "instructions", "remote_session_change", "session_context",
]);

type TranscriptRecord = Record<string, unknown>;

function parseRecord(line: Buffer): TranscriptRecord | null {
  try {
    const record: unknown = JSON.parse(line.toString("utf8"));
    return typeof record === "object" && record !== null && !Array.isArray(record) ? record as TranscriptRecord : null;
  } catch {
    return null;
  }
}

function isBoundary(record: TranscriptRecord): boolean {
  return record.type === "system" && record.subtype === "compact_boundary";
}

function isInternalMetadata(record: TranscriptRecord): boolean {
  if (typeof record.type !== "string") return false;
  if (record.type !== "attachment") return METADATA_TYPES.has(record.type);
  const attachment = record.attachment as TranscriptRecord | null | undefined;
  return typeof attachment?.type === "string" && INTERNAL_ATTACHMENT_TYPES.has(attachment.type);
}

/** 同じファイル記述子の範囲だけを、完全な行にして返す。逆順探索では範囲の先頭にかかる断片を返さない。 */
async function* readLines(
  fd: FileHandle, start: number, end: number, signal: AbortSignal, backwards: boolean,
): AsyncGenerator<{ start: number; line: Buffer }> {
  const pieces: Buffer[] = [];
  let size = 0;
  const append = (piece: Buffer): void => {
    if (piece.length === 0) return;
    size += piece.length;
    if (size > MAX_LINE_BYTES) throw new Error("Claude transcript line exceeds recovery limit");
    pieces.push(piece);
  };
  const take = (piece: Buffer): Buffer => {
    if (pieces.length === 0) return piece;
    append(piece);
    if (backwards) pieces.reverse();
    const line = Buffer.concat(pieces, size);
    pieces.length = 0;
    size = 0;
    return line;
  };

  let cursor = backwards ? end : start;
  let lineStart = start;
  while (backwards ? cursor > start : cursor < end) {
    signal.throwIfAborted();
    const length = Math.min(CHUNK_BYTES, backwards ? cursor - start : end - cursor);
    const position = backwards ? cursor - length : cursor;
    const buffer = Buffer.allocUnsafe(length);
    if ((await fd.read(buffer, 0, length, position)).bytesRead !== length) throw new Error("Claude transcript changed while reading");
    signal.throwIfAborted();
    if (backwards) {
      let offset = length;
      for (let lf = buffer.lastIndexOf(LINE_FEED); lf >= 0; lf = lf === 0 ? -1 : buffer.lastIndexOf(LINE_FEED, lf - 1)) {
        yield { start: position + lf + 1, line: take(buffer.subarray(lf + 1, offset)) };
        offset = lf;
      }
      append(buffer.subarray(0, offset));
      cursor = position;
    } else {
      let offset = 0;
      for (let lf = buffer.indexOf(LINE_FEED); lf >= 0; lf = buffer.indexOf(LINE_FEED, offset)) {
        yield { start: lineStart, line: take(buffer.subarray(offset, lf)) };
        offset = lf + 1;
        lineStart = position + offset;
      }
      append(buffer.subarray(offset));
      cursor += length;
    }
  }
  if (!backwards && size > 0) yield { start: lineStart, line: take(Buffer.alloc(0)) };
}

async function findBoundary(fd: FileHandle, end: number, signal: AbortSignal): Promise<number | null> {
  for await (const { start, line } of readLines(fd, end - MAX_TAIL_BYTES, end, signal, true)) {
    if (!line.includes('"compact_boundary"') && !line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    const record = parseRecord(line);
    if (record === null) return null;
    if (isBoundary(record)) return start;
    // 健全な会話では末尾近くに正規行がある。古い圧縮境界や大きな添付まで遡らない。
    if (record.type === "assistant" || (record.type === "user" && !isCompactSummaryRecord(record))) return null;
  }
  return null;
}

function sameRevision(before: Stats, after: Stats): boolean {
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

/**
 * 巨大な Claude 会話で正規行が途切れたままの最新区間だけを調べる。
 * 表示に関係する未知の記録や境界不足があれば、呼び出し側の全履歴読み込みに委ねる。
 */
export async function readClaudeCompactHistory(
  cwd: string, sessionId: string, signal: AbortSignal, projectsDir?: string,
): Promise<ControlMessage[] | null> {
  signal.throwIfAborted();
  if (!REAL_SESSION_ID.test(sessionId)) return null;
  const location = locateClaudeTranscript(sessionId, cwd, { projectsDir });
  if (location === null) return null;
  try {
    const fd = await open(location.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const initial = await fd.stat();
      if (!initial.isFile() || initial.size <= MIN_TRANSCRIPT_BYTES) return null;
      const boundary = await findBoundary(fd, initial.size, signal);
      if (boundary === null) return null;

      const recovery = new ClaudeCompactRecovery(sessionId);
      let notice: ControlMessage | null = null;
      let seenSummary = false;
      for await (const { line } of readLines(fd, boundary, initial.size, signal, false)) {
        if (line.length === 0 || (line.length === 1 && line[0] === 0x0d)) continue;
        const record = parseRecord(line);
        if (record === null || (record.sessionId !== undefined && record.sessionId !== sessionId) ||
          record.connectorFileLines !== undefined) return null;
        if (notice === null) {
          if (!isBoundary(record) || record.sessionId !== sessionId || typeof record.uuid !== "string" ||
            !REAL_SESSION_ID.test(record.uuid)) return null;
          const text = systemNoticeText(record);
          if (text === null) return null;
          notice = { type: "chat_output", v: PROTOCOL_V1, streamId: record.uuid, role: "system", text, eof: true };
        } else if (isCompactSummaryRecord(record)) {
          if (seenSummary || record.sessionId !== sessionId) return null;
          seenSummary = true;
        } else if (!isInternalMetadata(record)) {
          return null;
        }
        if (recovery.observe(record, true).length > 0) return null;
      }
      const recovered = recovery.finishHistory();
      if (notice === null || recovered.length === 0 || recovery.wasHistoryTruncated()) return null;
      if (!sameRevision(initial, await fd.stat()) || !sameRevision(initial, await stat(location.path))) return null;
      signal.throwIfAborted();
      return [notice, ...recovered];
    } finally {
      await fd.close();
    }
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
