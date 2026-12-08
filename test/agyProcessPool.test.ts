// agyProcessPool.test.ts — AgyProcessPool のプロセス共有・cwd・アイドル終了・再起動テスト

import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  AgyProcessPool,
  type AgyChildProcess,
  type AgySpawnOptions,
} from "../src/agy/agyProcessPool.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TURN_FIXTURE_PATH = path.join(__dirname, "fixtures", "agy", "turn.ndjson");

function loadRecordedInitializeResult(): Record<string, unknown> {
  const lines = fs
    .readFileSync(TURN_FIXTURE_PATH, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { dir: string; m: Record<string, unknown> });
  const initRes = lines.find((l) => l.dir === "<<" && l.m["id"] === 1);
  return initRes!.m["result"] as Record<string, unknown>;
}

interface FakeProcessRecord {
  command: string;
  args: readonly string[];
  options: AgySpawnOptions;
  child: FakeChildProcess;
  receivedRequests: Record<string, unknown>[];
}

class FakeChildProcess extends EventEmitter implements AgyChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number;
  exitCode: number | null = null;
  killed = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.killed) return false;
    this.killed = true;
    this.exitCode = 0;
    this.stdout.end();
    this.emit("exit", 0, signal ?? "SIGTERM");
    this.emit("close", 0, signal ?? "SIGTERM");
    return true;
  }

  simulateCrash(code = 1): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

function createFakeSpawner(initializeResult: unknown = loadRecordedInitializeResult()) {
  const spawned: FakeProcessRecord[] = [];
  let nextPid = 1000;

  const spawn = (
    command: string,
    args: readonly string[],
    options: AgySpawnOptions,
  ): AgyChildProcess => {
    const child = new FakeChildProcess(nextPid++);
    const receivedRequests: Record<string, unknown>[] = [];
    const splitter = new NdjsonLineSplitter();

    child.stdin.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedRequests.push(msg);

        if (msg["method"] === "initialize") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg["id"],
              result: initializeResult,
            }) + "\n",
          );
        } else if (msg["method"] === "ping") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg["id"],
              result: { pong: true, pid: child.pid },
            }) + "\n",
          );
        }
      });
    });

    spawned.push({ command, args, options, child, receivedRequests });
    return child;
  };

  return { spawn, spawned };
}

