import { afterEach, expect, test, vi } from "vitest";
import { CodexAppServerManager } from "../src/codex/codexAppServer.js";
import { CodexArchiveService } from "../src/codex/codexArchiveService.js";
import { CodexSessionStore } from "../src/codex/codexSessionStore.js";
import type { HandlerContext } from "../src/engine/context.js";
import { codexArchiveHandlers } from "../src/engine/handlers/codexArchive.js";
import { conversationHandlers } from "../src/engine/handlers/conversation.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { acquireCodexArchiveLock } from "../src/shared/codexArchiveLock.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setupArchiveHost() {
  const home = makeTempDir("codex-archive-host");
  vi.stubEnv("HOME", home);
  vi.stubEnv("TAILII_CODEX_APP_SERVER_HOME", home);
  const store = new CodexSessionStore(home);
  const replies: unknown[] = [];
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    codexSessionStore: store,
    codexAppServer: new CodexAppServerManager({ codexHome: home }),
    state: { negotiatedVersion: 2 },
    sessionManager: { list: async () => [] },
    writer: { write: (message: unknown) => replies.push(message) },
    trackBackground: (task: Promise<unknown>) => tasks.push(task),
    hubRpc: async () => ({ busy: false, open: false }),
    agySessionStore: null,
    claudeSessionStore: null,
    metadataStore: null,
  } as unknown as HandlerContext;
  return { home, ctx, store, replies, tasks };
}

test("復元の確認後に子孫が増えたら、同じ接続でも新しい範囲を確認する", async () => {
  const { ctx, replies, tasks } = setupArchiveHost();
  let descendants = ["child"];
  vi.spyOn(CodexArchiveService.prototype, "capability").mockResolvedValue("supported");
  vi.spyOn(CodexArchiveService.prototype, "locate").mockResolvedValue("archived");
  vi.spyOn(CodexArchiveService.prototype, "inspectGroup").mockImplementation(async () => ({
    ids: ["parent", ...descendants], loaded: [], pending: [],
  }));
  const mutate = vi.spyOn(CodexArchiveService.prototype, "mutate").mockResolvedValue("active");
  const change = async (id: string, confirmRelated = false) => {
    await codexArchiveHandlers.codex_archive_change!({
      type: "codex_archive_change", v: 2, id, conversationId: "parent", archived: false, confirmRelated,
    }, ctx);
    await tasks.at(-1);
  };

  await change("original");
  descendants = ["child", "new-child"];
  await change("stale", true);
  expect(mutate).not.toHaveBeenCalled();
  await change("confirmed", true);
  expect(mutate).toHaveBeenCalledOnce();
  expect(replies).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "original", result: "confirm_related" }),
    expect.objectContaining({ id: "stale", result: "confirm_related" }),
    expect.objectContaining({ id: "confirmed", result: "changed" }),
  ]));
});

test("変更結果は同じ接続と会話の要求 ID で受け取り直し、変更自体は再実行しない", async () => {
  const { ctx, replies, tasks } = setupArchiveHost();
  vi.spyOn(CodexArchiveService.prototype, "capability").mockResolvedValue("supported");
  const locate = vi.spyOn(CodexArchiveService.prototype, "locate").mockResolvedValue("active");
  vi.spyOn(CodexArchiveService.prototype, "inspectGroup").mockResolvedValue({ ids: ["parent"], loaded: [], pending: [] });
  let settle!: (side: "archived") => void;
  const mutation = new Promise<"archived">((resolve) => { settle = resolve; });
  const mutate = vi.spyOn(CodexArchiveService.prototype, "mutate").mockReturnValue(mutation);
  const command = { type: "codex_archive_change", v: 2, id: "archive-operation", conversationId: "parent", archived: true } as const;
  const receipt = async (connection: HandlerContext, conversationId = "parent", operationId = command.id as string) => {
    await codexArchiveHandlers.codex_archive_state!({
      type: "codex_archive_state", v: 2, id: "receipt", conversationId, operationId,
    }, connection);
    return replies.at(-1);
  };
  const unknown = { type: "codex_archive_state_result", v: 2, id: "receipt", operationId: command.id,
    archiveState: "unknown", result: "unknown" };

  const write = ctx.writer.write.bind(ctx.writer);
  vi.spyOn(ctx.writer, "write").mockImplementation((message) => {
    if (message.type === "codex_archive_change_result" || message.type === "codex_archive_changed") {
      throw new Error("operation reply not delivered");
    }
    return write(message);
  });
  await codexArchiveHandlers.codex_archive_change!(command, ctx);
  await vi.waitFor(() => expect(mutate).toHaveBeenCalledOnce());
  expect(await receipt(ctx)).toEqual(unknown);
  settle("archived");
  await tasks.at(-1);
  expect(await receipt(ctx)).toEqual({ ...unknown, archiveState: "archived", result: "changed" });
  expect(await receipt(ctx, "other-thread")).toEqual(unknown);
  expect(await receipt({ ...ctx, state: { ...ctx.state } })).toEqual(unknown);
  expect(await receipt(ctx, "parent", "missing")).toEqual({ ...unknown, operationId: "missing" });
  expect(locate).toHaveBeenCalledOnce();
  expect(mutate).toHaveBeenCalledOnce();
});

