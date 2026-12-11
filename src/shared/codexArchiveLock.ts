import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultCodexHome } from "../codex/codexSessionStore.js";
import { loadSqlite, type SqliteDatabase } from "../hub/hubStartup.js";
import type { OperationLock } from "./operationLock.js";

/** 起動・配送同士は並行でき、履歴の移動・削除は同じ CODEX_HOME の全 writer と排他する。 */
export function acquireCodexArchiveLock(
  mode: "exclusive" | "shared" = "exclusive",
  configuredHome = defaultCodexHome(),
): OperationLock | null {
  const configured = path.resolve(configuredHome);
  let home = configured;
  try { home = realpathSync(configured); } catch { /* 初回起動前は保存先がまだない。 */ }
  const digest = createHash("sha256").update(home).digest("hex");
  const dir = path.join(os.homedir(), ".tailii", "run");
  const filename = path.join(dir, `codex-archive-${digest}.sqlite`);
  const Database = loadSqlite();
  if (Database === null) return null;
  let db: SqliteDatabase;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    db = new Database(filename, { timeout: 0 });
  } catch {
    return null;
  }
  try {
    // 読取はスキーマを参照するまでロックを取らない。接続を閉じるまでトランザクションを維持する。
    db.exec(mode === "exclusive" ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT name FROM sqlite_schema LIMIT 1");
    chmodSync(filename, 0o600);
  } catch {
    db.close();
    return null;
  }
  let released = false;
  return { release: () => {
    if (released) return;
    released = true;
    db.close();
  } };
}
