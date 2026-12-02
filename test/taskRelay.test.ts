import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { connectHubSocket, type HubLink } from "../src/hub/hubClient.js";
import { shouldHubExitNaturally, startHubSocket } from "../src/hub/hubDaemon.js";
import { decodeHubClientLine, decodeHubServerLine, encodeHubMessage, type HubClientMessage, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { TaskHubRelay } from "../src/hub/taskRelay.js";
import { decodeControlMessage } from "../src/protocol.js";
import { taskFailureResponse, type TaskQueueRequest } from "../src/protocol/taskMessages.js";
import { ClaudeSessionStore } from "../src/sessions/claudeSessionStore.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { TaskStore } from "../src/tasks/store.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok, startEngine } from "./helpers.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const context = { origin: "app" as const, requestId: "put" };
const putRequest = { v: 1, type: "task_put", id: "put", task: { cwd: projectA.path, prompt: "タスクを開始" } } as const;
const getList = (id: string, watch?: boolean): TaskQueueRequest => ({ v: 1, type: "task_list_request", id, watch });
const wrap = (payload: TaskQueueRequest): Extract<HubClientMessage, { type: "task_queue_request" }> =>
  ({ type: "task_queue_request", id: `rpc-${payload.id}`, payload });
const opened: TaskQueue[] = [];

async function open(relay: TaskHubRelay, store = taskMemoryStore(), resolveProject = async (_cwd: string) => projectA) {
  const queue = await TaskQueue.open({
    store, resolveProject, onChanged: () => relay.changed(), onSessionIndexChanged: (index) => relay.updateIndex(index),
    clock: { ...systemTaskClock, now: () => Date.now() },
  });
  relay.attach(queue);
  opened.push(queue);
  return queue;
}

afterEach(async () => {
  for (const queue of opened.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(20);
  }
  vi.useRealTimers();
});

