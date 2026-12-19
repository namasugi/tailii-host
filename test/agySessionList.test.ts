// agySessionList.test.ts — H1（保存済み agy 会話一覧・題名保持・安全フォールバック）と
// H2（openAgySessions の稼働中印・端末なし・activity/resume）の検証。
// 本物の `agy` バイナリは一切起動せず、モックストリーム／注入ストア／in-process Hub で検証する。

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import {
  AgyProcessPool,
  type AgyChildProcess,
  type AgySpawnFn,
} from "../src/agy/agyProcessPool.js";
import {
  AgySessionStore,
  defaultAgyDataDir,
  normalizeAgyUpdatedAt,
  parseAgySessionListResult,
} from "../src/agy/agySessionStore.js";
import { AgyTurnController } from "../src/agy/agyTurnController.js";
import { ClaudeSessionStore } from "../src/sessions/claudeSessionStore.js";
import { CodexSessionStore } from "../src/codex/codexSessionStore.js";
import { ownTranscriptActivityProvider } from "../src/sessions/sessionActivityProvider.js";
import { SessionListService } from "../src/sessions/sessionListService.js";
import { CompositeSessionBackend } from "../src/backend/sessionBackend.js";
import { HerdrSessionManager } from "../src/backend/herdr.js";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { AGY_IDLE_CLOSE_MS, SessionHub } from "../src/hub/sessionHub.js";
import type { HubLink } from "../src/hub/hubClient.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { decodeControlMessage } from "../src/protocol.js";
import { MockTmuxRunner, makeTempDir, makeTempStore, ok, startEngine } from "./helpers.js";

class MockChildProcess extends EventEmitter implements AgyChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  kill(): boolean {
    if (this.exitCode !== null) return false;
    this.killed = true;
    this.exitCode = 0;
    this.stdin.end();
    this.stdout.end();
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
    return true;
  }
}

function attachMockAcpServer(
  child: MockChildProcess,
  handlers: {
    onSessionList?: (params: Record<string, unknown>) => unknown;
    hangOnSessionList?: boolean;
    errorOnSessionList?: { code: number; message: string };
  },
): void {
  let buf = "";
  child.stdin.on("data", (chunk: Buffer | string) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const req = JSON.parse(trimmed) as { id: number; method: string; params?: Record<string, unknown> };
      if (req.method === "initialize") {
        child.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, audio: false, embeddedContext: true },
                sessionCapabilities: { list: {}, load: {}, resume: {} },
              },
              agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" },
            },
          }) + "\n",
        );
      } else if (req.method === "session/list") {
        if (handlers.hangOnSessionList) continue;
        if (handlers.errorOnSessionList) {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: handlers.errorOnSessionList,
            }) + "\n",
          );
          continue;
        }
        const result = handlers.onSessionList?.(req.params ?? {}) ?? { sessions: [] };
        child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
      }
    }
  });
}

function writeClaudeJsonl(projectsRoot: string, cwd: string, sessionId: string, tsSec: number, title: string): void {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const dir = path.join(projectsRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(tsSec * 1000).toISOString();
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    `{"type":"user","cwd":"${cwd}","timestamp":"${iso}","message":{"content":"${title}"}}\n`,
  );
}

