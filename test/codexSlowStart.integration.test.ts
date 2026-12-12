import { createServer } from "node:http";
import type { Socket } from "node:net";
import * as path from "node:path";
import { WebSocketServer } from "ws";
import { expect, test, vi } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { EngineTimeoutError, type EngineConnection } from "../src/commands/chat/engineClient.js";
import { makeSessionLauncher } from "../src/commands/launch.js";
import { CodexAppServerManager } from "../src/codex/codexAppServer.js";
import { createOpsChatHandler } from "../src/ops/chat.js";
import { OpsLedger } from "../src/ops/ledger.js";
import { callOps, openOpsSocket } from "../src/ops/socket.js";
import { connectInProcessHub } from "../src/hub/hubClient.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { decodeHubClientLine } from "../src/hub/hubProtocol.js";
import { decodeControlMessage } from "../src/protocol.js";
import { makeTaskConversationPort } from "../src/tasks/conversation.js";
import type { StartedSession } from "../src/tasks/driver.js";
import type { TaskLaunchRecord } from "../src/tasks/types.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok, startEngine } from "./helpers.js";
import { task } from "./taskFixtures.js";

const mocked = vi.hoisted(() => ({ connect: vi.fn<() => Promise<EngineConnection>>() }));
vi.mock("../src/tasks/conversation.js", async (original) => ({
  ...await original<typeof import("../src/tasks/conversation.js")>(),
  connectTaskEngine: mocked.connect,
}));

