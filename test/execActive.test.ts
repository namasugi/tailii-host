// execActive.test.ts — ループが止まっていた時間を時間切れに数えない execFile（peer 判定の ps が engine の止まりで
// 失敗・空の成功になっていた件）と、host の非同期 execFile をすべてここへ寄せる決まり

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecFileException } from "node:child_process";
import { describe, expect, test } from "vitest";
import { execFileActive, execFileActiveAsync, type ExecActiveOptions } from "../src/shared/execActive.js";

/** 起動した直後に engine の同期処理でループが止まった状況を作る。 */
function blockLoop(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* busy */ }
}

function run(file: string, args: string[], options: ExecActiveOptions): Promise<{
  error: ExecFileException | null; stdout: string;
}> {
  return new Promise((resolve) => {
    execFileActive(file, args, options, (error, stdout) => resolve({ error, stdout }));
  });
}

describe("execFileActive", () => {
  test("止まりが時間切れより長くても、パイプに収まらない出力を最後まで読む（ps -A 相当）", async () => {
    const pending = run("/bin/sh", ["-c", "head -c 600000 /dev/zero | tr '\\0' x"], { timeout: 200, tickMs: 20 });
    blockLoop(400);
    const { error, stdout } = await pending;
    expect(error).toBeNull();
    expect(stdout.length).toBe(600_000);
  });

  test("止まりの間に終わった小さい出力を空にしない（ps -o args= 相当）", async () => {
    const pending = run("/bin/sh", ["-c", "echo tailii-args"], { timeout: 200, tickMs: 20 });
    blockLoop(400);
    expect(await pending).toEqual({ error: null, stdout: "tailii-args\n" });
  });

  test("ループが動いているのに終わらなければ、execFile と同じ形の時間切れ（killed・SIGTERM）", async () => {
    const startedAt = Date.now();
    const { error } = await run("/bin/sh", ["-c", "sleep 5"], { timeout: 200 });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(error).toMatchObject({ killed: true, signal: "SIGTERM", code: null });
  });

  test("孫がパイプを開けたまま残っても、時間切れで返る（それまでの出力は残す）", async () => {
    const startedAt = Date.now();
    // `; :` で sh に sleep を exec させず、孫として残す（wedge した tmux / herdr の代役と同じ形）。
    const { error, stdout } = await run("/bin/sh", ["-c", "echo early; sleep 30; :"], { timeout: 200 });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(error).toMatchObject({ killed: true, signal: "SIGTERM" });
    expect(stdout).toBe("early\n");
  });

  test("ループがずっと遅く毎回が止まり明けでも、実時間の上限ではなく時間切れの近くで止める", async () => {
    // 40ms ずつ止まり続ける（間隔 10ms の 2 倍を毎回超える）。上限 10 秒まで待たないこと。
    // テストが時間切れで打ち切られて finally が走らなくても、4 秒で自分で止まる（後続のテストを遅くしない）。
    const lagUntil = Date.now() + 4_000;
    const lag = setInterval(() => {
      if (Date.now() > lagUntil) clearInterval(lag);
      else blockLoop(40);
    }, 1);
    try {
      const startedAt = Date.now();
      const { error } = await run("/bin/sh", ["-c", "sleep 30; :"], { timeout: 300, tickMs: 10, hardLimitMs: 10_000 });
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(error).toMatchObject({ killed: true });
    } finally {
      clearInterval(lag);
    }
  });

  test("killSignal を時間切れに使う", async () => {
    const { error } = await run("/bin/sh", ["-c", "sleep 5"], { timeout: 100, killSignal: "SIGKILL" });
    expect(error).toMatchObject({ killed: true, signal: "SIGKILL" });
  });

  test("非 0 終了は終了コード、起動できないものは文字列のコード（execFile と同じ）", async () => {
    expect((await run("/bin/sh", ["-c", "exit 3"], {})).error?.code).toBe(3);
    expect((await run("/nonexistent/tailii-no-such-binary", [], { timeout: 1_000 })).error?.code).toBe("ENOENT");
  });

  test("標準入力へ書ける子を返す（tmux の load-buffer -）", async () => {
    const pending = new Promise<string>((resolve) => {
      const child = execFileActive("/bin/cat", [], { timeout: 2_000 }, (_error, stdout) => resolve(stdout));
      child.stdin?.end("本文");
    });
    expect(await pending).toBe("本文");
  });
});

describe("execFileActiveAsync", () => {
  test("成功は stdout / stderr、失敗は stdout / stderr 付きのエラーで reject（promisify(execFile) と同じ）", async () => {
    expect(await execFileActiveAsync("/bin/sh", ["-c", "echo out; echo err >&2"], { timeout: 2_000 }))
      .toEqual({ stdout: "out\n", stderr: "err\n" });
    await expect(execFileActiveAsync("/bin/sh", ["-c", "echo partial; exit 2"], { timeout: 2_000 }))
      .rejects.toMatchObject({ code: 2, stdout: "partial\n" });
  });
});

describe("host の非同期 execFile はすべて execActive を通す", () => {
  test("node:child_process の execFile を直接使わない（execActive.ts だけ）", () => {
    const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && path.relative(srcRoot, full) !== path.join("shared", "execActive.ts")) {
          const text = fs.readFileSync(full, "utf8");
          // `execFile as run` の別名も、名前空間・既定の取り込み（`cp.execFile(`）も拾う。
          const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:child_process"/g)]
            .flatMap((match) => match[1]!.split(",").map((name) => name.trim().split(/\s+as\s+/)[0]!.trim()));
          if (imports.includes("execFile") || /\.execFile\(/.test(text)) {
            offenders.push(path.relative(srcRoot, full));
          }
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});
