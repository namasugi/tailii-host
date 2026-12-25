// terminalShells.ts — ターミナルで足したシェルを、フォルダをまたいで調べる。ワークツリーの片付けが使う。
//
// 待っているだけのシェルは「使用中」に数えない。数えると、開いたまま忘れたシェルが 1 つあるだけで、
// 取り込み済みのワークツリーがいつまでも片付かない。フォルダを消したときに一緒に終わらせる。
import * as fs from "node:fs";
import { herdrInstalled, herdrMetasBySession } from "../backend/herdr.js";
import { herdrSessionSocketPath } from "../backend/herdrSocket.js";
import { resolveHerdrSessionName, resolveSessionBackendKind } from "../backend/sessionBackend.js";
import type { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { listHerdrTerminalShells } from "./herdrTerminalHost.js";
import { terminalBackendRunning } from "./terminalSupport.js";
import { listTmuxTerminalShells } from "./tmuxTerminalHost.js";

export interface TerminalShell {
  /** 名札（terminalShellName.ts）。 */
  name: string;
  /** いまの作業フォルダ。分からなければ空。 */
  cwd: string;
  /** 何か動いているか。分からないときも true。 */
  busy: boolean;
  /** まだ待っているだけなら終わらせる。 */
  closeIfIdle(): Promise<void>;
}

/** 今あるシェル。一覧を取れない収容先があれば throw する。 */
export async function listTerminalShells(store: SessionMetadataStore | null): Promise<TerminalShell[]> {
  // 収容先を tmux に替えた後も、herdr に残したシェルがある。
  const sessions = new Set([
    ...(resolveSessionBackendKind() === "herdr" || herdrInstalled() ? [resolveHerdrSessionName()] : []),
    ...herdrMetasBySession(store?.all() ?? []).keys(),
  ]);
  // 動いていないセッションには聞かない（聞くだけで、herdr がそのセッションのフォルダを作る）。
  const running = [...sessions].filter((session) => {
    const socket = herdrSessionSocketPath(session);
    return socket !== null && fs.existsSync(socket);
  });
  return (await Promise.all([
    listHerdrTerminalShells(running), terminalBackendRunning("tmux") ? listTmuxTerminalShells() : [],
  ])).flat();
}
