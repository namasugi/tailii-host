// hubRecovery.integration.test.ts — 実 Unix socket を通す Session Hub 復旧シナリオ

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { connectHubSocket, type HubLink } from "../src/hub/hubClient.js";
import type { HubServerMessage } from "../src/hub/hubProtocol.js";
import { shutdownHub, startHubSocket, type HubSocketServer } from "../src/hub/hubDaemon.js";
import { readHeartbeat, writeHeartbeat } from "../src/sessions/heartbeat.js";
import type { ControlMessage } from "../src/protocol.js";
import { SessionHub, type HubTail } from "../src/hub/sessionHub.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok } from "./helpers.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

interface TranscriptRow {
  atMs: number;
  payload: ControlMessage;
}

const output = (streamId: string, text = streamId): ControlMessage => ({
  type: "chat_output",
  v: 1,
  streamId,
  role: "assistant",
  text,
  eof: true,
});

/** open 時点の JSONL transcript を newerThanMs で絞る、復旧試験用の有限 fake tail。 */
function transcriptTailFactory(transcriptPath: string):
  (write: (payload: ControlMessage) => void) => HubTail {
  return (write) => ({
    open(_cwd, _preferredSessionId, newerThanMs) {
      const rows = fs.readFileSync(transcriptPath, "utf8").trim().split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as TranscriptRow);
      for (const row of rows) {
        if (newerThanMs === null || newerThanMs === undefined || row.atMs > newerThanMs) {
          write(row.payload);
        }
      }
    },
    stop() {},
  });
}

async function closeRecoveryFixture(
  link: HubLink | null,
  server: HubSocketServer | null,
  ...hubs: SessionHub[]
): Promise<void> {
  link?.close();
  await server?.close();
  for (const hub of hubs) hub.close();
}

