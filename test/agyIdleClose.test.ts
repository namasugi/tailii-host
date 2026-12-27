// agyIdleClose.test.ts — agy 会話の 30 分アイドル自動終了・LRU 上限・端末版ロック手放しの検証

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgyTurnControllerCallbacks } from "../src/agy/agyTurnController.js";
import { HISTORY_DONE_STREAM_ID } from "../src/chat/transcriptTailer.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import {
  AGY_IDLE_CLOSE_MS,
  DEFAULT_AGY_MAX_IDLE_SESSIONS,
  SessionHub,
  type AgyTurnControllerRuntime,
} from "../src/hub/sessionHub.js";
import { PROTOCOL_V1, type ControlMessage, type QuestionPromptQuestion } from "../src/protocol.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";
import { tempSocketPath } from "./socketHelpers.js";

function chat(role: "user" | "assistant" | "system", text: string, streamId: string): ControlMessage {
  return { type: "chat_output", v: PROTOCOL_V1, streamId, role, text, eof: true };
}

function makeFakeAgyRuntime(overrides: Partial<AgyTurnControllerRuntime> = {}): AgyTurnControllerRuntime {
  const openSet = new Set<string>();
  const customOpen = overrides.openSession;
  const openSession = vi.fn(async (params: Parameters<AgyTurnControllerRuntime["openSession"]>[0]) => {
    openSet.add(params.session);
    if (customOpen !== undefined) return customOpen(params);
    return {
      providerSessionId: params.providerSessionId ?? `sid-${params.session}`,
      history: [chat("assistant", `history-${params.session}`, `h-${params.session}`)],
    };
  });
  const customClose = overrides.closeSession;
  const closeSession = vi.fn((session: string) => {
    openSet.delete(session);
    customClose?.(session);
  });
  const hasSession = overrides.hasSession ?? vi.fn((session: string) => openSet.has(session));
  return {
    openSession,
    startTurn: overrides.startTurn ?? vi.fn(async () => ({ status: "started" as const })),
    interruptTurn: overrides.interruptTurn ?? vi.fn(async () => {}),
    answerQuestion: overrides.answerQuestion ?? vi.fn(async () => true),
    listModels: overrides.listModels ?? vi.fn(() => []),
    setModel: overrides.setModel ?? vi.fn(async () => {}),
    closeSession,
    closeAll: overrides.closeAll ?? vi.fn(() => openSet.clear()),
    hasSession,
    ...(overrides.canReconnect !== undefined ? { canReconnect: overrides.canReconnect } : {}),
    ...(overrides.providerSessionId !== undefined ? { providerSessionId: overrides.providerSessionId } : {}),
    ...(overrides.hasActiveWork !== undefined ? { hasActiveWork: overrides.hasActiveWork } : {}),
    ...(overrides.hasRunningTools !== undefined ? { hasRunningTools: overrides.hasRunningTools } : {}),
  };
}

function writePresenceLock(homeDir: string, providerSessionId: string): string {
  const presenceDir = path.join(homeDir, ".gemini", "antigravity-cli", "presence");
  fs.mkdirSync(presenceDir, { recursive: true });
  const lockPath = path.join(presenceDir, `${providerSessionId}.lock`);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), "utf8");
  return lockPath;
}