describe("H1: AgySessionStore と ACP session/list", () => {
  test("~/.gemini/antigravity-cli 不在時は即座に [] を返しプロセスを起動しない", async () => {
    const emptyHome = makeTempDir("agy-empty-home");
    const store = new AgySessionStore({ dataDir: defaultAgyDataDir(emptyHome) });
    expect(await store.list()).toEqual([]);
  });

  test("normalizeAgyUpdatedAt は ISO 文字列・Unix 秒・Unix ミリ秒をすべて Unix 秒に揃える", () => {
    expect(normalizeAgyUpdatedAt("2026-11-26T12:00:00Z")).toBe(Math.floor(Date.parse("2026-11-26T12:00:00Z") / 1000));
    expect(normalizeAgyUpdatedAt(1_764_160_000)).toBe(1_764_160_000);
    expect(normalizeAgyUpdatedAt(1_764_160_000_123)).toBe(1_764_160_000);
    expect(normalizeAgyUpdatedAt("1764160000000")).toBe(1_764_160_000);
    expect(normalizeAgyUpdatedAt(undefined)).toBeUndefined();
    expect(normalizeAgyUpdatedAt("not-a-date")).toBeUndefined();
  });

  test("parseAgySessionListResult は title 整形・hasProviderTitle・snake_case を処理する", () => {
    const parsed = parseAgySessionListResult({
      sessions: [
        {
          sessionId: "agy-conv-1",
          cwd: "/repo/a",
          title: "タイトル\n改行あり",
          updatedAt: "2026-11-26T10:00:00Z",
        },
        {
          session_id: "agy-conv-2-long-id",
          cwd: "/repo/b",
          title: "   ",
          updated_at: 1_764_150_000_000,
        },
      ],
      next_cursor: "page-2",
    });

    expect(parsed.nextCursor).toBe("page-2");
    expect(parsed.sessions).toEqual([
      {
        sessionId: "agy-conv-1",
        cwd: "/repo/a",
        title: "タイトル 改行あり",
        agent: "agy",
        hasProviderTitle: true,
        updatedAt: Math.floor(Date.parse("2026-11-26T10:00:00Z") / 1000),
      },
      {
        sessionId: "agy-conv-2-long-id",
        cwd: "/repo/b",
        title: "agy-conv",
        agent: "agy",
        hasProviderTitle: false,
        updatedAt: 1_764_150_000,
      },
    ]);
  });

  test("AgyProcessPool の既存プロセスを再利用してページング付き session/list を取得する", async () => {
    const cwd = makeTempDir("agy-pool-list");
    let spawnCount = 0;
    const spawn: AgySpawnFn = () => {
      spawnCount += 1;
      const child = new MockChildProcess();
      attachMockAcpServer(child, {
        onSessionList: (params) => {
          if (params["cursor"] === "p2") {
            return {
              sessions: [
                { sessionId: "agy-1", cwd: "/w1", title: "古い会話", updatedAt: 100 },
              ],
            };
          }
          return {
            sessions: [
              { sessionId: "agy-2", cwd: "/w2", title: "新しい会話", updatedAt: "2026-11-26T12:00:00Z" },
            ],
            nextCursor: "p2",
          };
        },
      });
      return child;
    };

    const pool = new AgyProcessPool({ spawn, cwd: undefined } as never);
    // 先に既存プロセスを立ち上げて解放（アイドル待機状態）
    const warmLease = await pool.acquire(cwd);
    warmLease.release();
    expect(spawnCount).toBe(1);

    const store = new AgySessionStore({ pool, cwd });
    const rows = await store.list();

    expect(spawnCount).toBe(1); // 既存プロセス再利用・追加 spawn なし
    expect(rows.map((r) => ({ id: r.sessionId, title: r.title, agent: r.agent }))).toEqual([
      { id: "agy-2", title: "新しい会話", agent: "agy" },
      { id: "agy-1", title: "古い会話", agent: "agy" },
    ]);
    pool.closeAll();
  });

  test("session/list がタイムアウト・未ログインエラー・spawn 失敗時は [] へ安全フォールバックする", async () => {
    const cwd = makeTempDir("agy-fallback");

    // 1. タイムアウト
    const hangPool = new AgyProcessPool({
      spawn: () => {
        const child = new MockChildProcess();
        attachMockAcpServer(child, { hangOnSessionList: true });
        return child;
      },
    });
    const hangStore = new AgySessionStore({ pool: hangPool, cwd, timeoutMs: 40 });
    expect(await hangStore.list()).toEqual([]);
    hangPool.closeAll();

    // 2. JSON-RPC エラー（未ログイン等）
    const errPool = new AgyProcessPool({
      spawn: () => {
        const child = new MockChildProcess();
        attachMockAcpServer(child, { errorOnSessionList: { code: -32000, message: "Authentication required" } });
        return child;
      },
    });
    const errStore = new AgySessionStore({ pool: errPool, cwd, timeoutMs: 500 });
    expect(await errStore.list()).toEqual([]);
    errPool.closeAll();

    // 3. spawn 失敗（未導入 ENOENT 相当）
    const enoentPool = new AgyProcessPool({
      spawn: () => {
        const child = new MockChildProcess();
        queueMicrotask(() => child.emit("error", new Error("spawn agy ENOENT")));
        return child;
      },
    });
    const enoentStore = new AgySessionStore({ pool: enoentPool, cwd, timeoutMs: 500 });
    expect(await enoentStore.list()).toEqual([]);
    enoentPool.closeAll();

    // 4. タイムアウト後に遅れて reject しても unhandledRejection を起こさない
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const lateRejectStore = new AgySessionStore({
        timeoutMs: 20,
        listPage: () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error("late rejection after timeout")), 50);
          }),
      });
      expect(await lateRejectStore.list()).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("H1 + H2: engine と hub での一覧統合・題名同期・稼働中印", () => {
  test("claude_session_list_response に agy が updatedAt 降順でマージされ、openAgySessions は backend なしで live join される", async () => {
    const projectsRoot = makeTempDir("agy-list-claude");
    const agyCwd1 = makeTempDir("agy-list-a1");
    const agyCwd2 = makeTempDir("agy-list-a2");
    const claudeId = "11111111-1111-4111-8111-111111111111";
    writeClaudeJsonl(projectsRoot, "/proj/c", claudeId, 200, "Claude の会話");

    const store = makeTempStore();
    store.put({ name: "agy-live", cwd: agyCwd1, createdAt: 100, agent: "agy", providerSessionId: "agy-id-live" });
    store.put({ name: "agy-dead", cwd: agyCwd2, createdAt: 50, agent: "agy", providerSessionId: "agy-id-dead" });

    let capturedCallbacks: Parameters<NonNullable<ConstructorParameters<typeof SessionHub>[0]["agyTurnControllerFactory"]>>[0] | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-h1h2-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      now: () => 500,
      agySessionStore: {
        list: async () => [
          { sessionId: "agy-id-live", cwd: agyCwd1, title: "仮題名", agent: "agy", hasProviderTitle: false, updatedAt: 150 },
          { sessionId: "agy-id-dead", cwd: agyCwd2, title: "停止中 agy", agent: "agy", hasProviderTitle: true, updatedAt: 300 },
        ],
      },
      agyTurnControllerFactory: (cb) => {
        capturedCallbacks = cb;
        return {
          openSession: vi.fn(async (p) => ({ providerSessionId: p.providerSessionId ?? "agy-id-live", history: [] })),
          startTurn: vi.fn(async () => ({ status: "started" as const })),
          interruptTurn: vi.fn(),
          answerQuestion: vi.fn(async () => true),
          listModels: vi.fn(() => []),
          setModel: vi.fn(async () => {}),
          closeSession: vi.fn(),
          closeAll: vi.fn(),
          hasSession: vi.fn(() => true),
        };
      },
    });

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(projectsRoot),
      codexSessionStore: new CodexSessionStore(makeTempDir("agy-list-codex")),
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // agy-live を開いて session_info_update の title を発火させる
    engine.writeLine(JSON.stringify({
      type: "session_start", v: 2, id: "S-open", name: "agy-live", cwd: agyCwd1,
      agentType: "agy", resumeSessionId: "agy-id-live",
    }));
    await engine.lines.nextOfType("session_list_response");

    capturedCallbacks?.onTitle?.("agy-live", "ライブ更新タイトル");
    expect(store.get("agy-live")).toMatchObject({
      agent: "agy",
      title: "ライブ更新タイトル",
      updatedAt: 500,
    });

    // 1. session_list_response: openAgySessions は alive: true / backend なし / displayTitle あり、停止中は alive: false
    engine.writeLine(JSON.stringify({ type: "session_list_request", v: 2, id: "SL-1", limit: 20 }));
    const sessionList = decodeControlMessage(await engine.lines.nextOfType("session_list_response")) as {
      sessions: Array<Record<string, unknown>>;
    };
    const liveRow = sessionList.sessions.find((s) => s["name"] === "agy-live");
    const deadRow = sessionList.sessions.find((s) => s["name"] === "agy-dead");
    expect(liveRow).toMatchObject({
      name: "agy-live",
      cwd: agyCwd1,
      alive: true,
      agent: "agy",
      providerSessionId: "agy-id-live",
      displayTitle: "ライブ更新タイトル",
      updatedAt: 500,
    });
    expect(liveRow).not.toHaveProperty("backend");
    expect(deadRow).toMatchObject({
      name: "agy-dead",
      alive: false,
      agent: "agy",
      providerSessionId: "agy-id-dead",
    });
    expect(deadRow).not.toHaveProperty("backend");

    // 2. claude_session_list_response: updatedAt 降順（agy-live:500 > agy-dead:300 > claude:200）& live join
    engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id: "CL-1" }));
    const claudeList = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response")) as {
      claudeSessions: Array<Record<string, unknown>>;
      liveSessionsResolved?: boolean;
    };
    expect(claudeList.liveSessionsResolved).toBe(true);
    expect(claudeList.claudeSessions.map((r) => r["sessionId"])).toEqual([
      "agy-id-live",
      "agy-id-dead",
      claudeId,
    ]);
    expect(claudeList.claudeSessions[0]).toMatchObject({
      sessionId: "agy-id-live",
      agent: "agy",
      title: "ライブ更新タイトル",
      hasProviderTitle: true,
      updatedAt: 500,
      liveSessionName: "agy-live",
    });
    expect(claudeList.claudeSessions[0]).not.toHaveProperty("liveSessionBackend");
    expect(claudeList.claudeSessions[1]).toMatchObject({
      sessionId: "agy-id-dead",
      agent: "agy",
      title: "停止中 agy",
      hasProviderTitle: true,
      updatedAt: 300,
    });
    expect(claudeList.claudeSessions[1]).not.toHaveProperty("liveSessionName");

    await engine.teardown();
  });

  test("開いたばかりで agy がまだ題名を知らせていない会話は、最初の発言の仮の題名を正式な題名として渡さない", async () => {
    const projectsRoot = makeTempDir("agy-title-pending-claude");
    const agyCwd = makeTempDir("agy-title-pending-cwd");
    const store = makeTempStore();
    let capturedCallbacks: Parameters<NonNullable<ConstructorParameters<typeof SessionHub>[0]["agyTurnControllerFactory"]>>[0] | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-title-pending-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      now: () => 500,
      agySessionStore: {
        // agy の `session/list` は、題名が付く前の会話に最初の発言を題名として返す。
        list: async () => [
          { sessionId: "agy-id-new", cwd: agyCwd, title: "最初の発言そのまま", agent: "agy", hasProviderTitle: true, updatedAt: 150 },
          { sessionId: "agy-id-closed", cwd: agyCwd, title: "閉じている会話", agent: "agy", hasProviderTitle: true, updatedAt: 100 },
        ],
      },
      agyTurnControllerFactory: (cb) => {
        capturedCallbacks = cb;
        return {
          openSession: vi.fn(async () => ({ providerSessionId: "agy-id-new", history: [] })),
          startTurn: vi.fn(async () => ({ status: "started" as const })),
          interruptTurn: vi.fn(),
          answerQuestion: vi.fn(async () => true),
          listModels: vi.fn(() => []),
          setModel: vi.fn(async () => {}),
          closeSession: vi.fn(),
          closeAll: vi.fn(),
          hasSession: vi.fn(() => true),
        };
      },
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(projectsRoot),
      codexSessionStore: new CodexSessionStore(makeTempDir("agy-title-pending-codex")),
      hub,
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(JSON.stringify({
      type: "session_start", v: 2, id: "S-new", name: "agy-new", cwd: agyCwd, agentType: "agy",
    }));
    await engine.lines.nextOfType("session_list_response");

    const list = async (id: string): Promise<Array<Record<string, unknown>>> => {
      engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id }));
      const decoded = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response")) as {
        claudeSessions: Array<Record<string, unknown>>;
      };
      return decoded.claudeSessions;
    };

    // 題名が届く前: 表示は仮の題名のまま、正式な題名の印は付けない（アプリは取り直しを続ける）。
    const before = await list("CL-before");
    expect(before.find((row) => row["sessionId"] === "agy-id-new")).toMatchObject({
      title: "最初の発言そのまま",
      hasProviderTitle: false,
    });
    // 開いていない会話は、今までどおり。
    expect(before.find((row) => row["sessionId"] === "agy-id-closed")).toMatchObject({
      title: "閉じている会話",
      hasProviderTitle: true,
    });

    // agy が題名を知らせてきた後: その題名を正式な題名として渡す。
    capturedCallbacks?.onTitle?.("agy-new", "生成された題名");
    const after = await list("CL-after");
    expect(after.find((row) => row["sessionId"] === "agy-id-new")).toMatchObject({
      title: "生成された題名",
      hasProviderTitle: true,
    });

    await engine.teardown();
  });

  test("agySessionStore がエラーになっても Claude の一覧は遅延せず成功する", async () => {
    const projectsRoot = makeTempDir("agy-err-claude");
    const claudeId = "22222222-2222-4222-8222-222222222222";
    writeClaudeJsonl(projectsRoot, "/proj/c", claudeId, 400, "Claude は健全");

    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(projectsRoot),
      agySessionStore: {
        list: async () => {
          throw new Error("agy unreachable");
        },
      },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id: "CL-err" }));
    const claudeList = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response")) as {
      claudeSessions: Array<Record<string, unknown>>;
    };
    expect(claudeList.claudeSessions).toHaveLength(1);
    expect(claudeList.claudeSessions[0]).toMatchObject({
      sessionId: claudeId,
      title: "Claude は健全",
    });

    await engine.teardown();
  });

  test("稼働中・停止中の既存 agy 会話の session_start(resumeSessionId) は alive:true, agent:agy, backend なしで応答する", async () => {
    const cwd = makeTempDir("agy-resume-cwd");
    const store = makeTempStore();
    store.put({
      name: "agy-existing",
      cwd,
      createdAt: 100,
      agent: "agy",
      providerSessionId: "agy-conv-existing",
      title: "保存タイトル",
      updatedAt: 350,
    });

    const openSession = vi.fn(async (p: { session: string; cwd: string; providerSessionId?: string }) => ({
      providerSessionId: p.providerSessionId ?? "agy-conv-existing",
      history: [],
    }));
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-resume-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      now: () => 400,
      agyTurnControllerFactory: () => ({
        openSession,
        startTurn: vi.fn(async () => ({ status: "started" as const })),
        interruptTurn: vi.fn(),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => []),
        setModel: vi.fn(async () => {}),
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // 1. 停止中の agy 会話を別名で session_start(resumeSessionId)
    engine.writeLine(JSON.stringify({
      type: "session_start",
      v: 2,
      id: "R-stopped",
      name: "agy-existing",
      cwd,
      agentType: "agy",
      resumeSessionId: "agy-conv-existing",
    }));
    const stoppedResp = decodeControlMessage(await engine.lines.nextOfType("session_list_response")) as {
      adoptedName?: string;
      sessions: Array<Record<string, unknown>>;
    };
    expect(stoppedResp.adoptedName).toBe("agy-existing");
    const startedRow = stoppedResp.sessions.find((s) => s["name"] === "agy-existing");
    expect(startedRow).toMatchObject({
      name: "agy-existing",
      alive: true,
      agent: "agy",
      providerSessionId: "agy-conv-existing",
      displayTitle: "保存タイトル",
    });
    expect(startedRow).not.toHaveProperty("backend");
    expect(openSession).toHaveBeenCalledTimes(1);

    // 2. 既に稼働中の agy 会話を別名で session_start(resumeSessionId) → 既存稼働セッションへ合流
    engine.writeLine(JSON.stringify({
      type: "session_start",
      v: 2,
      id: "R-running-alias",
      name: "agy-new-alias",
      cwd,
      agentType: "agy",
      resumeSessionId: "agy-conv-existing",
    }));
    const runningResp = decodeControlMessage(await engine.lines.nextOfType("session_list_response")) as {
      adoptedName?: string;
      sessions: Array<Record<string, unknown>>;
    };
    expect(runningResp.adoptedName).toBe("agy-existing");
    const aliasRow = runningResp.sessions.find((s) => s["name"] === "agy-existing");
    expect(aliasRow).toMatchObject({
      name: "agy-existing",
      alive: true,
      agent: "agy",
      providerSessionId: "agy-conv-existing",
    });
    expect(aliasRow).not.toHaveProperty("backend");
    expect(openSession).toHaveBeenCalledTimes(1); // 二重起動されない

    await engine.teardown();
  });

  test("sessionActivityProvider と SessionListService は agy の更新時刻（live / metadata）で正しく整列する", async () => {
    const store = makeTempStore();
    store.put({ name: "agy-meta-time", cwd: "/w", createdAt: 100, agent: "agy", updatedAt: 700 });
    store.put({ name: "agy-created-only", cwd: "/w", createdAt: 300, agent: "agy" });
    store.put({ name: "agy-zero", cwd: "/w", createdAt: 0, agent: "agy" });

    const provider = ownTranscriptActivityProvider({
      metadataStore: store,
      claudeStore: new ClaudeSessionStore(makeTempDir("agy-act-c")),
      codexStore: new CodexSessionStore(makeTempDir("agy-act-x")),
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const service = new SessionListService(mgr, provider);

    const page = await service.page(10, undefined);
    expect(page.sessions.map((s) => ({ name: s.name, updatedAt: s.updatedAt, backend: s.backend }))).toEqual([
      { name: "agy-meta-time", updatedAt: 700, backend: undefined },
      { name: "agy-created-only", updatedAt: 300, backend: undefined },
      { name: "agy-zero", updatedAt: undefined, backend: undefined },
    ]);
  });

  test("AgyTurnController は session/load 履歴内の title イベントを openSession 結果と onTitle へ渡す", async () => {
    const child = new MockChildProcess();
    let reqBuf = "";
    child.stdin.on("data", (chunk: Buffer | string) => {
      reqBuf += chunk.toString("utf8");
      const lines = reqBuf.split("\n");
      reqBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as { id: number; method: string };
        if (req.method === "initialize") {
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          }) + "\n");
        } else if (req.method === "session/load") {
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "agy-hist-1", update: { sessionUpdate: "session_info_update", title: "読み込み済み題名" } },
          }) + "\n");
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { sessionId: "agy-hist-1" },
          }) + "\n");
        }
      }
    });

    const pool = new AgyProcessPool({ spawn: () => child });
    const onTitle = vi.fn();
    const controller = new AgyTurnController(pool, {
      onChatItem: vi.fn(),
      onProcessing: vi.fn(),
      onQuestion: vi.fn(),
      onQuestionDismiss: vi.fn(),
      onTitle,
      requestApproval: vi.fn(async () => "allow"),
    });

    const opened = await controller.openSession({
      session: "agy-load-title",
      cwd: makeTempDir("agy-load-title"),
      providerSessionId: "agy-hist-1",
    });
    expect(opened.title).toBe("読み込み済み題名");
    expect(onTitle).toHaveBeenCalledWith("agy-load-title", "読み込み済み題名");

    controller.closeAll();
    pool.closeAll();
  });

  test("hub の未購読アイドル close で openAgySessions が外れ watcher へ conversation_liveness(false) を送る", async () => {
    vi.useFakeTimers();
    try {
      const store = makeTempStore();
      store.put({ name: "agy-idle", cwd: "/w", createdAt: 1, agent: "agy", providerSessionId: "agy-s-idle" });
      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("agy-idle-hb"),
        metadataStore: store,
        timeoutSeconds: 1800,
        agyTurnControllerFactory: () => ({
          openSession: vi.fn(async () => ({ providerSessionId: "agy-s-idle", history: [] })),
          startTurn: vi.fn(async () => ({ status: "started" as const })),
          interruptTurn: vi.fn(),
          answerQuestion: vi.fn(async () => true),
          listModels: vi.fn(() => []),
          setModel: vi.fn(async () => {}),
          closeSession: vi.fn(),
          closeAll: vi.fn(),
          hasSession: vi.fn(() => true),
        }),
      });
      const watcher = {};
      const received: unknown[] = [];
      hub.registerClient(watcher, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
      hub.handleClientMessage(watcher, JSON.stringify({
        type: "agy_session_open",
        id: "open-1",
        session: "agy-idle",
        cwd: "/w",
        providerSessionId: "agy-s-idle",
      }));
      await vi.advanceTimersByTimeAsync(1);
      expect(hub.openAgySessionCount).toBe(1);

      received.length = 0;
      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
      expect(hub.openAgySessionCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hub.openAgySessionCount).toBe(0);
      expect(received).toContainEqual({
        type: "conversation_liveness",
        session: "agy-idle",
        alive: false,
      });
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("片付けた（消えた）ワークツリーで動いていた会話は、本体の会話として一覧に出す", () => {
    const root = fs.realpathSync(makeTempDir("agy-list-worktree"));
    const live = path.join(root, ".claude", "worktrees", "live");
    fs.mkdirSync(live, { recursive: true });
    const gone = path.join(root, ".claude", "worktrees", "gone");
    const { sessions } = parseAgySessionListResult({
      sessions: [
        { sessionId: "agy-gone", cwd: gone, title: "片付けた" },
        { sessionId: "agy-live", cwd: live, title: "使用中" },
      ],
    });
    expect(sessions.map((info) => [info.sessionId, info.cwd])).toEqual([["agy-gone", root], ["agy-live", live]]);
  });

  test("hubLink の hello 完了前に届いた session_alive_query / claude_session_list_request は waitUntilReady を待って生存を返す", async () => {
    const agyCwd = makeTempDir("agy-wait-ready-cwd");
    const store = makeTempStore();
    store.put({
      name: "agy-warming",
      cwd: agyCwd,
      createdAt: 100,
      agent: "agy",
      providerSessionId: "agy-conv-warming",
    });

    let ready = false;
    let resolveReady!: (value: boolean) => void;
    const readyPromise = new Promise<boolean>((resolve) => { resolveReady = resolve; });
    let waited = 0;

    const hubLink: HubLink = {
      onMessage: null,
      onReconnect: null,
      waitUntilReady: async () => {
        waited += 1;
        return ready ? true : readyPromise;
      },
      send: (message) => {
        if (!ready) return false;
        if (message.type === "agy_open_sessions") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "agy_open_sessions_result",
            id: message.id,
            sessions: [{
              name: "agy-warming",
              cwd: agyCwd,
              providerSessionId: "agy-conv-warming",
              title: "再接続後の agy",
              updatedAt: 500,
            }],
          }));
          return true;
        }
        if (message.type === "agy_session_list") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "agy_session_list_result",
            id: message.id,
            sessions: [{
              sessionId: "agy-conv-warming",
              cwd: agyCwd,
              title: "再接続後の agy",
              agent: "agy",
              hasProviderTitle: true,
              updatedAt: 500,
            }],
          }));
          return true;
        }
        return true;
      },
      close: () => {},
    };

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(makeTempDir("agy-wait-ready-claude")),
      codexSessionStore: new CodexSessionStore(makeTempDir("agy-wait-ready-codex")),
      hubLink,
    });
    try {
      await engine.lines.nextOfType("channel_hello");
      // claude_session_list_request は並行処理で agy_open_sessions / agy_session_list の両方が waitUntilReady を待つ。
      // session_alive_query は直列処理だが、先頭の claude_session_list_request を塞がない。
      engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id: "CL-wait" }));
      engine.writeLine(JSON.stringify({ type: "session_alive_query", v: 2, id: "AQ-wait", name: "agy-warming" }));

      await expect.poll(() => waited, { timeout: 2_000 }).toBeGreaterThanOrEqual(3);
      ready = true;
      resolveReady(true);

      const aliveReply = decodeControlMessage(await engine.lines.nextOfType("session_alive_query_result"));
      expect(aliveReply).toMatchObject({ id: "AQ-wait", name: "agy-warming", alive: true });

      const listReply = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response")) as {
        liveSessionsResolved?: boolean;
        claudeSessions: Array<Record<string, unknown>>;
      };
      expect(listReply.liveSessionsResolved).toBe(true);
      expect(listReply.claudeSessions.find((row) => row["sessionId"] === "agy-conv-warming")).toMatchObject({
        liveSessionName: "agy-warming",
      });
    } finally {
      await engine.teardown();
    }
  });

  test("hubLink が未接続のままタイムアウトすると alive を確定せず、liveSessionsResolved も付けない", async () => {
    const agyCwd = makeTempDir("agy-timeout-cwd");
    for (const useComposite of [false, true]) {
      const store = makeTempStore();
      store.put({
        name: "agy-down",
        cwd: agyCwd,
        createdAt: 100,
        agent: "agy",
        providerSessionId: "agy-conv-down",
      });
      const tmux = new TmuxSessionManager({
        runner: new MockTmuxRunner(() => ok("")).runner,
        store,
      });
      const sessionManager = useComposite
        ? new CompositeSessionBackend({
            tmux,
            herdr: new HerdrSessionManager({
              store,
              runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ result: { panes: [] } }), stderr: "" }),
            }),
            store,
          })
        : tmux;
      const hubLink: HubLink = {
        onMessage: null,
        onReconnect: null,
        waitUntilReady: async () => false,
        send: () => false,
        close: () => {},
      };
      const engine = startEngine({
        sessionManager,
        metadataStore: store,
        claudeSessionStore: new ClaudeSessionStore(makeTempDir("agy-timeout-claude")),
        codexSessionStore: new CodexSessionStore(makeTempDir("agy-timeout-codex")),
        hubLink,
      });
      try {
        await engine.lines.nextOfType("channel_hello");
        engine.writeLine(JSON.stringify({ type: "session_alive_query", v: 2, id: "AQ-down", name: "agy-down" }));
        const aliveReply = decodeControlMessage(await engine.lines.nextOfType("session_alive_query_result"));
        expect(aliveReply).toMatchObject({ id: "AQ-down", name: "agy-down" });
        expect(aliveReply).not.toHaveProperty("alive");

        engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id: "CL-down" }));
        const listReply = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response"));
        expect(listReply).toMatchObject({ id: "CL-down" });
        expect(listReply).not.toHaveProperty("liveSessionsResolved");
      } finally {
        await engine.teardown();
      }
    }
  });
});
