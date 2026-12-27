// agyPresenceLock.test.ts — H13: ターミナル版 agy との同時使用時の注意（presence/<id>.lock）テスト

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AGY_TERMINAL_PRESENCE_WARNING, checkAgyTerminalPresenceLock } from "../src/agy/agyPresenceLock.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { decodeControlMessage } from "../src/protocol.js";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { MockTmuxRunner, makeTempDir, makeTempStore, ok, startEngine } from "./helpers.js";

const tempDirs: string[] = [];

function createTempHome(prefix = "agy-lock-home"): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function writePresenceLock(homeDir: string, conversationId: string, content: string): string {
  const presenceDir = path.join(homeDir, ".gemini", "antigravity-cli", "presence");
  fs.mkdirSync(presenceDir, { recursive: true });
  const lockPath = path.join(presenceDir, `${conversationId}.lock`);
  fs.writeFileSync(lockPath, content, "utf8");
  return lockPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkAgyTerminalPresenceLock", () => {
  test("ロックファイルが存在しない場合は locked: false を返す", () => {
    const homeDir = createTempHome();
    expect(checkAgyTerminalPresenceLock("conv-1", { homeDir })).toEqual({ locked: false });
  });

  test("パストラバーサル文字を含む conversationId は安全に locked: false を返す", () => {
    const homeDir = createTempHome();
    writePresenceLock(homeDir, "escape", String(process.pid));
    for (const badId of ["", "../escape", "a/b", "a\\b", "..", "conv..1", "conv\0id"]) {
      expect(checkAgyTerminalPresenceLock(badId, { homeDir })).toEqual({ locked: false });
    }
  });

  test("JSON 形式および数値テキスト形式の生存 PID は locked: true と pid を返す", () => {
    const homeDir = createTempHome();
    const jsonLock = writePresenceLock(homeDir, "conv-json-alive", JSON.stringify({ pid: 42424, startedAt: 1000 }));
    expect(checkAgyTerminalPresenceLock("conv-json-alive", { homeDir, isPidAlive: (pid) => pid === 42424 })).toEqual({
      locked: true,
      lockPath: jsonLock,
      pid: 42424,
    });

    const textLock = writePresenceLock(homeDir, "conv-text-alive", "53535\n");
    expect(checkAgyTerminalPresenceLock("conv-text-alive", { homeDir, isPidAlive: (pid) => pid === 53535 })).toEqual({
      locked: true,
      lockPath: textLock,
      pid: 53535,
    });
  });

  test("PID が死亡（stale lock）と明確に判定できる場合は locked: false を返す", () => {
    const homeDir = createTempHome();
    writePresenceLock(homeDir, "conv-json-dead", JSON.stringify({ pid: 77777 }));
    writePresenceLock(homeDir, "conv-text-dead", "88888");
    expect(checkAgyTerminalPresenceLock("conv-json-dead", { homeDir, isPidAlive: () => false })).toEqual({
      locked: false,
    });
    expect(checkAgyTerminalPresenceLock("conv-text-dead", { homeDir, isPidAlive: () => false })).toEqual({
      locked: false,
    });
  });

  test("中身が空・壊れた JSON・PID 不明・isPidAlive 例外時は安全側に倒して locked: true を返す", () => {
    const homeDir = createTempHome();
    const emptyLock = writePresenceLock(homeDir, "conv-empty", "   \n");
    const badJsonLock = writePresenceLock(homeDir, "conv-bad-json", "{not-json");
    const noPidLock = writePresenceLock(homeDir, "conv-no-pid", JSON.stringify({ host: "mac" }));
    const zeroPidLock = writePresenceLock(homeDir, "conv-zero-pid", "0");
    const throwLock = writePresenceLock(homeDir, "conv-throw", "12345");

    expect(checkAgyTerminalPresenceLock("conv-empty", { homeDir })).toEqual({ locked: true, lockPath: emptyLock });
    expect(checkAgyTerminalPresenceLock("conv-bad-json", { homeDir })).toEqual({ locked: true, lockPath: badJsonLock });
    expect(checkAgyTerminalPresenceLock("conv-no-pid", { homeDir })).toEqual({ locked: true, lockPath: noPidLock });
    expect(checkAgyTerminalPresenceLock("conv-zero-pid", { homeDir })).toEqual({ locked: true, lockPath: zeroPidLock });
    expect(
      checkAgyTerminalPresenceLock("conv-throw", {
        homeDir,
        isPidAlive: () => {
          throw new Error("probe error");
        },
      }),
    ).toEqual({ locked: true, lockPath: throwLock, pid: 12345 });
  });

  test("既定の PID 生存確認と HOME 参照が隔離環境で正しく動作する", () => {
    const isolatedHome = os.homedir();
    const aliveLock = writePresenceLock(isolatedHome, "conv-real-alive", JSON.stringify({ pid: process.pid }));
    expect(checkAgyTerminalPresenceLock("conv-real-alive")).toEqual({
      locked: true,
      lockPath: aliveLock,
      pid: process.pid,
    });

    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    expect(typeof exited.pid).toBe("number");
    writePresenceLock(isolatedHome, "conv-real-dead", JSON.stringify({ pid: exited.pid }));
    expect(checkAgyTerminalPresenceLock("conv-real-dead")).toEqual({ locked: false });
  });
});

