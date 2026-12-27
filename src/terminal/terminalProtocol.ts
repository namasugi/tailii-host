// terminalProtocol.ts — Web クライアントのターミナルと `tailii-host terminal` の間の 1 行 1 JSON。
// 契約は protocol/web-terminal-v1.md。

import { isConversationUuid } from "../apiAgent/workerProtocol.js";

/** このファイルが話す版。 */
export const TERMINAL_PROTOCOL_VERSION = 1;

/** 会話のタブの `id`。シェルのタブは名札（terminalShells.ts）をそのまま使う。 */
export const CONVERSATION_TAB_ID = "conversation";

export type TerminalTabKind = "conversation" | "shell";

export interface TerminalSize {
  cols: number;
  rows: number;
}

/**
 * これより小さくしない大きさ。会話の端末は hub も読んでいて、狭いと設問を承認と取り違える
 * （32 桁で起きる。docs/web-terminal.md 4.4）。画面の側の計算に頼らず、ここで止める。
 */
export const MIN_TERMINAL_SIZE: Readonly<Record<TerminalTabKind, TerminalSize>> = {
  conversation: { cols: 44, rows: 20 },
  shell: { cols: 20, rows: 4 },
};
const MAX_TERMINAL_SIZE: Readonly<TerminalSize> = { cols: 500, rows: 300 };

export function clampTerminalSize(size: TerminalSize, kind: TerminalTabKind): TerminalSize {
  const min = MIN_TERMINAL_SIZE[kind];
  return {
    cols: Math.min(MAX_TERMINAL_SIZE.cols, Math.max(min.cols, size.cols)),
    rows: Math.min(MAX_TERMINAL_SIZE.rows, Math.max(min.rows, size.rows)),
  };
}

