// with-codex-app-server.mjs が作った一時 HOME で実 CLI とホストのアーカイブ経路を確認する。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [sharedVersion, operationPath, ...extra] = process.argv.slice(2);
const home = process.env.HOME;
assert.match(home ?? "", /^\/tmp\/tcas-[a-zA-Z0-9]{6}$/);
const codexHome = path.join(home, ".codex");
const isolatedBin = path.join(home, ".local", "bin");
const socket = path.join(codexHome, "app-server-control", "app-server-control.sock");
assert.equal(process.env.CODEX_HOME, codexHome);
assert.equal(process.env.TAILII_CODEX_APP_SERVER_HOME, codexHome);
assert.equal(process.env.TAILII_CODEX_APP_SERVER_AUTO_START, "off");
assert.equal(process.env.TAILII_CODEX_APP_SERVER_REPLACE, "off");
assert.equal(process.env.PATH?.split(path.delimiter)[0], isolatedBin);
assert.ok(fs.statSync(socket).isSocket());
assert.match(sharedVersion ?? "", /^\d+\.\d+\.\d+$/);
assert.equal(extra.length, 0);
assert.ok(operationPath === undefined || path.isAbsolute(operationPath));
const sqliteHome = process.env.CODEX_SQLITE_HOME ?? codexHome;
assert.ok(sqliteHome === codexHome || sqliteHome === path.join(home, "sqlite"));

const dist = process.env.ARCHIVE_SMOKE_DIST
  ? pathToFileURL(path.resolve(process.env.ARCHIVE_SMOKE_DIST) + path.sep)
  : new URL("../dist/", import.meta.url);
process.chdir(home);
const load = (name) => import(new URL(name, dist));
const { CodexAppServerManager, listLoadedThreadIds } = await load("codex/codexAppServer.js");
const { resolveArchiveDatabases, resolveArchiveProcessGroup } = await load("codex/codexArchiveState.js");
const { CodexSessionStore } = await load("codex/codexSessionStore.js");
const { codexArchiveHandlers } = await load("engine/handlers/codexArchive.js");
const { conversationHandlers } = await load("engine/handlers/conversation.js");
const { encodeControlMessage } = await load("protocol/encode.js");

// 操作用の stdio サーバーは許可する。共有サーバーの起動は禁止したままにする。
process.env.TAILII_CODEX_APP_SERVER_AUTO_START = "on";
const manager = new CodexAppServerManager({
  codexHome,
  launch: async () => { throw new Error("Smoke must use the runner's shared App Server"); },
});
const store = new CodexSessionStore(codexHome);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await manager.stopArchiveOperationServers();
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

let replies = [];
const background = [];
const context = {
  codexSessionStore: store,
  codexAppServer: manager,
  state: { negotiatedVersion: 2 },
  sessionManager: { list: async () => [] },
  writer: { write: (message) => replies.push(JSON.parse(encodeControlMessage(message))) },
  trackBackground: (task) => background.push(task),
  hubRpc: async () => ({ busy: false, open: false }),
  agySessionStore: null,
  claudeSessionStore: null,
  metadataStore: null,
};
let serial = 0;
async function request(type, fields = {}) {
  const id = `smoke-${++serial}`;
  replies = [];
  const handler = codexArchiveHandlers[type] ?? conversationHandlers[type];
  await handler({ type, id, v: 2, ...fields }, context);
  await Promise.all(background.splice(0));
  const reply = replies.find((message) => message.id === id);
  assert.ok(reply, `No reply for ${type}`);
  assert.notEqual(reply.type, "error", JSON.stringify(reply));
  return reply;
}

const normal = () => request("claude_session_list_request");
const capability = () => request("codex_archive_capability", { start: true });
const change = (conversationId, archived) => request("codex_archive_change", { conversationId, archived });

let providerCalls = 0;
const inputText = "Archive smoke user message";
const outputText = "Archive smoke assistant response";
const provider = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/responses") {
    response.writeHead(404).end();
    return;
  }
  for await (const _ of request) {}
  const id = `fixture-${++providerCalls}`;
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item: { id: `msg_${id}`, role: "assistant", type: "message",
      phase: "final_answer", content: [{ type: "output_text", text: outputText }] } },
    { type: "response.completed", response: { id, usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 } } },
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end();
});

async function seed(connection, text) {
  const { thread } = await connection.request("thread/start", { cwd: home });
  assert.equal(thread.modelProvider, "local_smoke");
  const completed = [];
  const unsubscribe = connection.onNotification(({ method, params }) => {
    if (method === "turn/completed" && params?.threadId === thread.id) completed.push(params.turn);
  });
  try {
    const { turn } = await connection.request("turn/start", {
      threadId: thread.id, input: [{ type: "text", text, text_elements: [] }],
    });
    for (let attempt = 0; attempt < 200 && !completed.some(({ id }) => id === turn.id); attempt++) await delay(50);
    const result = completed.find(({ id }) => id === turn.id);
    assert.equal(result?.status, "completed", JSON.stringify(result));
    return thread.id;
  } finally {
    unsubscribe();
  }
}

