// hubProcessAsync.ts
// tailii (TS host) — hub の pid が本当に hub かを、イベントループを止めずに確かめる（hubStartup の同期版と同じ規則）。
//
// hubStartup.ts は node: の組み込みだけに依存する決まり（別プロセスの起動競合テストが型を外して直接読み込む）なので、
// ps を execActive（ループが止まっていた時間を時間切れに数えない execFile）で読む非同期版はここに置く。

import * as fs from "node:fs";
import { execFileActive } from "../shared/execActive.js";
import { classifyHubProcess, type ProcessArgs } from "./hubStartup.js";

/** engine の起動保証用。ps の取得・期限は同期版と同じで、イベントループを止めない。 */
export async function readProcessArgsAsync(pid: number): Promise<ProcessArgs> {
  try {
    const argv = (await fs.promises.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter((part) => part.length > 0);
    if (argv.length > 0) return { kind: "argv", argv };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync("/proc/self/cmdline")) return { kind: "gone" };
  }
  return new Promise((resolve) => {
    execFileActive("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8", timeout: 3_000,
    }, (error, stdout) => {
      if (error) {
        resolve(error.code === 1 && stdout.trim().length === 0 ? { kind: "gone" } : { kind: "unknown" });
      } else {
        const command = stdout.trim();
        resolve(command.length > 0 ? { kind: "command", command } : { kind: "unknown" });
      }
    });
  });
}

/** 判定規則を共有し、取得だけを非同期にする。 */
export async function classifyHubProcessAsync(pid: number): Promise<ReturnType<typeof classifyHubProcess>> {
  const args = await readProcessArgsAsync(pid);
  return classifyHubProcess(pid, () => args);
}
