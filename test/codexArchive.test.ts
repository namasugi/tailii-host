// 保存側の照合、一覧の絞り込み、削除ガードと履歴地点を検証する。
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CodexAppServerManager, type CodexAppServerConnection, type CodexAppServerRequest } from "../src/codex/codexAppServer.js";
import { CodexNativeTurnController } from "../src/codex/codexNativeTurnController.js";
import { CodexArchiveService } from "../src/codex/codexArchiveService.js";
import {
  CodexSessionStore, codexWorktreeCwdMemoFile, worktreeCwdMemoFingerprint, worktreeCwdMemoReaders,
} from "../src/codex/codexSessionStore.js";
import { rolloutCwdRecord } from "../src/codex/rolloutCwd.js";
import { NdjsonLineSplitter, readLfLines } from "../src/shared/lineSplitter.js";
import { codexItemToolActivities } from "../src/codex/codexToolActivity.js";
import { acquireCodexArchiveLock } from "../src/shared/codexArchiveLock.js";
import { loadNodeSqlite } from "../src/shared/nodeSqlite.js";
import { ListMemoFile } from "../src/sessions/listMemoFile.js";
import * as archiveState from "../src/codex/codexArchiveState.js";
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

function fixtures(request: CodexAppServerConnection["request"], version = "0.176.0", operationVersion?: string) {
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
  let codexPath: string | undefined;
  if (operationVersion !== undefined) {
    codexPath = path.join(home, "codex");
    const versionFile = path.join(home, "operation-version");
    fs.writeFileSync(versionFile, operationVersion);
    fs.writeFileSync(codexPath, `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const version = readFileSync(${JSON.stringify(versionFile)}, "utf8");
if (process.argv[2] === "--version") {
  console.log("codex-cli " + version);
  process.exit(0);
}
createInterface(process.stdin).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { userAgent: "tailii_host/" + version + " (Mac)", codexHome: process.env.CODEX_HOME }
    : { data: [], nextCursor: null };
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
  }
  const manager = new CodexAppServerManager({ codexHome: home, connect: async () => connection, codexPath });
  const store = new CodexSessionStore(home);
  return { home, connection, manager, store, service: new CodexArchiveService(manager, store) };
}

function useControlledOperation(sharedVersion: string, operationVersion: string) {
  vi.stubEnv("TAILII_CODEX_APP_SERVER_AUTO_START", "on");
  const fixture = fixtures(async () => ({ data: [], nextCursor: null }), sharedVersion, operationVersion);
  const storage = { state: path.join(fixture.home, "state_5.sqlite"), queue: path.join(fixture.home, "queue_1.sqlite") };
  vi.spyOn(fixture.manager, "archiveServerPids").mockResolvedValue([process.pid]);
  vi.spyOn(archiveState, "resolveArchiveDatabases").mockResolvedValue(storage);
  vi.spyOn(archiveState, "resolveArchiveProcessGroup").mockResolvedValue(storage);
  vi.spyOn(archiveState, "readSpawnEdges").mockReturnValue(new Map());
  vi.spyOn(archiveState, "readArchiveQueue").mockReturnValue([]);
  return fixture;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Codex archive", () => {
  test.each([
    { mode: "paginated", version: "0.177.0", inherited: false, showMissing: true },
    { mode: "paginated", version: "0.176.0", inherited: false, showMissing: false },
    { mode: "paginated", version: "0.177.0", inherited: true, showMissing: false },
    { mode: "legacy", version: "0.177.0", inherited: false, showMissing: false },
  ])("アーカイブの MCP 履歴は保存形式・作成版・継承元を考慮する（$mode, $version, 継承=$inherited）",
    async ({ mode, version, inherited, showMissing }) => {
      const item = { type: "mcpToolCall", id: "call-1", server: "drive", tool: "list",
        status: "completed", arguments: null, result: { content: [] } };
      let file: string;
      const { home, service } = fixtures(async (method, params) => {
        switch (method) {
          case "thread/read":
            return { thread: { id, path: file, historyMode: mode,
              ...((params as { includeTurns?: boolean }).includeTurns ? { turns: [{ id: "turn", items: [item] }] } : {}),
            } };
          case "thread/items/list":
            return { data: [{ turnId: "turn", item }], nextCursor: null };
          default:
            return { data: [], nextCursor: null };
        }
      }, "0.177.3");
      file = rollout(home, id, "archived_sessions", "cli", "MCP");
      const [, ...rest] = fs.readFileSync(file, "utf8").split("\n");
      const meta = { timestamp: stamp, type: "session_meta", payload: { id, source: "cli", cwd: "/repo",
        cli_version: version, history_mode: mode,
        ...(inherited ? { history_base: { thread_id: secondId, end_ordinal_exclusive: 3 } } : {}),
      } };
      fs.writeFileSync(file, [JSON.stringify(meta), ...rest].join("\n"));
      const snapshot = await service.read(id);
      const activities = snapshot.items.flatMap((item) => codexItemToolActivities(item, snapshot.mcpHistory));
      expect(activities).toHaveLength(1);
      expect(activities[0]?.mcpArgumentsMissingFromHistory).toBe(showMissing ? true : undefined);
      expect(activities[0]?.command).toBeUndefined();
    });

  test.each([
    ["0.175.0", "unsupported"],
    ["0.176.0", "unknown"],
    ["0.177.1", "unknown"],
    ["0.177.2", "unknown"],
    ["0.177.3", "unknown"],
    ["0.177.4", "unknown"],
    ["0.178.0", "unknown"],
    ["0.179.0", "unknown"],
    ["0.179.0-rc.1", "unsupported"],
    ["0.180.0", "unknown"],
    ["0.181.0-alpha.8", "unsupported"],
    ["1.0.0", "unknown"],
  ])("共有 App Server %s の版は下限以上の安定版かで判定する", async (version, expected) => {
    const { service } = fixtures(async () => { throw new Error("unexpected RPC"); }, version);
    // 対応候補の版でも、操作専用プロセスを調べるまでは未判定。
    expect(await service.capability()).toBe(expected);
  });

  test.each([
    ["0.177.3-rc.1", "0.177.3", "unsupported"],
    ["0.177.3", "0.177.3-rc.1", "unsupported"],
    ["0.177.3", "0.177.3+other", "unsupported"],
    ["0.177.3", "0.177.3", "supported"],
    ["0.179.0", "0.179.0", "supported"],
    ["0.179.0", "0.177.3", "unsupported"],
    ["0.180.0", "0.180.0", "supported"],
    ["0.180.0", "0.179.0", "unsupported"],
  ])("共有 %s と操作用 %s の initialize の版を接尾辞まで照合する", async (sharedVersion, operationVersion, result) => {
    const { manager, service } = useControlledOperation(sharedVersion, operationVersion);
    const shared = await manager.connectForArchive(false);
    expect(shared?.serverVersion).toBe(sharedVersion);
    shared?.connection.close();
    expect(await service.capability(true)).toBe(result);
  });

  test("同じランチャーから別の版が起動するようになっても、再確認後に以前の対応結果を返さない", async () => {
    const { home, connection, manager, service } = useControlledOperation("0.177.3", "0.177.3");
    const versionFile = path.join(home, "operation-version");
    const readVersion = () => fs.readFileSync(versionFile, "utf8");
    vi.spyOn(manager, "archiveOperationCliVersion").mockImplementation(async () => readVersion());
    const operation = vi.spyOn(manager, "withArchiveOperationServer")
      .mockImplementation((use) => use(connection, readVersion(), home, [process.pid]));
    expect(await service.capability(true)).toBe("supported");
    expect(await service.capability()).toBe("supported");
    const executable = manager.archiveOperationExecutable();
    fs.writeFileSync(versionFile, "0.177.3-rc.1");
    expect(manager.archiveOperationExecutable()).toBe(executable);
    expect(await service.capability(true)).toBe("unsupported");
    expect(operation).toHaveBeenCalledTimes(2);
    expect(await service.capability()).toBe("unknown");
  });

  test("同じランチャーの更新後に始めた確認は、確認中の古い操作用サーバーに合流しない", async () => {
    const { home, manager, service } = useControlledOperation("0.177.3", "0.177.3");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const withOperationServer = manager.withArchiveOperationServer.bind(manager);
    const operation = vi.spyOn(manager, "withArchiveOperationServer").mockImplementation((use) => {
      const first = operation.mock.calls.length === 1;
      return withOperationServer(async (...args) => {
        if (first) {
          started.resolve();
          await release.promise;
        }
        return use(...args);
      });
    });
    const previous = service.capability(true);
    let current: ReturnType<typeof service.capability> | undefined;
    try {
      await Promise.race([started.promise, previous.then(() => { throw new Error("operation server did not start"); })]);
      fs.writeFileSync(path.join(home, "operation-version"), "0.177.3-rc.1");
      current = service.capability(true);
      await vi.waitFor(() => expect(operation).toHaveBeenCalledTimes(2));
      expect(await current).toBe("unsupported");
    } finally {
      release.resolve();
      await Promise.all([previous, current]);
    }
    expect(await previous).toBe("unknown");
    expect(await service.capability()).toBe("unknown");
  });

  test("操作用サーバーの起動後に CLI の版を取得できないと以前の対応結果も破棄する", async () => {
    const { home, manager, service } = useControlledOperation("0.177.3", "0.177.3");
    expect(await service.capability(true)).toBe("supported");
    expect(await service.capability()).toBe("supported");

    const wallClock = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => wallClock() + 61_000);
    const versionFile = path.join(home, "operation-version");
    const withOperationServer = manager.withArchiveOperationServer.bind(manager);
    const operation = vi.spyOn(manager, "withArchiveOperationServer").mockImplementation((use) =>
      withOperationServer(async (...args) => {
        fs.unlinkSync(versionFile);
        return use(...args);
      }));

    expect(await service.capability(true)).toBe("unknown");
    expect(operation).toHaveBeenCalledOnce();
    fs.writeFileSync(versionFile, "0.177.3-rc.1");
    expect(await service.capability()).toBe("unknown");
  });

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

  test("停止中も、索引にあるアーカイブ履歴が欠けていて作業フォルダも読めなければワークツリー参照を確定しない", async () => {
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

  test("索引にだけあって履歴の無い会話は、索引の作業フォルダをワークツリー参照に数える", async () => {
    const home = makeTempDir("codex-archive-index-only");
    const Database = loadNodeSqlite();
    expect(Database).not.toBeNull();
    const db = new Database!(path.join(home, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE backfill_state (id INTEGER, status TEXT);
      INSERT INTO backfill_state VALUES (1, 'complete');
      CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER, cwd TEXT);
    `);
    const file = rollout(home, id, "sessions", "cli", "履歴のある会話");
    db.prepare("INSERT INTO threads VALUES (?, ?, 0, '/repo')").all(id, file);
    // 発話の無いまま終わったスレッドは、索引に行だけ残り履歴が書かれない。
    const missing = path.join(home, "sessions", `rollout-2026-12-12T12-00-00-${secondId}.jsonl`);
    db.prepare("INSERT INTO threads VALUES (?, ?, 0, ?)").all(secondId, missing, cwd);
    // 置き場所のフォルダごと無い行も同じ。
    const missingFolder = path.join(home, "sessions", "2026", "09", "06", `rollout-2026-09-06T12-00-00-${thirdId}.jsonl`);
    db.prepare("INSERT INTO threads VALUES (?, ?, 1, '/repo/elsewhere')").all(thirdId, missingFolder);
    db.close();
    const manager = new CodexAppServerManager({
      codexHome: home,
      connect: async () => { throw Object.assign(new Error("stopped"), { code: "ECONNREFUSED" }); },
    });
    const service = new CodexArchiveService(manager, new CodexSessionStore(home));
    expect(await service.readWorktreeReferences()).toEqual([
      { id, startedCwd: "/repo", cwd: "/repo", archived: false },
      { id: secondId, startedCwd: cwd, cwd, archived: false },
      { id: thirdId, startedCwd: "/repo/elsewhere", cwd: "/repo/elsewhere", archived: true },
    ]);
    // 同じ会話の履歴が別の保存側にあるのに索引が古い場所を指している間は、移動の途中として確定しない。
    rollout(home, secondId, "archived_sessions", "cli");
    await expect(service.readWorktreeReferences()).rejects.toThrow("disagree");
  });

  test("索引の行が指す履歴が実在するのに走査の対象に無ければ、ワークツリー参照を確定しない", async () => {
    const home = makeTempDir("codex-archive-index-outside");
    const Database = loadNodeSqlite();
    expect(Database).not.toBeNull();
    const db = new Database!(path.join(home, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE backfill_state (id INTEGER, status TEXT);
      INSERT INTO backfill_state VALUES (1, 'complete');
      CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER, cwd TEXT);
    `);
    // 履歴の名前の規則に合わないファイルは走査で読まない。中身を確かめていないので、索引の cwd で代えない。
    const outside = path.join(home, "sessions", "imported.jsonl");
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, "{}\n");
    db.prepare("INSERT INTO threads VALUES (?, ?, 0, ?)").all(id, outside, cwd);
    db.close();
    const manager = new CodexAppServerManager({
      codexHome: home,
      connect: async () => { throw Object.assign(new Error("stopped"), { code: "ECONNREFUSED" }); },
    });
    await expect(new CodexArchiveService(manager, new CodexSessionStore(home)).readWorktreeReferences())
      .rejects.toThrow("disagree");
  });

  test("履歴への追記は構成の変化に数えず、履歴の増減は数える", () => {
    const home = makeTempDir("codex-archive-locations");
    const file = rollout(home, id, "sessions", "cli");
    const store = new CodexSessionStore(home);
    const before = store.archiveInventory();
    fs.appendFileSync(file, JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "続き" } }) + "\n");
    const appended = store.archiveInventory();
    expect(appended.generation).not.toBe(before.generation);
    expect(appended.locations).toBe(before.locations);
    rollout(home, secondId, "sessions", "cli");
    expect(store.archiveInventory().locations).not.toBe(before.locations);
  });

  test("走査の途中で履歴に追記されても参照を確定し、履歴が増えたら確定しない", async () => {
    const home = makeTempDir("codex-archive-append-during-scan");
    const file = rollout(home, id, "sessions", "cli");
    const manager = new CodexAppServerManager({
      codexHome: home,
      connect: async () => { throw Object.assign(new Error("stopped"), { code: "ECONNREFUSED" }); },
    });
    // 構成を取る `nth` 回目の直前に、外からの変更を起こす。
    const storeWithChangeBefore = (nth: number, change: () => void): CodexSessionStore => {
      const store = new CodexSessionStore(home);
      const inventory = store.archiveInventory.bind(store);
      let calls = 0;
      store.archiveInventory = (threadId?: string) => {
        calls += 1;
        if (calls === nth) change();
        return inventory(threadId);
      };
      return store;
    };
    const append = (): void => {
      fs.appendFileSync(file, JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "続き" } }) + "\n");
    };
    const expected = [{ id, cwd: "/repo", startedCwd: "/repo", archived: false }];
    // ストアは走査の前後で 2 回、索引との照合はその外側でさらに前後 2 回（計 4 回）構成を取る。最後の照合の直前に
    // 処理中の会話が追記しても（大きさと更新時刻が変わる）、保留にしない。
    expect(await storeWithChangeBefore(2, append).readWorktreeReferences()).toEqual(expected);
    expect(await new CodexArchiveService(manager, storeWithChangeBefore(4, append)).readWorktreeReferences()).toEqual(expected);
    // 履歴が増えたときは、読んでいない会話があるので確定しない。
    await expect(storeWithChangeBefore(2, () => { rollout(home, secondId, "sessions", "cli"); }).readWorktreeReferences())
      .rejects.toThrow("locations changed");
    await expect(new CodexArchiveService(manager, storeWithChangeBefore(4, () => { rollout(home, thirdId, "sessions", "cli"); }))
      .readWorktreeReferences()).rejects.toThrow("references changed");
  });

  test("保存した作業フォルダは、読み方の指紋が違えば使わない", async () => {
    const home = makeTempDir("codex-archive-worktree-memo-fingerprint");
    const directory = makeTempDir("codex-archive-worktree-memo-fingerprint-file");
    const references = (): ReturnType<CodexSessionStore["readWorktreeReferences"]> =>
      new CodexSessionStore(home, undefined, { worktreeCwdMemoFile: codexWorktreeCwdMemoFile(home, directory) })
        .readWorktreeReferences();
    const file = rollout(home, id, "sessions", "cli");
    const expected = { id, cwd: "/repo", startedCwd: "/repo", archived: false };
    expect(await references()).toEqual([expected]);
    // 指紋は、作業フォルダを読み取る関数とクラスの中身から作る（手で上げる番号だけにしない）。
    const readers = worktreeCwdMemoReaders();
    // 履歴を読む本体の 2 つと、一覧などと共用の 3 つ。どれかを材料から外すと、そこを直してもメモが残り続ける。
    expect(readers.map((reader) => (reader as { name: string }).name)).toEqual([
      "strictRolloutCwds", "scanStrictRollout", "rolloutCwdRecord", "readLfLines", "NdjsonLineSplitter",
    ]);
    expect(readers.slice(2)).toEqual([rolloutCwdRecord, readLfLines, NdjsonLineSplitter]);
    const fingerprint = worktreeCwdMemoFingerprint();
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    for (let index = 0; index < readers.length; index += 1) {
      // どの 1 つを外しても変わる = どの 1 つの中身も指紋に効いている。
      expect(worktreeCwdMemoFingerprint(readers.filter((_, other) => other !== index))).not.toBe(fingerprint);
    }
    const before = (line: string): string => line.trim();
    const after = (line: string): string => line.trimEnd();
    expect(worktreeCwdMemoFingerprint([before])).not.toBe(worktreeCwdMemoFingerprint([after]));
    expect(worktreeCwdMemoFingerprint([before])).toBe(worktreeCwdMemoFingerprint([(line: string): string => line.trim()]));
    // ファイルは指紋ごとに分かれる（読み方の違う engine と hub が、互いのメモを上書きし合わない）。
    const memoPath = path.join(directory, `codex-worktree-cwd-${fingerprint.slice(0, 12)}.json`);
    const saved = JSON.parse(fs.readFileSync(memoPath, "utf8")) as { fingerprint: string; entries: Record<string, { cwd: string }> };
    expect(saved.fingerprint).toBe(fingerprint);
    saved.entries[file]!.cwd = "/repo/stale";
    fs.writeFileSync(memoPath, JSON.stringify(saved));
    expect(await references()).toEqual([{ ...expected, cwd: "/repo/stale" }]);
    // 同じ名前でも、別の読み方が書いた中身は使わずに履歴を読み直す。
    fs.writeFileSync(memoPath, JSON.stringify({ ...saved, fingerprint: `${fingerprint}-old` }));
    expect(await references()).toEqual([expected]);
  });

  test("先頭の記録の ID がファイル名と違う・作業フォルダが絶対パスでない履歴は、ワークツリー参照を確定しない", async () => {
    const home = makeTempDir("codex-archive-worktree-meta");
    const file = rollout(home, id, "sessions", "cli");
    const write = (record: Record<string, unknown>): void => {
      fs.writeFileSync(file, JSON.stringify({ timestamp: stamp, ...record }) + "\n");
    };
    const references = (): ReturnType<CodexSessionStore["readWorktreeReferences"]> => new CodexSessionStore(home).readWorktreeReferences();
    write({ type: "session_meta", payload: { id: secondId, source: "cli", cwd: "/repo" } });
    await expect(references()).rejects.toThrow("could not be verified");
    write({ type: "session_meta", payload: { id, source: "cli", cwd: "repo" } });
    await expect(references()).rejects.toThrow("could not be verified");
    write({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { cwd } } });
    await expect(references()).rejects.toThrow("could not be verified");
    write({ type: "session_meta", payload: { id, source: "cli", cwd: "/repo" } });
    expect(await references()).toEqual([{ id, cwd: "/repo", startedCwd: "/repo", archived: false }]);
  });

  test("前の読み方のメモは、しばらく書かれなくなってから消す", () => {
    const home = makeTempDir("codex-archive-worktree-memo-stale");
    const directory = makeTempDir("codex-archive-worktree-memo-stale-file");
    const write = (name: string, ageDays: number): string => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, "{}");
      const seconds = Date.now() / 1_000 - ageDays * 24 * 60 * 60;
      fs.utimesSync(file, seconds, seconds);
      return file;
    };
    const stale = write("codex-worktree-cwd-000000000000.json", 8);
    // engine だけ入れ替えた間、前の読み方の hub はまだこのファイルを使っている。
    const inUse = write("codex-worktree-cwd-111111111111.json", 1);
    const unrelated = write("codex-session-list.json", 30);
    codexWorktreeCwdMemoFile(home, directory);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(inUse)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  test("確定した作業フォルダは保存して次の走査で使い、途中で失敗してもそこまでを残す", async () => {
    const home = makeTempDir("codex-archive-worktree-memo");
    const memoPath = path.join(makeTempDir("codex-archive-worktree-memo-file"), "worktree-cwd.json");
    const references = (): ReturnType<CodexSessionStore["readWorktreeReferences"]> =>
      new CodexSessionStore(home, undefined, { worktreeCwdMemoFile: new ListMemoFile(memoPath, home, "test") })
        .readWorktreeReferences();
    const first = rollout(home, id, "sessions", "cli");
    fs.appendFileSync(first, JSON.stringify({ timestamp: stamp, type: "event_msg",
      payload: { type: "thread_settings_applied", thread_settings: { cwd } } }) + "\n");
    const expected = { id, cwd, startedCwd: "/repo", archived: false };
    expect(await references()).toEqual([expected]);
    // 保存された値を書き換えると、次のプロセス（別のストア）は履歴を読み直さずにその値を返す。
    const saved = JSON.parse(fs.readFileSync(memoPath, "utf8")) as { entries: Record<string, { startedCwd: string; cwd: string }> };
    saved.entries[first]!.startedCwd = "/repo/started-from-memo";
    saved.entries[first]!.cwd = "/repo/from-memo";
    fs.writeFileSync(memoPath, JSON.stringify(saved));
    expect(await references()).toEqual([{ ...expected, startedCwd: "/repo/started-from-memo", cwd: "/repo/from-memo" }]);
    // 履歴が伸びたら読み直す。
    fs.appendFileSync(first, JSON.stringify({ timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "続き" } }) + "\n");
    expect(await references()).toEqual([expected]);
    // 後ろの履歴で失敗しても、そこまでに読めた分は残す（長い走査が途中で切れても続きから始められる）。
    fs.rmSync(memoPath);
    const broken = rollout(home, secondId, "sessions", "cli");
    fs.appendFileSync(broken, "{\n");
    // 1 本で全体が保留になるので、どの会話の履歴で止まったかを例外に残す。
    await expect(references()).rejects.toThrow(secondId);
    expect(Object.keys((JSON.parse(fs.readFileSync(memoPath, "utf8")) as { entries: object }).entries)).toEqual([first]);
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

  test("本文に U+2028 / U+2029 が入った履歴でも、ワークツリー参照を確定する", async () => {
    const { home, store } = fixtures(async () => ({}));
    const file = rollout(home, id, "archived_sessions", "exec");
    // Codex は JSON の文字列の中のこの 2 文字をエスケープせずに書く（JSON.stringify も同じ）。行の区切りとして
    // 読むと 1 件の記録が割れて、1 本の履歴のせいで全ワークツリーの使用状況が確定できなくなる。
    fs.appendFileSync(file, [
      { timestamp: stamp, type: "event_msg", payload: { type: "agent_message", message: "前 中 後" } },
      { timestamp: stamp, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { cwd } } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    expect(fs.readFileSync(file, "utf8")).toContain("前 中 後");
    const expected = [{ id, cwd, startedCwd: "/repo", archived: true }];
    expect(await store.readWorktreeReferences()).toEqual(expected);
    const compressed = `${file}.zst`;
    fs.writeFileSync(compressed, zlib.zstdCompressSync(fs.readFileSync(file)));
    fs.unlinkSync(file);
    expect(await store.readWorktreeReferences()).toEqual(expected);
  });
});