test("通常側の行は両側の重複と RPC 不一致では残り、所属の確定だけで外れる", async () => {
  const { ctx, store, replies } = setupArchiveHost();
  const row = { sessionId: "thread-1", cwd: "/tmp/work", title: "Codex", agent: "codex" as const };
  const file = { id: row.sessionId, path: "/tmp/rollout", dev: 1, ino: 1, birthtimeMs: 1, mtimeMs: 1, ctimeMs: 1, size: 1 };
  const current = vi.spyOn(store, "list").mockReturnValue([row]);
  const inventory = vi.spyOn(store, "archiveInventory").mockReturnValue({ files: [
    { ...file, side: "active" }, { ...file, side: "archived" },
  ], generation: "duplicate" });
  vi.spyOn(CodexArchiveService.prototype, "capability").mockResolvedValue("supported");
  const locate = vi.spyOn(CodexArchiveService.prototype, "locate").mockResolvedValue("unknown");
  const refresh = async (id: string) => {
    await conversationHandlers.claude_session_list_request!({ type: "claude_session_list_request", v: 2, id }, ctx);
    return replies.at(-1);
  };
  expect(await refresh("both")).toMatchObject({ claudeSessions: [row], codexArchiveUncertainIDs: [row.sessionId] });
  current.mockReturnValue([]);
  inventory.mockReturnValue({ files: [{ ...file, side: "archived" }], generation: "moved" });
  expect(await refresh("unconfirmed")).toMatchObject({ claudeSessions: [], codexArchiveUncertainIDs: [row.sessionId] });
  locate.mockResolvedValue("archived");
  expect(await refresh("confirmed")).not.toHaveProperty("codexArchiveUncertainIDs");
});

test("新規 Codex ID は同じ起動の初回送信だけに使い、設問はアーカイブ操作の解放まで保つ", async () => {
  const { store } = setupArchiveHost();
  const presence = vi.spyOn(store, "archivePresence").mockReturnValue("missing");
  const metadataStore = makeTempStore();
  for (const name of ["work", "wrong-launch"]) {
    metadataStore.put({ name, agent: "codex", providerSessionId: "thread-1", cwd: "/tmp/work", createdAt: 0 });
  }
  const startTurn = vi.fn(async () => "turn-1");
  const answerQuestion = vi.fn(() => true);
  const hub = new SessionHub({
    runner: async () => ok(""), heartbeatDir: makeTempDir("hub-archive"), metadataStore,
    timeoutSeconds: 1800, codexArchiveStore: store,
    codexAppServerFactory: () => ({
      startThread: async () => "thread-1", openThread: async () => { throw new Error("unused"); },
    }),
    codexTurnControllerFactory: (options) => {
      exposeQuestion = () => options.onQuestion?.({ session: "work", id: "question", questions: [] });
      return { startTurn, answerQuestion, closeSession: vi.fn(), close: vi.fn() };
    },
  });
  let exposeQuestion = (): void => { throw new Error("missing controller"); };
  const client = {};
  const replies: unknown[] = [];
  hub.registerClient(client, (line) => replies.push(decodeHubServerLine(line)));
  const send = (request: Record<string, unknown>) => hub.handleClientMessage(client, JSON.stringify(request));
  const submit = (session: string, id: string) => send({ type: "codex_turn_submit", id, session,
    text: "run", clientUserMessageId: id, threadId: "thread-1", cwd: "/tmp/work", effort: null, sandbox: null });
  try {
    send({ type: "codex_thread_start", id: "bootstrap", session: "work", options: { cwd: "/tmp/work" } });
    await vi.waitFor(() => expect(replies).toContainEqual({ type: "codex_thread_start_result", id: "bootstrap", threadId: "thread-1" }));
    submit("wrong-launch", "wrong");
    submit("work", "first");
    await vi.waitFor(() => expect(replies).toContainEqual({ type: "codex_turn_result", id: "first", status: "started" }));
    submit("work", "after-persistence-and-deletion");
    for (const id of ["wrong", "after-persistence-and-deletion"]) {
      expect(replies).toContainEqual({ type: "codex_turn_result", id, status: "failed", error: "codex_archive_state_unknown" });
    }
    expect(startTurn).toHaveBeenCalledOnce();

    presence.mockReturnValue("active");
    exposeQuestion();
    const exclusive = acquireCodexArchiveLock();
    expect(exclusive).not.toBeNull();
    try {
      send({ type: "question_answer_submit", id: "blocked", session: "work", questionId: "question", answers: [] });
      expect(answerQuestion).not.toHaveBeenCalled();
      expect(replies).toContainEqual({ type: "question_answer_result", id: "blocked", status: "unknown" });
    } finally {
      exclusive?.release();
    }
    send({ type: "question_answer_submit", id: "after-release", session: "work", questionId: "question", answers: [] });
    expect(replies).toContainEqual({ type: "question_answer_result", id: "after-release", status: "accepted" });
    expect(answerQuestion).toHaveBeenCalledOnce();
  } finally {
    hub.close();
  }
});
