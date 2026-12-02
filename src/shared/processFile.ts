import * as fs from "node:fs";
import { probeExecFile } from "./loadShed.js";

/** ファイルを開いているプロセスを調べる。false は保持者なし、null は判定不能。 */
export async function probeFileOpen(filePath: string, signal?: AbortSignal): Promise<boolean | null> {
  const viaLsof = await probeViaLsof(filePath, signal);
  if (viaLsof !== null) return viaLsof;
  if (signal?.aborted) return null;
  return probeViaProcFd(filePath);
}

function probeViaLsof(filePath: string, signal?: AbortSignal): Promise<boolean | null> {
  return new Promise((resolve) => {
    probeExecFile("lsof", ["-t", "--", filePath], { timeout: 1_000, signal }, (error, stdout) => {
      if (error === null) {
        resolve(stdout.trim().length > 0);
        return;
      }
      // exit 1 = 開いているプロセスなし（ファイル消失も同じ扱いで孤児側に倒す）。
      // lsof 不在・タイムアウト等は判定不能として running 維持（安全側）。
      const code: unknown = (error as { code?: unknown }).code;
      resolve(code === 1 ? false : null);
    });
  });
}

/** lsof が無い Linux 向けフォールバック。/proc/<pid>/fd を走査する。 */
function probeViaProcFd(filePath: string): boolean | null {
  let target: string;
  try {
    target = fs.realpathSync(filePath);
  } catch {
    return false;
  }
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc");
  } catch {
    return null;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return true;
      } catch {
        // 走査中に消えた fd は無視。
      }
    }
  }
  return false;
}