describe("hub のタスク管理中継", () => {
  it("内部封筒と購読を往復し、誤った向きの payload を拒否する", () => {
    expect(decodeHubClientLine(encodeHubMessage(wrap(putRequest)))).toEqual(wrap(putRequest));
    const command = { ...wrap(putRequest), origin: "command" as const };
    expect(decodeHubClientLine(encodeHubMessage(command))).toEqual(command);
    expect(decodeHubClientLine(JSON.stringify({ ...command, origin: "unknown" }))).toBeNull();
    const resume = { type: "task_queue_watch", enabled: true } as const;
    expect(decodeHubClientLine(encodeHubMessage(resume))).toEqual(resume);
    const reply = { type: "task_queue_response", id: "rpc", payload: { type: "task_action_result", id: "a", v: 2, ok: false, error: "not_found" } } as const;
    expect(decodeHubServerLine(encodeHubMessage(reply))).toEqual(reply);
    expect(decodeHubServerLine(encodeHubMessage({ type: "task_queue_changed" }))).toEqual({ type: "task_queue_changed" });
    expect(decodeHubClientLine(JSON.stringify({ type: "task_queue_request", id: "bad", payload: reply.payload }))).toBeNull();
    expect(decodeHubServerLine(JSON.stringify({ type: "task_queue_response", id: "bad", payload: putRequest }))).toBeNull();
  });

  it("Bot の内部要求も下書きの新規登録以外は受け付けない", async () => {
    const relay = new TaskHubRelay();
    const queue = await open(relay);
    const replies: HubServerMessage[] = [];
    const write = (line: string) => { replies.push(decodeHubServerLine(line)!); };
    await relay.handle({}, write, { ...wrap(getList("list")), origin: "bot" });
    await relay.handle({}, write, { ...wrap(putRequest), origin: "bot" });
    expect(replies.map((message) => message.type === "task_queue_response" ? message.payload : null))
      .toEqual([taskFailureResponse(getList("list"), "bot_task_operation_denied"), taskFailureResponse(putRequest, "bot_task_operation_denied")]);
    expect(await queue.list(context, projectA.path)).toMatchObject({ tasks: [] });
  });

  it("遅い一覧が返っても解除済み・切断済みの購読を復活させない", async () => {
    const relay = new TaskHubRelay();
    let resolve!: (project: typeof projectA) => void;
    await open(relay, taskMemoryStore(), () => new Promise((done) => { resolve = done; }));
    const makeWrite = () => vi.fn((_line: string) => {});
    const watch = makeWrite(), disconnected = makeWrite(), active = makeWrite();
    const first = {}, second = {}, third = {};
    const slow = relay.handle(first, watch, wrap({ v: 1, type: "task_list_request", id: "slow", cwd: projectA.path, watch: true }));
    await relay.handle(first, watch, wrap(getList("off", false)));
    await relay.handle(second, disconnected, wrap(getList("disconnected", true)));
    await relay.handle(third, active, wrap(getList("active", true)));
    relay.disconnect(second);
    resolve(projectA);
    await slow;
    relay.changed();
    const changed = (write: ReturnType<typeof makeWrite>) => write.mock.calls.map(([line]) => decodeHubServerLine(line))
      .filter((line) => line?.type === "task_queue_changed").length;
    expect([changed(watch), changed(disconnected), changed(active)]).toEqual([0, 0, 1]);
  });

  it("連続した保存をまとめて購読者だけへ通知する", async () => {
    vi.useFakeTimers();
    const relay = new TaskHubRelay();
    const queue = await open(relay);
    const received: HubServerMessage[] = [];
    const write = (line: string) => { received.push(decodeHubServerLine(line)!); };
    await relay.handle({}, write, wrap(getList("subscribe", true)));
    await queue.put(context, putRequest);
    await queue.setSettings({ ...context, requestId: "settings" }, { globalLimit: 3 });
    await vi.advanceTimersByTimeAsync(99);
    expect(received.filter((message) => message.type === "task_queue_changed")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(received.filter((message) => message.type === "task_queue_changed")).toHaveLength(1);
  });

  it("起動時刻の先の待機や再試行がある間は hub を延命し、自己確認・保留・下書きだけなら解除する", async () => {
    const relay = new TaskHubRelay();
    const idleHub = { clientCount: 0, hasPendingQuestions: false, hasInjectionsInFlight: false,
      hasCodexTurnsInFlight: false, hasApiAgentTurnsInFlight: false, openAgySessionCount: 0, hasAgyTurnsInFlight: false };
    const idle = await open(relay, taskMemoryStore([
      task("draft", { status: "draft" }),
      task("review", { status: "attention", attention: { code: "self_review", sinceMs: 1 } }),
      task("held", { status: "deferred", reason: { code: "held" } }),
    ]));
    expect(shouldHubExitNaturally(idleHub, 0, true, idle)).toBe(true);
    expect(shouldHubExitNaturally(idleHub, 0, false, idle)).toBe(false);
    // 待たずに走らせた仕事（自動終了した会話の worktree の片付けなど）が残っている間は終わらない。
    expect(shouldHubExitNaturally(idleHub, 0, true, idle, true)).toBe(false);
    expect(shouldHubExitNaturally({ ...idleHub, openAgySessionCount: 1 }, 0, true, idle)).toBe(false);
    expect(shouldHubExitNaturally({ ...idleHub, hasAgyTurnsInFlight: true }, 0, true, idle)).toBe(false);
    for (const live of [
      task("future", { notBeforeMs: Date.now() + 60_000 }),
      task("retry", { status: "deferred", reason: { code: "retry_wait", values: { atMs: Date.now() + 60_000 } } }),
      task("question", { status: "attention", attention: { code: "question", sinceMs: 1 } }),
      task("starting", { status: "starting" }), task("running", { status: "running" }),
    ]) {
      const busy = await open(relay, taskMemoryStore([live]));
      expect(shouldHubExitNaturally(idleHub, 0, true, busy)).toBe(false);
    }
  });

  it("実ソケットで要求・返信を中継し、切断時に購読を解く", async () => {
    const relay = new TaskHubRelay();
    await open(relay);
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("task-socket-heartbeat"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
    });
    const socketPath = path.join(os.homedir(), "task-hub.sock");
    const server = await startHubSocket({ hub, taskRelay: relay, socketPath, version: "test" });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const received: HubServerMessage[] = [];
    let supportsExclusiveTags: boolean | undefined;
    const detach = vi.spyOn(relay, "disconnect");
    try {
      link.onMessage = (message) => received.push(message);
      link.onReconnect = (hello) => {
        supportsExclusiveTags = hello.supportsExclusiveTags;
        link.send(wrap(getList("socket", true)));
      };
      await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "task_queue_response", id: "rpc-socket" })));
      expect(supportsExclusiveTags).toBe(true);
      relay.changed();
      await vi.waitFor(() => expect(received).toContainEqual({ type: "task_queue_changed" }));
      link.close();
      await vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(1));
    } finally {
      link.close();
      await server?.close();
      hub.close();
    }
  });
});

