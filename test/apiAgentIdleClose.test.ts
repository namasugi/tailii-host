// apiAgentIdleClose.test.ts — API 作業の会話の 30 分の自動終了（docs/api-agent.md 14 節）。
// hub（SessionHub）と本物の ApiAgentManager を組み、作業プロセスだけ偽物にする（実 API・実 SDK は使わない）。

import { describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ApiAgentManager, type ApiAgentWorkerHandle } from "../src/apiAgent/manager.js";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { ApiAgentSessionStore } from "../src/apiAgent/sessionState.js";
import { ApiAgentRejectedError } from "../src/apiAgent/config.js";
import type { HubToWorker, WorkerToHub } from "../src/apiAgent/workerProtocol.js";
import { SessionHub, API_AGENT_IDLE_CLOSE_MS, API_AGENT_IDLE_CLOSE_RESTORE_GRACE_MS, type IdleClosedSession } from "../src/hub/sessionHub.js";
import { decodeHubServerLine, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { ChatInjectionRejectedError } from "../src/backend/tmux.js";
import { listHeartbeatSessions, writeHeartbeat } from "../src/sessions/heartbeat.js";
import { mainScope, tailiiBots } from "../src/tailiiBot/store.js";
import type { ApiAgentConfig } from "../src/protocol.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const CONV = "3d1f0a52-6c1e-4b7a-9f61-2a8d4c7e5b90";
const SESSION = "cs-api-idle";
const KEY = "sk-ant-api03-" + "x".repeat(40);
const MINUTE = 60_000;
/** 会話で使っていた設定（既定と違う値にして、引き継ぎを確かめる）。 */
const USED: ApiAgentConfig = {
  model: "claude-sonnet-5-5", permissionMode: "acceptEdits", effort: "high",
  budget: { turnUsd: 2.5, conversationUsd: 40, maxTurns: 50 },
  keySource: { mode: "file", path: "/keys/anthropic" },
};
/** アプリが開き直しに付けてくる既定の設定。 */
const DEFAULTS: ApiAgentConfig = { model: "claude-haiku-5-5", permissionMode: "default", budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 } };

class FakeWorker implements ApiAgentWorkerHandle {
  pid = 5151;
  sent: HubToWorker[] = [];
  private messageListeners: ((m: WorkerToHub) => void)[] = [];
  private exitListeners: ((c: number | null) => void)[] = [];
  send(message: HubToWorker): void { this.sent.push(message); }
  onMessage(listener: (m: WorkerToHub) => void): void { this.messageListeners.push(listener); }
  onExit(listener: (c: number | null) => void): void { this.exitListeners.push(listener); }
  kill(): void { /* 偽物。 */ }
  emit(message: WorkerToHub): void { for (const l of this.messageListeners) l(message); }
  get start() { return this.sent.find((m) => m.t === "start") as Extract<HubToWorker, { t: "start" }>; }
  succeed(totalCostUsd = 0.01): void {
    this.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" });
    this.emit({ t: "result", subtype: "success", isError: false, totalCostUsd, numTurns: 1, sessionId: CONV, terminalReason: "completed" });
    for (const l of this.exitListeners) l(0);
  }
}

interface Stores { dir: string; ledgerStore: ApiAgentLedgerStore; sessionStore: ApiAgentSessionStore; heartbeatDir: string; metadataStore: ReturnType<typeof makeTempStore> }

function makeStores(): Stores {
  const dir = makeTempDir("api-agent-idle");
  fs.mkdirSync(path.join(dir, "projects"));
  const metadataStore = makeTempStore();
  metadataStore.put({ name: SESSION, cwd: "/tmp/w", createdAt: 1, agent: "claude", claudeSessionId: CONV, providerSessionId: CONV, executionRoute: "api" });
  return {
    dir, metadataStore, heartbeatDir: makeTempDir("api-agent-idle-heartbeat"),
    ledgerStore: new ApiAgentLedgerStore(path.join(dir, "ledger")),
    sessionStore: new ApiAgentSessionStore(path.join(dir, "sessions")),
  };
}