describe("agy_turn_start とターミナル版 presence lock", () => {
  test("端末版ロック中も注意を出して送信し、同じメッセージの再送は重複として応答する", async () => {
    const cwd = createTempHome("agy-lock-cwd");
    const store = makeTempStore();
    const providerSessionId = "agy-locked-conv-1";
    store.put({
      name: "agy-work",
      cwd,
      createdAt: 1,
      agent: "agy",
      providerSessionId,
    });
    const homeDir = createTempHome();
    vi.stubEnv("HOME", homeDir);

    const startTurn = vi.fn(async () => ({ status: "started" as const }));
    const runner = new MockTmuxRunner(() => ok(""));
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: createTempHome("agy-lock-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => ({
        openSession: vi.fn(async () => ({ providerSessionId, history: [] })),
        startTurn,
        interruptTurn: vi.fn(async () => {}),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => []),
        currentModelId: vi.fn(() => undefined),
        setModel: vi.fn(async () => {}),
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      hub,
    });
    try {
      await engine.lines.nextOfType("channel_hello");

      engine.writeLine(JSON.stringify({ id: "reattach", name: "agy-work", type: "session_reattach", v: 2 }));
      await engine.lines.nextOfType("session_list_response");
      const lockPath = writePresenceLock(homeDir, providerSessionId, JSON.stringify({ pid: process.pid }));
      expect(checkAgyTerminalPresenceLock(providerSessionId)).toEqual({
        locked: true,
        lockPath,
        pid: process.pid,
      });

      const turnRequest = {
        type: "agy_turn_start",
        v: 2,
        id: "turn-locked-1",
        session: "agy-work",
        text: "こんにちは",
        clientUserMessageId: "c-locked-1",
      };
      engine.writeLine(JSON.stringify(turnRequest));

      let warning;
      let turnRes = decodeControlMessage(await engine.lines.next());
      while (turnRes.type !== "agy_turn_start_result") {
        if (turnRes.type === "chat_output" && turnRes.streamId === "agy-terminal-presence-warning") {
          warning = turnRes;
        }
        turnRes = decodeControlMessage(await engine.lines.next());
      }
      expect(turnRes).toEqual({
        type: "agy_turn_start_result",
        v: 2,
        id: "turn-locked-1",
        session: "agy-work",
        clientUserMessageId: "c-locked-1",
        status: "started",
      });

      expect(warning).toMatchObject({
        type: "chat_output", role: "system", text: AGY_TERMINAL_PRESENCE_WARNING, eof: true,
      });

      engine.writeLine(JSON.stringify({ ...turnRequest, id: "turn-locked-retry" }));
      expect(decodeControlMessage(await engine.lines.nextOfType("agy_turn_start_result"))).toEqual({
        type: "agy_turn_start_result",
        v: 2,
        id: "turn-locked-retry",
        session: turnRequest.session,
        clientUserMessageId: turnRequest.clientUserMessageId,
        status: "duplicate",
      });
      expect(startTurn).toHaveBeenCalledExactlyOnceWith({
        session: "agy-work",
        text: "こんにちは",
        clientUserMessageId: "c-locked-1",
      });
    } finally {
      await engine.teardown();
    }
  });

  test("stale lock（死亡 PID）があっても hub へ agy_turn_submit を通す", async () => {
    const cwd = createTempHome("agy-stale-cwd");
    const store = makeTempStore();
    const providerSessionId = "agy-stale-conv-1";
    store.put({
      name: "agy-work",
      cwd,
      createdAt: 1,
      agent: "agy",
      providerSessionId,
    });
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const homeDir = createTempHome();
    writePresenceLock(homeDir, providerSessionId, String(exited.pid));

    const startTurn = vi.fn(async () => ({ status: "started" as const }));
    const runner = new MockTmuxRunner(() => ok(""));
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: createTempHome("agy-stale-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir },
      agyTurnControllerFactory: () => ({
        openSession: vi.fn(async () => ({ providerSessionId, history: [] })),
        startTurn,
        interruptTurn: vi.fn(async () => {}),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => []),
        currentModelId: vi.fn(() => undefined),
        setModel: vi.fn(async () => {}),
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      JSON.stringify({
        type: "agy_turn_start",
        v: 2,
        id: "turn-stale-1",
        session: "agy-work",
        text: "再開して",
        clientUserMessageId: "c-stale-1",
      }),
    );

    const turnRes = decodeControlMessage(await engine.lines.nextOfType("agy_turn_start_result"));
    expect(turnRes).toEqual({
      type: "agy_turn_start_result",
      v: 2,
      id: "turn-stale-1",
      session: "agy-work",
      clientUserMessageId: "c-stale-1",
      status: "started",
    });
    expect(startTurn).toHaveBeenCalledWith({
      session: "agy-work",
      text: "再開して",
      clientUserMessageId: "c-stale-1",
    });

    await engine.teardown();
  });
});