function startRelayEngine(link: HubLink) {
  return startEngine({ hubLink: link, sessionManager: new TmuxSessionManager({
    runner: new MockTmuxRunner(() => ok("")).runner,
  }) });
}

describe("engine のタスク管理中継", () => {
  it("内容に生の U+2028 / U+2029 がある登録を割らずに中継し、読めない要求には失敗を返す", async () => {
    const requests: Extract<HubClientMessage, { type: "task_queue_request" }>[] = [];
    const link: HubLink = { onMessage: null, onReconnect: null, send: (message) => {
      if (message.type === "task_queue_request") {
        requests.push(message);
        const { id, payload } = message;
        queueMicrotask(() => link.onMessage?.({ type: "task_queue_response", id, payload: taskFailureResponse(payload, "invalid_cwd") }));
      }
      return true;
    }, close: () => {} };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      link.onReconnect?.({ bootId: "new", disconnectedAtMs: null, taskQueue: true });
      const prompt = "一行目\u2028二行目\u2029三行目";
      // Swift の JSONEncoder と同じく、U+2028 / U+2029 をエスケープせずに送る。
      engine.writeLine(JSON.stringify({ ...putRequest, task: { ...putRequest.task, prompt } }));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ id: "put", error: "invalid_cwd" });
      expect(requests[0]?.payload).toMatchObject({ type: "task_put", task: { prompt } });

      engine.writeLine(JSON.stringify({ ...putRequest, id: "bad", task: { ...putRequest.task, kind: "unknown" } }));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ id: "bad", ok: false, error: "invalid_task" });
      expect(requests).toHaveLength(1);
    } finally {
      await engine.teardown();
    }
  });

  it("旧 hub に再接続した場合も検証の指定と解除を黙って落とさない", async () => {
    const requests: Extract<HubClientMessage, { type: "task_queue_request" }>[] = [];
    const link: HubLink = { onMessage: null, onReconnect: null, send: (message) => {
      if (message.type === "task_queue_request") {
        requests.push(message);
        const { id, payload } = message;
        queueMicrotask(() => link.onMessage?.({ type: "task_queue_response", id, payload: taskFailureResponse(payload, "invalid_cwd") }));
      }
      return true;
    }, close: () => {} };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      const verified = { ...putRequest, task: { ...putRequest.task, verificationPresetId: "codex", confirmation: "none" } };
      link.onReconnect?.({ bootId: "new", disconnectedAtMs: null, taskQueue: true, taskCommand: true });
      engine.writeLine(JSON.stringify(verified));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ error: "invalid_cwd" });
      link.onDisconnect?.();
      link.onReconnect?.({ bootId: "old", disconnectedAtMs: Date.now(), taskQueue: true });
      for (const verificationPresetId of ["codex", null]) {
        engine.writeLine(JSON.stringify({ ...verified, task: { ...verified.task, verificationPresetId } }));
        expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ error: "task_automation_unsupported" });
      }
      expect(requests).toHaveLength(1);
    } finally {
      await engine.teardown();
    }
  });

  it("同じ engine が旧 hub に再接続してもタグの設定や解除を転送しない", async () => {
    const requests: Extract<HubClientMessage, { type: "task_queue_request" }>[] = [];
    const link: HubLink = { onMessage: null, onReconnect: null, send: (message) => {
      if (message.type === "task_queue_request") {
        requests.push(message);
        const { id, payload } = message;
        queueMicrotask(() => link.onMessage?.({ type: "task_queue_response", id, payload: taskFailureResponse(payload, "invalid_cwd") }));
      }
      return true;
    }, close: () => {} };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      const tagged = { ...putRequest, task: { ...putRequest.task, exclusiveTag: "simulator" } };
      const schedule = { type: "task_schedule_put", v: 1, id: "clear", scheduleId: "schedule-1", schedule: { exclusiveTag: null } };
      const hello = { bootId: "new", disconnectedAtMs: null, taskQueue: true, supportsExclusiveTags: true };
      link.onReconnect?.(hello);
      engine.writeLine(JSON.stringify(tagged));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ error: "invalid_cwd" });
      expect(requests).toHaveLength(1);

      link.onDisconnect?.();
      link.onReconnect?.({ bootId: "old", disconnectedAtMs: Date.now(), taskQueue: true });
      engine.writeLine(JSON.stringify(tagged));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ error: "exclusive_tags_unsupported" });
      engine.writeLine(JSON.stringify(schedule));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_schedule_result"))).toMatchObject({ error: "exclusive_tags_unsupported" });
      expect(requests).toHaveLength(1);
      engine.writeLine(JSON.stringify(putRequest));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_put_result"))).toMatchObject({ error: "invalid_cwd" });
      expect(requests).toHaveLength(2);
    } finally {
      await engine.teardown();
    }
  });

  it("一覧・詳細の期限は短く、変更の返事は 5 秒を過ぎても受け取る", async () => {
    const requests: Extract<HubClientMessage, { type: "task_queue_request" }>[] = [];
    const link: HubLink = { onMessage: null, onReconnect: null, send: (message) => {
      if (message.type === "task_queue_request") requests.push(message);
      return true;
    }, close: () => {} };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      vi.useFakeTimers();
      engine.writeLine(JSON.stringify(getList("read")));
      engine.writeLine(JSON.stringify({ type: "task_action", v: 1, id: "cancel", taskId: "work", action: "cancel" }));
      await vi.advanceTimersByTimeAsync(5_001);
      expect(requests).toHaveLength(2);
      expect(decodeControlMessage(await engine.lines.nextOfType("task_list_response"))).toMatchObject({ id: "read", error: "unavailable" });
      const cancel = requests.find((request) => request.payload.id === "cancel")!;
      link.onMessage?.({ type: "task_queue_response", id: cancel.id,
        payload: { type: "task_action_result", v: 1, id: "cancel", ok: true, taskId: "work" } });
      expect(decodeControlMessage(await engine.lines.nextOfType("task_action_result"))).toMatchObject({ id: "cancel", ok: true });
    } finally {
      vi.useRealTimers();
      await engine.teardown();
    }
  });

  it("現在と過去の会話一覧に taskId を載せ、片付けた後は省略する", async () => {
    const relay = new TaskHubRelay();
    const current = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const past = "11111111-2222-3333-4444-555555555555";
    const name = "s-tsk1234567890123456";
    const queue = await open(relay, taskMemoryStore([task("work", {
      status: "completed", endedAtMs: Date.now(), sessionName: name, sessionId: current, previousSessionIds: [past],
    })]));
    const projects = makeTempDir("task-history");
    const slug = path.join(projects, "-tmp-proj");
    fs.mkdirSync(slug);
    fs.writeFileSync(path.join(slug, `${past}.jsonl`),
      '{"type":"user","cwd":"/tmp/proj","message":{"content":"過去の会話"}}\n');
    const metadata = makeTempStore();
    metadata.put({ name, cwd: "/tmp/proj", createdAt: 0, providerSessionId: current });
    const client = {};
    const sendToHub = vi.fn(() => true);
    const link: HubLink = { onMessage: null, onReconnect: null, send: sendToHub, close: () => relay.disconnect(client) };
    const manager = new TmuxSessionManager({ store: metadata,
      runner: new MockTmuxRunner((args) => ok(args[0] === "ls" ? `${name}\n` : "")).runner });
    const engine = startEngine({ hubLink: link, sessionManager: manager, metadataStore: metadata, claudeSessionStore: new ClaudeSessionStore(projects) });
    try {
      await engine.lines.nextOfType("channel_hello");
      link.onReconnect?.({ bootId: "new", disconnectedAtMs: null, taskQueue: true });
      sendToHub.mockClear();
      async function fetchRows() {
        engine.writeLine('{"type":"session_list_request","id":"live","v":1}');
        const live = decodeControlMessage(await engine.lines.nextOfType("session_list_response"));
        engine.writeLine('{"type":"claude_session_list_request","id":"history","v":1}');
        const history = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response"));
        return { live, history };
      }
      const before = await fetchRows();
      expect(before.live).not.toHaveProperty("sessions.0.taskId");
      expect(before.history).not.toHaveProperty("claudeSessions.0.taskId");
      expect(sendToHub).not.toHaveBeenCalled();
      relay.connectIndex(client, (line) => link.onMessage?.(decodeHubServerLine(line)!));
      sendToHub.mockClear();
      expect(await fetchRows()).toMatchObject({
        live: { sessions: [{ name, taskId: "work" }] },
        history: { claudeSessions: [{ sessionId: past, taskId: "work" }] },
      });
      expect((await queue.action({ origin: "app", requestId: "archive" }, "work", "archive")).ok).toBe(true);
      const after = await fetchRows();
      expect(after.live).not.toHaveProperty("sessions.0.taskId");
      expect(after.history).not.toHaveProperty("claudeSessions.0.taskId");
      expect(queue.sessionIndex().codexSandboxScopes).toBeUndefined();
      expect(sendToHub).not.toHaveBeenCalled();
    } finally {
      await engine.teardown();
    }
  });

  it("繰り返しの登録・一覧・削除を engine から hub に往復する", async () => {
    const relay = new TaskHubRelay();
    const store = new TaskStore({ dir: makeTempDir("task-recurring-relay") });
    const queue = await TaskQueue.open({ store, resolveProject: async () => projectA });
    opened.push(queue);
    relay.attach(queue);
    const client = {};
    const link: HubLink = { onMessage: null, onReconnect: null, close: () => relay.disconnect(client), send: (message) => {
      if (message.type === "task_queue_request") {
        const request = decodeHubClientLine(encodeHubMessage(message));
        if (request?.type === "task_queue_request") {
          void relay.handle(client, (line) => link.onMessage?.(decodeHubServerLine(line)!), request);
        }
      }
      return true;
    } };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ v: 2, type: "task_schedule_put", id: "recurring-put",
        schedule: { cwd: projectA.path, prompt: "定期確認", rule: { frequency: "monthly", day: 31, hour: 9, minute: 15 } } }));
      const put = decodeControlMessage(await engine.lines.nextOfType("task_schedule_result"));
      expect(put).toMatchObject({ id: "recurring-put", ok: true, schedule: { title: "定期確認" } });
      if (put.type !== "task_schedule_result" || !put.ok) throw new Error("繰り返しを登録できない");
      engine.writeLine(JSON.stringify({ v: 2, type: "task_list_request", id: "recurring-list", cwd: projectA.path }));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_list_response")))
        .toMatchObject({ id: "recurring-list", ok: true, schedules: [{ id: put.scheduleId }] });
      engine.writeLine(JSON.stringify({ v: 2, type: "task_schedule_remove", id: "recurring-remove", scheduleId: put.scheduleId }));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_schedule_result")))
        .toMatchObject({ id: "recurring-remove", ok: true, scheduleId: put.scheduleId });
      expect(await store.readSchedules()).toEqual([]);
    } finally {
      await engine.teardown();
    }
  });

  it("能力を広告し、6 つの操作を転送して watch 中だけ通知を渡す", async () => {
    const relay = new TaskHubRelay();
    const store = taskMemoryStore();
    await open(relay, store);
    const client = {};
    const requests: HubClientMessage[] = [];
    const link: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        requests.push(message);
        const wire = decodeHubClientLine(encodeHubMessage(message));
        if (wire?.type === "task_queue_request" || wire?.type === "task_queue_watch") {
          void relay.handle(client, (line) => link.onMessage?.(decodeHubServerLine(line)!), wire);
        }
        return true;
      },
      close: () => relay.disconnect(client),
    };
    const engine = startRelayEngine(link);
    const send = (message: object) => engine.writeLine(JSON.stringify({ v: 1, ...message }));
    const next = async (type: string) => decodeControlMessage(await engine.lines.nextOfType(type));
    try {
      expect(await next("channel_hello")).toMatchObject({ taskQueue: 1 });
      send({ ...putRequest, origin: "bot" });
      const put = await next("task_put_result");
      expect(put).toMatchObject({ id: "put", ok: true, task: { createdBy: "app", requestId: "put" } });
      const taskId = store.tasks[0]!.id;
      send({ type: "task_detail_request", id: "detail", taskId });
      expect(await next("task_detail_response")).toMatchObject({ id: "detail", ok: true, task: { prompt: putRequest.task.prompt } });
      send({ type: "task_list_request", id: "on", watch: true });
      expect(await next("task_list_response")).toMatchObject({ id: "on", ok: true, tasks: [] });
      relay.changed();
      expect(await next("task_changed")).toMatchObject({ type: "task_changed" });
      relay.disconnect(client);
      link.onReconnect?.({ bootId: "new", disconnectedAtMs: Date.now() });
      expect(await next("task_changed")).toMatchObject({ type: "task_changed" });
      expect(requests).toContainEqual({ type: "task_queue_watch", enabled: true });
      send({ type: "task_reorder", id: "reorder", ids: [taskId] });
      expect(await next("task_reorder_result")).toMatchObject({ id: "reorder", ok: true });
      send({ type: "task_action", id: "hold", taskId, action: "hold" });
      expect(await next("task_action_result")).toMatchObject({ id: "hold", ok: true, task: { status: "deferred" } });
      send({ type: "task_settings_set", id: "settings", patch: { paused: true } });
      expect(await next("task_settings_result")).toMatchObject({ id: "settings", ok: true, settings: { paused: true } });
      send({ type: "task_list_request", id: "off", watch: false });
      expect(await next("task_list_response")).toMatchObject({ id: "off", ok: true });
      relay.changed();
      link.onMessage?.({ type: "task_queue_changed" });
      await expect(engine.lines.nextOfType("task_changed", 30)).rejects.toThrow("timeout");
      const notice = { type: "task_notification", v: 1, id: "summary", session: "", kind: "task_summary",
        taskReason: "queue_ended", title: "タスクのまとめ", body: "1 件完了" } as const;
      link.onMessage?.(decodeHubServerLine(encodeHubMessage({ type: "task_notification", payload: notice }))!);
      expect(await next("task_notification")).toEqual({ ...notice, v: 2 });
    } finally {
      await engine.teardown();
    }
  });

  it("hub に届かない要求と CLI のタスク管理要求に unavailable を返す", async () => {
    const link: HubLink = { onMessage: null, onReconnect: null, send: vi.fn(() => false), close: () => {} };
    const engine = startRelayEngine(link);
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify(getList("unavailable")));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_list_response"))).toMatchObject({
        id: "unavailable", ok: false, error: "unavailable",
      });
      engine.writeLine('{"type":"channel_hello","v":1,"maxVersion":2,"clientKind":"cli"}');
      engine.writeLine(JSON.stringify(getList("cli", true)));
      expect(decodeControlMessage(await engine.lines.nextOfType("task_list_response"))).toMatchObject({
        id: "cli", ok: false, error: "unavailable",
      });
      expect(vi.mocked(link.send).mock.calls.filter(([message]) => message.type === "task_queue_request")).toHaveLength(1);
    } finally {
      await engine.teardown();
    }
  });
});
