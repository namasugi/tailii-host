// tmux を探す順。以前は macOS の Homebrew の場所に決め打ちで、Linux では会話を始められなかった。
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { defaultTmuxPath, processTmuxCommandRunner } from "../src/backend/tmux.js";
import { defaultInjectedPath } from "../src/shared/executablePath.js";
import { makeTempDir } from "./helpers.js";

/** 自分の名前を答えるだけの tmux を置く。 */
function installTmux(dir: string, answer: string): string {
  const file = path.join(dir, "tmux");
  fs.writeFileSync(file, `#!/bin/sh\necho ${answer}\n`, { mode: 0o755 });
  return file;
}

test("先に見る場所の tmux を使い、無ければ名前だけを返す", () => {
  const empty = makeTempDir("tmux-none"), first = makeTempDir("tmux-known"), later = makeTempDir("tmux-path");
  const tmux = installTmux(first, "first");
  installTmux(later, "later");
  expect(defaultTmuxPath(`${empty}:${first}:${later}`)).toBe(tmux);
  expect(defaultTmuxPath(empty)).toBe("tmux");
  // Linux のパッケージが入れる場所も、doctor と同じ場所に含まれる。
  expect(defaultInjectedPath().split(":")).toContain("/usr/bin");
});

test("場所は命令のたびに決める（hub を動かしたまま入れ直した tmux も使う）", async () => {
  const first = makeTempDir("tmux-first"), second = makeTempDir("tmux-second");
  installTmux(second, "old");
  const run = processTmuxCommandRunner(() => defaultTmuxPath(`${first}:${second}`));
  expect((await run(["-V"])).stdout).toBe("old\n");
  installTmux(first, "new");
  expect((await run(["-V"])).stdout).toBe("new\n");
});
