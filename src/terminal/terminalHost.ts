// terminalHost.ts — 端末の収容先（herdr / tmux）の違いを隠す面。
import type {
  KeyModifiers,
  TerminalErrorCode,
  TerminalMouseAction,
  TerminalMouseButton,
  TerminalSize,
  TerminalTabKind,
} from "./terminalProtocol.js";

/** 画面 1 枚分の更新。`d` は ANSI の文字列。 */
export interface TerminalFrame {
  full: boolean;
  w: number;
  h: number;
  d: string;
  /** ほかの画面が操作していて、見るだけの状態。 */
  readOnly: boolean;
}

export interface TerminalState {
  /** 画面より上にある行数。 */
  hist: number;
  /** 一度に読める行数の上限（画面の行を含む）。 */
  max: number;
  /** 前面がシェルのプロンプトか。 */
  shell: boolean;
  /** 前面のプログラム名（分からなければ空）。 */
  title: string;
}

export interface TerminalEvents {
  frame(frame: TerminalFrame): void;
  state(state: TerminalState): void;
  /** 端末が終わった。以後はどの知らせも来ない。 */
  closed(reason: "exited" | "gone"): void;
}

/**
 * 端末 1 つにつないでいる状態。操作は呼んだ順に届く。つなぐ途中と、切れてつなぎ直している間の分は待たせ、
 * 操作する側になれなければまとめて捨てる。
 */
export interface TerminalAttachment {
  resize(size: TerminalSize): void;
  /** 打った文字。そのまま届ける。 */
  text(text: string): void;
  /** 貼り付け。シェルが 1 行ずつ実行しないよう、括弧付きで届ける。 */
  paste(text: string): void;
  key(key: string, modifiers: KeyModifiers, count: number): void;
  mouse(action: TerminalMouseAction, button: TerminalMouseButton, column: number, row: number, modifiers: number): void;
  wheel(direction: "up" | "down", count: number, column: number, row: number): void;
  /** 画面より上の行のうち、`from` 行めから `count` 行。 */
  history(from: number, count: number): Promise<{ from: number; rows: string[] }>;
  /** hub が打ち込んでいる間、操作を止めて待たせる。返すのは、送り始めていた分が届くまで。 */
  holdInput(on: boolean): Promise<void>;
  /** 画面を出すのを止める / 続ける。止めている間の画面は捨て、続けるときに最新の全画面から出し直す。 */
  pause(): void;
  resume(): void;
  /** 待っている操作を届けてから離れる。2 秒で届かなければ、残りをまとめて捨てる。 */
  close(): Promise<void>;
}

/** 開ける端末 1 つ。 */
export interface TerminalTarget {
  /** タブの `id`（会話は `conversation`、シェルは名札）。 */
  id: string;
  kind: TerminalTabKind;
  /** `take` は、ほかの画面が操作していても引き取る。 */
  attach(size: TerminalSize, events: TerminalEvents, take: boolean): TerminalAttachment;
  /** 前面のプログラム名（分からなければ空）。 */
  title(): Promise<string>;
  /** 端末ごと終わらせる。 */
  end(): Promise<void>;
}

export interface TerminalHost {
  /** 会話の端末と、フォルダのシェル（作った順）。`tab` は戻りたいタブで、無いと言い切れないときは失敗にする。 */
  targets(request: { cwd: string; session: string | undefined; tab?: string | undefined }): Promise<TerminalTarget[]>;
  /** Antigravity 専用端末。見つからなければ null。明示操作のときだけ作成できる。 */
  agyTarget?(session: string, agySessionId: string, open: boolean, current: () => boolean): Promise<TerminalTarget | null>;
  createShell(cwd: string): Promise<TerminalTarget>;
}

/** 1 つのフォルダで開けるシェルの数。 */
export const MAX_TERMINAL_SHELLS = 8;

/** ページへ `error` として返す失敗。 */
export class TerminalError extends Error {
  constructor(readonly code: TerminalErrorCode, message: string) {
    super(message);
    this.name = "TerminalError";
  }
}

const SHELL_PROGRAMS: ReadonlySet<string> = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "xonsh", "elvish", "pwsh"]);

/** 自分の前後に、補助のプログラム（`caffeinate`・MCP サーバー・起動用の `node`）を同じ組で動かす。 */
const AGENT_PROGRAMS: ReadonlySet<string> = new Set(["claude", "codex"]);

/** 前面の組を、起動した本体（番号が組と同じもの）を先頭に、あとは古い順に並べる。 */
export function orderForeground<T extends { pid: number }>(processes: readonly T[], group: number | null): T[] {
  const age = ({ pid }: T): number => pid === group ? -1 : pid;
  return [...processes].sort((a, b) => age(a) - age(b));
}

/**
 * 前面のプログラムの名前（`orderForeground` の順）から、プロンプトで待っているかと、見せる名前を決める。
 * `bash -c 'make'` や `npm run dev` の間は前面にシェルも混ざるので、全部がシェルのときだけプロンプトとみなす。
 */
export function describeForeground(names: readonly string[]): { shell: boolean; title: string } {
  const clean = names.map((name) => name.replace(/^-/, "").split("/").at(-1) ?? "").filter((name) => name.length > 0);
  const programs = clean.filter((name) => !SHELL_PROGRAMS.has(name));
  const title = programs.find((name) => AGENT_PROGRAMS.has(name)) ?? programs[0] ?? clean[0] ?? "";
  return { shell: clean.length > 0 && programs.length === 0, title };
}

/** 貼り付ける文。改行は端末の Enter と同じ形にし、中に入っている終わりの印は落とす（括弧から抜け出させない）。 */
export function pasteBody(text: string): string {
  return text.replace(/\r?\n/g, "\r").replaceAll("\x1b[201~", "");
}