describe("Session Hub 復旧シナリオ (Unix socket)", () => {
  test("不正helloで沈黙した接続をtimeout破棄し、有効helloへ再接続する", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-invalid-hello-${Date.now()}`);
    let connectionCount = 0;
    const server = net.createServer((socket) => {
      connectionCount += 1;
      const ordinal = connectionCount;
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.write(JSON.stringify(ordinal === 1
          ? { type: "hub_hello_ack", version: "test", bootId: "" }
          : { type: "hub_hello_ack", version: "test", bootId: "valid-boot", processingSessions: [] }) + "\n");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {}, helloTimeoutMs: 50 });
    const reconnected = vi.fn();
    link.onReconnect = reconnected;
    try {
      await vi.waitFor(() => expect(reconnected).toHaveBeenCalledWith({
        bootId: "valid-boot", disconnectedAtMs: expect.any(Number), processingSessions: [],
      }), { timeout: 2_000 });
      expect(connectionCount).toBeGreaterThanOrEqual(2);
    } finally {
      link.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(socketPath, { force: true });
    }
  });

  test("未接続中は状態通知だけを合流し、期限切れになる相関 RPC を遅延実行しない", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-offline-queue-${Date.now()}`);
    const chatInjector = vi.fn(async () => {});
    const startTurn = vi.fn(async () => "turn");
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-offline-queue-heartbeat"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1_800,
      chatInjector,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }),
    });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    link.send({ type: "chat_send", id: "chat", session: "work",
      clientMessageId: "client-chat", text: "must not run later" });
    link.send({ type: "codex_turn_submit", id: "codex", session: "work",
      clientUserMessageId: "client-codex", text: "must not run later", effort: null, sandbox: null,
      threadId: "thread", cwd: "/tmp/work" });
    link.send({ type: "session_processing", session: "work", state: "active" });
    link.send({ type: "session_processing", session: "work", state: "done" });
    for (let index = 0; index < 140; index += 1) {
      link.send({ type: "session_processing", session: `bounded-${index}`, state: "active" });
    }

    let server: HubSocketServer | null = null;
    try {
      server = await startHubSocket({ hub, socketPath, version: "test", bootId: "boot-offline" });
      expect(server).not.toBeNull();
      const reconnected = vi.fn();
      link.onReconnect = reconnected;
      await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(hub.processingSessionNames).toHaveLength(128));
      expect(hub.processingSessionNames).not.toContain("bounded-0");
      expect(hub.processingSessionNames).toContain("bounded-139");
      expect(chatInjector).not.toHaveBeenCalled();
      expect(startTurn).not.toHaveBeenCalled();
    } finally {
      await closeRecoveryFixture(link, server, hub);
    }
  });

  test("offline session_retire はhello snapshotからも除外しactorを再購読させない", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-offline-retire-${Date.now()}`);
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-offline-retire-heartbeat"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1_800,
    });
    hub.handleRelayMessage({ type: "session_processing", session: "doomed", state: "active" });
    // 確定 kill で hub が手放す会話の設問も、hello の設問 snapshot から外す（pending-question-snapshot）。
    hub.handleRelayMessage({
      type: "question_event", session: "doomed", event: "prompt", id: "toolu_doomed",
      questions: [{ header: "選択", question: "どっち?", multiSelect: false, options: [{ label: "A", description: "" }] }],
    });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    link.send({ type: "session_retire", session: "doomed" });

    let server: HubSocketServer | null = null;
    const reconnected = vi.fn();
    link.onReconnect = reconnected;
    try {
      server = await startHubSocket({ hub, socketPath, version: "test", bootId: "boot-retire" });
      expect(server).not.toBeNull();
      await vi.waitFor(() => expect(reconnected).toHaveBeenCalledWith({
        bootId: "boot-retire", disconnectedAtMs: null, processingSessions: [], pendingQuestions: [], resumeHint: true,
        codexThreadStart: true,
      }));
      await vi.waitFor(() => expect(hub.actors.has("doomed")).toBe(false));
    } finally {
      await closeRecoveryFixture(link, server, hub);
    }
  });

  test("hello 完了が先着しても onReconnect 登録時に snapshot を一度だけ配送する", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-late-reconnect-handler-${Date.now()}`);
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-late-reconnect-handler-heartbeat"),
      timeoutSeconds: 1_800,
    });
    hub.handleRelayMessage({
      type: "session_processing",
      session: "already-running",
      state: "active",
    });
    const server = await startHubSocket({
      hub,
      socketPath,
      version: "test",
      bootId: "boot-before-handler",
    });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    let helloSeen = false;
    link.onMessage = (message) => {
      if (message.type === "hub_hello_ack") helloSeen = true;
    };

    try {
      // onReconnect は意図的に未設定のまま hello ack の処理完了を先行させる。
      await vi.waitFor(() => expect(helloSeen).toBe(true));

      const delayedHandler = vi.fn();
      link.onReconnect = delayedHandler;
      expect(delayedHandler).toHaveBeenCalledTimes(1);
      expect(delayedHandler).toHaveBeenCalledWith({
        bootId: "boot-before-handler",
        disconnectedAtMs: null,
        processingSessions: ["already-running"],
        processingSinceMsBySession: { "already-running": expect.any(Number) },
        pendingQuestions: [],
        resumeHint: true,
        codexThreadStart: true,
      });

      // 保持情報は最初の handler へ渡した時点で消費し、再代入では再配送しない。
      const replacementHandler = vi.fn();
      link.onReconnect = replacementHandler;
      expect(replacementHandler).not.toHaveBeenCalled();
    } finally {
      await closeRecoveryFixture(link, server, hub);
    }
  });

  test("hello 後・onReconnect 登録前に届いた行は保留し、snapshot の後に元の順で渡す（pending-question-snapshot）", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-held-after-hello-${Date.now()}`);
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-held-after-hello-heartbeat"),
      timeoutSeconds: 1_800,
    });
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [{ label: "A", description: "" }] }];
    hub.handleRelayMessage({ type: "question_event", session: "s", event: "prompt", id: "toolu_Q", questions });
    const server = await startHubSocket({ hub, socketPath, version: "test", bootId: "boot-held" });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const order: string[] = [];
    link.onMessage = (message) => {
      if (message.type === "hub_hello_ack") order.push("hello");
      else if (message.type === "question_event") order.push(`${message.event}:${message.id}`);
    };
    try {
      await vi.waitFor(() => expect(order).toEqual(["hello"]));
      // engine の初期化中（onReconnect 未登録）に設問が片付く。snapshot（hello 時点）より先に渡すと、
      // 後から渡る snapshot が片付いた設問の「回答待ち」を復活させる。
      hub.handleRelayMessage({ type: "question_event", session: "s", event: "dismiss", id: "toolu_Q" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(order).toEqual(["hello"]);
      link.onReconnect = (info) => {
        order.push(`snapshot:${(info.pendingQuestions ?? []).map((entry) => entry.id).join(",")}`);
      };
      expect(order).toEqual(["hello", "snapshot:toolu_Q", "dismiss:toolu_Q"]);
    } finally {
      await closeRecoveryFixture(link, server, hub);
    }
  });

  test("onReconnect 登録前に Hub と繋ぎ直したら、前の接続で保留した行は新しい hello の snapshot の後に渡さない", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-held-rehello-${Date.now()}`);
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [{ label: "A", description: "" }] }];
    const first = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-held-rehello-first"),
      timeoutSeconds: 1_800,
    });
    first.handleRelayMessage({ type: "question_event", session: "s", event: "prompt", id: "toolu_old", questions });
    const second = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-held-rehello-second"),
      timeoutSeconds: 1_800,
    });
    second.handleRelayMessage({ type: "question_event", session: "s2", event: "prompt", id: "toolu_new", questions });
    let server: HubSocketServer | null = await startHubSocket({ hub: first, socketPath, version: "test", bootId: "boot-1" });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const order: string[] = [];
    link.onMessage = (message) => {
      if (message.type === "hub_hello_ack") order.push(`hello:${message.bootId}`);
      else if (message.type === "question_event") order.push(`${message.event}:${message.id}`);
    };
    try {
      await vi.waitFor(() => expect(order).toEqual(["hello:boot-1"]));
      // 前の Hub の行（保留される）→ Hub が入れ替わる → 新しい hello。
      first.handleRelayMessage({ type: "question_event", session: "s", event: "dismiss", id: "toolu_old" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await server?.close();
      server = await startHubSocket({ hub: second, socketPath, version: "test", bootId: "boot-2" });
      expect(server).not.toBeNull();
      await vi.waitFor(() => expect(order).toEqual(["hello:boot-1", "hello:boot-2"]));
      link.onReconnect = (info) => {
        order.push(`snapshot:${info.bootId}:${(info.pendingQuestions ?? []).map((entry) => entry.id).join(",")}`);
      };
      expect(order).toEqual(["hello:boot-1", "hello:boot-2", "snapshot:boot-2:toolu_new"]);
    } finally {
      await closeRecoveryFixture(link, server, first, second);
    }
  });

  test("hub crash 後は世代変更境界から無重複復帰し pendingQuestion も復元する", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-recovery-${Date.now()}`);
    const heartbeatDir = makeTempDir("hub-recovery-heartbeat");
    const metadataStore = makeTempStore();
    const pendingQuestionsPath = path.join(makeTempDir("hub-recovery-pending"), "pending.json");
    const transcriptPath = path.join(makeTempDir("hub-recovery-transcript"), "conversation.jsonl");
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 1,
      agent: "claude", providerSessionId: "claude-conversation" });
    const initialRows: TranscriptRow[] = [
      { atMs: 1, payload: output("old-1") },
      { atMs: 2, payload: output("old-2") },
      { atMs: 3, payload: output("old-3") },
    ];
    fs.writeFileSync(transcriptPath, initialRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const makeHub = () => new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir,
      metadataStore,
      timeoutSeconds: 1800,
      now: () => 100,
      pendingQuestionsPath,
      tailFactory: transcriptTailFactory(transcriptPath),
    });
    const first = makeHub();
    let second: SessionHub | null = null;
    let server = await startHubSocket({ hub: first, socketPath, version: "test", bootId: "boot-a" });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const received: HubServerMessage[] = [];
    let currentBootId: string | null = null;
    let lastServerSeq = 0;
    link.onMessage = (message) => {
      received.push(message);
      if (message.type === "conversation_event") lastServerSeq = message.serverSeq;
    };
    link.onReconnect = ({ bootId, disconnectedAtMs }) => {
      const restarted = currentBootId !== null && currentBootId !== bootId;
      currentBootId = bootId;
      link.send({
        type: "conversation_subscribe",
        session: "work",
        ...(restarted && disconnectedAtMs !== null
          ? { newerThanMs: disconnectedAtMs }
          : lastServerSeq > 0 ? { afterSeq: lastServerSeq } : {}),
      });
    };

    try {
      await vi.waitFor(() => expect(
        received.filter((message) => message.type === "conversation_event"),
      ).toHaveLength(3));
      first.handleRelayMessage({
        type: "question_event",
        session: "work",
        event: "prompt",
        id: "question-before-crash",
        questions: [{ header: "確認", question: "続けますか?", options: [], multiSelect: false }],
      });

      await server?.close();
      server = null;
      first.close();
      const appendedAtMs = Date.now() + 1_000;
      const appendedRows: TranscriptRow[] = [
        { atMs: appendedAtMs, payload: output("new-1") },
        { atMs: appendedAtMs + 1, payload: output("new-2") },
      ];
      fs.appendFileSync(transcriptPath,
        appendedRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      second = makeHub();
      second.restorePendingQuestions();
      server = await startHubSocket({ hub: second, socketPath, version: "test", bootId: "boot-b" });
      expect(server).not.toBeNull();

      await vi.waitFor(() => expect(currentBootId).toBe("boot-b"), { timeout: 3_000 });
      await vi.waitFor(() => expect(
        received.filter((message) => message.type === "conversation_event"),
      ).toHaveLength(5));
      const streamIds = received.flatMap((message) =>
        message.type === "conversation_event" && message.payload.type === "chat_output"
          ? [message.payload.streamId]
          : []);
      expect(streamIds).toEqual(["old-1", "old-2", "old-3", "new-1", "new-2"]);

      link.send({ type: "hub_state_request", id: "state-after-restart", session: "work" });
      await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
        type: "hub_state_response",
        id: "state-after-restart",
        session: "work",
        pendingQuestion: expect.objectContaining({ id: "question-before-crash" }),
      })));
    } finally {
      await closeRecoveryFixture(link, server, first, ...(second === null ? [] : [second]));
    }
  });

  test("遅延 client 切断後は同一 bootId の afterSeq replay で欠落なく復帰する", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-slow-recovery-${Date.now()}`);
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 1,
      agent: "claude", providerSessionId: "claude-conversation" });
    let publish: ((payload: ControlMessage) => void) | null = null;
    const publishPayload = (payload: ControlMessage): void => {
      const writer = publish;
      if (writer === null) throw new Error("共有 tail が開始されていない");
      writer(payload);
    };
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-slow-recovery-heartbeat"),
      metadataStore,
      timeoutSeconds: 1800,
      now: () => 100,
      replayLimit: 20,
      tailFactory: (write) => {
        publish = write;
        return { open() {}, stop() {} };
      },
    });
    // socket client が切れても共有 tail と replay buffer を維持する購読者。
    const keeper = {};
    hub.registerClient(keeper, () => {});
    hub.handleClientMessage(keeper, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const audit: string[] = [];
    let server = await startHubSocket({
      hub,
      socketPath,
      version: "test",
      bootId: "same-boot",
      // 8MiB の行を積んだ時点で上限を超えさせ、切断させる（受信側は速いので socket 側の滞留では
      // 決定的に切れない。Hub が client を切る経路の一つとして積む時点の上限を使う）。
      conversationQueueLimit: 1_024,
      log: (message) => audit.push(message),
    });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const receivedSeqs: number[] = [];
    let reconnectCount = 0;
    let lastServerSeq = 0;
    link.onMessage = (message) => {
      if (message.type !== "conversation_event") return;
      receivedSeqs.push(message.serverSeq);
      lastServerSeq = message.serverSeq;
    };
    link.onReconnect = ({ bootId }) => {
      expect(bootId).toBe("same-boot");
      reconnectCount += 1;
      // afterSeq を常に付けて replay 経路に固定する。afterSeq 無しの 2 人目購読は backfill に
      // 入り、この fake tailFactory では publish が backfill tail へ奪われてしまう。
      link.send({ type: "conversation_subscribe", session: "work", afterSeq: lastServerSeq });
    };

    try {
      await vi.waitFor(() => expect(reconnectCount).toBe(1));
      publishPayload(output("before-pressure"));
      await vi.waitFor(() => expect(receivedSeqs).toEqual([1]));

      // 巨大な 1 行で client ごとの上限を超えさせ、socket を切断させる。
      publishPayload(output("pressure", "x".repeat(8 * 1024 * 1024)));
      publishPayload(output("missed-3"));
      publishPayload(output("missed-4"));
      publishPayload(output("missed-5"));

      await vi.waitFor(() => expect(audit.some((line) => line.includes("slow_client_disconnect"))).toBe(true),
        { timeout: 3_000 });
      // 切断そのものを確認した後は、同じ Hub 世代を通常閾値で再 listen して replay を完走させる。
      // 巨大な先頭 replay 行が低閾値に再度掛かり続ける、テスト固有の循環を避けるため。
      await server?.close();
      server = await startHubSocket({
        hub,
        socketPath,
        version: "test",
        bootId: "same-boot",
        writableLengthLimit: Number.MAX_SAFE_INTEGER,
      });
      expect(server).not.toBeNull();
      await vi.waitFor(() => expect(reconnectCount).toBeGreaterThan(1), { timeout: 5_000 });
      await vi.waitFor(() => expect([...new Set(receivedSeqs)].sort((a, b) => a - b))
        .toEqual([1, 2, 3, 4, 5]), { timeout: 8_000 });
      expect(receivedSeqs).toEqual([1, 2, 3, 4, 5]);
    } finally {
      hub.unregisterClient(keeper);
      await closeRecoveryFixture(link, server, hub);
    }
  }, 12_000);

  test("hub 再起動後は codex の active 会話を processing として復元せず tick でも bump しない", async () => {
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-codex-recovery-${Date.now()}`);
    const heartbeatDir = makeTempDir("hub-codex-recovery-heartbeat");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "s-codex", cwd: "/tmp/codex", createdAt: 1,
      agent: "codex", providerSessionId: "thread-1" });
    writeHeartbeat(heartbeatDir, "s-codex", { ts: 100, state: "active", event: "turn" });
    const hub = new SessionHub({
      runner: new MockTmuxRunner((args) => args[0] === "ls" ? ok("s-codex\n") : ok("")).runner,
      heartbeatDir,
      metadataStore,
      timeoutSeconds: 1800,
      now: () => 200,
    });
    hub.restoreFromHeartbeats();
    const server = await startHubSocket({ hub, socketPath, version: "test", bootId: "boot-after-crash" });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const received: HubServerMessage[] = [];
    link.onMessage = (message) => received.push(message);
    link.onReconnect = () => {
      link.send({ type: "hub_state_request", id: "codex-state", session: "s-codex" });
    };

    try {
      await vi.waitFor(() => expect(received).toContainEqual({
        type: "hub_state_response",
        id: "codex-state",
        session: "s-codex",
        pendingQuestion: null,
        processing: false,
      }));
      await hub.tick();
      expect(readHeartbeat(heartbeatDir, "s-codex")).toEqual({
        ts: 100,
        state: "active",
        event: "turn",
      });
    } finally {
      await closeRecoveryFixture(link, server, hub);
    }
  });

  test("注入の途中で終了しても完了を待って配送済みを残し、作り直した hub への明示再送は duplicate で片付く", async () => {
    // 2026-10-26: hub の再起動（デプロイ・自動更新）が注入の途中に重なると、送れた発話が配送不明のまま残り、
    // アプリの明示再送で同じ発話が 2 回届きうる（Enter の後に切れた場合）。終了の前に注入を終わらせる。
    if (!(await canListenUnixSocket())) return;
    const socketPath = tempSocketPath(`hub-shutdown-drain-${Date.now()}`);
    const receiptsPath = path.join(makeTempDir("hub-shutdown-drain-receipts"), "receipts.json");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    let release: (() => void) | null = null;
    const firstInjector = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
    });
    const secondInjector = vi.fn(async () => {});
    const makeHub = (chatInjector: () => Promise<void>) => new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: makeTempDir("hub-shutdown-drain-heartbeat"),
      metadataStore,
      timeoutSeconds: 1_800,
      chatReceiptsPath: receiptsPath,
      chatInjector,
    });
    const first = makeHub(firstInjector);
    let second: SessionHub | null = null;
    let server = await startHubSocket({ hub: first, socketPath, version: "test", bootId: "boot-a" });
    expect(server).not.toBeNull();
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const received: HubServerMessage[] = [];
    let currentBootId: string | null = null;
    link.onMessage = (message) => { received.push(message); };
    link.onReconnect = ({ bootId }) => { currentBootId = bootId; };
    try {
      await vi.waitFor(() => expect(currentBootId).toBe("boot-a"));
      link.send({ type: "chat_send", id: "send-1", session: "work",
        clientMessageId: "client-drain", text: "槍は顔の後ろにした方がいいかも" });
      await vi.waitFor(() => expect(firstInjector).toHaveBeenCalledOnce());
      // 終了の合図。接続は開いたまま注入を最後まで続け、配送済みを保存して ACK を返してから閉じる。
      let lockReleasedAfterAck = false;
      const shutdown = shutdownHub({ hub: first, relayServer: null, socketServer: server, log: () => {},
        drainTimeoutMs: 5_000,
        finalize: () => {
          lockReleasedAfterAck = received.some((message) =>
            message.type === "chat_send_result" && message.id === "send-1" && message.status === "accepted");
        } });
      server = null;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(release).not.toBeNull();
      (release as unknown as () => void)();
      await shutdown;
      // 送っていた発話の ACK は、待っている間に同じ接続で届いた（明示再送を待たずに片付く）。
      expect(received).toContainEqual({ type: "chat_send_result", id: "send-1", status: "accepted" });
      expect(lockReleasedAfterAck).toBe(true);

      second = makeHub(secondInjector);
      second.restoreChatReceipts();
      server = await startHubSocket({ hub: second, socketPath, version: "test", bootId: "boot-b" });
      expect(server).not.toBeNull();
      await vi.waitFor(() => expect(currentBootId).toBe("boot-b"), { timeout: 3_000 });
      // 応答を受け取れなかったアプリは、同じ ID で明示再送する。打ち直さずに duplicate で片付く。
      link.send({ type: "chat_send", id: "retry-1", session: "work", clientMessageId: "client-drain",
        text: "槍は顔の後ろにした方がいいかも", explicitRetry: true });
      await vi.waitFor(() => expect(received).toContainEqual(
        { type: "chat_send_result", id: "retry-1", status: "duplicate" }));
      expect(secondInjector).not.toHaveBeenCalled();
      expect(firstInjector).toHaveBeenCalledOnce();
    } finally {
      await closeRecoveryFixture(link, server, first, ...(second === null ? [] : [second]));
    }
  });
});
