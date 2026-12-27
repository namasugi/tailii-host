// agyHubPreRelease.test.ts — agy 公開前 host 項目 H4 / H8 / H9 / H10 の hub / push 連携テスト

import { describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { decodeControlMessage, encodeControlMessage, type ControlMessage, type QuestionPromptQuestion, type ToolDiff } from "../src/protocol.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { AGY_IDLE_CLOSE_MS, SessionHub, type AgyTurnControllerRuntime } from "../src/hub/sessionHub.js";
import { shouldHubExitNaturally } from "../src/hub/hubDaemon.js";
import { AGY_TERMINAL_PRESENCE_WARNING } from "../src/agy/agyPresenceLock.js";
import type { AgyTurnControllerCallbacks } from "../src/agy/agyTurnController.js";
import { makeSessionTitleResolver } from "../src/push/pushContent.js";
import { PushDispatcher } from "../src/push/pushDispatcher.js";
import { decodePushKey, openPushTp } from "../src/push/pushEnvelope.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";
import { MemoryDeviceStore, PUSH_KEY, RecordingTransport, sampleDevice } from "./pushTestHelpers.js";
import { tempSocketPath } from "./socketHelpers.js";

const pushKey = decodePushKey(PUSH_KEY)!;

function makeFakeAgyRuntime(overrides: Partial<AgyTurnControllerRuntime> = {}): AgyTurnControllerRuntime {
  const sessions = new Set<string>();
  const customOpen = overrides.openSession;
  const openSession = vi.fn(async (params) => {
    sessions.add(params.session);
    if (customOpen !== undefined) return customOpen(params);
    return {
      providerSessionId: params.providerSessionId ?? "agy-sid-1",
      history: [],
    };
  });
  const customClose = overrides.closeSession;
  const closeSession = vi.fn((session: string) => {
    sessions.delete(session);
    customClose?.(session);
  });
  return {
    ...overrides,
    openSession,
    startTurn: overrides.startTurn ?? vi.fn(async () => ({ status: "started" as const })),
    interruptTurn: overrides.interruptTurn ?? vi.fn(),
    answerQuestion: overrides.answerQuestion ?? vi.fn(async () => true),
    listModels: overrides.listModels ?? vi.fn(() => []),
    currentModelId: overrides.currentModelId ?? vi.fn(() => undefined),
    setModel: overrides.setModel ?? vi.fn(async () => {}),
    closeSession,
    closeAll: overrides.closeAll ?? vi.fn(() => sessions.clear()),
    hasSession: overrides.hasSession ?? vi.fn((session: string) => sessions.has(session)),
    isConnected: overrides.isConnected ?? vi.fn((session: string) => sessions.has(session)),
    canReconnect: overrides.canReconnect ?? vi.fn((session: string) => sessions.has(session)),
  };
}

function makeTestDispatcher(store: ReturnType<typeof makeTempStore>, nowMsRef: { value: number }) {
  const transport = new RecordingTransport("relay");
  const dispatcher = new PushDispatcher({
    store: new MemoryDeviceStore([sampleDevice()]),
    loadApnsConfig: () => null,
    createTransport: () => transport,
    titleFor: makeSessionTitleResolver(store),
    nowMs: () => nowMsRef.value,
    minIntervalSeconds: 0,
  });
  const opened = () =>
    transport.requests.map((req) => {
      return JSON.parse(openPushTp(pushKey, req.tp)!) as {
        kind: string;
        session: string;
        title: string;
        body: string;
        id?: string;
        allow?: boolean;
      };
    });
  return { dispatcher, transport, opened };
}

describe("H4: agy プッシュ通知と会話タイトル解決", () => {
  test("makeSessionTitleResolver は agent=agy の meta.title を整形して返し、空や未設定なら null を返す", () => {
    const store = makeTempStore();
    store.put({
      name: "agy-titled",
      cwd: "/tmp/agy",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "sid-t",
      title: "  調査:\n認証フローの確認  ",
    });
    store.put({
      name: "agy-blank",
      cwd: "/tmp/agy",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "sid-b",
      title: "  \n ",
    });
    store.put({
      name: "agy-none",
      cwd: "/tmp/agy",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "sid-n",
    });

    const resolveTitle = makeSessionTitleResolver(store);
    expect(resolveTitle("agy-titled")).toBe("調査: 認証フローの確認");
    expect(resolveTitle("agy-blank")).toBeNull();
    expect(resolveTitle("agy-none")).toBeNull();
  });

  test("通常ターン完了・ターン外(outOfTurn)完了・失敗・中断・設問が適切な push 通知へ流れる", async () => {
    vi.useFakeTimers();
    try {
      const nowMsRef = { value: 1_000_000 };
      const store = makeTempStore();
      store.put({
        name: "agy-push",
        cwd: "/tmp/agy-push",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-push",
        title: "バックエンド修正",
      });
      const { dispatcher, opened } = makeTestDispatcher(store, nowMsRef);
      let callbacks!: AgyTurnControllerCallbacks;

      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-h4"),
        metadataStore: store,
        timeoutSeconds: 1800,
        pushDispatcher: dispatcher,
        nowMs: () => nowMsRef.value,
        agyTurnControllerFactory: (cb) => {
          callbacks = cb;
          return makeFakeAgyRuntime();
        },
      });

      const client = {};
      hub.registerClient(client, () => {});
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-1",
          session: "agy-push",
          cwd: "/tmp/agy-push",
        }),
      );
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));

      // 1) 通常ターン完了（3 秒後に turn_done push、本文は lastAssistantText・題名は agy title）
      callbacks.onProcessing("agy-push", "active");
      callbacks.onChatItem("agy-push", {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-t0-a0",
        role: "assistant",
        text: "修正を反映してテストが通りました。",
        eof: true,
      });
      callbacks.onProcessing("agy-push", "done");
      callbacks.onTurnComplete?.("agy-push", {
        status: "completed",
        stopReason: "end_turn",
        lastAssistantText: "修正を反映してテストが通りました。",
      });
      await vi.advanceTimersByTimeAsync(2_900);
      expect(opened()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(150);
      await vi.waitFor(() => expect(opened()).toHaveLength(1));
      expect(opened()[0]).toMatchObject({
        kind: "turn_done",
        session: "agy-push",
        title: "バックエンド修正",
        body: "修正を反映してテストが通りました。",
      });

      // 2) ターン外（daemon 完了後の続き）でも turn_done push が出る
      callbacks.onProcessing("agy-push", "active");
      callbacks.onProcessing("agy-push", "done");
      callbacks.onTurnComplete?.("agy-push", {
        status: "completed",
        outOfTurn: true,
        lastAssistantText: "バックグラウンドコマンドが完了し、最終確認を終えました。",
      });
      await vi.advanceTimersByTimeAsync(3_100);
      await vi.waitFor(() => expect(opened()).toHaveLength(2));
      expect(opened()[1]).toMatchObject({
        kind: "turn_done",
        session: "agy-push",
        title: "バックエンド修正",
        body: "バックグラウンドコマンドが完了し、最終確認を終えました。",
      });

      // 3) ターン失敗は turn_error push、中断(cancelled)は push しない
      callbacks.onProcessing("agy-push", "active");
      callbacks.onProcessing("agy-push", "done");
      callbacks.onTurnComplete?.("agy-push", {
        status: "failed",
        error: "レート制限に達しました",
      });
      await vi.waitFor(() => expect(opened()).toHaveLength(3));
      expect(opened()[2]).toMatchObject({
        kind: "turn_error",
        session: "agy-push",
        title: "バックエンド修正",
        body: "レート制限に達しました",
      });

      callbacks.onProcessing("agy-push", "active");
      callbacks.onProcessing("agy-push", "done");
      callbacks.onTurnComplete?.("agy-push", {
        status: "cancelled",
        stopReason: "cancelled",
      });
      await vi.advanceTimersByTimeAsync(3_500);
      expect(opened()).toHaveLength(3);

      // 4) 設問（onQuestion）も question push へ流れる
      const questions: QuestionPromptQuestion[] = [
        {
          header: "確認",
          question: "本番設定を更新してよいですか？",
          options: [{ label: "はい", description: "更新する" }],
          multiSelect: false,
        },
      ];
      callbacks.onQuestion("agy-push", { id: "agy-q-push-1", questions });
      await vi.waitFor(() => expect(opened()).toHaveLength(4));
      expect(opened()[3]).toMatchObject({
        kind: "question",
        session: "agy-push",
        id: "agy-q-push-1",
        title: "バックエンド修正",
        body: "本番設定を更新してよいですか？",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("H8: agy 承認の approvalBridge（未接続時の保留・通知・再接続時の再提示・差分・abort）", () => {
  test("ターミナル版ロック中でも未接続時は remote_pending と allow なしの approval push を出して保留し、再接続時に diff 付き approval_request を再送して決定を受ける", async () => {
    const homeDir = makeTempDir("hub-agy-h8-lock");
    const presenceDir = path.join(homeDir, ".gemini", "antigravity-cli", "presence");
    fs.mkdirSync(presenceDir, { recursive: true });
    const nowMsRef = { value: 2_000_000 };
    const store = makeTempStore();
    store.put({
      name: "agy-ap",
      cwd: "/tmp/agy-ap",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-ap",
      title: "承認テスト会話",
    });
    const { dispatcher, opened } = makeTestDispatcher(store, nowMsRef);
    const socketPath = tempSocketPath(`agy-h8-${randomUUID().slice(0, 6)}`);
    let callbacks!: AgyTurnControllerCallbacks;

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h8"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir },
      pushDispatcher: dispatcher,
      nowMs: () => nowMsRef.value,
      approvalSocketPathResolver: () => socketPath,
      agyApprovalBridgeOptions: { retryIntervalMs: 20, connectTimeoutMs: 40, deadlineMs: 10_000 },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime();
      },
    });

    const client = {};
    const hubMessages: any[] = [];
    hub.registerClient(client, (line) => hubMessages.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "conversation_subscribe",
        session: "agy-ap",
        preview: true,
      }),
    );
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));
    fs.writeFileSync(path.join(presenceDir, "agy-sid-ap.lock"), String(process.pid));

    const diff: ToolDiff = {
      kind: "edit",
      path: "src/app.ts",
      oldString: "const a = 1;",
      newString: "const a = 2;",
    };
    const abort = new AbortController();
    const pending = callbacks.requestApproval("agy-ap", {
      id: "agy:sid-ap:req-1",
      tool: "write_to_file",
      summary: "Edit src/app.ts",
      cwd: "/tmp/agy-ap",
      diff,
      signal: abort.signal,
    });

    // 未接続のため remote_pending とプッシュ通知が送られる（ワンタップ allow は付けない）
    await vi.waitFor(() => {
      expect(hubMessages).toContainEqual({
        type: "remote_pending",
        v: 1,
        id: "agy:sid-ap:req-1",
        session: "agy-ap",
        kind: "approval",
        tool: "write_to_file",
        summary: "Edit src/app.ts",
      });
    });
    await vi.waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]).toMatchObject({
      kind: "approval",
      session: "agy-ap",
      id: "agy:sid-ap:req-1",
      title: "承認テスト会話",
      body: "write_to_file · Edit src/app.ts",
    });
    expect(opened()[0]).not.toHaveProperty("allow");
    expect(hub.hasAgyTurnsInFlight).toBe(true);
    expect(hubMessages).toContainEqual(expect.objectContaining({
      type: "conversation_event",
      payload: expect.objectContaining({ role: "system", text: AGY_TERMINAL_PRESENCE_WARNING }),
    }));

    // 端末側が再接続（serve socket が listen 開始）すると diff 付き approval_request を再送する
    const receivedOnServe: ControlMessage[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = decodeControlMessage(line);
          receivedOnServe.push(msg);
          if (msg.type === "approval_request") {
            socket.write(
              encodeControlMessage({
                type: "approval_decision",
                v: 1,
                id: msg.id,
                decision: "allow",
              }) + "\n",
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      await expect(pending).resolves.toBe("allow");
      expect(receivedOnServe).toContainEqual({
        type: "approval_request",
        v: 1,
        id: "agy:sid-ap:req-1",
        tool: "write_to_file",
        summary: "Edit src/app.ts",
        cwd: "/tmp/agy-ap",
        diff,
      });
      expect(hubMessages).toContainEqual({
        type: "remote_pending_cleared",
        v: 1,
        id: "agy:sid-ap:req-1",
        session: "agy-ap",
        kind: "approval",
      });
      expect(hub.hasAgyTurnsInFlight).toBe(false);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      hub.close();
    }
  });

  test("未接続保留中に req.signal が abort されたら remote_pending_cleared を出して null を返す", async () => {
    const store = makeTempStore();
    const socketPath = tempSocketPath(`agy-h8-abort-${randomUUID().slice(0, 6)}`);
    let callbacks!: AgyTurnControllerCallbacks;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h8-abort"),
      metadataStore: store,
      timeoutSeconds: 1800,
      approvalSocketPathResolver: () => socketPath,
      agyApprovalBridgeOptions: { retryIntervalMs: 20, connectTimeoutMs: 40, deadlineMs: 10_000 },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime();
      },
    });
    const client = {};
    const hubMessages: any[] = [];
    hub.registerClient(client, (line) => hubMessages.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "agy_session_open", id: "open-1", session: "agy-ap2", cwd: "/tmp" }),
    );
    await vi.waitFor(() => expect(callbacks).toBeDefined());

    const abort = new AbortController();
    const pending = callbacks.requestApproval("agy-ap2", {
      id: "agy:sid:req-abort",
      tool: "run_command",
      summary: "Run sleep 100",
      cwd: "/tmp",
      signal: abort.signal,
    });
    await vi.waitFor(() =>
      expect(hubMessages.some((m) => m.type === "remote_pending" && m.id === "agy:sid:req-abort")).toBe(true),
    );
    expect(hub.hasAgyTurnsInFlight).toBe(true);
    abort.abort();
    await expect(pending).resolves.toBeNull();
    expect(hubMessages).toContainEqual({
      type: "remote_pending_cleared",
      v: 1,
      id: "agy:sid:req-abort",
      session: "agy-ap2",
      kind: "approval",
    });
    expect(hub.hasAgyTurnsInFlight).toBe(false);
  });
});

