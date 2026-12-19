// apiAgentIntegration.test.ts — API 作業のワイヤー（golden）・メタデータ・SessionBackend・hub への合流のテスト。

import { describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeControlMessage, encodeControlMessage, ProtocolDecodeError, type ControlMessage, type SessionInfo } from "../src/protocol.js";
import { decodeHubClientLine, decodeHubServerLine, encodeHubMessage, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { CompositeSessionBackend, type SessionBackend } from "../src/backend/sessionBackend.js";
import { ApiAgentSessionBackend, ApiAgentUnsupportedError } from "../src/backend/apiAgentBackend.js";
import { ApiAgentSessionStore } from "../src/apiAgent/sessionState.js";
import { ApiAgentRejectedError } from "../src/apiAgent/config.js";
import { SessionHub, type ApiAgentHubCallbacks, type ApiAgentHubRuntime } from "../src/hub/sessionHub.js";
import { reaperTick } from "../src/hub/reaper.js";
import { writeHeartbeat, listHeartbeatSessions } from "../src/sessions/heartbeat.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const CONV = "7b2c6a3f-ba60-45fd-89ae-cba51afaf7dc";
const CONFIG = { model: "claude-haiku-5-5", permissionMode: "default" as const, budget: { turnUsd: 0.5, conversationUsd: 5, maxTurns: 20 } };
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("ワイヤー（api-agent）", () => {
  test("golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = readFileSync(join(repoRoot, "protocol", "api-agent-v1.ndjson"), "utf8").split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
  });

  test("session_start: executionRoute が api 以外は端末（従来）。api なら apiAgent 必須・キー本体は受け付けない", () => {
    const base = { type: "session_start", v: 2, id: "r", cwd: "/w", name: "cs-a" };
    expect(decodeControlMessage(JSON.stringify({ ...base, executionRoute: "future" }))).toEqual(base);
    expect(() => decodeControlMessage(JSON.stringify({ ...base, executionRoute: "api" }))).toThrow(ProtocolDecodeError);
    expect(() => decodeControlMessage(JSON.stringify({ ...base, executionRoute: "api",
      apiAgent: { ...CONFIG, keySource: { mode: "custom", apiKey: "sk-ant-api03-xxxxxxxxxxxxxxxx" } } }))).toThrow(ProtocolDecodeError);
    expect(() => decodeControlMessage(JSON.stringify({ ...base, executionRoute: "api",
      apiAgent: { ...CONFIG, permissionMode: "bypassPermissions" } }))).toThrow(ProtocolDecodeError);
  });

  test("auto の設定は iOS・engine・hub・状態のワイヤーを通る", () => {
    const config = { ...CONFIG, permissionMode: "auto" as const };
    const configure = { type: "api_agent_configure", v: 2, id: "auto", session: "cs-a", config } as const;
    expect(decodeControlMessage(encodeControlMessage(configure))).toEqual(configure);
    const hub = { type: "api_agent_configure", id: "auto", session: "cs-a", config } as const;
    expect(decodeHubClientLine(encodeHubMessage(hub))).toEqual(hub);
    const status = { type: "api_agent_status", v: 2, session: "cs-a", state: "idle", model: CONFIG.model,
      budget: CONFIG.budget, usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0, permissionMode: "auto",
      outcome: "failed", error: "auto_mode_unchecked" } as const;
    expect(decodeControlMessage(encodeControlMessage(status))).toEqual(status);
  });

  test("api_agent_status の未知の outcome / error は欄なしにする（新しい host の値で落ちない）", () => {
    const decoded = decodeControlMessage(JSON.stringify({ type: "api_agent_status", v: 2, session: "s", state: "idle", model: "m",
      budget: CONFIG.budget, usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0, outcome: "future", error: "future" }));
    expect(decoded).not.toHaveProperty("outcome");
    expect(decoded).not.toHaveProperty("error");
  });

  test("hub 内部プロトコル: api_agent_open / configure / interrupt / result", () => {
    const open = { type: "api_agent_open", id: "1", session: "cs-a", conversationId: CONV, cwd: "/w", config: CONFIG, resume: false } as const;
    expect(decodeHubClientLine(encodeHubMessage(open))).toEqual(open);
    expect(decodeHubClientLine(JSON.stringify({ ...open, config: { ...CONFIG, keySource: { mode: "custom", apiKey: "k" } } }))).toBeNull();
    expect(decodeHubClientLine(JSON.stringify({ type: "api_agent_interrupt", id: "2", session: "cs-a" }))).toEqual({ type: "api_agent_interrupt", id: "2", session: "cs-a" });
    const result = { type: "api_agent_result", id: "1", status: "failed", error: "no_api_key" } as const;
    expect(decodeHubServerLine(encodeHubMessage(result))).toEqual(result);
    expect(decodeHubServerLine(JSON.stringify({ ...result, error: "unknown_code" }))).toBeNull();
  });
});