function makeHub(stores: Stores = makeStores(), startAt = 1_000_000_000,
  onSessionsIdleClosed?: (closed: IdleClosedSession[]) => void) {
  let clock = startAt;
  const workers: FakeWorker[] = [];
  let manager!: ApiAgentManager;
  const hub: SessionHub = new SessionHub({
    runner: async () => ok(""), heartbeatDir: stores.heartbeatDir, metadataStore: stores.metadataStore, timeoutSeconds: 1800,
    herdrOps: null, nowMs: () => clock, now: () => Math.floor(clock / 1000),
    ...(onSessionsIdleClosed !== undefined ? { onSessionsIdleClosed } : {}),
    apiAgentSessionOpen: (name) => stores.sessionStore.get(name) !== null,
    apiAgentFactory: (callbacks) => {
      manager = new ApiAgentManager({
        ...callbacks,
        spawnWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
        resolveKey: async () => ({ secretEnv: { ANTHROPIC_API_KEY: KEY } }),
        workerEnvironment: (secretEnv) => ({ HOME: "/h", ...secretEnv }),
        conversationHolders: () => [],
        approval: async () => "allow",
        ledgerStore: stores.ledgerStore, sessionStore: stores.sessionStore,
        transcriptPath: (_cwd, id) => path.join(stores.dir, "projects", `${id}.jsonl`),
        claudeProjectsDir: path.join(stores.dir, "projects"),
        now: () => clock,
      });
      return manager;
    },
    // hubDaemon の chatInjector と同じ振り分け（executionRoute:api → apiAgentSubmit）。
    chatInjector: async (text, session) => {
      try { await hub.apiAgentSubmit(session, text); }
      catch (error) {
        if (error instanceof ApiAgentRejectedError) throw new ChatInjectionRejectedError(error.message);
        throw error;
      }
    },
  });
  hub.restoreApiAgents();
  const client = {};
  const received: HubServerMessage[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)!));
  const send = (message: Record<string, unknown>) => hub.handleClientMessage(client, JSON.stringify(message));
  return {
    hub, send, received, workers, stores, manager: () => manager,
    advance: (ms: number) => { clock += ms; },
    open: (config: ApiAgentConfig = USED, resume = false) =>
      send({ type: "api_agent_open", id: `open-${clock}`, session: SESSION, conversationId: CONV, cwd: "/tmp/w", config, resume }),
    isOpen: () => stores.sessionStore.get(SESSION) !== null,
  };
}