describe("AgyProcessPool", () => {
  test("最初の作業フォルダが消えていたら（片付けたワークツリー等）、ホームから起動する", async () => {
    const { spawn, spawned } = createFakeSpawner();
    const pool = new AgyProcessPool({
      executable: "/opt/bin/agy",
      spawn,
      realpath: (p) => p,
      directoryExists: (p) => p !== "/repo/.claude/worktrees/gone",
      idleTimeoutMs: 60_000,
    });
    const lease = await pool.acquire("/repo/.claude/worktrees/gone");
    expect(spawned[0]?.options.cwd).toBe(os.homedir());
    lease.release();
    pool.closeAll();
  });

  test("複数の作業フォルダで単一の共有プロセスを使い、cwd と initialize 応答を保持する", async () => {
    const { spawn, spawned } = createFakeSpawner();
    const realpathMap: Record<string, string> = {
      "/work/project": "/real/work/project",
      "/work/project-link": "/real/work/project",
      "/work/other": "/real/work/other",
    };

    const pool = new AgyProcessPool({
      executable: "/opt/bin/agy",
      spawn,
      realpath: (p) => realpathMap[p] ?? p,
      directoryExists: () => true,
      idleTimeoutMs: 60_000,
    });

    // 1. /work/project とその symlink /work/project-link を並行・連続で取得
    const [lease1, lease2] = await Promise.all([
      pool.acquire("/work/project"),
      pool.acquire("/work/project-link"),
    ]);

    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.command).toBe("/opt/bin/agy");
    expect(spawned[0]?.args).toEqual(["acp"]);
    // spawn の cwd が最初の作業フォルダになっていること
    expect(spawned[0]?.options.cwd).toBe("/real/work/project");

    // initialize で clientInfo.name === "tailii" を送っていること
    expect(spawned[0]?.receivedRequests[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "tailii" },
      },
    });

    // 同じクライアントを共有し、refCount が 2 になっていること
    expect(lease1.client).toBe(lease2.client);
    expect(lease1.cwd).toBe("/real/work/project");
    expect(lease1.refCount).toBe(2);

    // initialize 応答の agentCapabilities / authMethods / _meta.antigravity.tier が保持されていること
    expect(lease1.agentCapabilities.loadSession).toBe(true);
    expect(lease1.agentCapabilities.promptCapabilities).toEqual({
      image: true,
      audio: false,
      embeddedContext: true,
    });
    expect(lease1.authMethods.map((m) => m.id)).toEqual([
      "oauth-personal",
      "oauth-business",
      "gemini-api-key",
      "agent-platform",
    ]);
    expect(lease1.tier).toBe(true);

    // 2. 別の作業フォルダ /work/other も同じ単一プロセスを共有すること（H9）
    const leaseOther = await pool.acquire("/work/other");
    expect(spawned).toHaveLength(1);
    expect(pool.size).toBe(1);
    expect(leaseOther.client).toBe(lease1.client);
    expect(leaseOther.cwd).toBe("/real/work/other");
    expect(leaseOther.refCount).toBe(3);

    // acquireExisting() でも既存の共有プロセスを借用できること
    const existing = await pool.acquireExisting();
    expect(existing).not.toBeNull();
    expect(existing!.client).toBe(lease1.client);
    expect(existing!.refCount).toBe(4);
    existing!.release();

    lease1.release();
    expect(lease2.refCount).toBe(2);
    // 同じ release() を 2 回呼んでも二重減算されないこと
    lease1.release();
    expect(lease2.refCount).toBe(2);

    lease2.release();
    expect(leaseOther.refCount).toBe(1);
    leaseOther.release();
    pool.closeAll();
  });

  test("利用数が 0 になって一定時間（idleTimeoutMs）たつと終了し、その前に再取得すれば再利用する", async () => {
    const { spawn, spawned } = createFakeSpawner();
    const pool = new AgyProcessPool({
      spawn,
      realpath: (p) => p,
      idleTimeoutMs: 40,
    });

    expect(await pool.acquireExisting()).toBeNull();

    const lease1 = await pool.acquire("/work/project");
    const leaseOther = await pool.acquire("/work/other");
    expect(spawned).toHaveLength(1);
    const firstChild = spawned[0]!.child;

    // 片方だけ解放してもまだ refCount === 1 なので終了しない
    lease1.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(firstChild.killed).toBe(false);

    leaseOther.release();
    expect(firstChild.killed).toBe(false);

    // アイドルタイムアウト満了前に再取得すれば同じプロセスが再利用され、kill されない
    await new Promise((r) => setTimeout(r, 15));
    const lease2 = await pool.acquire("/work/another");
    expect(spawned).toHaveLength(1);
    expect(lease2.client).toBe(lease1.client);

    // まだ保持中なので 50ms 経っても kill されない
    await new Promise((r) => setTimeout(r, 50));
    expect(firstChild.killed).toBe(false);

    // release して idleTimeoutMs (40ms) を超えるとプロセスが終了する
    lease2.release();
    await new Promise((r) => setTimeout(r, 60));
    expect(firstChild.killed).toBe(true);
    expect(pool.size).toBe(0);
    expect(await pool.acquireExisting()).toBeNull();

    // 終了後に再度 acquire すると新しいプロセスが起動する
    const lease3 = await pool.acquire("/work/project");
    expect(spawned).toHaveLength(2);
    expect(lease3.client).not.toBe(lease1.client);

    lease3.release();
    pool.closeAll();
  });

  test("プロセスが落ちたら次の取得時に新しいプロセスを起動し直す", async () => {
    const { spawn, spawned } = createFakeSpawner();
    const pool = new AgyProcessPool({
      spawn,
      realpath: (p) => p,
      idleTimeoutMs: 60_000,
    });

    const beforeFirst = Date.now();
    const lease1 = await pool.acquire("/work/project");
    expect(spawned).toHaveLength(1);
    const res1 = await lease1.client.request<{ pong: boolean; pid: number }>("ping");
    expect(res1.pid).toBe(1000);
    // lease は、そのプロセスを起こした時刻を持つ（前のプロセスの残りを見分けるのに使う）。
    // 同じプロセスを借り直しても同じ時刻。
    expect(lease1.processStartedAtMs).toBeGreaterThanOrEqual(beforeFirst);
    expect(lease1.processStartedAtMs).toBeLessThanOrEqual(Date.now());
    const sameProcess = await pool.acquire("/work/other");
    const existing = await pool.acquireExisting();
    expect(sameProcess.processStartedAtMs).toBe(lease1.processStartedAtMs);
    expect(existing?.processStartedAtMs).toBe(lease1.processStartedAtMs);

    // プロセスがクラッシュする
    await new Promise((r) => setTimeout(r, 5));
    spawned[0]!.child.simulateCrash(137);
    expect(lease1.client.isClosed).toBe(true);
    expect(pool.size).toBe(0);

    // 次の acquire で新しいプロセス（pid=1001）が起動する
    const lease2 = await pool.acquire("/work/project");
    expect(spawned).toHaveLength(2);
    const res2 = await lease2.client.request<{ pong: boolean; pid: number }>("ping");
    expect(res2.pid).toBe(1001);
    // 起こし直したプロセスの時刻は、前のプロセスより後。
    expect(lease2.processStartedAtMs).toBeGreaterThan(lease1.processStartedAtMs);

    lease2.release();
    pool.closeAll();
  });

  test("child.stderr に書かれたデータが消費され onLog に出力される", async () => {
    const { spawn, spawned } = createFakeSpawner();
    const logs: string[] = [];
    const pool = new AgyProcessPool({
      spawn,
      realpath: (p) => p,
      onLog: (msg) => logs.push(msg),
    });

    const lease = await pool.acquire("/work/project");
    const child = spawned[0]!.child;

    // 改行区切りと分割チャンク・末尾改行なしの両方を stderr に流す
    child.stderr.write("warn: first warning line\nwarn: part1 ");
    child.stderr.write("part2\nfinal line without newline");
    child.stderr.end();

    await new Promise((r) => setTimeout(r, 10));

    expect(logs).toEqual([
      "[agy stderr] warn: first warning line",
      "[agy stderr] warn: part1 part2",
      "[agy stderr] final line without newline",
    ]);

    lease.release();
    pool.closeAll();
  });
});