describe("メタデータと SessionBackend", () => {
  test("executionRoute を保存・読み直す（未知値は捨てる）", () => {
    const store = makeTempStore();
    store.put({ name: "cs-a", cwd: "/w", createdAt: 1, agent: "claude", claudeSessionId: CONV, providerSessionId: CONV, executionRoute: "api" });
    expect(store.get("cs-a")?.executionRoute).toBe("api");
  });

  test("Composite は executionRoute:api の会話を API 作業のバックエンドへ送り、一覧に含める", async () => {
    const store = makeTempStore();
    const sessions = new ApiAgentSessionStore(makeTempDir("api-agent-backend-sessions"));
    store.put({ name: "cs-api", cwd: "/w", createdAt: 1, agent: "claude", claudeSessionId: CONV, providerSessionId: CONV, executionRoute: "api" });
    store.put({ name: "cs-term", cwd: "/w", createdAt: 1, agent: "claude", claudeSessionId: "other" });
    sessions.put({ name: "cs-api", conversationId: CONV, cwd: "/w", config: CONFIG, openedAt: 1 });
    const submitted: string[] = [];
    const disposed: string[] = [];
    const api = new ApiAgentSessionBackend({ store, sessions, submit: async (name, text) => { submitted.push(`${name}:${text}`); }, dispose: (name) => disposed.push(name) });
    const terminalCalls: string[] = [];
    const fakeTerminal = (kind: string, infos: SessionInfo[]): SessionBackend => ({
      store, list: async () => infos, reattach: async () => { throw new Error("x"); },
      kill: async (name) => { terminalCalls.push(`${kind}:kill:${name}`); },
      sendKeys: async (name) => { terminalCalls.push(`${kind}:keys:${name}`); },
      sendTextSubmit: async (name) => { terminalCalls.push(`${kind}:submit:${name}`); },
      sendQueuedNow: async () => ({ status: "nothing_queued" }), clearInputBox: async () => false,
      sendLoginCode: async () => undefined, capturePane: async () => "", captureVisibleAnsi: async () => "",
      agentProcessAlive: async () => true, setDisplayTitle: async () => undefined,
    });
    const composite = new CompositeSessionBackend({
      store, api,
      tmux: fakeTerminal("tmux", [{ name: "cs-term", cwd: "/w", alive: true, backend: "tmux" }]),
      herdr: fakeTerminal("herdr", []),
    });
    const listed = await composite.list();
    expect(listed.map((info) => info.name)).toEqual(["cs-api", "cs-term"]);
    expect(listed[0]).toEqual({ name: "cs-api", cwd: "/w", alive: true, agent: "claude", executionRoute: "api", claudeSessionId: CONV, providerSessionId: CONV });
    await composite.sendTextSubmit("cs-api", "hello");
    await composite.sendTextSubmit("cs-term", "hi");
    await composite.kill("cs-api");
    expect(submitted).toEqual(["cs-api:hello"]);
    expect(disposed).toEqual(["cs-api"]);
    expect(terminalCalls).toEqual(["tmux:submit:cs-term"]);
    await expect(composite.sendKeys("cs-api", ["Escape"])).rejects.toBeInstanceOf(ApiAgentUnsupportedError);
    expect(await composite.capturePane("cs-api")).toBe("");
    expect((await composite.reattach("cs-api")).kind).toBe("attached");
    sessions.remove("cs-api");
    expect((await composite.reattach("cs-api")).kind).toBe("notFound");
    expect(await composite.agentProcessAlive("cs-api")).toBe(false);
  });

  test("reaper は pane の無い API 作業の会話の heartbeat を「消滅」として回収しない", async () => {
    const store = makeTempStore();
    const heartbeatDir = makeTempDir("api-agent-reaper");
    store.put({ name: "cs-api", cwd: "/w", createdAt: 1, agent: "claude", claudeSessionId: CONV, executionRoute: "api" });
    store.put({ name: "cs-gone", cwd: "/w", createdAt: 1, agent: "claude" });
    writeHeartbeat(heartbeatDir, "cs-api", { ts: 100 } as never);
    writeHeartbeat(heartbeatDir, "cs-gone", { ts: 100 } as never);
    const tick = (open: boolean) => reaperTick({
      runner: async (args) => args[0] === "list-sessions" ? ok("") : ok(""),
      heartbeatDir, metadataStore: store, timeoutSeconds: 1800, now: 200, herdrOps: null, log: () => undefined,
      apiAgentSessionOpen: () => open,
    } as never);
    expect((await tick(true)).reclaimed).toEqual(["cs-gone"]);
    expect(listHeartbeatSessions(heartbeatDir)).toEqual(["cs-api"]);
    // 閉じた後に残った heartbeat は回収する。
    expect((await tick(false)).reclaimed).toEqual(["cs-api"]);
    expect(listHeartbeatSessions(heartbeatDir)).toEqual([]);
  });
});

