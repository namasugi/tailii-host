// agyPresenceLock.ts
// ターミナル版（TUI）の Antigravity CLI が同じ会話を開いているか（presence/<id>.lock）を検査する。
// ACP とターミナル版で同じ会話を同時に開いて両方から書くと履歴が分岐・破損するため、
// ロックが存在しプロセス生存中（または PID 不明等）の場合は、会話内の注意表示に使う。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const AGY_TERMINAL_PRESENCE_WARNING =
  "この会話は端末でも開いています。チャットと端末から同時に送信すると、履歴が壊れることがあります。";

export interface AgyTerminalPresenceLockOptions {
  /** テスト用ホームディレクトリ上書き（既定: `process.env.HOME` または `os.homedir()`）。 */
  homeDir?: string;
  /** テスト用 PID 生存確認関数（既定: `process.kill(pid, 0)`）。 */
  isPidAlive?: (pid: number) => boolean;
}

export interface AgyTerminalPresenceLockStatus {
  locked: boolean;
  lockPath?: string;
  pid?: number;
}

function defaultHomeDir(): string {
  const envHome = process.env["HOME"];
  return envHome !== undefined && envHome.length > 0 ? envHome : os.homedir();
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // ESRCH はプロセス不在。EPERM 等は生存または確認不能として安全側（true）に倒す。
    return code !== "ESRCH";
  }
}

function parsePidFromLockContent(content: string): number | undefined {
  const trimmed = content.trim();
  if (trimmed.length === 0) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  try {
    const json = JSON.parse(trimmed) as unknown;
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      const rawPid = (json as Record<string, unknown>)["pid"];
      if (typeof rawPid === "number" && Number.isSafeInteger(rawPid) && rawPid > 0) {
        return rawPid;
      }
      if (typeof rawPid === "string" && /^\d+$/.test(rawPid.trim())) {
        const parsed = Number(rawPid.trim());
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
      }
    }
  } catch {
    // 非 JSON・不正テキストは PID 不明として安全側に倒す。
  }
  return undefined;
}

function isSafeConversationId(conversationId: string): boolean {
  if (conversationId.length === 0) return false;
  if (
    conversationId.includes("/") ||
    conversationId.includes("\\") ||
    conversationId.includes("..") ||
    conversationId.includes("\0")
  ) {
    return false;
  }
  return true;
}

/**
 * ターミナル版 agy のプレゼンスロック（`~/.gemini/antigravity-cli/presence/<id>.lock`）を確認する。
 * ロックが存在しない場合、または PID が取得でき `isPidAlive(pid) === false`（stale lock）と確定できる場合のみ
 * `{ locked: false }` を返す。中身が空・PID 不明・生存 PID の場合は安全側に倒し `{ locked: true, lockPath, pid }` を返す。
 */
export function checkAgyTerminalPresenceLock(
  conversationId: string,
  options?: AgyTerminalPresenceLockOptions,
): AgyTerminalPresenceLockStatus {
  if (!isSafeConversationId(conversationId)) {
    return { locked: false };
  }
  const homeDir = options?.homeDir ?? defaultHomeDir();
  const presenceDir = path.join(homeDir, ".gemini", "antigravity-cli", "presence");
  const lockPath = path.join(presenceDir, `${conversationId}.lock`);
  const resolvedDir = path.resolve(presenceDir);
  const resolvedLock = path.resolve(lockPath);
  if (!resolvedLock.startsWith(`${resolvedDir}${path.sep}`)) {
    return { locked: false };
  }

  let content: string;
  try {
    content = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { locked: false };
    }
    // 読取権限エラー・ディレクトリ誤配置等は安全側（ロック中扱い）に倒す。
    return { locked: true, lockPath };
  }

  const pid = parsePidFromLockContent(content);
  if (pid === undefined) {
    return { locked: true, lockPath };
  }

  const checkAlive = options?.isPidAlive ?? defaultIsPidAlive;
  let alive: boolean;
  try {
    alive = checkAlive(pid);
  } catch {
    alive = true;
  }

  if (alive === false) {
    return { locked: false };
  }
  return { locked: true, lockPath, pid };
}
