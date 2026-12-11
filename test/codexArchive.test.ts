// 保存側の照合、一覧の絞り込み、削除ガードと履歴地点を検証する。
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { describe, expect, test } from "vitest";
import { CodexAppServerManager, type CodexAppServerConnection, type CodexAppServerRequest } from "../src/codex/codexAppServer.js";
import { CodexNativeTurnController } from "../src/codex/codexNativeTurnController.js";
import { CodexArchiveService } from "../src/codex/codexArchiveService.js";
import { CodexSessionStore } from "../src/codex/codexSessionStore.js";
import { acquireCodexArchiveLock } from "../src/shared/codexArchiveLock.js";
import { loadNodeSqlite } from "../src/shared/nodeSqlite.js";
import { makeTempDir } from "./helpers.js";

const stamp = "2026-12-12T12:00:00.000Z";
const id = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const thirdId = "00000000-0000-4000-8000-000000000003";
const cwd = "/repo/worktree";

function rollout(home: string, threadId: string, folder: string, source: unknown, title?: string): string {
  const location = path.join(home, folder);
  fs.mkdirSync(location, { recursive: true });
  const file = path.join(location, `rollout-2026-12-12T12-00-00-${threadId}.jsonl`);
  const records = [
    { timestamp: stamp, type: "session_meta", payload: { id: threadId, source, cwd: "/repo" } },
    { timestamp: stamp, type: "response_item", payload: { type: "message", role: "user", content: [] } },
    ...(title === undefined ? [] : [{ timestamp: stamp, type: "event_msg", payload: { type: "user_message", message: title } }]),
  ];
  fs.writeFileSync(file, records.map((row) => JSON.stringify(row)).join("\n") + "\n");
  fs.utimesSync(file, 30, 30);
  return file;
}

function fixtures(request: CodexAppServerConnection["request"], version = "0.176.0") {
  const home = makeTempDir("codex-archive");
  const connection: CodexAppServerConnection = {
    initialize: async () => ({ userAgent: `tailii_host/${version} (Mac)`, codexHome: home }),
    request,
    close() {},
    onNotification: () => () => {},
    onServerRequest: () => () => {},
    respond() {},
    respondError() {},
  };
  const manager = new CodexAppServerManager({ codexHome: home, connect: async () => connection });
  const store = new CodexSessionStore(home);
  return { home, connection, manager, store, service: new CodexArchiveService(manager, store) };
}

