// terminalSupport.ts — このホストで Web クライアントのターミナルを開けるか。
import * as fs from "node:fs";
import { herdrInstalled } from "../backend/herdr.js";
import { herdrSessionSocketPath } from "../backend/herdrSocket.js";
import { resolveHerdrSessionName, resolveSessionBackendKind, type SessionBackendKind } from "../backend/sessionBackend.js";
import { tmuxInstalled, tmuxSocketPath } from "../backend/tmux.js";

/** 選んでいる収容先が入っているか。 */
export function terminalSupported(): boolean {
  return resolveSessionBackendKind() === "herdr" ? herdrInstalled() : tmuxInstalled();
}

/**
 * 収容先が動いているか。選んでいない収容先へ聞く前に確かめる（聞くだけで、herdr はそのセッションのフォルダを作り、
 * tmux は見つからないサーバーを探し回る）。
 */
export function terminalBackendRunning(kind: SessionBackendKind): boolean {
  const socket = kind === "herdr" ? herdrSessionSocketPath(resolveHerdrSessionName()) : tmuxSocketPath();
  return socket !== null && fs.existsSync(socket);
}
