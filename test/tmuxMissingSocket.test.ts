// tmuxMissingSocket.test.ts — tmux の socket ファイルが消えたときの確かめ直し（2026-12-09）。
//
// /tmp の掃除で `/private/tmp/tmux-<uid>/default` だけが消えると、`tmux ls` は
// `error connecting to … (No such file or directory)` で失敗する。サーバが動いていることもあるので、そのまま
// 「サーバ不在」とは読めない。以前は判定できない失敗として返し続け、tmux を使っていなくても会話一覧の取得が
// `tmux_error` で失敗していた。実 tmux のランナーは socket を開いているプロセスを調べて見分ける。

import { describe, expect, test } from "vitest";
import * as fs from "node:fs";
import {
  checkMissingTmuxSocket,
  DEFAULT_TMUX_PATH,
  missingTmuxSocketPath,
  processTmuxCommandRunner,
  TmuxSessionManager,
  withMissingTmuxSocketRecovery,
  type TmuxCommandResult,
  type TmuxSocketProbe,
} from "../src/backend/tmux.js";
import { makeTempStore } from "./helpers.js";

const SOCKET = "/private/tmp/tmux-502/default";
const ENOENT: TmuxCommandResult = {
  exitCode: 1, stdout: "", stderr: `error connecting to ${SOCKET} (No such file or directory)\n`,
};

/** 偽の OS。`holders` は socket を開いている pid とそのコマンドライン。 */
function fakeProbe(options: {
  holders?: Record<number, string | null> | null;
  socketExists?: boolean;
  /** SIGUSR1 を受けたら socket ファイルを作り直すか。 */
  restoresOnSignal?: boolean;
}) {
  let exists = options.socketExists ?? false;
  let clock = 1_000_000;
  const calls = { find: 0, signals: [] as Array<[number, string]>, sleeps: 0 };
  const probe: TmuxSocketProbe = {
    findSocketPids: async () => {
      calls.find += 1;
      return options.holders === null ? null : Object.keys(options.holders ?? {}).map(Number);
    },
    readCommand: async (pid) => options.holders?.[pid] ?? null,
    signal: (pid, signal) => {
      calls.signals.push([pid, signal]);
      if (options.restoresOnSignal === true) exists = true;
      return true;
    },
    socketExists: () => exists,
    sleep: async (ms) => {
      calls.sleeps += 1;
      clock += ms;
    },
    now: () => clock,
  };
  return {
    probe, calls,
    advance: (ms: number) => { clock += ms; },
    setExists: (value: boolean) => { exists = value; },
  };
}

describe("missingTmuxSocketPath", () => {
  test("socket ファイルが無い形だけパスを返す", () => {
    expect(missingTmuxSocketPath(ENOENT.stderr)).toBe(SOCKET);
    expect(missingTmuxSocketPath("error connecting to /tmp/a b/tmux-501/default (No such file or directory)"))
      .toBe("/tmp/a b/tmux-501/default");
    expect(missingTmuxSocketPath(`error connecting to ${SOCKET} (Permission denied)`)).toBeNull();
    expect(missingTmuxSocketPath(`no server running on ${SOCKET}`)).toBeNull();
    expect(missingTmuxSocketPath("")).toBeNull();
  });
});

describe("checkMissingTmuxSocket", () => {
  test("誰も socket を開いていなければサーバ不在（シグナルは送らない）", async () => {
    const { probe, calls } = fakeProbe({ holders: {} });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "absent" });
    expect(calls.signals).toEqual([]);
  });

  test("tmux のサーバが開いていれば SIGUSR1 で作り直させる", async () => {
    const { probe, calls } = fakeProbe({
      holders: { 4242: "/opt/homebrew/bin/tmux new -d -s s-abc claude" }, restoresOnSignal: true,
    });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "restored", signalledPids: [4242] });
    expect(calls.signals).toEqual([[4242, "SIGUSR1"]]);
  });

  test("Linux の書き換えたプロセス名（`tmux: server`）も tmux と読む", async () => {
    const { probe, calls } = fakeProbe({ holders: { 7: "tmux: server (/tmp/tmux-1000/default)" }, restoresOnSignal: true });
    expect((await checkMissingTmuxSocket(SOCKET, probe)).kind).toBe("restored");
    expect(calls.signals).toEqual([[7, "SIGUSR1"]]);
  });

  test("tmux 以外が開いている・コマンドラインが取れないときは触らずに見分けられないとする", async () => {
    for (const holders of [{ 10: "/usr/bin/node server.js" }, { 11: null }, { 12: "/opt/homebrew/bin/tmux", 13: "python3 x.py" }]) {
      const { probe, calls } = fakeProbe({ holders, restoresOnSignal: true });
      expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "unknown" });
      expect(calls.signals).toEqual([]);
    }
  });

  test("tmux のサーバが 2 つ同じパスを持っていれば、取り合いにならないよう触らない", async () => {
    const { probe, calls } = fakeProbe({ holders: { 30: "tmux new -d", 31: "tmux new -d" }, restoresOnSignal: true });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "unknown" });
    expect(calls.signals).toEqual([]);
  });

  test("調べられない（lsof も /proc も使えない・投げる）ときは見分けられないとする", async () => {
    const { probe } = fakeProbe({ holders: null });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "unknown" });
    const throwing = { ...fakeProbe({}).probe, findSocketPids: async () => { throw new Error("lsof"); } };
    expect(await checkMissingTmuxSocket(SOCKET, throwing)).toEqual({ kind: "unknown" });
  });

  test("SIGUSR1 を送っても socket ファイルが戻らなければ、有限時間で見分けられないとする", async () => {
    const { probe, calls } = fakeProbe({ holders: { 4242: "tmux new -d" }, restoresOnSignal: false });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "unknown" });
    expect(calls.sleeps).toBeGreaterThan(0);
    expect(calls.sleeps).toBeLessThanOrEqual(25);
  });

  test("調べている間に誰かがサーバを起こした（socket が戻った）なら打ち直してよい", async () => {
    const { probe, calls } = fakeProbe({ holders: {}, socketExists: true });
    expect(await checkMissingTmuxSocket(SOCKET, probe)).toEqual({ kind: "restored", signalledPids: [] });
    expect(calls.signals).toEqual([]);
  });
});

