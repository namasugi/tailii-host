import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { PaneControlCursor } from "../protocol.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { PANE_CONTROL_COMMAND_TIMEOUT_MS } from "./paneControl.js";

const MAX_FRAME_BYTES = 512 * 1024;

export interface HerdrObservedCursor {
  cursor: PaneControlCursor;
  rows: string[];
  height: number;
}

const normalizeLine = (line: string) => stripVTControlCharacters(line).trimEnd();

/** 最初の全画面だけを使う。部分描画や未知の形式ではカーソルを補わない。 */
export function parseHerdrObservedCursor(line: Buffer): HerdrObservedCursor | undefined {
  if (line.length > MAX_FRAME_BYTES) return undefined;
  let frame: unknown;
  try { frame = JSON.parse(line.toString("utf8")); } catch { return undefined; }
  if (typeof frame !== "object" || frame === null) return undefined;
  const { type, bytes, full, width, height } = frame as Record<string, unknown>;
  if (type !== "terminal.frame" || full !== true || typeof bytes !== "string" ||
    typeof width !== "number" || !Number.isSafeInteger(width) || width < 1 ||
    typeof height !== "number" || !Number.isSafeInteger(height) || height < 1) return undefined;
  const ansi = Buffer.from(bytes, "base64").toString("utf8");
  const clear = ansi.indexOf("\x1b[2J");
  const cursor = /\x1b\[0m(?:\x1b\[\d+ q)?\x1b\[(\d+);(\d+)H(?:\x1b\[\d+ q)?\x1b\[\?25([hl])(?:\x1b\[\d+ q)?\x1b\[\?2026l(?:\x1b\[\1;\2H\x1b\[\?25\3)?$/u.exec(ansi);
  if (clear < 0 || cursor === null) return undefined;
  const y = Number(cursor[1]) - 1, x = Number(cursor[2]) - 1;
  if (x < 0 || x >= width || y < 0 || y >= height) return undefined;

  const body = ansi.slice(clear + "\x1b[2J".length, cursor.index);
  const starts = [...body.matchAll(/\x1b\[(\d+);1H/gu)];
  if (starts.length !== height || starts[0]?.index !== 0) return undefined;
  const rows: string[] = [];
  for (const [index, match] of starts.entries()) {
    if (Number(match[1]) !== index + 1) return undefined;
    const row = body.slice(match.index + match[0].length, starts[index + 1]?.index);
    // 幅が端末によって異なる字の後、herdr が桁位置を補正することがある。
    // 同じ行の右方向への補正だけを許し、行の本文は pane.read と後で照合する。
    let column = 1;
    for (const move of row.matchAll(/\x1b\[([\d;]*)H/gu)) {
      const coords = /^(\d+);(\d+)$/u.exec(move[1]!);
      if (coords === null || Number(coords[1]) !== index + 1) return undefined;
      const target = Number(coords[2]);
      if (target <= column || target > width) return undefined;
      column = target;
    }
    rows.push(normalizeLine(row));
  }
  return { cursor: { x, y, on: cursor[3] === "h" }, height, rows };
}

/** pane.read と同じ行が観測できた場合だけ座標を使う。 */
export function matchingHerdrCursor(frame: HerdrObservedCursor | undefined, visible: string, viewportRows: number): PaneControlCursor | undefined {
  if (frame === undefined || frame.height !== viewportRows) return undefined;
  const rows = visible.split(/\r?\n/u).map(normalizeLine);
  while (rows.at(-1) === "") rows.pop();
  if (rows.length > frame.rows.length || frame.cursor.y >= frame.rows.length) return undefined;
  return frame.rows.every((row, index) => row === (rows[index] ?? "")) ? frame.cursor : undefined;
}

/** 入力権を取らない observe を起動し、初回の応答か時間切れで閉じる。 */
export function observeHerdrCursor(executable: string, env: NodeJS.ProcessEnv, session: string,
  terminalId: string): Promise<HerdrObservedCursor | undefined> {
  return new Promise((resolve) => {
    const child = spawn(executable, ["--session", session, "terminal", "session", "observe", terminalId],
      { env, stdio: ["ignore", "pipe", "ignore"] });
    const lines = new NdjsonLineSplitter();
    let finished = false;
    let size = 0;
    const finish = (frame?: HerdrObservedCursor) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      child.kill();
      resolve(frame);
    };
    // 起動が遅い環境でも、通常のペイン取得と同じ上限まで初回の画面を待つ。
    const timeout = setTimeout(finish, PANE_CONTROL_COMMAND_TIMEOUT_MS);
    child.once("error", () => finish());
    child.once("close", () => finish());
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) { finish(); return; }
      lines.push(chunk, (line) => finish(parseHerdrObservedCursor(line)));
    });
  });
}
