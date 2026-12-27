import { PANE_CONTROL_LEGACY_KEYS, validPaneControlRepeat, type PaneControlCursor } from "../protocol.js";
import { herdrKeySend, tmuxKeySend, type TerminalKeySend } from "../terminal/terminalKeys.js";
import { tmuxQuote } from "../terminal/tmuxControl.js";
import type { SessionMeta } from "../sessions/sessionMetadataStore.js";
import { isTerminalShellName } from "../terminal/terminalShellName.js";

export type PaneControlAgent = "claude" | "codex";

/** 読んだ実体を使って打鍵する。別の pane への引き直しや再送はしない。 */
export interface PaneControlCapture {
  identity: string;
  screenState: string;
  ansi: string;
  cursor?: PaneControlCursor;
  send(key: string, current?: () => boolean, modifiers?: number, repeatCount?: number): Promise<boolean>;
  input?(text: string, current: () => boolean, typed?: boolean): Promise<boolean>;
  close?(current: () => boolean): Promise<boolean>;
}

export const PANE_CONTROL_COMMAND_TIMEOUT_MS = 1_000;

export class UnsupportedPaneControlKeyError extends Error {}

export function paneControlAgent(meta: SessionMeta | null, session: string): PaneControlAgent | null {
  if (meta?.name !== session || meta.executionRoute === "api" || meta.agent === "agy" || isTerminalShellName(session)) return null;
  return meta.agent ?? "claude";
}

/** 会話の所属や起動世代に影響する欄だけを照合する。表示タイトルや作業フォルダは追従できる。 */
export function paneControlMetadataIdentity(meta: SessionMeta): string {
  return JSON.stringify([meta.name, meta.agent, meta.executionRoute, meta.backend, meta.createdAt,
    meta.tmuxPaneId, meta.herdrSession, meta.herdrPaneId, meta.herdrTerminalId, meta.claudeLaunchId,
    meta.providerSessionId ?? meta.claudeSessionId]);
}

/** どちらのエージェントも同じプロセスグループに見える間は、前面を断定しない。 */
export function paneControlForeground(
  processes: readonly { pid: number; program: string }[], agent: PaneControlAgent,
): number | null {
  const agents = processes.map(({ pid, program }) => ({ pid, name: program.split("/").at(-1) }));
  const matching = agents.find(({ name }) => name === agent);
  if (matching === undefined || agents.some(({ name }) => (name === "claude" || name === "codex" || name === "agy") && name !== agent)) return null;
  return Number.isSafeInteger(matching.pid) && matching.pid > 0 ? matching.pid : null;
}

export function isExtendedPaneControlKey(key: string, modifiers: number): boolean {
  return modifiers !== 0 || !(PANE_CONTROL_LEGACY_KEYS as readonly string[]).includes(key);
}

/** 端末が対応しない組み合わせを通常の Enter や文字に置き換えない。 */
export function encodePaneControlKey(
  backend: "tmux" | "herdr", key: string, mask: number, extendedKeys = false, repeatCount?: number,
): TerminalKeySend | null {
  if (repeatCount !== undefined) {
    if (!validPaneControlRepeat(key, mask === 0 ? undefined : mask, repeatCount)) return null;
    return backend === "herdr"
      ? herdrKeySend(key.toLowerCase(), {}, repeatCount)
      : tmuxKeySend(key.toLowerCase(), {}, repeatCount, { extendedKeys, agent: true });
  }
  const modifiers = { shift: (mask & 1) !== 0, alt: (mask & 2) !== 0, ctrl: (mask & 4) !== 0 };
  if (key === "Enter" && mask !== 0) {
    // Web のアプリ向け tmux と同じ Alt+Enter。素の CR に落ちる組み合わせは扱わない。
    return mask === 1 || mask === 2 ? { text: "\x1b\r" } : null;
  }
  if (key === "Tab" && mask !== 0) {
    if (modifiers.ctrl) return null;
    const sequence = modifiers.shift ? "\x1b[Z" : "\t";
    return { text: `${modifiers.alt ? "\x1b" : ""}${sequence}` };
  }
  if ((key === "Space" || key === " " || key === "Escape") && mask !== 0) {
    // 旧式の端末でも修飾が消えて Space や Escape として届かない形だけを使う。
    const base = key === "Escape" ? "\x1b" : " ";
    const raw = key !== "Escape" && modifiers.ctrl ? "\0" : base;
    const text = `${modifiers.alt ? "\x1b" : ""}${raw}`;
    return text === base ? null : { text };
  }

  const name = key === "Escape" ? "esc" : key === " " ? "space" : key.length === 1 ? key : key.toLowerCase();
  if (key.length === 1) {
    // Ctrl が文字のままになる組み合わせや、Enter に相当する Ctrl+J/M は送らない。
    // 英字は、対応端末では Web と同じ名前で渡し、現在のキーボードモードを反映させる。
    const literal = tmuxKeySend(name, modifiers, 1, { extendedKeys: false, agent: true });
    if (literal === null || !("text" in literal) || /[\r\n]/u.test(literal.text) ||
      (modifiers.ctrl && literal.text === `${modifiers.alt ? "\x1b" : ""}${key}`)) return null;
    if (/^[A-Za-z]$/u.test(key)) {
      if (backend === "herdr") return herdrKeySend(name, modifiers, 1);
      if (extendedKeys) return tmuxKeySend(name, modifiers, 1, { extendedKeys, agent: true });
    }
    return literal;
  }
  if (backend === "herdr") return herdrKeySend(name, modifiers, 1);
  const encoded = tmuxKeySend(name, modifiers, 1, { extendedKeys, agent: true });
  if (mask !== 0 && encoded !== null && "text" in encoded) {
    const unmodified = tmuxKeySend(name, {}, 1, { extendedKeys: false, agent: true });
    if (unmodified !== null && "text" in unmodified && unmodified.text === encoded.text) return null;
  }
  return encoded;
}

export function paneControlTmuxKeyCommand(pane: string, key: string, modifiers: number, extendedKeys: boolean, repeatCount?: number): string | null {
  if (repeatCount === undefined && !isExtendedPaneControlKey(key, modifiers)) {
    return `send-keys -t ${pane} ${key === "Backspace" ? "BSpace" : key}`;
  }
  const encoded = encodePaneControlKey("tmux", key, modifiers, extendedKeys, repeatCount);
  if (encoded === null) return null;
  if ("text" in encoded) {
    const hex = Buffer.from(encoded.text, "utf8").toString("hex").replace(/..(?=.)/g, "$& ");
    return `send-keys -t ${pane} -H ${hex}`;
  }
  return `send-keys -t ${pane} -- ${encoded.names.map(tmuxQuote).join(" ")}`;
}