describe("30 分使われない API 作業の会話を閉じる", () => {
  test("期限まで閉じず、期限で閉じる。台帳に設定を残し、経路は API のまま、heartbeat と「稼働中」を外す", async () => {
    const t = makeHub();
    t.open();
    writeHeartbeat(t.stores.heartbeatDir, SESSION, { ts: 1, state: "idle", event: "x" } as never);
    const watcher = {};
    const watched: HubServerMessage[] = [];
    t.hub.registerClient(watcher, (line) => watched.push(decodeHubServerLine(line)!));
    t.hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));

    t.advance(API_AGENT_IDLE_CLOSE_MS - MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.advance(MINUTE);
    await t.hub.tick();

    expect(t.isOpen()).toBe(false);
    expect(t.manager().has(SESSION)).toBe(false);
    const ledger = t.stores.ledgerStore.load(CONV);
    expect(ledger.route).toBe("api");
    expect(ledger.idleClosed).toMatchObject({ session: SESSION, config: USED, cwd: "/tmp/w" });
    expect(listHeartbeatSessions(t.stores.heartbeatDir)).toEqual([]);
    expect(watched).toContainEqual({ type: "conversation_liveness", session: SESSION, alive: false });
    // 会話の終了（retire）ではない: 購読者へ消滅を知らせない（タスクの失敗にしない）。
    expect(t.received.some((m) => m.type === "conversation_retired")).toBe(false);
    // 閉じた会話を会話一覧から開いても heartbeat を作らない（作ると reaper が「消滅」として retire する）。
    t.send({ type: "conversation_subscribe", session: SESSION });
    expect(listHeartbeatSessions(t.stores.heartbeatDir)).toEqual([]);
    t.hub.close();
  });

  test("閉じた会話を作業フォルダと会話 id 付きで知らせる（worktree の後片付け）。閉じるまでは知らせない", async () => {
    const closed: IdleClosedSession[][] = [];
    const t = makeHub(makeStores(), 1_000_000_000, (entries) => closed.push(entries));
    t.open();
    t.advance(API_AGENT_IDLE_CLOSE_MS - MINUTE);
    await t.hub.tick();
    expect(closed).toEqual([]);
    t.advance(MINUTE);
    await t.hub.tick();
    expect(closed).toEqual([[{ session: SESSION, cwd: "/tmp/w" }]]);
    await t.hub.tick();
    expect(closed).toHaveLength(1);
    t.hub.close();
  });

  test("端末で会話を開いている間は閉じない。離れてから 30 分で閉じる", async () => {
    const t = makeHub();
    t.open();
    t.send({ type: "conversation_subscribe", session: SESSION });
    t.advance(API_AGENT_IDLE_CLOSE_MS * 3);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.send({ type: "conversation_unsubscribe", session: SESSION });
    t.advance(API_AGENT_IDLE_CLOSE_MS - MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.advance(MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.hub.close();
  });

  test("背景の同期だけの購読（preview=false）は「開いている」に数えない", async () => {
    const t = makeHub();
    t.open();
    t.send({ type: "conversation_subscribe", session: SESSION, preview: false });
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.hub.close();
  });

  test("ターンの実行中・設問の回答待ちは閉じない。終わってから 30 分で閉じる", async () => {
    const t = makeHub();
    t.open();
    expect(await t.hub.apiAgentSubmit(SESSION, "作業して")).toBe("started");
    const worker = t.workers[0]!;
    t.advance(API_AGENT_IDLE_CLOSE_MS * 2);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);

    worker.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" });
    worker.emit({ t: "permission_request", requestId: "q1", toolName: "AskUserQuestion", input: {
      questions: [{ question: "どちら？", header: "選択", multiSelect: false, options: [{ label: "A", description: "" }] }],
    } });
    t.advance(API_AGENT_IDLE_CLOSE_MS * 2);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);

    worker.succeed();
    t.advance(API_AGENT_IDLE_CLOSE_MS - MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.advance(MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.hub.close();
  });

  test("送信待ち（受け付けて未配送）があれば閉じない", async () => {
    const t = makeHub();
    t.open();
    // 配送中の発話（chatInjector が終わっていない）を作る。
    const injected = Promise.withResolvers<void>();
    vi.spyOn(t.hub, "apiAgentSubmit").mockImplementationOnce(async () => { await injected.promise; return "started"; });
    t.send({ type: "chat_send", id: "s1", session: SESSION, clientMessageId: "m1", text: "送る" });
    t.advance(API_AGENT_IDLE_CLOSE_MS * 2);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    injected.resolve();
    t.hub.close();
  });

  test("期限の直前に会話を開いたら、そこから数え直す", async () => {
    const t = makeHub();
    t.open();
    t.advance(API_AGENT_IDLE_CLOSE_MS - MINUTE);
    t.send({ type: "conversation_subscribe", session: SESSION });
    t.send({ type: "conversation_unsubscribe", session: SESSION });
    t.advance(MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.hub.close();
  });
});

describe("閉じた会話を同じ経路と設定で続ける", () => {
  async function closed() {
    const t = makeHub();
    t.open();
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    return t;
  }

  test("閉じた後に届いた送信は、閉じたときの設定で同じ会話 id を resume して届ける", async () => {
    const t = await closed();
    t.send({ type: "chat_send", id: "after", session: SESSION, clientMessageId: "m-after", text: "続きをお願い" });
    await vi.waitFor(() => expect(t.received).toContainEqual({ type: "chat_send_result", id: "after", status: "accepted" }));
    const start = t.workers[0]!.start;
    expect(start).toMatchObject({
      conversationId: CONV, resume: true, prompt: "続きをお願い", model: USED.model, permissionMode: USED.permissionMode,
      effort: "high", maxTurns: 50, maxBudgetUsd: 2.5,
    });
    expect(t.isOpen()).toBe(true);
    expect(t.stores.sessionStore.get(SESSION)?.config).toEqual(USED);
    expect(t.stores.ledgerStore.load(CONV).idleClosed).toBeUndefined();
    t.hub.close();
  });

  test("一覧から開き直す（アプリは既定の設定を付ける）と、閉じたときの設定を使う", async () => {
    const t = await closed();
    t.open(DEFAULTS, true);
    expect(t.received.at(-1)).toMatchObject({ type: "api_agent_result", status: "ok" });
    expect(t.manager().status(SESSION)).toMatchObject({ model: USED.model, permissionMode: "acceptEdits", budget: USED.budget, effort: "high" });
    expect(t.stores.sessionStore.get(SESSION)?.config.keySource).toEqual(USED.keySource);
    // 開き直した後に閉じて開くと、そのときの設定で続ける（2 回目以降も同じ）。
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    t.open(DEFAULTS, true);
    expect(t.manager().status(SESSION)?.model).toBe(USED.model);
    t.hub.close();
  });

  test("閉じた後の設定の変更は、開き直してから反映する（他の設定とキーの取得元は閉じたときのまま）", async () => {
    const t = await closed();
    const raised = { ...USED, budget: { ...USED.budget, conversationUsd: 80 } };
    const { keySource: _keySource, ...withoutKey } = raised;
    t.send({ type: "api_agent_configure", id: "cfg", session: SESSION, config: withoutKey });
    expect(t.received.at(-1)).toEqual({ type: "api_agent_result", id: "cfg", status: "ok" });
    expect(t.stores.sessionStore.get(SESSION)?.config).toEqual(raised);
    t.hub.close();
  });

  test("利用額の台帳は閉じても消えず、開き直した会話の合計に続く", async () => {
    const t = makeHub();
    t.open();
    await t.hub.apiAgentSubmit(SESSION, "1 回目");
    t.workers[0]!.succeed(0.25);
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.open(DEFAULTS, true);
    expect(t.manager().status(SESSION)?.usage).toMatchObject({ totalUsd: 0.25, turns: 1 });
    t.hub.close();
  });

  test("定額プランに戻した会話は、残した API 作業の設定で開き直さず、送信でも開かない", async () => {
    const t = await closed();
    t.stores.ledgerStore.setRoute(CONV, "terminal");
    expect(t.stores.ledgerStore.load(CONV).idleClosed).toBeUndefined();
    await expect(t.hub.apiAgentSubmit(SESSION, "届かない")).rejects.toMatchObject({ code: "not_open" });
    expect(t.workers).toHaveLength(0);
    // 改めて API キーで続ける（引き継ぎ）ときは、利用者が選んだ設定を使う。
    t.open(DEFAULTS, true);
    expect(t.manager().status(SESSION)?.model).toBe(DEFAULTS.model);
    t.hub.close();
  });

  test("Tailii bot の会話は閉じても bot とのひもづけを保ち、開き直したターンにも bot を渡す", async () => {
    // bot の保存先はテストの実行全体で共有する HOME にある。後のテスト（保存先の有無で動きを変える Codex 等）に
    // 残さないよう、このテストが作ったときは最後に消す。
    const createdStore = !fs.existsSync(tailiiBots.root);
    try {
      await botConversationSurvivesIdleClose();
    } finally {
      tailiiBots.forgetConversation(CONV);
      if (createdStore) fs.rmSync(tailiiBots.root, { recursive: true, force: true });
    }
  });

  async function botConversationSurvivesIdleClose(): Promise<void> {
    const bot = tailiiBots.save({ name: "API bot", persona: "helpful", execution: { method: "claude_api" } });
    tailiiBots.linkConversation({ botId: bot.id, provider: "claude_api", sessionId: CONV, scopes: [mainScope] });
    const t = makeHub();
    t.open();
    await t.hub.apiAgentSubmit(SESSION, "1 回目");
    const firstToken = t.workers[0]!.start.tailiiBot?.token;
    expect(firstToken).toMatch(/^[a-f0-9]{64}$/);
    t.workers[0]!.succeed();
    t.advance(API_AGENT_IDLE_CLOSE_MS);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    expect(tailiiBots.conversation(CONV)?.botId).toBe(bot.id);
    await t.hub.apiAgentSubmit(SESSION, "2 回目");
    expect(t.workers[1]!.start).toMatchObject({ resume: true, model: USED.model });
    expect(t.workers[1]!.start.tailiiBot?.token).toBe(firstToken);
    t.hub.close();
  }
});

describe("hub の再起動をまたぐ", () => {
  test("記録に残る最後の使用時刻から数える。起動直後は猶予を置く", async () => {
    const stores = makeStores();
    const first = makeHub(stores);
    first.open();
    first.advance(5 * MINUTE);
    first.send({ type: "conversation_subscribe", session: SESSION });
    first.advance(2 * MINUTE);
    await first.hub.tick(); // 開いている間の時刻を記録へ残す
    first.hub.close();
    const lastActiveAt = stores.sessionStore.get(SESSION)?.lastActiveAt;
    expect(lastActiveAt).toBe(1_000_000_000 + 7 * MINUTE);

    // 期限を大きく過ぎてから hub が起動しても、すぐには閉じない（再接続した端末が開き直すのを待つ）。
    const second = makeHub(stores, lastActiveAt! + API_AGENT_IDLE_CLOSE_MS * 4);
    expect(second.manager().has(SESSION)).toBe(true);
    await second.hub.tick();
    expect(second.isOpen()).toBe(true);
    // 猶予は記録の時刻を書き換えない（書き換えると再起動のたびに閉じる時刻が先へずれる）。
    expect(stores.sessionStore.get(SESSION)?.lastActiveAt).toBe(lastActiveAt);
    second.advance(API_AGENT_IDLE_CLOSE_RESTORE_GRACE_MS);
    await second.hub.tick();
    expect(second.isOpen()).toBe(false);
    expect(stores.ledgerStore.load(CONV).idleClosed?.config).toEqual(USED);
    second.hub.close();
  });

  test("最後の使用時刻の無い旧記録は開いた時刻から数え、期限前なら残りの時間で閉じる", async () => {
    const stores = makeStores();
    const openedAt = 2_000_000_000;
    stores.sessionStore.put({ name: SESSION, conversationId: CONV, cwd: "/tmp/w", config: USED, openedAt });
    const t = makeHub(stores, openedAt + 20 * MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    t.advance(10 * MINUTE);
    await t.hub.tick();
    expect(t.isOpen()).toBe(false);
    t.hub.close();
  });

  test("hub の再起動で戻した会話でも、ターンの実行中は閉じない（実行中は記録の時刻を進める）", async () => {
    const stores = makeStores();
    stores.sessionStore.put({ name: SESSION, conversationId: CONV, cwd: "/tmp/w", config: USED, openedAt: 1, lastActiveAt: 1 });
    const t = makeHub(stores, 3_000_000_000);
    await t.hub.apiAgentSubmit(SESSION, "動かす");
    t.advance(API_AGENT_IDLE_CLOSE_MS * 2);
    await t.hub.tick();
    expect(t.isOpen()).toBe(true);
    expect(stores.sessionStore.get(SESSION)?.lastActiveAt).toBe(3_000_000_000 + API_AGENT_IDLE_CLOSE_MS * 2);
    t.hub.close();
  });
});