describe("Codex archive", () => {
  test("索引にいない MCP も一覧へ載り、名称だけで絞り込み、別検索のカーソルは拒否する", async () => {
    const calls: Record<string, unknown>[] = [];
    const { home, store, service } = fixtures(async (_method, params) => {
      const fields = params as Record<string, unknown>;
      calls.push(fields);
      return {
        data: fields["archived"] === true ? [{ id, path: first, preview: "本文フィルター", name: "正式なタイトル" }] : [],
        nextCursor: null,
      };
    });
    const first = rollout(home, id, "archived_sessions", "cli", "元の題名");
    rollout(home, secondId, "archived_sessions", "mcp", "MCPの会話");
    rollout(home, thirdId, "archived_sessions", "mcp");
    expect(await service.list({ query: "本文" })).toEqual({ items: [], nextCursor: null });
    expect((await service.list({ query: "正式" })).items.map((row) => row.sessionId)).toEqual([id]);
    const firstPage = await service.list({ limit: 1 });
    expect(firstPage.items.map((row) => row.sessionId)).toEqual([id]);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await service.list({ limit: 1, cursor: firstPage.nextCursor });
    expect(secondPage.items.map((row) => row.sessionId)).toEqual([secondId]);
    expect(secondPage.nextCursor).toBeNull();
    await expect(service.list({ query: "MCP", cursor: firstPage.nextCursor })).rejects.toThrow("stale");
    service.invalidate();
    await expect(service.list({ cursor: firstPage.nextCursor })).rejects.toThrow("stale");
    expect(store.list()).toEqual([]);
    expect(calls.every((params) => Array.isArray(params["modelProviders"]) && !("searchTerm" in params))).toBe(true);
  });

  test("双方の索引が欠けても履歴の ID と所在で照合し、片側の失敗では所属を決めない", async () => {
    let fail = false;
    const calls: Record<string, unknown>[] = [];
    const { home, service } = fixtures(async (_method, params) => {
      const fields = params as Record<string, unknown>;
      calls.push(fields);
      if (fail && fields["archived"] === false) throw new Error("test disconnect");
      return { data: [], nextCursor: null };
    });
    rollout(home, id, "archived_sessions", "mcp", "索引外の会話");
    expect(await service.locate(id)).toBe("archived");
    expect(calls.slice(0, 2).map((call) => call["includedThreadIds"])).toEqual([[id], [id]]);
    expect(calls.slice(2, 4).map((call) => call["includedThreadIds"])).toEqual([undefined, undefined]);
    fail = true;
    expect(await service.locate(id)).toBe("unknown");
    fail = false;
    rollout(home, id, "sessions", "cli", "重複");
    expect(await service.locate(id)).toBe("unknown");
    await expect(service.list({})).rejects.toThrow();
  });

  test("旧 App Server の削除でも両保存先を確認し、アーカイブ後はガードを拒否する", async () => {
    const { home, service } = fixtures(async () => { throw new Error("unexpected thread/list"); }, "0.174.0");
    const file = rollout(home, id, "sessions/2026/12/12", "cli", "通常の会話");
    const guard = await service.captureActiveHistory(id);
    expect(guard.sameHistory()).toBe(true);
    await guard.verify();
    const archived = path.join(home, "archived_sessions");
    fs.mkdirSync(archived);
    fs.renameSync(file, path.join(archived, path.basename(file)));
    expect(guard.sameHistory()).toBe(false);
    await expect(guard.verify()).rejects.toThrow("削除を中止");
  });

  test("削除 RPC は非同期ガードが確定するまで待ち、ガードのエラーを成功にしない", async () => {
    const methods: string[] = [];
    const { manager } = fixtures(async (method) => {
      methods.push(method);
      return {};
    });
    let ready!: () => void;
    let continueGuard!: () => void;
    const initial = new Promise<void>((resolve) => { ready = resolve; });
    const checked = new Promise<void>((resolve) => { continueGuard = resolve; });
    const deletion = manager.deleteThread(id, async () => { ready(); await checked; }, () => true);
    await initial;
    expect(methods).not.toContain("thread/delete");
    continueGuard();
    await deletion;
    expect(methods).toContain("thread/delete");
    methods.length = 0;
    await expect(manager.deleteThread(id, async () => { throw new Error("no rollout found"); })).rejects.toThrow("no rollout found");
    expect(methods).not.toContain("thread/delete");
  });

  test("遅延した native 承認は排他の解放を待ち、アーカイブ側であれば転送しない", async () => {
    const { home, connection, manager } = fixtures(async (method) =>
      method === "thread/read" || method === "thread/resume" ? { thread: { id, turns: [] } } : {});
    const file = rollout(home, id, "sessions", "cli", "承認待ち");
    let onRequest!: (request: CodexAppServerRequest) => void;
    connection.onServerRequest = (handler) => { onRequest = handler; return () => {}; };
    const notifications = new Set<Parameters<CodexAppServerConnection["onNotification"]>[0]>();
    connection.onNotification = (handler) => {
      notifications.add(handler);
      return () => { notifications.delete(handler); };
    };
    const responses: unknown[] = [];
    connection.respond = (_id, value) => { responses.push(value); return true; };
    const pending = new Map<number | string, () => void>();
    const receipts: boolean[] = [];
    let resolveReceipt!: () => void;
    let received = new Promise<void>((resolve) => { resolveReceipt = resolve; });
    const subscription = await manager.openThread({
      threadId: id,
      onServerRequest: (request, context) => {
        context?.onResponse((sent) => { receipts.push(sent); resolveReceipt(); });
        return new Promise((resolve) => { pending.set(request.id, () => resolve({ decision: "accept" })); });
      },
    });
    const request = { method: "item/commandExecution/requestApproval", params: { threadId: id } };
    const lock = acquireCodexArchiveLock("exclusive", home);
    expect(lock).not.toBeNull();
    try {
      onRequest({ ...request, id: 1 });
      pending.get(1)!();
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      expect(responses).toHaveLength(0);
      expect(receipts).toHaveLength(0);
    } finally {
      lock?.release();
    }
    await received;
    expect(responses).toHaveLength(1);
    expect(receipts).toEqual([true]);

    received = new Promise<void>((resolve) => { resolveReceipt = resolve; });
    onRequest({ ...request, id: 2 });
    const archived = path.join(home, "archived_sessions");
    fs.mkdirSync(archived);
    fs.renameSync(file, path.join(archived, path.basename(file)));
    pending.get(2)!();
    await new Promise((resolve) => setTimeout(resolve, 125));
    expect(receipts).toEqual([true]);
    fs.renameSync(path.join(archived, path.basename(file)), file);
    await new Promise((resolve) => setTimeout(resolve, 125));
    expect(responses).toHaveLength(1);
    for (const notify of notifications) {
      notify({ method: "serverRequest/resolved", params: { threadId: id, requestId: 2 } });
    }
    await received;
    expect(responses).toHaveLength(1);
    expect(receipts).toEqual([true, false]);
    subscription.close();
  });

  test("停止型の設問は 1 秒を超える排他の間も保留し、配送で回答を確定する", async () => {
    const { home, manager, connection } = fixtures(async (method) =>
      method === "thread/read" || method === "thread/resume" ? { thread: { id, turns: [] } } : {});
    rollout(home, id, "sessions", "cli", "回答待ち");
    let onRequest!: (request: CodexAppServerRequest) => void;
    connection.onServerRequest = (handler) => { onRequest = handler; return () => {}; };
    const responses: unknown[] = [];
    connection.respond = (_id, result) => { responses.push(result); return true; };
    const dismissed: string[] = [];
    let questionId = "";
    const controller = new CodexNativeTurnController({
      appServer: manager,
      onQuestion: (prompt) => { questionId = prompt.id; },
      onQuestionDismiss: (_session, questionId) => dismissed.push(questionId),
    });
    await controller.subscribeSession({ session: "work", threadId: id, cwd });
    const lock = acquireCodexArchiveLock("exclusive", home);
    expect(lock).not.toBeNull();
    let receipt!: Promise<boolean>;
    try {
      onRequest({ id: "answer", method: "item/tool/requestUserInput", params: {
        threadId: id, questions: [{ id: "pick", options: [{ label: "yes" }] }],
      } });
      receipt = controller.answerQuestionWithReceipt(questionId, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]);
      await expect(controller.answerQuestionWithReceipt(questionId, [])).resolves.toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      expect(dismissed).toEqual([]);
      expect(responses).toEqual([]);
    } finally {
      lock?.release();
    }
    await expect(receipt).resolves.toBe(true);
    expect(responses).toEqual([{ answers: { pick: { answers: ["yes"] } } }]);
    expect(dismissed).toEqual([questionId]);
    controller.close();
  });

  test("共有サーバーが応答しないとワークツリー参照を確定しない", async () => {
    const home = makeTempDir("codex-archive-unreachable");
    const manager = new CodexAppServerManager({ codexHome: home, connect: async () => { throw new Error("timeout"); } });
    await expect(new CodexArchiveService(manager, new CodexSessionStore(home)).readWorktreeReferences())
      .rejects.toThrow("could not be checked");
  });

  test("停止中も索引にあるアーカイブ履歴が欠けていればワークツリー参照を確定しない", async () => {
    const home = makeTempDir("codex-archive-stopped");
    const Database = loadNodeSqlite();
    expect(Database).not.toBeNull();
    const db = new Database!(path.join(home, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE backfill_state (id INTEGER, status TEXT);
      INSERT INTO backfill_state VALUES (1, 'complete');
      CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER);
    `);
    const file = rollout(home, id, "archived_sessions", "cli", "ワークツリー参照");
    db.prepare("INSERT INTO threads VALUES (?, ?, 1)").all(id, file);
    db.close();
    const manager = new CodexAppServerManager({
      codexHome: home,
      connect: async () => { throw Object.assign(new Error("stopped"), { code: "ECONNREFUSED" }); },
    });
    const service = new CodexArchiveService(manager, new CodexSessionStore(home));
    expect(await service.readWorktreeReferences()).toHaveLength(1);
    fs.unlinkSync(file);
    await expect(service.readWorktreeReferences()).rejects.toThrow();
  });

  test("内容地点は mtime と圧縮に依存せず、同じ文言と時刻の追加発言を区別する", () => {
    const { home, store } = fixtures(async () => ({}));
    const file = rollout(home, id, "sessions", "cli", "同じ本文");
    const initial = store.list()[0]?.contentCheckpoint;
    expect(initial).toBeDefined();
    fs.utimesSync(file, 31, 31);
    expect(store.list()[0]?.contentCheckpoint).toEqual(initial);
    fs.appendFileSync(file, JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "user_message", message: "同じ本文" } }) + "\n");
    const next = store.list()[0]?.contentCheckpoint;
    expect(next?.id).not.toBe(initial?.id);
    fs.writeFileSync(`${file}.zst`, zlib.zstdCompressSync(fs.readFileSync(file)));
    fs.unlinkSync(file);
    expect(store.list()[0]?.contentCheckpoint).toEqual(next);
  });

  test("非対話・圧縮済みの履歴でも、開始時と現在の作業フォルダを保護する", async () => {
    const { home, store } = fixtures(async () => ({}));
    const file = rollout(home, id, "archived_sessions", "exec");
    fs.appendFileSync(file, JSON.stringify({ timestamp: stamp, type: "event_msg",
      payload: { type: "thread_settings_applied", thread_settings: { cwd } } }) + "\n");
    const compressed = `${file}.zst`;
    fs.writeFileSync(compressed, zlib.zstdCompressSync(fs.readFileSync(file)));
    fs.unlinkSync(file);
    expect(await store.readWorktreeReferences()).toEqual([{ id, cwd, startedCwd: "/repo", archived: true }]);
    fs.writeFileSync(compressed, "corrupt compressed rollout");
    await expect(store.readWorktreeReferences()).rejects.toThrow();
  });
});