class FakeRuntime implements ApiAgentHubRuntime {
  calls: string[] = [];
  answers: unknown[] = [];
  running = false;
  currentStatus: Extract<ControlMessage, { type: "api_agent_status" }> | null = null;
  constructor(readonly callbacks: ApiAgentHubCallbacks) {}
  restore(): string[] { this.calls.push("restore"); return []; }
  open(session: string, request: { conversationId: string; resume: boolean }): void {
    if (request.conversationId === "bad") throw new ApiAgentRejectedError("conversation_in_use");
    this.calls.push(`open:${session}:${request.resume}`);
  }
  configure(session: string): void { this.calls.push(`configure:${session}`); }
  async submit(session: string, text: string): Promise<"started" | "queued"> {
    if (text === "no-key") throw new ApiAgentRejectedError("no_api_key");
    this.calls.push(`submit:${session}:${text}`);
    return "started";
  }
  async sendQueuedNow(session: string): Promise<{ status: "sent" }> { this.calls.push(`sendNow:${session}`); return { status: "sent" }; }
  interrupt(session: string): boolean { this.calls.push(`interrupt:${session}`); return this.running; }
  dispose(session: string): void { this.calls.push(`dispose:${session}`); }
  answerQuestion(id: string, answers: unknown[]): boolean { this.answers.push({ id, answers }); return true; }
  has(): boolean { return true; }
  status(): Extract<ControlMessage, { type: "api_agent_status" }> | null { return this.currentStatus; }
  openSessions(): { session: string; lastActiveAt: number }[] {
    return this.currentStatus ? [{ session: this.currentStatus.session, lastActiveAt: Date.now() }] : [];
  }
  get hasTurnsInFlight(): boolean { return this.running; }
}