describe("withMissingTmuxSocketRecovery", () => {
  test("サーバ不在なら `no server running` に置き換え、会話一覧は空として返る（tmux_error にしない）", async () => {
    const { probe } = fakeProbe({ holders: {} });
    const runner = withMissingTmuxSocketRecovery(async () => ENOENT, probe);
    const result = await runner(["ls", "-F", "#{session_name}"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`no server running on ${SOCKET}\n`);
    expect(await new TmuxSessionManager({ runner, store: makeTempStore() }).list()).toEqual([]);
  });

  test("作り直せたら同じコマンドを 1 回だけ打ち直す", async () => {
    const { probe } = fakeProbe({ holders: { 4242: "tmux" }, restoresOnSignal: true });
    const seen: Array<{ args: string[]; input: string | undefined }> = [];
    const runner = withMissingTmuxSocketRecovery(async (args, input) => {
      seen.push({ args, input });
      return seen.length === 1 ? ENOENT : { exitCode: 0, stdout: "s-live0001\n", stderr: "" };
    }, probe);
    expect(await runner(["load-buffer", "-"], "本文")).toEqual({ exitCode: 0, stdout: "s-live0001\n", stderr: "" });
    expect(seen).toEqual([{ args: ["load-buffer", "-"], input: "本文" }, { args: ["load-buffer", "-"], input: "本文" }]);
  });

  test("見分けられないときは元の失敗のまま返す（従来どおり、サーバ不在と読まない）", async () => {
    const { probe } = fakeProbe({ holders: null });
    const runner = withMissingTmuxSocketRecovery(async () => ENOENT, probe);
    expect(await runner(["ls"])).toEqual(ENOENT);
  });

  test("成功と、socket ファイルが無い形以外の失敗では調べない", async () => {
    const { probe, calls } = fakeProbe({ holders: {} });
    const denied = { exitCode: 1, stdout: "", stderr: `error connecting to ${SOCKET} (Permission denied)` };
    const results = [{ exitCode: 0, stdout: "x\n", stderr: "" }, denied, { exitCode: 1, stdout: "", stderr: `no server running on ${SOCKET}` }];
    let index = 0;
    const runner = withMissingTmuxSocketRecovery(async () => results[index++]!, probe);
    expect(await runner(["ls"])).toEqual(results[0]);
    expect(await runner(["ls"])).toEqual(denied);
    expect(await runner(["ls"])).toEqual(results[2]);
    expect(calls.find).toBe(0);
  });

  test("サーバ不在の判定は短い間だけ使い回し、同時の問い合わせも 1 回にまとめる", async () => {
    const { probe, calls, advance, setExists } = fakeProbe({ holders: {} });
    const runner = withMissingTmuxSocketRecovery(async () => ENOENT, probe);
    await Promise.all([runner(["ls"]), runner(["ls"]), runner(["ls"])]);
    expect(calls.find).toBe(1);
    advance(5_000);
    expect((await runner(["ls"])).stderr).toContain("no server running");
    expect(calls.find).toBe(1);
    advance(6_000);
    await runner(["ls"]);
    expect(calls.find).toBe(2);
    // 使い回す間でも、socket ファイルが戻っていれば調べ直す（その後また消えた等）。
    setExists(true);
    await runner(["ls"]);
    expect(calls.find).toBe(3);
  });
});

// 実 tmux（macOS の開発機。tmux が無い環境では飛ばす）。テストの TMUX_TMPDIR の下に専用の名前（-L）で起こす。
describe.skipIf(!fs.existsSync(DEFAULT_TMUX_PATH))("実 tmux で socket ファイルを消す", () => {
  test("サーバが動いていれば socket を作り直して答え、止まっていれば `no server running` になる", async () => {
    const runner = processTmuxCommandRunner();
    const label = `msock${process.pid}`;
    const tmux = (...args: string[]) => runner(["-L", label, ...args]);
    try {
      expect((await tmux("new-session", "-d", "-s", "probe", "sleep 60")).exitCode).toBe(0);
      const socketPath = (await tmux("display-message", "-p", "#{socket_path}")).stdout.trim();
      expect(fs.existsSync(socketPath)).toBe(true);

      fs.unlinkSync(socketPath);
      const listed = await tmux("ls", "-F", "#{session_name}");
      expect(listed).toMatchObject({ exitCode: 0, stdout: "probe\n" });
      expect(fs.existsSync(socketPath)).toBe(true);

      // tmux は kill-server でも socket ファイルを残す。消すと、誰も開いていない socket ファイルが無い形になる。
      expect((await tmux("kill-server")).exitCode).toBe(0);
      fs.rmSync(socketPath, { force: true });
      const absent = await tmux("ls", "-F", "#{session_name}");
      expect(absent.exitCode).not.toBe(0);
      expect(absent.stderr).toContain("no server running");
    } finally {
      await tmux("kill-server").catch(() => undefined);
    }
  });
});