async function run() {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  fs.writeFileSync(path.join(codexHome, "config.toml"), `
model = "gpt-5.5"
model_provider = "local_smoke"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[features]
plugins = false
[model_providers.local_smoke]
name = "Local archive smoke"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`);

  const shared = await manager.connectForArchive(false);
  try {
    assert.equal(shared?.serverVersion, sharedVersion);
    assert.equal(fs.realpathSync(shared.serverHome), fs.realpathSync(codexHome));
    const pids = await manager.archiveServerPids();
    assert.equal(pids?.length, 1);
    const sharedStorage = await resolveArchiveDatabases(pids[0]);
    const isolatedStorage = (dir) => ({
      state: path.join(fs.realpathSync(dir), "state_5.sqlite"),
      queue: path.join(fs.realpathSync(dir), "queue_1.sqlite"),
    });
    assert.deepEqual(sharedStorage, isolatedStorage(sqliteHome));
    const loaded = () => listLoadedThreadIds(shared.connection);
    const locate = (conversationId) => request("codex_archive_state", { conversationId });
    const [parent, child] = await manager.withArchiveOperationServer(async (connection, version) => {
      assert.equal(version, sharedVersion);
      return [await seed(connection, inputText), await seed(connection, "Archive smoke child message")];
    });

    if (operationPath !== undefined) {
      const original = await normal();
      assert.equal(original.codexArchiveCapability, "unknown");
      assert.equal((await capability()).capability, "supported");
      assert.equal((await normal()).codexArchiveCapability, "supported");
      const cliVersion = execFileSync(operationPath, ["--version"], { encoding: "utf8" }).trim();
      assert.match(cliVersion, /^codex-cli \d+\.\d+\.\d+$/);
      const operationVersion = cliVersion.split(" ").at(-1);
      assert.notEqual(operationVersion, sharedVersion);
      const bin = path.join(home, "operation-bin");
      fs.mkdirSync(bin);
      fs.symlinkSync(operationPath, path.join(bin, "codex"));
      process.env.PATH = bin + path.delimiter + process.env.PATH;
      await manager.withArchiveOperationServer(async (_connection, version) => assert.equal(version, operationVersion));
      const before = await normal();
      assert.equal(before.codexArchiveCapability, "unknown");
      assert.equal((await capability()).capability, "unsupported");
      assert.equal((await change(parent, true)).result, "unknown");
      const after = await normal();
      assert.equal(after.codexArchiveCapability, "unknown");
      const parentRow = (list) => list.claudeSessions.find(({ sessionId }) => sessionId === parent);
      assert.ok(parentRow(original));
      assert.deepEqual(parentRow(before), parentRow(original));
      assert.deepEqual(parentRow(after), parentRow(original));
      assert.equal((await locate(parent)).archiveState, "active");
      assert.deepEqual(await manager.archiveServerPids(), pids);
      const stillShared = await manager.connectForArchive(false);
      try { assert.equal(stillShared?.serverVersion, sharedVersion); }
      finally { stillShared?.connection.close(); }
      console.log(`PASS ${sharedVersion} shared / ${operationVersion} operation: prior support invalidated, explicit probe unsupported, passive list unknown, conversation and shared server unchanged`);
      return;
    }

    assert.equal((await capability()).capability, "supported");
    const original = (await normal()).claudeSessions.find(({ sessionId }) => sessionId === parent);
    assert.ok(original?.contentCheckpoint?.id);
    const originalItems = await manager.readStoredThreadItems(parent, Date.now() + 10_000);
    assert.ok(originalItems?.some(({ type }) => type === "userMessage"));
    assert.ok(originalItems.some(({ type }) => type === "agentMessage"));
    const callsBeforeArchive = providerCalls;

    await manager.withArchiveOperationServer(async (owner, _version, _home, pids) => {
      await owner.request("thread/resume", { threadId: parent });
      assert.ok((await listLoadedThreadIds(owner)).includes(parent));
      console.log(`External writer ready in operation process ${pids[0]} (HOME ${home})`);
      assert.deepEqual(await loaded(), []);
      assert.equal((await change(parent, true)).result, "open");
      assert.equal((await locate(parent)).archiveState, "active");
      assert.ok((await listLoadedThreadIds(owner)).includes(parent));
    });
    console.log("PASS external writer: archive blocked, owner and stored thread remain");

    const index = new DatabaseSync(sharedStorage.state);
    const queue = new DatabaseSync(sharedStorage.queue);
    try {
      // 実 CLI が保存した子会話の起点と SQLite の辺を同じ内容にそろえる。
      const indexed = index.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(child);
      assert.ok(indexed);
      const rollout = fs.realpathSync(indexed.rollout_path);
      assert.ok(rollout.startsWith(path.join(fs.realpathSync(codexHome), "sessions") + path.sep));
      const contents = fs.readFileSync(rollout, "utf8");
      const end = contents.indexOf("\n");
      const meta = JSON.parse(contents.slice(0, end));
      assert.equal(meta.type, "session_meta");
      const source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
      meta.payload.source = source;
      fs.writeFileSync(rollout, JSON.stringify(meta) + contents.slice(end));
      index.prepare("UPDATE threads SET source = ? WHERE id = ?").run(JSON.stringify(source), child);
      index.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run(parent, child, "closed");
      const resumed = await shared.connection.request("thread/resume", { threadId: child });
      assert.equal(resumed.thread.id, child);
      assert.deepEqual(await loaded(), [child]);
      assert.equal((await change(parent, true)).result, "open");
      assert.equal((await locate(parent)).archiveState, "active");
      assert.deepEqual(await loaded(), [child]);
      await shared.connection.request("thread/archive", { threadId: child });
      assert.deepEqual(await loaded(), []);

      // アーカイブ済みの子会話はロードせず、実 CLI のキュー DB へ永続キューを作る。
      const queueId = "archive-smoke-queue";
      queue.prepare("INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)").run(queueId, child, "{}", 0, Date.now(), Date.now());
      assert.equal((await change(parent, true)).result, "busy");
      assert.equal((await locate(parent)).archiveState, "active");
      assert.equal((await locate(child)).archiveState, "archived");
      assert.equal(queue.prepare("SELECT thread_id FROM queued_items WHERE id = ?").get(queueId)?.thread_id, child);
      queue.prepare("DELETE FROM queued_items WHERE id = ?").run(queueId);
      index.prepare("DELETE FROM thread_spawn_edges WHERE child_thread_id = ?").run(child);
    } finally {
      queue.close();
      index.close();
    }
    console.log("PASS descendants: shared loaded child and archived child's persisted queue protected");

    assert.equal((await change(parent, true)).result, "changed");
    assert.ok(!(await normal()).claudeSessions.some(({ sessionId }) => sessionId === parent));
    const archived = (await request("codex_archive_list")).conversations.find(({ sessionId }) => sessionId === parent);
    assert.deepEqual(archived?.contentCheckpoint, original.contentCheckpoint);
    const history = await request("codex_archive_history", { conversationId: parent });
    assert.deepEqual(history.contentCheckpoint, original.contentCheckpoint);
    assert.ok(JSON.stringify(history.lines).includes(inputText));
    assert.ok(JSON.stringify(history.lines).includes(outputText));
    assert.deepEqual(await manager.readStoredThreadItems(parent, Date.now() + 10_000), originalItems);

    assert.equal((await change(parent, false)).result, "changed");
    const restored = (await normal()).claudeSessions.find(({ sessionId }) => sessionId === parent);
    assert.deepEqual(restored?.contentCheckpoint, original.contentCheckpoint);
    assert.deepEqual(await manager.readStoredThreadItems(parent, Date.now() + 10_000), originalItems);
    assert.deepEqual(await loaded(), []);
    assert.equal(providerCalls, callsBeforeArchive);
    console.log("PASS round trip: ID, complete history and unread checkpoint unchanged without loading a thread");

    const different = path.join(home, "different-sqlite");
    fs.mkdirSync(different);
    assert.equal((await normal()).codexArchiveCapability, "supported");
    process.env.CODEX_SQLITE_HOME = different;
    try {
      await manager.withArchiveOperationServer(async (_connection, _version, _home, operationPids) => {
        assert.deepEqual(await resolveArchiveProcessGroup(operationPids), isolatedStorage(different));
      });
      // 既存の対応判定がキャッシュされていても、操作直前の照合で拒否する。
      assert.equal((await change(parent, true)).result, "unknown");
      assert.equal((await normal()).codexArchiveCapability, "unknown");
      assert.equal((await locate(parent)).archiveState, "active");
      assert.equal((await capability()).capability, "unsupported");
    } finally {
      if (sqliteHome === codexHome) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = sqliteHome;
    }
    console.log(`PASS SQLite storage: same ${sqliteHome === codexHome ? "default" : "overridden"} directory accepted, different directory rejected`);
  } finally {
    shared?.connection.close();
  }
}

try {
  await run();
} finally {
  provider.closeAllConnections();
  provider.close();
}