describe("SessionHub への合流", () => {
  test("Web の中断・即時送信・設定変更を同じ名前の別の会話へ渡さない", async () => {
    const store = makeTempStore();
    store.put({ name: "cs-api", cwd: "/w", createdAt: 1, agent: "claude", providerSessionId: CONV, executionRoute: "api" });
    let runtime!: FakeRuntime;
    const terminalSend = vi.fn(async () => ({ status: "sent" as const }));
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("api-execution-route"),
      metadataStore: store, timeoutSeconds: 1800, sendNowInjector: terminalSend,
      apiAgentFactory: callbacks => { runtime = new FakeRuntime(callbacks); return runtime; } });
    hub.restoreApiAgents();
    const received: unknown[] = [], client = {};
    hub.registerClient(client, line => received.push(decodeHubServerLine(line)));
    const oldId = "4be3c6a7-54a7-46e4-af1b-f97b829c43cb";
    hub.handleClientMessage(client, JSON.stringify({ type: "api_agent_configure", id: "config", session: "cs-api", config: CONFIG,
      expectedConversationId: oldId }));
    hub.handleClientMessage(client, JSON.stringify({ type: "api_agent_interrupt", id: "interrupt", session: "cs-api", expectedConversationId: oldId }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send_now", id: "now", session: "cs-api", expectedApiConversationId: oldId }));
    expect(received).toContainEqual({ type: "api_agent_result", id: "config", status: "failed", error: "not_open" });
    expect(received).toContainEqual({ type: "api_agent_result", id: "interrupt", status: "failed", error: "not_open" });
    expect(received).toContainEqual(expect.objectContaining({ type: "chat_send_now_result", id: "now", status: "blocked" }));
    expect(runtime.calls).toEqual(["restore"]);
    expect(terminalSend).not.toHaveBeenCalled();
    hub.close();
  });

  test("一覧 watch に API の現在値と更新を送り、入力欄に戻す発話を含めない", () => {
    let runtime!: FakeRuntime;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-preview-watch"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      apiAgentFactory: callbacks => { runtime = new FakeRuntime(callbacks); return runtime; } });
    hub.restoreApiAgents();
    const initial = { type: "api_agent_status", v: 2, session: "cs-a", state: "running", model: CONFIG.model,
      budget: CONFIG.budget, usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0,
      progress: { phase: "tool", toolName: "Read" } } as const;
    runtime.currentStatus = initial;
    const watcher = {}, other = {};
    const watched: unknown[] = [], unwatched: unknown[] = [];
    hub.registerClient(watcher, line => watched.push(decodeHubServerLine(line)));
    hub.registerClient(other, line => unwatched.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    expect(watched).toContainEqual({ type: "conversation_pane_preview", session: "cs-a", payload: initial });
    const complete = { ...initial, state: "idle", progress: undefined, outcome: "interrupted" } as const;
    runtime.callbacks.onStatus("cs-a", { ...complete, restoredTexts: ["draft"] });
    expect(watched).toContainEqual({ type: "conversation_pane_preview", session: "cs-a", payload: complete });
    expect(JSON.stringify(watched)).not.toContain("draft");
    expect(unwatched).not.toContainEqual(expect.objectContaining({ type: "conversation_pane_preview" }));
    hub.close();
  });
  test("API の今すぐ送信は端末へキーを送らず runtime に渡す", async () => {
    const terminalSend = vi.fn(async () => ({ status: "sent" as const }));
    let runtime!: FakeRuntime;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("api-send-now"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, sendNowInjector: terminalSend,
      apiAgentFactory: (callbacks) => { runtime = new FakeRuntime(callbacks); return runtime; } });
    hub.restoreApiAgents();
    const received: unknown[] = [], client = {};
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send_now", id: "now", session: "cs-a" }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "chat_send_now_result", id: "now", status: "sent" }));
    expect(runtime.calls).toContain("sendNow:cs-a");
    expect(terminalSend).not.toHaveBeenCalled();
    runtime.callbacks.onQuestion({ session: "cs-a", id: "api-agent-question-now", questions: [
      { question: "Which?", header: "Choose", multiSelect: false, options: [{ label: "A", description: "" }] },
    ] });
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send_now", id: "blocked", session: "cs-a" }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "chat_send_now_result", id: "blocked", status: "blocked" })));
    expect(runtime.calls.filter((call) => call === "sendNow:cs-a")).toHaveLength(1);
    hub.close();
  });

  test.each(["running", "idle"] as const)("履歴を読み直す間に変わった API 状態を完了時に復元する: %s", (state) => {
    const store = makeTempStore();
    store.put({ name: "cs-a", cwd: "/w", createdAt: 1, agent: "claude", executionRoute: "api", claudeSessionId: CONV });
    const writes: Array<(payload: ControlMessage) => void> = [];
    let runtime: FakeRuntime | null = null;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-backfill"), metadataStore: store, timeoutSeconds: 1800,
      tailFactory: (write) => { writes.push(write); return { open: vi.fn(), stop: vi.fn() }; },
      apiAgentFactory: (callbacks) => { runtime = new FakeRuntime(callbacks); return runtime; },
    });
    hub.restoreApiAgents();
    const initial = { type: "api_agent_status" as const, v: 2, session: "cs-a", state: "running" as const,
      model: CONFIG.model, budget: CONFIG.budget, usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 },
      queued: 0, progress: { phase: "thinking" as const } };
    const api = runtime!;
    api.currentStatus = initial;
    const first = {}, second = {};
    hub.registerClient(first, () => undefined);
    hub.handleClientMessage(first, JSON.stringify({ type: "conversation_subscribe", session: "cs-a" }));
    const received: HubServerMessage[] = [];
    hub.registerClient(second, (line) => received.push(decodeHubServerLine(line)!));
    hub.handleClientMessage(second, JSON.stringify({ type: "conversation_subscribe", session: "cs-a" }));
    expect(writes).toHaveLength(2);
    expect(received.at(-1)).toMatchObject({ payload: initial });
    const updated = { ...initial, state, progress: state === "running" ? { phase: "tool" as const, toolName: "Read" } : undefined };
    api.currentStatus = updated;
    api.callbacks.onStatus("cs-a", updated);
    expect(received.at(-1)).toMatchObject({ payload: initial });
    writes[1]!({ type: "chat_output", v: 2, streamId: "pc:history-done", role: "system", text: "", eof: true });
    const statuses = received.flatMap((event) => event.type === "conversation_event" && event.payload.type === "api_agent_status" ? [event.payload] : []);
    expect(statuses).toEqual([initial, updated]);
    hub.close();
  });

  function makeHub() {
    let runtime: FakeRuntime | null = null;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-hub"), metadataStore: makeTempStore(), timeoutSeconds: 1800,
      apiAgentFactory: (callbacks) => { runtime = new FakeRuntime(callbacks); return runtime; },
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const send = (message: Record<string, unknown>) => hub.handleClientMessage(client, JSON.stringify(message));
    return { hub, send, received, runtime: () => runtime! };
  }

  test("open / configure / interrupt を runtime へ渡し、結果を返す。失敗は固定の理由コード", () => {
    const { hub, send, received, runtime } = makeHub();
    expect(hub.restoreApiAgents()).toEqual([]);
    send({ type: "api_agent_open", id: "o1", session: "cs-a", conversationId: CONV, cwd: "/w", config: CONFIG, resume: true });
    send({ type: "api_agent_open", id: "o2", session: "cs-b", conversationId: "bad", cwd: "/w", config: CONFIG, resume: false });
    send({ type: "api_agent_configure", id: "c1", session: "cs-a", config: CONFIG });
    runtime().running = true;
    send({ type: "api_agent_interrupt", id: "i1", session: "cs-a" });
    expect(received).toEqual([
      { type: "api_agent_result", id: "o1", status: "ok" },
      { type: "api_agent_result", id: "o2", status: "failed", error: "conversation_in_use" },
      { type: "api_agent_result", id: "c1", status: "ok" },
      { type: "api_agent_result", id: "i1", status: "ok", interrupted: true },
    ]);
    expect(runtime().calls).toEqual(["restore", "open:cs-a:true", "configure:cs-a", "interrupt:cs-a"]);
    expect(hub.hasApiAgentTurnsInFlight).toBe(true);
  });

  test("factory が無い hub は not_open で断る", () => {
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-hub-none"), metadataStore: makeTempStore(), timeoutSeconds: 1800 });
    const received: unknown[] = [];
    const client = {};
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "api_agent_interrupt", id: "i", session: "s" }));
    expect(received).toEqual([{ type: "api_agent_result", id: "i", status: "failed", error: "not_open" }]);
  });

  test("session_retire で作業プロセスを止める（actor が無くても）", async () => {
    const { hub, send, runtime } = makeHub();
    hub.restoreApiAgents();
    send({ type: "session_retire", session: "cs-a" });
    expect(runtime().calls).toContain("dispose:cs-a");
  });

  test("処理中・状態・設問を会話へ配り、設問の回答は API 作業へ返す（first-wins）", async () => {
    const { hub, send, received, runtime } = makeHub();
    hub.restoreApiAgents();
    const watcher = {};
    const events: unknown[] = [];
    hub.registerClient(watcher, (line) => events.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "conversation_subscribe", session: "cs-a" }));
    runtime().callbacks.onProcessing("cs-a", "active");
    runtime().callbacks.onStatus("cs-a", { type: "api_agent_status", v: 2, session: "cs-a", state: "running", model: "m", budget: CONFIG.budget, usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0 });
    const questions = [{ header: "H", question: "Q?", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }];
    runtime().callbacks.onQuestion({ session: "cs-a", id: "api-agent-question-1", questions });
    expect(events).toContainEqual({ type: "session_processing", session: "cs-a", state: "active", sinceMs: expect.any(Number) });
    expect(events).toContainEqual(expect.objectContaining({ type: "conversation_event", session: "cs-a", payload: expect.objectContaining({ type: "api_agent_status", state: "running" }) }));
    expect(events).toContainEqual({ type: "question_event", session: "cs-a", event: "prompt", id: "api-agent-question-1", questions });
    send({ type: "question_answer_submit", id: "a1", session: "cs-a", questionId: "api-agent-question-1", answers: [{ questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false }] });
    send({ type: "question_answer_submit", id: "a2", session: "cs-a", questionId: "api-agent-question-1", answers: [] });
    expect(received).toContainEqual({ type: "question_answer_result", id: "a1", status: "accepted" });
    expect(received).toContainEqual({ type: "question_answer_result", id: "a2", status: "already_resolved" });
    expect(runtime().answers).toEqual([{ id: "api-agent-question-1", answers: [{ questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false }] }]);
  });

  test("apiAgentSubmit は runtime の submit へ。拒否は ApiAgentRejectedError のまま返す", async () => {
    const { hub, runtime } = makeHub();
    hub.restoreApiAgents();
    expect(await hub.apiAgentSubmit("cs-a", "hello")).toBe("started");
    await expect(hub.apiAgentSubmit("cs-a", "no-key")).rejects.toMatchObject({ code: "no_api_key" });
    expect(runtime().calls).toContain("submit:cs-a:hello");
  });

  test("chat_send → chatInjector で API 作業へ渡し、始められなければ配送されていない失敗として返す", async () => {
    // hubDaemon の chatInjector と同じ振り分けを再現する（executionRoute:api → apiAgentSubmit）。
    const { ChatInjectionRejectedError } = await import("../src/backend/tmux.js");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "cs-a", cwd: "/w", createdAt: 1, agent: "claude", claudeSessionId: CONV, executionRoute: "api" });
    let runtime: FakeRuntime | null = null;
    const hub: SessionHub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-hub-chat"), metadataStore, timeoutSeconds: 1800,
      apiAgentFactory: (callbacks) => { runtime = new FakeRuntime(callbacks); return runtime; },
      chatInjector: async (text, session) => {
        try { await hub.apiAgentSubmit(session, text); }
        catch (error) {
          if (error instanceof ApiAgentRejectedError) throw new ChatInjectionRejectedError(error.message);
          throw error;
        }
      },
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "s1", session: "cs-a", clientMessageId: "m1", text: "hello" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "s2", session: "cs-a", clientMessageId: "m2", text: "no-key" }));
    await vi.waitFor(() => expect(received.filter((m) => (m as { type: string }).type === "chat_send_result")).toHaveLength(2));
    expect(received).toContainEqual({ type: "chat_send_result", id: "s1", status: "accepted" });
    expect(received).toContainEqual(expect.objectContaining({ type: "chat_send_result", id: "s2", status: "failed",
      error: expect.stringContaining("API キーが見つかりません") }));
    expect(runtime!.calls).toContain("submit:cs-a:hello");
  });
});