describe("H9: 実行中ツール・保留承認がある間のアイドル終了保護と自然終了抑止", () => {
  test("購読者ゼロの 30 分タイマー満了時に hasActiveWork=true なら閉じず、作業終了後に 30 分計時を再開して閉じる", async () => {
    vi.useFakeTimers();
    try {
      const store = makeTempStore();
      store.put({
        name: "agy-busy",
        cwd: "/tmp/agy-busy",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-busy",
      });
      let callbacks!: AgyTurnControllerCallbacks;
      let activeWork = true;
      const runtime = makeFakeAgyRuntime({
        hasActiveWork: vi.fn(() => activeWork),
      });

      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-h9"),
        metadataStore: store,
        timeoutSeconds: 1800,
        agyTurnControllerFactory: (cb) => {
          callbacks = cb;
          return runtime;
        },
      });
      const client = {};
      const received: any[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-busy",
          session: "agy-busy",
          cwd: "/tmp/agy-busy",
        }),
      );
      await vi.waitFor(() =>
        expect(received.some((m) => m.type === "agy_session_open_result")).toBe(true),
      );
      expect(hub.openAgySessionCount).toBe(1);
      expect(hub.hasAgyTurnsInFlight).toBe(true);
      expect(shouldHubExitNaturally(hub, 0, true)).toBe(false);

      // 30 分経過しても実行中ツールがあるため閉じない
      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS);
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);
      expect(shouldHubExitNaturally(hub, 0, true)).toBe(false);

      // さらに 30 秒後にツール完了・ターン外完了が発火 → ここから 30 分計時を再開する
      await vi.advanceTimersByTimeAsync(30_000);
      activeWork = false;
      callbacks.onProcessing("agy-busy", "done");
      callbacks.onTurnComplete?.("agy-busy", { status: "completed", outOfTurn: true });
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      // client を外した状態でも、再開した 30 分間は保持され、30 分経過で閉じる
      hub.unregisterClient(client);
      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);
      expect(shouldHubExitNaturally(hub, 0, true)).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtime.closeSession).toHaveBeenCalledWith("agy-busy");
      expect(hub.openAgySessionCount).toBe(0);
      expect(hub.hasAgyTurnsInFlight).toBe(false);
      expect(shouldHubExitNaturally(hub, 0, true)).toBe(true);
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("購読解除時も hasActiveWork=true の間は閉じず、作業終了後から 30 分静かなら閉じる", async () => {
    vi.useFakeTimers();
    try {
      const store = makeTempStore();
      store.put({
        name: "agy-unsub-busy",
        cwd: "/tmp/agy-unsub-busy",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-ub",
      });
      let callbacks!: AgyTurnControllerCallbacks;
      let activeWork = true;
      const runtime = makeFakeAgyRuntime({
        hasActiveWork: vi.fn(() => activeWork),
      });

      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-h9-unsub"),
        metadataStore: store,
        timeoutSeconds: 1800,
        agyTurnControllerFactory: (cb) => {
          callbacks = cb;
          return runtime;
        },
      });
      const client = {};
      const received: any[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(
        client,
        JSON.stringify({ type: "conversation_subscribe", session: "agy-unsub-busy", preview: true }),
      );
      await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));

      hub.handleClientMessage(
        client,
        JSON.stringify({ type: "conversation_unsubscribe", session: "agy-unsub-busy" }),
      );
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS);
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      activeWork = false;
      callbacks.onTurnComplete?.("agy-unsub-busy", { status: "completed", outOfTurn: true });
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtime.closeSession).toHaveBeenCalledWith("agy-unsub-busy");
      expect(hub.openAgySessionCount).toBe(0);
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("H10: session/load で復元された未回答設問の hub 登録と重複防止", () => {
  const sampleQuestions: QuestionPromptQuestion[] = [
    {
      header: "方針",
      question: "どの案で進めますか？",
      options: [{ label: "案A", description: "最小変更" }],
      multiSelect: false,
    },
  ];

  test("conversation_subscribe の openSession が pendingQuestions を返すと actor.pendingQuestion に登録し question_event を配信する", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-q-restore",
      cwd: "/tmp/agy-q",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-q",
    });
    const answerQuestion = vi.fn(async () => true);
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h10-a"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () =>
        makeFakeAgyRuntime({
          answerQuestion,
          openSession: async () => ({
            providerSessionId: "agy-sid-q",
            history: [],
            pendingQuestions: [{ id: "agy-q-restored-1", questions: sampleQuestions }],
          }),
        }),
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-q-restore", preview: true }),
    );

    await vi.waitFor(() => {
      expect(hub.actors.get("agy-q-restore")?.pendingQuestion).toEqual({
        id: "agy-q-restored-1",
        questions: sampleQuestions,
        answerRoute: "agy",
      });
    });

    const promptEvents = received.filter(
      (m) => m.type === "question_event" && m.event === "prompt" && m.id === "agy-q-restored-1",
    );
    expect(promptEvents).toHaveLength(1);

    // 回答も answerRoute="agy" 経由で controller.answerQuestion へ届く
    const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "question_answer_submit",
        id: "ans-r1",
        session: "agy-q-restore",
        questionId: "agy-q-restored-1",
        answers,
      }),
    );
    expect(answerQuestion).toHaveBeenCalledWith("agy-q-restore", "agy-q-restored-1", answers);
  });

  test("openSession が onQuestion を発火済みかつ pendingQuestions も返す場合、question_event を重複登録・重複配信しない", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-q-dedup",
      cwd: "/tmp/agy-q-dedup",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-qd",
    });
    let callbacks!: AgyTurnControllerCallbacks;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h10-b"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({
          openSession: async (params) => {
            callbacks.onQuestion(params.session, { id: "agy-q-same", questions: sampleQuestions });
            return {
              providerSessionId: "agy-sid-qd",
              history: [],
              pendingQuestions: [{ id: "agy-q-same", questions: sampleQuestions }],
            };
          },
        });
      },
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-qd",
        session: "agy-q-dedup",
        cwd: "/tmp/agy-q-dedup",
        providerSessionId: "agy-sid-qd",
      }),
    );

    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "agy_session_open_result")).toBe(true),
    );
    expect(hub.actors.get("agy-q-dedup")?.pendingQuestion).toEqual({
      id: "agy-q-same",
      questions: sampleQuestions,
      answerRoute: "agy",
    });
    const promptEvents = received.filter(
      (m) => m.type === "question_event" && m.event === "prompt" && m.id === "agy-q-same",
    );
    expect(promptEvents).toHaveLength(1);
  });

  test("H13 補足: ターミナル版ロック中も設問への回答を受理し、実際の接続失敗のときだけ設問を保持する", async () => {
    const homeDir = makeTempDir("hub-agy-lock-q");
    const presenceDir = path.join(homeDir, ".gemini", "antigravity-cli", "presence");
    fs.mkdirSync(presenceDir, { recursive: true });
    const lockPath = path.join(presenceDir, "agy-sid-qlock.lock");
    const store = makeTempStore();
    store.put({
      name: "agy-q-lock",
      cwd: "/tmp/agy-q-lock",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-qlock",
    });
    const answerQuestion = vi.fn(async () => true).mockRejectedValueOnce(new Error("接続待ち失敗"));
    let callbacks!: AgyTurnControllerCallbacks;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h13-q"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyPresenceLockOptions: { homeDir, isPidAlive: () => true },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({ answerQuestion });
      },
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-q-lock", preview: true }),
    );
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));

    callbacks.onQuestion("agy-q-lock", { id: "agy-q-lock-1", questions: sampleQuestions });
    const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];

    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), "utf8");
    const submit = (id: string) => hub.handleClientMessage(client, JSON.stringify({
      type: "question_answer_submit", id, session: "agy-q-lock", questionId: "agy-q-lock-1", answers,
    }));

    submit("ans-rejected");
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "question_answer_result", id: "ans-rejected", status: "unknown",
    }));
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    expect(hub.actors.get("agy-q-lock")?.pendingQuestion?.id).toBe("agy-q-lock-1");

    submit("ans-locked");
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "question_answer_result", id: "ans-locked", status: "accepted",
    }));
    expect(hub.actors.get("agy-q-lock")?.pendingQuestion).toBeNull();
    expect(received.filter((m) =>
      m.type === "conversation_event" && m.payload?.text === AGY_TERMINAL_PRESENCE_WARNING,
    )).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ type: "chat_output", role: "system", eof: true }),
    })]);
    expect(answerQuestion).toHaveBeenCalledTimes(2);
    expect(answerQuestion).toHaveBeenLastCalledWith("agy-q-lock", "agy-q-lock-1", answers);
    hub.close();
  });
});
