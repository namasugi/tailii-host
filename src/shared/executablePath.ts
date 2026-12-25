// executablePath.ts — ホストが使うコマンド（claude・codex・tmux など）を探す場所と探し方。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** PATH の文字列をつなぐ。同じ場所は前のものだけを残し、絶対パスでないものは捨てる。 */
function joinPaths(...paths: (string | undefined)[]): string {
  return [...new Set(paths.join(":").split(":").filter((dir) => dir.startsWith("/")))].join(":");
}

/** コマンドの決まった置き場所。SSH の非ログインシェルや launchd の PATH には入っていないことがあるので、ホストが足す。 */
export function defaultInjectedPath(execPath: string = process.execPath): string {
  return joinPaths(
    "/opt/homebrew/bin",
    path.join(os.homedir(), ".local/bin"),
    // mise 管理ツール（例: codex）の解決用シムディレクトリ。非ログインシェルの SSH exec でも届くよう明示。
    path.join(os.homedir(), ".local/share/mise/shims"),
    "/usr/local/bin",
    // このホストを動かしている Node の場所。nvm などの Node はほかのどこにも無く、フック（`#!/usr/bin/env node`）も、
    // 同じ npm で入れた claude も見つからない。OS に付いてくる古い Node より先に見る。
    path.dirname(execPath),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  );
}

/** 会話へ渡す PATH。決まった置き場所を先に、続けてこのプロセスの PATH を見る。 */
export function conversationPath(envPath: string | undefined = process.env["PATH"]): string {
  return joinPaths(defaultInjectedPath(), envPath);
}

/** 決まった置き場所を PATH の後ろに足す。前から見つかっていたコマンドは変わらない。 */
export function extendProcessPath(env: NodeJS.ProcessEnv = process.env): void {
  env["PATH"] = joinPaths(env["PATH"], defaultInjectedPath());
}

/**
 * PATH 文字列からコマンドの実体を探す（`command -v` 相当）。見つからなければ null。
 */
export function findCommand(name: string, envPath: string): string | null {
  for (const dir of envPath.split(":")) {
    if (dir === "") continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile() || fs.lstatSync(candidate).isSymbolicLink()) return candidate;
    } catch {
      // 次の PATH エントリへ。
    }
  }
  return null;
}
