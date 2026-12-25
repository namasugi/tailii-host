import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeSessionBackendKind } from "../src/backend/sessionBackend.js";
import { decodeControlMessage } from "../src/protocol.js";
import { tmuxSocketPath } from "../src/backend/tmux.js";
import { terminalBackendRunning, terminalSupported } from "../src/terminal/terminalSupport.js";

const bin = path.join(os.homedir(), ".local", "bin");
// この機械に入っている tmux と herdr を見つけないよう、探す場所を使い捨ての HOME の中だけにする。
vi.mock("../src/shared/executablePath.js", async (original) => ({
  ...await original<typeof import("../src/shared/executablePath.js")>(), conversationPath: () => bin,
}));
const install = (name: string): void => {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
};

afterEach(() => {
  writeSessionBackendKind("tmux");
  fs.rmSync(bin, { recursive: true, force: true });
});

it("選んでいる収容先が入っているときだけ名乗る", () => {
  expect(terminalSupported()).toBe(false);
  install("tmux");
  expect(terminalSupported()).toBe(true);
  writeSessionBackendKind("herdr");
  expect(terminalSupported()).toBe(false);
  install("herdr");
  expect(terminalSupported()).toBe(true);
});

it("収容先が動いているかを、socket のファイルで見る", () => {
  expect(tmuxSocketPath({ TMUX: "/tmp/x/outer,12,0", TMUX_TMPDIR: "/t" })).toBe("/tmp/x/outer");
  expect(tmuxSocketPath({})).toBe(`/tmp/tmux-${process.getuid!()}/default`);
  const socket = tmuxSocketPath();
  expect(socket.startsWith(os.homedir())).toBe(true);
  expect([terminalBackendRunning("tmux"), terminalBackendRunning("herdr")]).toEqual([false, false]);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, "");
  expect([terminalBackendRunning("tmux"), terminalBackendRunning("herdr")]).toEqual([true, false]);
  fs.rmSync(path.dirname(socket), { recursive: true });
});

it("channel_hello の terminal を読む", () => {
  expect(decodeControlMessage('{"type":"channel_hello","v":1,"maxVersion":2,"terminal":1}')).toMatchObject({ terminal: 1 });
});