describe("プッシュ通知（push v1）への合流", () => {
  type Notified = { kind: string; session: string; id?: string; body?: unknown; stillValid?: () => boolean };
  function makePushHub() {
    let runtime: FakeRuntime | null = null;
    const notified: Notified[] = [];
    const scheduled: string[] = [];
    const cancelled: string[] = [];
    const dispatcher = {
      notify: async (event: Notified) => { notified.push(event); return { status: "sent" }; },
      scheduleTurnDone: (session: string) => { scheduled.push(session); },
      cancelTurnDone: (session: string) => { cancelled.push(session); },
      setPresence: () => {},
    };
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-hub-push"), metadataStore: makeTempStore(), timeoutSeconds: 1800,
      pushDispatcher: dispatcher as unknown as NonNullable<ConstructorParameters<typeof SessionHub>[0]["pushDispatcher"]>,
      apiAgentFactory: (callbacks) => { runtime = new FakeRuntime(callbacks); return runtime; },
    });
    hub.restoreApiAgents();
    const status = (state: "idle" | "running", extra: Record<string, unknown> = {}) => ({
      type: "api_agent_status" as const, v: 2, session: "cs-a", state, model: CONFIG.model, budget: CONFIG.budget,
      usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0, ...extra,
    });
    return { hub, notified, scheduled, cancelled, status, runtime: () => runtime! };
  }

  test("ターンの成功は端末の Stop と同じ完了の予約。状態の再送・設定の変更では送り直さない", () => {
    const { notified, scheduled, status, runtime } = makePushHub();
    const { callbacks } = runtime();
    callbacks.onProcessing("cs-a", "active");
    callbacks.onStatus("cs-a", status("running"));
    expect(scheduled).toEqual([]);
    callbacks.onProcessing("cs-a", "done");
    callbacks.onStatus("cs-a", status("idle", { outcome: "success" }));
    expect(scheduled).toEqual(["cs-a"]);
    // 同じ結果の状態がもう一度来ても（購読時の現在値・設定の変更）、ターンが始まっていなければ送らない。
    callbacks.onStatus("cs-a", status("idle", { outcome: "success" }));
    expect(scheduled).toEqual(["cs-a"]);
    expect(notified).toEqual([]);
  });

  test("上限・失敗は turn_error（何で止まったかの文言）、利用者の中断は送らない", () => {
    const { notified, scheduled, cancelled, status, runtime } = makePushHub();
    const { callbacks } = runtime();
    const turn = (extra: Record<string, unknown>) => {
      callbacks.onProcessing("cs-a", "active");
      callbacks.onProcessing("cs-a", "done");
      callbacks.onStatus("cs-a", status("idle", extra));
    };
    turn({ outcome: "turn_budget_reached" });
    turn({ outcome: "max_turns_reached" });
    turn({ outcome: "failed", error: "unexpected_auth" });
    turn({ outcome: "failed", error: "auto_mode_unchecked" });
    turn({ outcome: "interrupted" });
    expect(scheduled).toEqual([]);
    expect(notified.map((event) => [event.kind, event.body])).toEqual([
      ["turn_error", "1 回の送信の上限額に達して、API 作業が止まりました"],
      ["turn_error", "往復の上限に達して、API 作業が止まりました"],
      ["turn_error", "API キーの認証が想定と違うため、API 作業を止めました"],
      ["turn_error", "自動モードの安全確認ができなかったため、一部の操作を実行できませんでした。"],
    ]);
    // 中断でも、前のターンの完了の予約は取り消す。
    expect(cancelled.length).toBeGreaterThanOrEqual(4);
  });

  test("設問待ちは端末の会話と同じ設問の push。承認待ちは hook と同じく決着したら送らない", () => {
    const { hub, notified, runtime } = makePushHub();
    runtime().callbacks.onQuestion({ session: "cs-a", id: "api-q1", questions: [{ question: "どちら?", header: "", options: [{ label: "A", description: "" }], multiSelect: false }] });
    expect(notified.map((event) => [event.kind, event.id])).toEqual([["question", "api-q1"]]);
    expect(hub.requestPush({ kind: "approval", session: "cs-a", id: "ap-1", tool: "Write", body: "Write · a.txt" })).toBe(true);
    const approval = notified.find((event) => event.kind === "approval")!;
    expect(approval.stillValid?.()).toBe(true);
    hub.handleRelayMessage({ type: "remote_pending_cleared", v: 1, id: "ap-1", session: "cs-a", kind: "approval" });
    expect(approval.stillValid?.()).toBe(false);
  });

  test("プランの承認待ち（remote_pending を出さない）は、hook の approval_event の決着で送らなくなる（plan-approval-wait）", () => {
    const { hub, notified } = makePushHub();
    hub.handleRelayMessage({ type: "approval_event", event: "request", session: "cs-a", id: "plan-1", tool: "ExitPlanMode" });
    expect(hub.requestPush({ kind: "approval", session: "cs-a", id: "plan-1", tool: "ExitPlanMode", body: "プランの承認待ち" })).toBe(true);
    const approval = notified.find((event) => event.kind === "approval")!;
    expect(approval.stillValid?.()).toBe(true);
    hub.handleRelayMessage({ type: "approval_event", event: "resolved", session: "cs-a", id: "plan-1" });
    expect(approval.stillValid?.()).toBe(false);
  });

  test("送信器が無い hub は承認の push を受け付けない", () => {
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("api-agent-hub-nopush"), metadataStore: makeTempStore(), timeoutSeconds: 1800 });
    expect(hub.requestPush({ kind: "approval", session: "cs-a", id: "ap-2", tool: "Write" })).toBe(false);
  });
});