export interface KeyModifiers {
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export type TerminalMouseAction = "down" | "up" | "drag";
export type TerminalMouseButton = "left" | "middle" | "right";

/** ページ → ホスト。 */
export type TerminalClientMessage =
  | ({ t: "open"; cwd: string; session?: string; tab?: string; resume: boolean; agySessionId?: string; openAgy?: true } & TerminalSize)
  | ({ t: "select"; tab: string; take: boolean } & TerminalSize)
  | ({ t: "new" } & TerminalSize)
  | { t: "end"; tab: string }
  | { t: "text"; d: string }
  | { t: "paste"; d: string }
  | { t: "key"; k: string; m: KeyModifiers; n: number }
  | ({ t: "resize" } & TerminalSize)
  | { t: "mouse"; a: TerminalMouseAction; b: TerminalMouseButton; x: number; y: number; m: number }
  | { t: "wheel"; dir: "up" | "down"; n: number; x: number; y: number }
  | { t: "history"; from: number; count: number }
  | { t: "ack"; i: number }
  | { t: "ping"; i: number };

export type TerminalErrorCode = "bad_request" | "unsupported" | "cwd_missing" | "shell_limit" | "backend_failed";

export interface TerminalTabInfo {
  id: string;
  kind: TerminalTabKind;
  title: string;
}

/** ホスト → ページ。 */
export type TerminalServerMessage =
  | { t: "tabs"; list: TerminalTabInfo[]; current: string | null }
  | { t: "frame"; i: number; tab: string; full: boolean; w: number; h: number; d: string; ro?: true }
  | { t: "state"; tab: string; hist: number; max: number; shell: boolean; title: string }
  | { t: "history"; tab: string; from: number; rows: string[] }
  | { t: "closed"; tab: string; reason: "exited" | "gone" }
  | { t: "hold"; on: boolean }
  | { t: "pong"; i: number }
  | { t: "error"; code: TerminalErrorCode; message: string };

/** 1 回に送れるホイールの回数と、キーの繰り返しの上限。 */
const MAX_WHEEL = 12;
const MAX_KEY_REPEAT = 400;

type Raw = Record<string, unknown>;

const text = (value: unknown): value is string => typeof value === "string";
const integer = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : null;

function size(raw: Raw): TerminalSize | null {
  const cols = integer(raw["cols"], 1, MAX_TERMINAL_SIZE.cols);
  const rows = integer(raw["rows"], 1, MAX_TERMINAL_SIZE.rows);
  return cols === null || rows === null ? null : { cols, rows };
}

function modifiers(value: unknown): KeyModifiers {
  if (typeof value !== "object" || value === null) return {};
  const raw = value as Raw;
  return {
    ...(raw["ctrl"] === true ? { ctrl: true } : {}),
    ...(raw["shift"] === true ? { shift: true } : {}),
    ...(raw["alt"] === true ? { alt: true } : {}),
  };
}

/**
 * ページから届いた 1 行を読む。知らない `t` は `null`（読み飛ばす）、知っている `t` で欄が足りないものは
 * `"invalid"`（`bad_request` を返す）。
 */
export function decodeTerminalMessage(line: string): TerminalClientMessage | "invalid" | null {
  let raw: Raw;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "invalid";
    raw = parsed as Raw;
  } catch {
    return "invalid";
  }
  const { d, k, x, y } = raw;
  switch (raw["t"]) {
    case "open": {
      const wanted = size(raw);
      const { cwd, session, tab, agySessionId, openAgy } = raw;
      if (raw["v"] !== TERMINAL_PROTOCOL_VERSION || wanted === null || !text(cwd) || cwd.length === 0) return "invalid";
      if (agySessionId !== undefined && (!text(session) || session.length === 0 || !text(agySessionId)
          || !isConversationUuid(agySessionId))) return "invalid";
      if (openAgy !== undefined && (openAgy !== true || agySessionId === undefined
          || tab !== CONVERSATION_TAB_ID || raw["resume"] === true)) return "invalid";
      return {
        t: "open", cwd, ...wanted, resume: raw["resume"] === true,
        ...(text(agySessionId) ? { agySessionId } : {}),
        ...(openAgy === true ? { openAgy: true } : {}),
        ...(text(session) && session.length > 0 ? { session } : {}),
        ...(text(tab) && tab.length > 0 ? { tab } : {}),
      };
    }
    case "select": {
      const wanted = size(raw);
      return wanted === null || !text(raw["tab"])
        ? "invalid" : { t: "select", tab: raw["tab"], ...wanted, take: raw["take"] === true };
    }
    case "new": {
      const wanted = size(raw);
      return wanted === null ? "invalid" : { t: "new", ...wanted };
    }
    case "end":
      return text(raw["tab"]) ? { t: "end", tab: raw["tab"] } : "invalid";
    case "text":
    case "paste":
      return text(d) ? { t: raw["t"], d } : "invalid";
    case "key":
      return text(k) && k.length > 0
        ? { t: "key", k, m: modifiers(raw["m"]), n: integer(raw["n"], 1, MAX_KEY_REPEAT) ?? 1 } : "invalid";
    case "resize": {
      const wanted = size(raw);
      return wanted === null ? "invalid" : { t: "resize", ...wanted };
    }
    case "mouse": {
      const { a, b } = raw;
      const column = integer(x, 0, MAX_TERMINAL_SIZE.cols), row = integer(y, 0, MAX_TERMINAL_SIZE.rows);
      if (a !== "down" && a !== "up" && a !== "drag") return "invalid";
      if (b !== "left" && b !== "middle" && b !== "right") return "invalid";
      return column === null || row === null
        ? "invalid" : { t: "mouse", a, b, x: column, y: row, m: integer(raw["m"], 0, 7) ?? 0 };
    }
    case "wheel": {
      const { dir } = raw;
      const column = integer(x, 0, MAX_TERMINAL_SIZE.cols), row = integer(y, 0, MAX_TERMINAL_SIZE.rows);
      if ((dir !== "up" && dir !== "down") || column === null || row === null) return "invalid";
      return { t: "wheel", dir, n: integer(raw["n"], 1, MAX_WHEEL) ?? 1, x: column, y: row };
    }
    case "history": {
      const from = integer(raw["from"], 0, Number.MAX_SAFE_INTEGER), count = integer(raw["count"], 1, 100_000);
      return from === null || count === null ? "invalid" : { t: "history", from, count };
    }
    case "ack":
    case "ping": {
      const i = integer(raw["i"], 0, Number.MAX_SAFE_INTEGER);
      return i === null ? "invalid" : { t: raw["t"], i };
    }
    default:
      return null;
  }
}
