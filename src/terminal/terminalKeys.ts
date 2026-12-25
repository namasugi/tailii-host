// terminalKeys.ts — キーの名前を、端末へ送る形に直す。副作用なし。
//
// 矢印・F キー・修飾つきの並びは、中のプログラムが選んだ端末のモード（アプリケーションカーソル・kitty の
// キーボードプロトコルなど）で変わる。だから文字の並びにはせず、収容先に名前で渡して変換してもらう。
// 収容先が名前では正しく送れないキーだけ、生の並びで送る（docs/web-terminal.md 8.4）。
import type { KeyModifiers, TerminalMouseAction, TerminalMouseButton } from "./terminalProtocol.js";

/** `text` は打った文字と同じ口へ、`names` は名前つきのキーとして送る。 */
export type TerminalKeySend = { text: string } | { names: string[] };

/** 修飾なしなら、打った文字と同じ口で送れるキー。名前で送るより速い（2ms と 9ms）。 */
const PLAIN: Readonly<Record<string, string>> = { enter: "\r", tab: "\t", backspace: "\x7f", space: " " };

const FUNCTION_KEYS: Readonly<Record<string, string>> = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`]));

/** herdr の `send-keys` が受け付ける名前。 */
const HERDR_NAMES: Readonly<Record<string, string>> = {
  enter: "enter", tab: "tab", backspace: "backspace", space: "space", esc: "esc",
  up: "Up", down: "Down", left: "Left", right: "Right", ...FUNCTION_KEYS,
};

/** tmux の `send-keys` が受け付ける名前。 */
const TMUX_NAMES: Readonly<Record<string, string>> = {
  enter: "Enter", tab: "Tab", backspace: "BSpace", space: "Space", esc: "Escape",
  up: "Up", down: "Down", left: "Left", right: "Right", home: "Home", end: "End",
  insert: "IC", delete: "DC", pageup: "PPage", pagedown: "NPage", ...FUNCTION_KEYS,
};

/** herdr の `send-keys` が「unsupported key」で断るキー（0.9.5 で実測）。`[終わりの字, 番号]` の生の並びで送る。 */
const RAW: Readonly<Record<string, readonly [string, number]>> = {
  home: ["H", 1], end: ["F", 1], insert: ["~", 2], delete: ["~", 3], pageup: ["~", 5], pagedown: ["~", 6],
};

function rawSequence(key: readonly [string, number], modifiers: KeyModifiers): string {
  const [final, number] = key;
  const bits = 1 + (modifiers.shift ? 1 : 0) + (modifiers.alt ? 2 : 0) + (modifiers.ctrl ? 4 : 0);
  if (bits > 1) return `\x1b[${number};${bits}${final}`;
  return `\x1b[${final === "~" ? number : ""}${final}`;
}

/** 1 文字のキーか（合成文字や絵文字は文字として届くので、ここには来ない）。 */
const isSingleCharacter = (key: string): boolean => [...key].length === 1 && !/[\p{Cc}\p{Cs}]/u.test(key);

/** 知らないキーは null（読み飛ばす）。 */
export function herdrKeySend(key: string, modifiers: KeyModifiers, count: number): TerminalKeySend | null {
  const held = (["ctrl", "alt", "shift"] as const).filter((name) => modifiers[name] === true);
  const plain = PLAIN[key];
  if (held.length === 0 && plain !== undefined) return { text: plain.repeat(count) };
  const raw = RAW[key];
  if (raw !== undefined) return { text: rawSequence(raw, modifiers).repeat(count) };
  let name = HERDR_NAMES[key];
  if (name === undefined) {
    if (!isSingleCharacter(key)) return null;
    if (held.length === 0) return { text: key.repeat(count) };
    // 名前は「+」でつなぐので、「+」そのものは名前にできない。Alt は前に ESC を置く形、ほかは文字だけを送る。
    if (key === "+") return { text: `${modifiers.alt ? "\x1b" : ""}+`.repeat(count) };
    name = key;
  }
  return { names: Array.from({ length: count }, () => [...held, name].join("+")) };
}

/** 昔ながらの Ctrl+文字。割り当ての無い字は、Ctrl を押していないのと同じになる。 */
function controlCharacter(key: string): string {
  if (/^[@-~]$/.test(key)) return String.fromCharCode(key.charCodeAt(0) & 0x1f);
  const code = { "2": 0, "3": 0x1b, "4": 0x1c, "5": 0x1d, "6": 0x1e, "7": 0x1f, "8": 0x7f, "-": 0x1f, "/": 0x1f, "?": 0x7f }[key];
  return code === undefined ? key : String.fromCharCode(code);
}

/** キーの組み合わせを区別しないプログラムへ届く並び。矢印や F キーなど、モードで変わるものは undefined。 */
function legacySequence(key: string, { ctrl = false, alt = false, shift = false }: KeyModifiers): string | undefined {
  const typed = {
    enter: "\r", esc: "\x1b", tab: shift ? "\x1b[Z" : "\t", backspace: ctrl ? "\b" : "\x7f", space: ctrl ? "\0" : " ",
  }[key] ?? (isSingleCharacter(key) ? (ctrl ? controlCharacter(key) : shift ? key.toUpperCase() : key) : undefined);
  return typed === undefined ? undefined : `${alt ? "\x1b" : ""}${typed}`;
}

/**
 * tmux へ送る形。`extendedKeys` は、中のプログラムが Ctrl+⌫ のような組み合わせを区別して受け取るか、`agent` は、
 * 前面が Claude Code か Codex か。
 */
export function tmuxKeySend(
  key: string, modifiers: KeyModifiers, count: number, { extendedKeys, agent }: { extendedKeys: boolean; agent: boolean },
): TerminalKeySend | null {
  const { ctrl = false, alt = false, shift = false } = modifiers;
  // 組み合わせを区別しないプログラムには、Shift+Enter がただの Enter として届く。改行のつもりが送信になるので、
  // エージェントには、同じく改行になる Alt+Enter の並びで送る。
  if (key === "enter" && shift && agent) return { text: "\x1b\r".repeat(count) };
  // 区別しないプログラムのとき、tmux は対応する並びの無い名前（`C-Escape`・`C-$` など）を、字のまま打つ。
  // どの名前がそうなるかは版で変わるので、名前には頼らない。
  if (!extendedKeys || (!ctrl && !alt && !shift && TMUX_NAMES[key] === undefined)) {
    const typed = legacySequence(key, modifiers);
    if (typed !== undefined) return { text: typed.repeat(count) };
  }
  let name = TMUX_NAMES[key] ?? (isSingleCharacter(key) ? key : undefined);
  if (name === undefined) return null;
  let shifted = shift ? "S-" : "";
  // Shift+Tab には専用の名前がある。文字の Shift は、大文字で表す。
  if (shift && key === "tab") [name, shifted] = ["BTab", ""];
  else if (shift && !ctrl && name === key) [name, shifted] = [key.toUpperCase(), ""];
  const full = `${ctrl ? "C-" : ""}${alt ? "M-" : ""}${shifted}${name}`;
  return { names: Array.from({ length: count }, () => full) };
}

// ---- マウス（herdr は自分で並びを作るので、tmux だけが使う） ----

const MOUSE_BUTTONS: Readonly<Record<TerminalMouseButton, number>> = { left: 0, middle: 1, right: 2 };

/** `sgr` は、中のプログラムが選んだ書き方。昔の書き方は 1 文字に 1 つの数なので、223 桁・223 行より先は表せない。 */
function mouseEvent(code: number, column: number, row: number, released: boolean, sgr: boolean): string {
  if (sgr) return `\x1b[<${code};${column + 1};${row + 1}${released ? "m" : "M"}`;
  if (column > 222 || row > 222) return "";
  return `\x1b[M${String.fromCharCode(32 + (released ? code | 3 : code), 33 + column, 33 + row)}`;
}

/** `modifiers` は Shift 1・Alt 2・Ctrl 4。昔の書き方は latin1 の 1 バイトずつで送る。 */
export function mouseSequence(
  action: TerminalMouseAction, button: TerminalMouseButton, column: number, row: number, modifiers: number, sgr: boolean,
): string {
  return mouseEvent(MOUSE_BUTTONS[button] + (action === "drag" ? 32 : 0) + modifiers * 4, column, row, action === "up", sgr);
}

export function wheelSequence(direction: "up" | "down", column: number, row: number, sgr: boolean): string {
  return mouseEvent(direction === "up" ? 64 : 65, column, row, false, sgr);
}