test.each(["app", "app-kill", "app-list-lost", "terminal-recover", "legacy-hub", "ops", "task"] as const)("2 分を超える Codex の開始応答を元の要求に採用する (%s)", async (route) => {
  const cwd = makeTempDir("codex-slow-start");
  const socketPath = path.join(makeTempDir("codex-slow-socket"), "control.sock");
  const server = createServer();
  const accepted = new Set<Socket>();
  server.on("connection", (socket) => {
    accepted.add(socket);
    socket.once("close", () => accepted.delete(socket));
  });
  const sockets = new WebSocketServer({ server });
  const requests: { threadId: string; reply(): void }[] = [];
  const firstStart = Promise.withResolvers<void>();
  const serverThreads: string[] = [];
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const request = JSON.parse(data.toString()) as { method: string; id?: number; params?: { threadId?: string } };
      const respond = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
      if (request.method === "initialize") respond({ userAgent: "codex/0.177.3" });
      if (request.method === "thread/read") respond({ thread: { id: request.params?.threadId, turns: [] } });
      if (request.method === "thread/turns/list" || request.method === "thread/items/list") respond({ data: [], nextCursor: null });
      if (request.method === "thread/start") {
        const threadId = `thread-slow-${requests.length + 1}`;
        requests.push({ threadId, reply() {
          serverThreads.push(threadId);
          respond({ thread: { id: threadId } });
        } });
        firstStart.resolve();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const codexAppServer = new CodexAppServerManager({ codexHome: makeTempDir("codex-slow-home"), socketPath });
  const store = makeTempStore();
  const names = new Set<string>(route === "terminal-recover" ? ["app-thread"] : []);
  const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok([...names].join("\n") + "\n") : ok(""));
  const manager = new TmuxSessionManager({ runner: runner.runner, store });
  const list = manager.list.bind(manager);
  if (route === "app-list-lost") vi.spyOn(manager, "list").mockImplementation(async () => {
    const meta = store.get("app-thread");
    if (meta === null) return list();
    store.put({ ...meta, providerSessionId: "unrelated-same-name" });
    throw new Error("端末一覧の取得に失敗");
  });
  const codexLauncher = makeSessionLauncher({
    agent: "codex", codexAppServer, store, agentClamp: [],
    runner: async (_executable, args) => {
      if (args[0] === "has-session") return { exitCode: names.has(args.at(-1)!) ? 0 : 1, stdout: "" };
      if (args[0] === "new") names.add(args[3]!);
      return { exitCode: 0, stdout: args[0] === "display-message" ? "%1" : "" };
    },
  });
  const hub = new SessionHub({ runner: runner.runner, heartbeatDir: makeTempDir("slow-start-heartbeat"),
    metadataStore: store, timeoutSeconds: 1800, codexAppServerFactory: () => codexAppServer });
  const hubLink = connectInProcessHub(hub);
  const engine = startEngine({ sessionManager: manager, metadataStore: store, codexAppServer, codexLauncher, hub, hubLink });
  const otherList = Promise.withResolvers<void>();
  const appRoute = route !== "ops" && route !== "task";
  const hubRequests: string[] = [];
  let oldHubResponse: (() => void) | undefined;
  const readHubMessage = engine.hub.handleClientMessage.bind(engine.hub);
  vi.spyOn(engine.hub, "handleClientMessage").mockImplementation((client, line) => {
    const message = decodeHubClientLine(line);
    if (message?.type === "conversation_subscribe") hubRequests.push(message.session);
    if (route === "legacy-hub" && message?.type === "codex_thread_start") {
      oldHubResponse = () => engine.hub.sendTo(client, {
        type: "codex_thread_start_result", id: message.id, error: "Codex App Server request timed out: thread/start",
      });
    }
    return readHubMessage(client, line);
  });
  const connection: EngineConnection = {
    close: async () => {},
    async request(request, predicate, timeoutMs) {
      if (request["type"] === "codex_thread_title_set") return { type: "codex_thread_title_set_result", v: 2,
        id: String(request["id"]), ok: true, error: null };
      if (request["type"] === "codex_turn_start") return { type: "codex_turn_start_result", v: 2,
        id: String(request["id"]), status: "started" };
      engine.writeLine(JSON.stringify(request));
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const line = await engine.lines.next(Math.max(0, deadline - Date.now())).catch(() => {
          throw new EngineTimeoutError(String(request["type"]));
        });
        const response = decodeControlMessage(line);
        if (response.type === "session_list_response" && response.id === "while-pending") otherList.resolve();
        if (predicate(response) || response.type === "error" && response.id === request["id"]) return response;
      }
    },
  };
  const opsConnect = Promise.withResolvers<void>();
  mocked.connect.mockImplementation(async () => {
    opsConnect.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 40_000));
    return connection;
  });
  const sendStarted = Promise.withResolvers<void>();
  const finishSend = Promise.withResolvers<void>();
  const submit = vi.spyOn(engine.hub, "submitOpsChat").mockImplementation(async (target) => {
    sendStarted.resolve();
    await finishSend.promise;
    return { status: "accepted", conversationId: target.conversationId };
  });
  const opsOptions = { base: makeTempDir("ops-slow-run"), directory: makeTempDir("ops-slow-auth") };
  const ops = route !== "ops" ? undefined : await openOpsSocket(
    new OpsLedger(makeTempDir("ops-slow-ledger"), async () => ({ status: "completed" }), async () => undefined),
    createOpsChatHandler(engine.hub), () => {}, opsOptions,
  );
  const entry = task("slow-start", { status: "starting", cwd, attempt: 1, createWorktree: false,
    execution: { method: "codex", permissionMode: "default" } });
  let saved: { launch: TaskLaunchRecord; session?: StartedSession } | undefined;
  const port = makeTaskConversationPort({
    connect: async () => connection,
    metadata: async (name) => {
      const meta = store.get(name);
      return meta?.providerSessionId ? { name, id: meta.providerSessionId, cwd: meta.cwd, method: "codex" } : undefined;
    },
    codexStartReply: (name, operationId) => store.codexThreadStartReply(name, operationId),
    live: () => ({ running: false }),
    probe: async () => ({ exists: false, recorded: false, replied: false, state: "not_running" }),
    interruptCodex: async () => {},
    text: async (text) => text,
  });
  const startTask = () => port.start(saved === undefined ? entry : { ...entry, ...saved.session, launch: saved.launch }, {
    signal: new AbortController().signal,
    beginDelivery: () => true,
    checkpoint: async (launch, session) => { saved = { launch, session }; return true; },
  });
  try {
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "test-hub", disconnectedAtMs: null, codexThreadStart: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const startApp = (id: string, codexRecoverThreadId?: string) => connection.request({
      type: "session_start", v: 2, id, agentType: "codex", name: "app-thread", cwd, codexRecoverThreadId,
    }, (response) => response.type === "session_list_response" && response.id === id, 420_000);
    const start = appRoute ? startApp("app-start")
      : route === "task" ? startTask() : callOps({
        operation: "chat.new", args: { agent: "codex", cwd, text: "開始" }, requestId: "slow-start",
      }, opsOptions);
    const early = start.then((result) => { throw new Error(`開始応答が先に終わりました: ${JSON.stringify(result)}`); });
    if (route === "ops") {
      await Promise.race([opsConnect.promise, early]);
      await vi.advanceTimersByTimeAsync(40_000);
    }
    await Promise.race([firstStart.promise, early]);
    if (route === "app-kill") engine.writeLine(JSON.stringify({ type: "session_kill", v: 2, id: "kill-pending", name: "app-thread" }));
    if (appRoute) {
      engine.writeLine(JSON.stringify({ type: "session_list_request", v: 2, id: "while-pending" }));
      await Promise.race([otherList.promise, early]);
    }
    if (route === "legacy-hub") {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(oldHubResponse).toBeTypeOf("function");
      oldHubResponse?.();
      await expect(start).resolves.toMatchObject({ type: "error", code: "codex_start_uncertain" });
      requests[0]!.reply();
      await expect(startApp("retry")).resolves.toMatchObject({ type: "error", code: "codex_start_uncertain" });
      expect(requests).toHaveLength(1);
      expect(serverThreads).toEqual(["thread-slow-1"]);
      return;
    }
    await vi.advanceTimersByTimeAsync(route === "ops" ? 325_000 : 125_000);
    requests[0]!.reply();
    if (route === "ops") {
      await Promise.race([sendStarted.promise, early]);
      await vi.advanceTimersByTimeAsync(95_000);
      finishSend.resolve();
    }
    const result = await start;
    expect(serverThreads).toEqual(["thread-slow-1"]);
    if (route === "terminal-recover") {
      expect(result).toMatchObject({ type: "error", id: "app-start", code: "codex_terminal_failed", conversationId: "thread-slow-1" });
      expect(store.get("app-thread")).toBeNull();
      names.delete("app-thread");
      await expect(startApp("recover", "thread-slow-1")).resolves.toMatchObject({ type: "session_list_response", id: "recover",
        sessions: [expect.objectContaining({ providerSessionId: "thread-slow-1" })] });
    } else if (route === "app-list-lost") {
      expect(result).toMatchObject({ type: "error", id: "app-start", code: "codex_start_uncertain" });
      expect(store.get("app-thread")?.providerSessionId).toBe("unrelated-same-name");
    } else if (appRoute) {
      expect(result).toMatchObject({ type: "session_list_response", id: "app-start",
        sessions: [expect.objectContaining({ providerSessionId: "thread-slow-1" })] });
      if (route === "app") expect(hubRequests).toContain("app-thread");
      if (route === "app-kill") {
        expect(decodeControlMessage(await engine.lines.nextOfType("session_list_response"))).toMatchObject({ id: "kill-pending" });
        expect(hubRequests).not.toContain("app-thread");
      }
    }
    if (route === "ops") {
      expect(result).toMatchObject({ status: "accepted", conversationId: "thread-slow-1" });
      expect(submit).toHaveBeenCalledOnce();
    }
    if (route === "task") expect(result).toMatchObject({ kind: "started", sessionId: "thread-slow-1" });
    expect(requests).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    finishSend.resolve();
    const closed = new Promise<void>((resolve) => sockets.close(() => resolve()));
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of accepted) socket.destroy();
    await ops?.close();
    await engine.teardown();
    hub.close();
    await closed;
    await serverClosed;
  }
});
