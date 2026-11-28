import * as os from "node:os";
import * as path from "node:path";
import { acquireHubExclusiveLock, type HubExclusiveLock } from "../hub/hubStartup.js";

export type OperationLock = HubExclusiveLock;

/** 排他はプロセス終了時に OS が解放する。使用中のロックファイルは削除しない。 */
export function acquireOperationLock(
  key: string,
  dir: string = path.join(os.homedir(), ".tailii", "run"),
): OperationLock | null {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(key)) return null;
  try {
    const lock = acquireHubExclusiveLock(path.join(dir, `${key}.sqlite`));
    return lock === "unsupported" ? null : lock;
  } catch {
    return null;
  }
}
