// terminalShellName.ts — Web クライアントのターミナルで足したシェルの名札。
//
// 控えのファイルは作らず、herdr の pane 名・tmux のセッション名に付けた名札だけで探す。会話名の形
// （`web-…`・`s-…` など）とは重ならないので、会話として一覧に出したり片付けたりしない印にもなる。
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const TERMINAL_SHELL_NAME_PATTERN = /^tailii-sh-([0-9a-f]{8})-[0-9a-f]{4}$/;

export function isTerminalShellName(name: string): boolean {
  return TERMINAL_SHELL_NAME_PATTERN.test(name);
}

/** フォルダの印。シンボリックリンク経由でも同じフォルダなら同じ印になるよう、実パスから作る。 */
export function terminalShellFolderMark(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = fs.realpathSync(real);
  } catch {
    // もう無いフォルダは、書かれたパスのまま印にする。
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 8);
}

/** `dir` で開いたシェルの名札か。 */
export function isTerminalShellOf(name: string, dir: string): boolean {
  return TERMINAL_SHELL_NAME_PATTERN.exec(name)?.[1] === terminalShellFolderMark(dir);
}

export function newTerminalShellName(dir: string): string {
  return `tailii-sh-${terminalShellFolderMark(dir)}-${randomBytes(2).toString("hex")}`;
}
