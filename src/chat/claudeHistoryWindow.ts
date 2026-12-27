import fs from "node:fs";

export const CLAUDE_HISTORY_BYTES = 8 * 1024 * 1024;
export const CLAUDE_HISTORY_LINES = 1_000;
const CHUNK_BYTES = 64 * 1024;
const CURSOR_ANCHOR_BYTES = 64;
const LF = 0x0a;

/** 一つ前のページの終端。追記は許可し、差し替え・切り詰めを照合する。 */
export interface ClaudeHistoryCursor {
  readonly dev: number;
  readonly ino: number;
  readonly offset: number;
  readonly lineBoundary: boolean;
  readonly anchor: Buffer;
  /** 次の窓で切れた復元用の文脈だけを補うため、その窓の終端を保持する。 */
  readonly contextEnd?: number;
  readonly canonicalAfter?: true;
  readonly latest?: true;
}

export interface ClaudeHistoryWindowOptions {
  before?: ClaudeHistoryCursor;
  onWindow?: (before: ClaudeHistoryCursor | null, end: ClaudeHistoryCursor | null) => void;
}

export interface ClaudeHistoryWindow {
  start: number;
  end: number;
  cutoffMs: number;
  /** 逆順で確保し、末尾から取り出せばそのまま時系列順に再生できる。 */
  chunks: Buffer[];
  older: ClaudeHistoryCursor | null;
  endCursor: ClaudeHistoryCursor | null;
  skipUntilNewline: boolean;
}

function read(fd: number, offset: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, bytes, 0, length, offset) !== length) {
    throw new Error("Claude transcript changed while reading");
  }
  return bytes;
}

function anchorAt(fd: number, offset: number): Buffer {
  const length = Math.min(CURSOR_ANCHOR_BYTES, offset);
  return read(fd, offset - length, length);
}

/**
 * EOF（または既存ページの先頭）から逆方向に読み、完全な行の範囲を確定する。
 * 範囲確定時に読んだバッファを再利用し、同じディスク範囲を読み直さない。
 */
export async function readRecentClaudeWindow(
  fd: number, signal?: AbortSignal, before?: ClaudeHistoryCursor, appendFrom = 0,
): Promise<ClaudeHistoryWindow> {
  signal?.throwIfAborted();
  const cutoffMs = Date.now();
  const initial = fs.fstatSync(fd);
  if (!initial.isFile()) throw new Error("Claude transcript is not a regular file");
  if (before !== undefined && (before.dev !== initial.dev || before.ino !== initial.ino ||
    !Number.isSafeInteger(before.offset) || before.offset <= 0 || before.offset > initial.size ||
    !anchorAt(fd, before.offset).equals(before.anchor))) {
    throw new Error("Claude transcript history cursor expired");
  }
  const end = before?.offset ?? initial.size;
  if (appendFrom > end) throw new Error("Claude transcript changed while reading");
  const initialEnd = anchorAt(fd, end);
  // 下限の直前の1バイトで、範囲の始まりが改行直後か検査する。
  const minimum = Math.max(appendFrom, end - (CLAUDE_HISTORY_BYTES - 4 * CURSOR_ANCHOR_BYTES - 1));
  let position = end;
  let playbackEnd = end;
  let lines = 0;
  let firstLf: number | null = null;
  let newestLf: number | null = null;
  let lastByte: number | undefined;
  let completeEnd = before?.lineBoundary !== false;
  const blocks: { offset: number; bytes: Buffer }[] = [];
  while (position > minimum && lines < CLAUDE_HISTORY_LINES) {
    const offset = Math.max(minimum, position - CHUNK_BYTES);
    const bytes = read(fd, offset, position - offset);
    if (lastByte === undefined) lastByte = bytes[bytes.length - 1];
    blocks.push({ offset, bytes });
    position = offset;
    for (let index = bytes.lastIndexOf(LF); index >= 0; index = index === 0 ? -1 : bytes.lastIndexOf(LF, index - 1)) {
      firstLf = offset + index;
      newestLf ??= firstLf;
      if (!completeEnd) {
        playbackEnd = firstLf + 1;
        completeEnd = true;
      }
      if (firstLf === playbackEnd - 1) continue;
      if (++lines === CLAUDE_HISTORY_LINES) break;
    }
    if (position > minimum && lines < CLAUDE_HISTORY_LINES) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
  }

  if (!completeEnd) playbackEnd = position;
  let start: number;
  if (lines === CLAUDE_HISTORY_LINES) {
    start = firstLf! + 1;
  } else if (minimum === appendFrom || read(fd, minimum - 1, 1)[0] === LF) {
    start = minimum;
  } else {
    start = firstLf === null ? playbackEnd : firstLf + 1;
  }
  // 上限いっぱいを使っても改行がない行は、次のページでもその断片を表示しない。
  const cursorOffset = start < playbackEnd || start === 0 ? start : minimum;
  const older = cursorOffset === appendFrom ? null : {
    dev: initial.dev,
    ino: initial.ino,
    offset: cursorOffset,
    lineBoundary: cursorOffset === start && (start < playbackEnd || newestLf !== null && start === newestLf + 1),
    anchor: anchorAt(fd, cursorOffset),
    ...(start < playbackEnd ? { contextEnd: playbackEnd } : {}),
  };
  const final = fs.fstatSync(fd);
  if (final.size < initial.size || (final.size > initial.size ? !anchorAt(fd, end).equals(initialEnd) :
    initial.mtimeMs !== final.mtimeMs || initial.ctimeMs !== final.ctimeMs)) {
    throw new Error("Claude transcript changed while reading");
  }
  const chunks: Buffer[] = [];
  for (const { offset, bytes } of blocks) {
    const from = Math.max(0, start - offset);
    const to = Math.min(bytes.length, playbackEnd - offset);
    if (from < to) chunks.push(bytes.subarray(from, to));
  }
  const endCursor = before ?? (end === 0 ? null : {
    dev: initial.dev, ino: initial.ino, offset: end, lineBoundary: true, anchor: initialEnd, latest: true,
  });
  const skipUntilNewline = start === end && end > 0 && lastByte !== LF;
  return { start, end: playbackEnd, cutoffMs, chunks, older, endCursor, skipUntilNewline };
}

/** 過去ページの末尾で分断された復元の証拠を、次の窓の先頭から上限内で補う。 */
export async function* readClaudeRecoveryLookahead(
  fd: number, cursor: ClaudeHistoryCursor, signal?: AbortSignal,
): AsyncGenerator<{ offset: number; line: Buffer }> {
  if (!cursor.lineBoundary || cursor.contextEnd === undefined) return;
  const end = Math.min(cursor.contextEnd, cursor.offset + CLAUDE_HISTORY_BYTES);
  let lineOffset = cursor.offset;
  let parts: Buffer[] = [];
  let lines = 0;
  for (let position = cursor.offset; position < end; position += CHUNK_BYTES) {
    signal?.throwIfAborted();
    const bytes = read(fd, position, Math.min(CHUNK_BYTES, end - position));
    let start = 0;
    for (let lf = bytes.indexOf(LF); lf >= 0; lf = bytes.indexOf(LF, start)) {
      const suffix = bytes.subarray(start, lf);
      yield { offset: lineOffset, line: parts.length === 0 ? suffix : Buffer.concat([...parts, suffix]) };
      if (++lines === CLAUDE_HISTORY_LINES) return;
      parts = [];
      start = lf + 1;
      lineOffset = position + start;
    }
    if (start < bytes.length) parts.push(bytes.subarray(start));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