describe("SessionHub agy アイドル自動終了・LRU・端末ロック手放し", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("定数は 30 分 TTL・既定 LRU 上限 16 で公開されている", () => {
    expect(AGY_IDLE_CLOSE_MS).toBe(30 * 60_000);
    expect(DEFAULT_AGY_MAX_IDLE_SESSIONS).toBe(16);
  });

  test("ターン完了後に購読者ゼロでも 30 分保持し、30 分未満の再購読は openSession を再実行せずバックフィルしタイマー解除、再購読解除から改めて 30 分計時する", async () => {
    vi.useFakeTimers();
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    store.put({ name: "agy-1", cwd: "/tmp/agy-1", createdAt: 1, agent: "agy", providerSessionId: "sid-agy-1" });
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-reuse"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });
    const watcher = {};
    const watcherMsgs: any[] = [];
    hub.registerClient(watcher, (line) => watcherMsgs.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-1", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
    );
    expect(runtime.openSession).toHaveBeenCalledTimes(1);

    // ターン実行中に購読解除 → ターン完了しても即座には閉じない
    callbacks.onProcessing("agy-1", "active");
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-1" }));
    callbacks.onChatItem("agy-1", chat("assistant", "完了メッセージ", "a-1"));
    callbacks.onProcessing("agy-1", "done");
    callbacks.onTurnComplete?.("agy-1", { status: "completed" });
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    // 29 分経過してもまだ稼働中
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 60_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    // 30 分未満で再購読 → openSession を再実行せずキャッシュから即バックフィルし、タイマーを解除する
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-1", preview: true }));
    expect(runtime.openSession).toHaveBeenCalledTimes(1);
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.text === "完了メッセージ")).toBe(true);
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true);

    // 購読中は 30 分以上経っても閉じない
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS + 60_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    // 再度購読解除すると、その時点から改めて 30 分計時する
    watcherMsgs.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-1" }));
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.closeSession).toHaveBeenCalledWith("agy-1");
    expect(hub.openAgySessionCount).toBe(0);
    expect(watcherMsgs).toContainEqual({
      type: "conversation_liveness",
      session: "agy-1",
      alive: false,
    });
    hub.close();
  });

  test("session_retire（明示終了）は 30 分待たずに即座に closeSession する", async () => {
    vi.useFakeTimers();
    const store = makeTempStore();
    store.put({ name: "agy-kill", cwd: "/tmp/agy-kill", createdAt: 1, agent: "agy", providerSessionId: "sid-kill" });
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-retire"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });
    const watcher = {};
    const watcherMsgs: any[] = [];
    hub.registerClient(watcher, (line) => watcherMsgs.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));

    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-kill", preview: true }));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-kill" }));
    expect(hub.openAgySessionCount).toBe(1);

    watcherMsgs.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "session_retire", session: "agy-kill" }));
    expect(runtime.closeSession).toHaveBeenCalledWith("agy-kill");
    expect(hub.openAgySessionCount).toBe(0);
    expect(watcherMsgs).toContainEqual({
      type: "conversation_liveness",
      session: "agy-kill",
      alive: false,
    });
    hub.close();
  });

  test("処理中・設問待ち・承認待ち・実行中サブエージェントがある間は 30 分経っても閉じず、解除後から改めて 30 分計時する", async () => {
    vi.useFakeTimers();
    const idleMs = 10_000;
    let callbacks!: AgyTurnControllerCallbacks;
    let activeWork = false;
    const store = makeTempStore();
    store.put({ name: "agy-block", cwd: "/tmp/agy-block", createdAt: 1, agent: "agy", providerSessionId: "sid-block" });
    const runtime = makeFakeAgyRuntime({ hasActiveWork: () => activeWork });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-blockers"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyIdleCloseMs: idleMs,
      approvalSocketPathResolver: (session) => tempSocketPath(`agy-idle-ap-${session}`),
      agyApprovalBridgeOptions: { deadlineMs: 60_000, retryIntervalMs: 5_000, now: () => Date.now() },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-block", preview: true }));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-block" }));

    // 1) 処理中（activeAgyTurns）
    callbacks.onProcessing("agy-block", "active");
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // 2) 設問待ち（pendingQuestion）
    const sampleQuestions: QuestionPromptQuestion[] = [
      { header: "確認", question: "続けますか？", options: [{ label: "はい", description: "" }], multiSelect: false },
    ];
    callbacks.onQuestion("agy-block", { id: "q-1", questions: sampleQuestions });
    callbacks.onProcessing("agy-block", "done");
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // 3) 承認待ち（pendingAgyApprovals）
    const ac = new AbortController();
    const approvalPromise = callbacks.requestApproval("agy-block", {
      id: "ap-1",
      tool: "run_command",
      summary: "echo hi",
      cwd: "/tmp/agy-block",
      signal: ac.signal,
    });
    callbacks.onQuestionDismiss("agy-block", "q-1");
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // 4) 実行中サブエージェント（hasActiveWork）
    activeWork = true;
    ac.abort();
    await approvalPromise;
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // すべてのブロッカーが解消された瞬間から改めて idleMs 計時する
    activeWork = false;
    callbacks.onChatItem("agy-block", {
      type: "subagent_node",
      v: 2,
      node: {
        nodeId: "worker-1",
        toolUseId: "tool-worker-1",
        parentNodeId: "root",
        agentType: "swarm",
        label: "worker-1",
        depth: 1,
        status: "completed",
        currentActivity: null,
        ts: 1,
      },
    });
    await vi.advanceTimersByTimeAsync(idleMs - 1_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.closeSession).toHaveBeenCalledWith("agy-block");
    expect(hub.openAgySessionCount).toBe(0);
    hub.close();
  });

  test("LRU 上限超過時は最も古い未購読アイドル会話だけ退去し、購読中・実行中・設問待ち・open 中の会話は退去しない", async () => {
    let clock = 1_000;
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    for (const name of ["agy-a", "agy-b", "agy-c", "agy-sub", "agy-run", "agy-q", "agy-opening"]) {
      store.put({ name, cwd: `/tmp/${name}`, createdAt: 1, agent: "agy", providerSessionId: `sid-${name}` });
    }
    let resolveOpening!: (v: { providerSessionId: string; history: ControlMessage[] }) => void;
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async (params) => {
        if (params.session === "agy-opening") {
          return new Promise((resolve) => {
            resolveOpening = resolve;
          });
        }
        return { providerSessionId: params.providerSessionId ?? `sid-${params.session}`, history: [] };
      }),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-lru"),
      metadataStore: store,
      timeoutSeconds: 1800,
      nowMs: () => clock,
      agyMaxIdleSessions: 2,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    const openAndUnsub = async (session: string, atMs: number) => {
      clock = atMs;
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session, preview: true }));
      await vi.waitFor(() =>
        expect(received.some((m) => m.type === "conversation_event" && m.session === session && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
      );
      clock = atMs + 10;
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session }));
    };

    // 購読中・実行中・設問待ち・open 中の会話を用意（どれも LRU 退去対象外）
    clock = 1_000;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-sub", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.session === "agy-sub" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
    );

    await openAndUnsub("agy-run", 1_100);
    callbacks.onProcessing("agy-run", "active");

    await openAndUnsub("agy-q", 1_200);
    callbacks.onQuestion("agy-q", {
      id: "q-lru",
      questions: [{ header: "H", question: "Q?", options: [{ label: "A", description: "" }], multiSelect: false }],
    });

    clock = 1_300;
    hub.handleClientMessage(client, JSON.stringify({ type: "agy_session_open", id: "open-slow", session: "agy-opening", cwd: "/tmp/agy-opening" }));

    // 未購読アイドル 2 件（上限ぴったり）: agy-a (2010), agy-b (3010)
    await openAndUnsub("agy-a", 2_000);
    await openAndUnsub("agy-b", 3_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // agy-a を再購読→解除して agy-b より新しくする (agy-a: 4010, agy-b: 3010)
    received.length = 0;
    clock = 4_000;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-a", preview: true }));
    clock = 4_010;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-a" }));

    // 3 件目の未購読アイドル agy-c (5010) が増えると、最も古い未購読アイドル agy-b だけが退去する
    await openAndUnsub("agy-c", 5_000);
    expect(runtime.closeSession).toHaveBeenCalledTimes(1);
    expect(runtime.closeSession).toHaveBeenCalledWith("agy-b");

    // 保護対象（agy-sub / agy-run / agy-q / agy-opening）と新しい 2 件（agy-a / agy-c）は残っている
    expect(hub.openAgySessionCount).toBe(5); // agy-sub, agy-run, agy-q, agy-a, agy-c（agy-opening はまだ open 中）

    // open 中だった agy-opening が完了すると（未購読・非ブロッカー）、上限 2 を超えるため agy-a が退去する
    clock = 6_000;
    resolveOpening({ providerSessionId: "sid-agy-opening", history: [] });
    await vi.waitFor(() => expect(runtime.closeSession).toHaveBeenCalledWith("agy-a"));
    expect(runtime.closeSession).toHaveBeenCalledTimes(2);
    hub.close();
  });

  test("agyMaxIdleSessions に 0 以下を渡しても下限 1 として扱われ、購読解除直後に即終了しない", async () => {
    const store = makeTempStore();
    store.put({ name: "agy-min", cwd: "/tmp/agy-min", createdAt: 1, agent: "agy", providerSessionId: "sid-min" });
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-min"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyMaxIdleSessions: 0,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-min", preview: true }));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-min" }));
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);
    hub.close();
  });

  test("端末版ロックが付いても tick() は未購読の ACP セッションを通常のアイドル期限まで保持する", async () => {
    const homeDir = makeTempDir("agy-idle-lock-home");
    const store = makeTempStore();
    store.put({ name: "agy-lock", cwd: "/tmp/agy-lock", createdAt: 1, agent: "agy", providerSessionId: "sid-lock" });
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-lock-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir, isPidAlive: () => true },
      agyTurnControllerFactory: () => runtime,
    });
    const watcher = {};
    const watcherMsgs: any[] = [];
    hub.registerClient(watcher, (line) => watcherMsgs.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));

    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-lock", preview: true }));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));

    // 購読中はロックができても tick() で勝手に閉じない
    writePresenceLock(homeDir, "sid-lock");
    await hub.tick();
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    watcherMsgs.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-lock" }));
    await hub.tick();
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);
    expect(watcherMsgs).not.toContainEqual({
      type: "conversation_liveness",
      session: "agy-lock",
      alive: false,
    });
    hub.close();
  });

  test("未購読ウォームキャッシュに端末版ロックが付いても再購読と agy_session_open は既存の ACP セッションを使う", async () => {
    const homeDir = makeTempDir("agy-warm-lock-home");
    const store = makeTempStore();
    store.put({ name: "agy-warm", cwd: "/tmp/agy-warm", createdAt: 1, agent: "agy", providerSessionId: "sid-warm" });
    let loadCount = 0;
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async (params) => {
        loadCount += 1;
        return {
          providerSessionId: params.providerSessionId ?? "sid-warm",
          history: [chat("assistant", `load-${loadCount}`, `h-${loadCount}`)],
        };
      }),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-warm-lock-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir, isPidAlive: () => true },
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 1) 初回購読 → 購読解除（ウォームキャッシュに入る）
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-warm", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.text === "load-1")).toBe(true),
    );
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-warm" }));

    // 2) 端末版ロックが付いた状態で再購読 → 履歴は既存のキャッシュから送り、会話内に注意を追加する
    writePresenceLock(homeDir, "sid-warm");
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-warm", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.text === "load-1")).toBe(true),
    );
    expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", payload: expect.objectContaining({ role: "system", streamId: "agy-terminal-presence-warning" }),
    }));
    expect(runtime.openSession).toHaveBeenCalledTimes(1);

    // 3) 再度購読解除 → agy_session_open 高速経路は providerSessionId 省略時でも既存 ID を引き継ぐ
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-warm" }));
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open",
      id: "open-after-lock",
      session: "agy-warm",
      cwd: "/tmp/agy-warm",
    }));
    await vi.waitFor(() =>
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "open-after-lock",
        providerSessionId: "sid-warm",
      }),
    );
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(runtime.openSession).toHaveBeenCalledExactlyOnceWith({
      session: "agy-warm",
      cwd: "/tmp/agy-warm",
      providerSessionId: "sid-warm",
    });
    hub.close();
  });

  test("hub.close() 後は未発火のアイドルタイマーが発火せず closeSession を二重実行しない", async () => {
    vi.useFakeTimers();
    const store = makeTempStore();
    store.put({ name: "agy-close", cwd: "/tmp/agy-close", createdAt: 1, agent: "agy", providerSessionId: "sid-close" });
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-hub-close"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyIdleCloseMs: 5_000,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-close", preview: true }));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-close" }));

    hub.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(runtime.closeAll).toHaveBeenCalledTimes(1);
  });

  test("tick() は nowMs 経過でも未購読アイドル会話を回収し、open 中に購読解除された会話も履歴を保持したまま再購読できる", async () => {
    let clock = 10_000;
    const store = makeTempStore();
    store.put({ name: "agy-tick", cwd: "/tmp/agy-tick", createdAt: 1, agent: "agy", providerSessionId: "sid-tick" });
    let resolveOpen!: (v: { providerSessionId: string; history: ControlMessage[]; config?: { currentModelId?: string } }) => void;
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(() => new Promise((resolve) => {
        resolveOpen = resolve;
      })),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-tick"),
      metadataStore: store,
      timeoutSeconds: 1800,
      nowMs: () => clock,
      agyIdleCloseMs: 30_000,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // openSession 完了前に購読解除されても、完了時に履歴・モデルを保持してウォームキャッシュに残す
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-tick", preview: true }));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-tick" }));
    resolveOpen({
      providerSessionId: "sid-tick",
      history: [chat("assistant", "保持された履歴", "h-kept")],
      config: { currentModelId: "gemini-3.8-flash" },
    });
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // 期限前に再購読すると openSession せず保持された履歴が届く
    received.length = 0;
    clock += 10_000;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-tick", preview: true }));
    expect(runtime.openSession).toHaveBeenCalledTimes(1);
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.text === "保持された履歴")).toBe(true);
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === "pc:model" && m.payload?.text === "gemini-3.8-flash")).toBe(true);

    // 購読解除後、nowMs が期限以上進んだ状態で tick() を呼ぶと閉じられる
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-tick" }));
    clock += 29_999;
    await hub.tick();
    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    clock += 1;
    await hub.tick();
    expect(runtime.closeSession).toHaveBeenCalledWith("agy-tick");
    expect(hub.openAgySessionCount).toBe(0);
    hub.close();
  });

  test("同一ミリ秒内の LRU 退去はセッション名ではなくアクティビティ更新順で古い方を退去する", async () => {
    const frozenNowMs = 10_000;
    const store = makeTempStore();
    for (const name of ["z-older", "a-newer"]) {
      store.put({ name, cwd: `/tmp/${name}`, createdAt: 1, agent: "agy", providerSessionId: `sid-${name}` });
    }
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-idle-same-ms-lru"),
      metadataStore: store,
      timeoutSeconds: 1800,
      nowMs: () => frozenNowMs,
      agyMaxIdleSessions: 1,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 先に辞書順で後ろの "z-older" を開いて購読解除する
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "z-older", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.session === "z-older" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
    );
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "z-older" }));
    expect(runtime.closeSession).not.toHaveBeenCalled();

    // 同じ nowMs（10_000）のまま辞書順で先の "a-newer" を開いて購読解除する
    // 名前昇順タイブレークだと "a-newer" が自己退去してしまうが、シーケンス順により "z-older" が退去し "a-newer" が残る
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "a-newer", preview: true }));
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "conversation_event" && m.session === "a-newer" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
    );
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "a-newer" }));

    expect(runtime.closeSession).toHaveBeenCalledTimes(1);
    expect(runtime.closeSession).toHaveBeenCalledWith("z-older");
    expect(hub.openAgySessionCount).toBe(1);

    // "a-newer" は保持されたままなので再購読しても openSession し直さない
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "a-newer", preview: true }));
    expect(runtime.openSession).toHaveBeenCalledTimes(2);
    expect(received.some((m) => m.type === "conversation_event" && m.session === "a-newer" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true);
    hub.close();
  });

  test("すでに購読中の agy 会話へ端末版ロック出現後に 2 人目が購読参加しても既存セッションを破棄せず配信を継続する", async () => {
    const homeDir = makeTempDir("agy-multi-sub-lock-home");
    const store = makeTempStore();
    store.put({ name: "agy-multi", cwd: "/tmp/agy-multi", createdAt: 1, agent: "agy", providerSessionId: "sid-multi" });
    let callbacks!: AgyTurnControllerCallbacks;
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-multi-sub-lock-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir, isPidAlive: () => true },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });

    const client1 = {};
    const received1: any[] = [];
    hub.registerClient(client1, (line) => received1.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client1, JSON.stringify({ type: "conversation_subscribe", session: "agy-multi", preview: true }));
    await vi.waitFor(() =>
      expect(received1.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true),
    );
    expect(runtime.openSession).toHaveBeenCalledTimes(1);

    // 購読中に端末版ロックが出現した状態で 2 人目が購読参加する
    writePresenceLock(homeDir, "sid-multi");
    const client2 = {};
    const received2: any[] = [];
    hub.registerClient(client2, (line) => received2.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client2, JSON.stringify({ type: "conversation_subscribe", session: "agy-multi", preview: true }));

    expect(runtime.closeSession).not.toHaveBeenCalled();
    expect(runtime.openSession).toHaveBeenCalledTimes(1);
    expect(received2.some((m) => m.type === "conversation_event" && m.payload?.text === "history-agy-multi")).toBe(true);
    expect(received2.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true);

    // ライブ配信も両クライアントへそのまま届く
    received1.length = 0;
    received2.length = 0;
    callbacks.onChatItem("agy-multi", chat("assistant", "live-after-second-sub", "live-1"));
    expect(received1.some((m) => m.type === "conversation_event" && m.payload?.text === "live-after-second-sub")).toBe(true);
    expect(received2.some((m) => m.type === "conversation_event" && m.payload?.text === "live-after-second-sub")).toBe(true);
    hub.close();
  });

  test("hub.close() が openSession 進行中に呼ばれても、後続の解決で openAgySessions へ再登録しない", async () => {
    const store = makeTempStore();
    store.put({ name: "agy-close-race", cwd: "/tmp/agy-close-race", createdAt: 1, agent: "agy", providerSessionId: "sid-close-race" });
    let resolveOpen!: (v: { providerSessionId: string; history: ControlMessage[] }) => void;
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(() => new Promise((resolve) => {
        resolveOpen = resolve;
      })),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("agy-close-race-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-close-race", preview: true }));

    hub.close();
    resolveOpen({ providerSessionId: "sid-close-race", history: [] });
    await Promise.resolve();
    await Promise.resolve();

    expect(hub.openAgySessionCount).toBe(0);
    expect(runtime.closeSession).not.toHaveBeenCalled();
  });
});
