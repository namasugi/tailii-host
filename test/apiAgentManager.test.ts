// apiAgentManager.test.ts — API 作業の hub 側の制御（ターン・持ち越し・中断・予算・利用額・承認・設問・排他）。
// 作業プロセスは偽物（実 API・実 SDK は使わない）。

import { describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ApiAgentManager, type ApiAgentStatusMessage, type ApiAgentWorkerHandle } from "../src/apiAgent/manager.js";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { ApiAgentSessionStore } from "../src/apiAgent/sessionState.js";
import { ApiAgentRejectedError } from "../src/apiAgent/config.js";
import { API_AGENT_BOT_PROMPT_LIMIT, type HubToWorker, type WorkerToHub } from "../src/apiAgent/workerProtocol.js";
import type { ApiAgentConfig, QuestionPromptQuestion } from "../src/protocol.js";
import { captureClaudeBotSnapshot } from "../src/tailiiBot/runtime.js";
import { mainScope, TailiiBotStore } from "../src/tailiiBot/store.js";
import { makeTempDir } from "./helpers.js";

const CONV = "7b2c6a3f-ba60-45fd-89ae-cba51afaf7dc";
const KEY = "sk-ant-api03-" + "x".repeat(40);
const CONFIG: ApiAgentConfig = { model: "claude-haiku-5-5", permissionMode: "default", budget: { turnUsd: 0.5, conversationUsd: 1, maxTurns: 10 } };

class FakeWorker implements ApiAgentWorkerHandle {
  pid = 4242;
  sent: HubToWorker[] = [];
  killed: string[] = [];
  private messageListeners: ((m: WorkerToHub) => void)[] = [];
  private exitListeners: ((c: number | null) => void)[] = [];
  constructor(readonly env: NodeJS.ProcessEnv) {}
  send(message: HubToWorker): void { this.sent.push(message); }
  onMessage(listener: (m: WorkerToHub) => void): void { this.messageListeners.push(listener); }
  onExit(listener: (c: number | null) => void): void { this.exitListeners.push(listener); }
  kill(signal = "SIGTERM"): void { this.killed.push(signal); }
  emit(message: WorkerToHub): void { for (const l of this.messageListeners) l(message); }
  exit(code: number | null = 0): void { for (const l of this.exitListeners) l(code); }
  get start() { return this.sent.find((m) => m.t === "start") as Extract<HubToWorker, { t: "start" }>; }
  succeed(totalCostUsd: number | null, subtype = "success"): void {
    this.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" });
    this.emit({ t: "result", subtype, isError: subtype !== "success", totalCostUsd, numTurns: 1, sessionId: CONV, terminalReason: "completed" });
    this.exit(0);
  }
}

function setup(overrides: Partial<ConstructorParameters<typeof ApiAgentManager>[0]> = {}) {
  const dir = makeTempDir("api-agent-manager");
  const transcriptDir = path.join(dir, "projects");
  fs.mkdirSync(transcriptDir);
  const workers: FakeWorker[] = [];
  const statuses: ApiAgentStatusMessage[] = [];
  const processing: string[] = [];
  const questions: { session: string; id: string; questions: QuestionPromptQuestion[] }[] = [];
  const dismissed: string[] = [];
  const approvals: unknown[] = [];
  let holders: { pid: number; name: string }[] = [];
  let key: string | null = KEY;
  const ledgerStore = new ApiAgentLedgerStore(path.join(dir, "ledger"));
  const sessionStore = new ApiAgentSessionStore(path.join(dir, "sessions"));
  const manager = new ApiAgentManager({
    spawnWorker: (env) => { const w = new FakeWorker(env); workers.push(w); return w; },
    resolveKey: async () => key === null ? "no_api_key" : { secretEnv: { ANTHROPIC_API_KEY: key } },
    workerEnvironment: (secretEnv) => ({ HOME: "/h", ...secretEnv }),
    conversationHolders: () => holders,
    approval: async (request) => { approvals.push(request); return "allow"; },
    summarizeTool: (toolName, input) => ({ summary: `${toolName}:${String(input["file_path"] ?? "")}` }),
    onProcessing: (session, state) => processing.push(`${session}:${state}`),
    onStatus: (_session, status) => statuses.push(status),
    onQuestion: (event) => questions.push(event),
    onQuestionDismiss: (_session, id) => dismissed.push(id),
    ledgerStore, sessionStore,
    transcriptPath: (_cwd, id) => path.join(transcriptDir, `${id}.jsonl`),
    interruptGraceMs: 50,
    ...overrides,
  });
  return {
    manager, workers, statuses, processing, questions, dismissed, approvals, ledgerStore, sessionStore, transcriptDir,
    setHolders: (h: typeof holders) => { holders = h; },
    setKey: (k: string | null) => { key = k; },
    writeTranscript: (cost: number) => fs.writeFileSync(path.join(transcriptDir, `${CONV}.jsonl`),
      JSON.stringify({ type: "cost-state", totalCostUSD: cost }) + "\n"),
    last: () => statuses.at(-1)!,
  };
}

test("API 作業は起動または復元した時点の bot の指示を全ターンで使う", async () => {
  const tailiiBotStore = new TailiiBotStore(makeTempDir("api-agent-bot"));
  const bot = tailiiBotStore.save({ name: "Bot", persona: "最初の性格", execution: { method: "claude_api" } });
  tailiiBotStore.linkConversation({ botId: bot.id, sessionId: CONV, provider: "claude_api", scopes: [mainScope] });
  const request = { conversationId: CONV, cwd: "/tmp/w", config: CONFIG };
  const session = "cs-bot";
  const t = setup({ tailiiBotStore });
  t.manager.open(session, { ...request, resume: false });
  const initial = tailiiBotStore.currentVersion(bot.id);
  expect(tailiiBotStore.conversation(CONV)?.snapshotVersion).toBe(initial);
  await t.manager.submit(session, "one");
  const first = t.workers[0]!.start.tailiiBot;
  expect(first?.prompt).toContain("最初の性格");
  t.workers[0]!.succeed(0.05);

  tailiiBotStore.save({ id: bot.id, persona: "更新した性格" });
  t.manager.open(session, { ...request, resume: true });
  await t.manager.submit(session, "two");
  expect(t.workers[1]!.start.tailiiBot).toEqual(first);
  expect(tailiiBotStore.conversation(CONV)?.snapshotVersion).toBe(initial);
  t.workers[1]!.succeed(0.05);

  const restart = setup({ tailiiBotStore, ledgerStore: t.ledgerStore, sessionStore: t.sessionStore });
  expect(restart.manager.restore()).toEqual([session]);
  expect(tailiiBotStore.conversation(CONV)?.snapshotVersion).toBeGreaterThan(initial);
  await restart.manager.submit(session, "three");
  expect(restart.workers[0]!.start.tailiiBot?.prompt).toContain("更新した性格");
  restart.workers[0]!.succeed(0.05);
});

test("API 作業は全体の UTF-16 上限超過を起動と復元で拒み、編集後に同じ設定で開ける", () => {
  const healthyId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const session = "cs-bot-limit";
  const tailiiBotStore = new TailiiBotStore(makeTempDir("api-agent-bot-limit"));
  const bot = tailiiBotStore.save({ name: "Bot", execution: { method: "claude_api" } });
  const link = { botId: bot.id, sessionId: CONV, provider: "claude_api" as const, scopes: [mainScope] };
  tailiiBotStore.linkConversation({ ...link, reviewNote: "x" });
  const overhead = captureClaudeBotSnapshot(CONV, "claude_api", tailiiBotStore)!.prompt.length - 1;
  const fill = API_AGENT_BOT_PROMPT_LIMIT - overhead;
  const reviewNote = "😀".repeat(Math.floor(fill / 2)) + (fill % 2 === 0 ? "" : "x");
  tailiiBotStore.forgetConversation(CONV);
  tailiiBotStore.linkConversation({ ...link, reviewNote });

  const log = vi.fn();
  const t = setup({ tailiiBotStore, log });
  const request = { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false };
  expect(captureClaudeBotSnapshot(CONV, "claude_api", tailiiBotStore)!.prompt).toHaveLength(API_AGENT_BOT_PROMPT_LIMIT);
  t.manager.open(session, request);
  const initial = tailiiBotStore.conversation(CONV)?.snapshotVersion;
  tailiiBotStore.save({ id: bot.id, persona: "over limit" });
  t.manager.open("cs-healthy", { ...request, conversationId: healthyId });

  const restart = setup({ tailiiBotStore, log, ledgerStore: t.ledgerStore, sessionStore: t.sessionStore });
  expect(restart.manager.restore()).toEqual(["cs-healthy"]);
  expect(t.sessionStore.get(session)).toBeNull();
  expect(tailiiBotStore.conversation(CONV)?.snapshotVersion).toBe(initial);
  expect(() => restart.manager.open(session, { ...request, resume: true })).toThrow(ApiAgentRejectedError);
  expect(restart.manager.has(session)).toBe(false);
  expect(t.sessionStore.get(session)).toBeNull();
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/size=\d+ limit=100000/));
  expect(log.mock.calls.flat().join()).not.toContain("😀");
  expect(restart.workers).toEqual([]);

  tailiiBotStore.save({ id: bot.id, persona: "" });
  const config = { ...CONFIG, model: "unused-default" };
  restart.manager.open(session, { ...request, config, resume: true });
  expect(t.sessionStore.get(session)?.config).toEqual(CONFIG);
  expect(tailiiBotStore.conversation(CONV)?.snapshotVersion).toBeGreaterThan(initial!);
});

test("タスクから渡された題名を保存し、開き直しても上書きしない", () => {
  const t = setup();
  const request = { conversationId: CONV, cwd: "/tmp/w", config: CONFIG };
  t.manager.open("s-tsk1234567890123456", { ...request, resume: false, title: "タスクの題" });
  expect(t.ledgerStore.conversationInfo(CONV)).toEqual({ route: "api", title: "タスクの題" });
  t.manager.close("s-tsk1234567890123456");
  t.manager.open("different", { ...request, resume: true, title: "別の題" });
  expect(t.ledgerStore.conversationInfo(CONV)).toEqual({ route: "api", title: "タスクの題" });
});

test("キー解決中に手動ターンが先に始まった場合は、タスクの発話を台帳の印なしでキューに入れない", async () => {
  const key = { secretEnv: { ANTHROPIC_API_KEY: KEY } };
  const first = Promise.withResolvers<typeof key>();
  let requests = 0;
  const t = setup({ resolveKey: async () => ++requests === 1 ? first.promise : key });
  t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
  const task = t.manager.submit("cs-a", "タスクの指示", "queue-task");
  await t.manager.submit("cs-a", "手動の指示");
  first.resolve(key);
  await expect(task).rejects.toMatchObject({ code: "conversation_in_use" });
  expect(t.last().queued).toBe(0);
  t.workers[0]!.succeed(0.05);
  await t.manager.submit("cs-a", "再度タスクの指示", "queue-task");
  t.workers[1]!.succeed(0.02);
  expect(t.ledgerStore.load(CONV).turns.map((turn) => turn.taskId)).toEqual([undefined, "queue-task"]);
  expect(await t.ledgerStore.confirmedTaskSpend(0, Date.now() + 1)).toBe(0.02);
});

test("承認した API 作業の auto は対象ワーカーにだけ渡り、他の発話は次の通常ターンになる", async () => {
  const t = setup();
  const session = "ops-api";
  t.manager.open(session, { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
  const before = t.manager.opsApprovalState(session, CONV)!;
  const handoff = vi.fn();
  await t.manager.submitApprovedTurn(session, CONV, "承認した発話", before.revision, handoff);
  const approved = t.workers[0]!;
  expect(handoff).toHaveBeenCalledWith(approved.start.promptId);
  expect(approved.start).toMatchObject({ prompt: "承認した発話", permissionMode: "auto" });
  expect(t.sessionStore.get(session)?.config.permissionMode).toBe("default");
  expect(t.manager.opsApprovalState(session, CONV)?.idle).toBe(false);
  approved.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" });
  approved.emit({ t: "progress", progress: { phase: "thinking" } });
  expect(await t.manager.submit(session, "アプリからの追送")).toBe("queued");
  expect(await t.manager.sendQueuedNow(session)).toMatchObject({ status: "blocked" });
  expect(approved.sent.filter((message) => message.t === "steer")).toEqual([]);
  approved.succeed(0.05);
  await vi.waitFor(() => expect(t.workers[1]?.start).toMatchObject({ permissionMode: "default", prompt: "アプリからの追送" }));
  t.workers[1]!.succeed(0.07);
  await expect(t.manager.submitApprovedTurn(session, CONV, "再実行", before.revision, handoff))
    .rejects.toThrow("task_delivery_target_changed");
  expect(handoff).toHaveBeenCalledTimes(1);
});

test("承認付き送信のキー解決中に設定や先行ターンが変わると発話しない", async () => {
  for (const change of ["config", "turn"]) {
    const key = { secretEnv: { ANTHROPIC_API_KEY: KEY } };
    const waiting = Promise.withResolvers<typeof key>();
    let requests = 0;
    const t = setup({ resolveKey: async () => ++requests === 1 ? waiting.promise : key });
    const session = `ops-api-${change}`;
    t.manager.open(session, { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    const state = t.manager.opsApprovalState(session, CONV)!;
    const handoff = vi.fn();
    const approved = t.manager.submitApprovedTurn(session, CONV, "送信しない発話", state.revision, handoff);
    if (change === "config") t.manager.configure(session, { ...CONFIG, permissionMode: "acceptEdits" });
    else await t.manager.submit(session, "先行した発話");
    waiting.resolve(key);
    await expect(approved).rejects.toThrow("task_delivery_target_changed");
    expect(handoff).not.toHaveBeenCalled();
    expect(t.workers.every((worker) => worker.start?.permissionMode !== "auto")).toBe(true);
    t.workers.find((worker) => worker.start !== undefined)?.succeed(0.01);
  }
});

describe("API 作業の今すぐ送信", () => {
  async function ready() {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "one");
    const worker = t.workers[0]!;
    worker.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" });
    await t.manager.submit("cs-a", "two");
    return { ...t, worker };
  }
  function latestSteer(worker: FakeWorker) {
    return worker.sent.filter((m): m is Extract<HubToWorker, { t: "steer" }> => m.t === "steer").at(-1)!;
  }

  test("待機中の発話を一度だけ渡し、ACK 後に成功と空のキューを示す", async () => {
    const t = await ready();
    await t.manager.submit("cs-a", "three");
    expect(t.last().sendNowAvailable).toBe(true);
    const sending = t.manager.sendQueuedNow("cs-a");
    const command = latestSteer(t.worker);
    expect(command).toMatchObject({ prompt: "two\n\nthree" });
    expect(t.last()).toMatchObject({ queued: 2 });
    expect(t.last().sendNowAvailable).toBeUndefined();
    t.worker.emit({ t: "steer_result", id: command.id, status: "accepted" });
    expect(await sending).toEqual({ status: "sent" });
    expect(t.last().queued).toBe(0);
    expect(await t.manager.sendQueuedNow("cs-a")).toEqual({ status: "nothing_queued" });
    t.worker.succeed(0.03);
    expect(t.last().usage).toMatchObject({ totalUsd: 0.03, turns: 1 });
    expect(t.workers).toHaveLength(1);
  });

  test.each(["approval", "question"])("%s 待ちは追加送信せず、待機中の発話を保つ", async (phase) => {
    const t = await ready();
    t.worker.emit({ t: "progress", progress: { phase: phase as "approval" | "question" } });
    expect((await t.manager.sendQueuedNow("cs-a")).status).toBe("blocked");
    expect(t.last().queued).toBe(1);
    expect(latestSteer(t.worker)).toBeUndefined();
    t.manager.dispose("cs-a");
  });

  test("未対応の CLI には要求を送らず、対応版の状態でだけ利用可能にする", async () => {
    const t = await ready();
    t.worker.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.200" });
    expect((await t.manager.sendQueuedNow("cs-a")).status).toBe("blocked");
    expect(t.last().sendNowAvailable).toBeUndefined();
    expect(latestSteer(t.worker)).toBeUndefined();
    t.manager.dispose("cs-a");
  });

  test.each(["/clear", "/reset", "/new"])("%s で実行中の金額上限をリセットさせない", async (command) => {
    const t = await ready();
    await t.manager.submit("cs-a", command);
    expect((await t.manager.sendQueuedNow("cs-a")).status).toBe("blocked");
    expect(t.last().queued).toBe(2);
    expect(latestSteer(t.worker)).toBeUndefined();
    t.manager.dispose("cs-a");
  });

  test("期限切れの拒否は発話を送信待ちに戻す", async () => {
    const t = await ready();
    const sending = t.manager.sendQueuedNow("cs-a");
    t.worker.emit({ t: "steer_result", id: latestSteer(t.worker).id, status: "expired" });
    expect((await sending).status).toBe("failed");
    expect(t.last().queued).toBe(1);
    t.worker.succeed(0.02);
    await vi.waitFor(() => expect(t.workers).toHaveLength(2));
    expect(t.workers[1]!.start.prompt).toBe("two");
    t.workers[1]!.succeed(0.04);
  });

  test("応答の終了と入れ違っても待機中の発話を空扱いにせず、次のターンへ回す", async () => {
    const t = await ready();
    const sending = t.manager.sendQueuedNow("cs-a");
    t.worker.emit({ t: "steer_result", id: latestSteer(t.worker).id, status: "not_running" });
    expect((await sending).status).toBe("blocked");
    expect(t.last().queued).toBe(1);
    expect(t.last().sendNowAvailable).toBeUndefined();
    t.worker.succeed(0.02);
    await vi.waitFor(() => expect(t.workers).toHaveLength(2));
    expect(t.workers[1]!.start.prompt).toBe("two");
    t.workers[1]!.succeed(0.03);
  });

  test("ACK 前の終了は発話を入力欄へ戻し、自動で別の worker へ再送しない", async () => {
    const t = await ready();
    const sending = t.manager.sendQueuedNow("cs-a");
    await t.manager.submit("cs-a", "three");
    t.worker.exit();
    expect((await sending).status).toBe("failed");
    expect(t.last()).toMatchObject({ restoredTexts: ["two", "three"], queued: 0, usage: { unconfirmedTurns: 1 } });
    expect(t.workers).toHaveLength(1);
  });

  test("安全確認エラーでは未適用の発話を戻し、費用と終了理由を再起動後も復元する", async () => {
    const t = await ready();
    const sending = t.manager.sendQueuedNow("cs-a");
    const id = latestSteer(t.worker).id;
    t.worker.emit({ t: "steer_result", id, status: "accepted" });
    expect(await sending).toEqual({ status: "sent" });
    await t.manager.submit("cs-a", "three");
    t.worker.emit({ t: "steer_result", id, status: "not_applied" });
    t.worker.emit({ t: "result", subtype: "success", isError: true, totalCostUsd: 0.03,
      numTurns: 1, sessionId: CONV, terminalReason: "completed", failureKind: "auto_mode_unchecked" });
    t.worker.exit();
    const status = { state: "idle", outcome: "failed", error: "auto_mode_unchecked", queued: 0, usage: { totalUsd: 0.03 } };
    expect(t.last()).toMatchObject({ ...status, restoredTexts: ["two", "three"] });
    expect(t.workers).toHaveLength(1);
    expect(t.ledgerStore.load(CONV).turns.at(-1)).toMatchObject({ subtype: "success", error: "auto_mode_unchecked" });
    t.manager.configure("cs-a", { ...CONFIG, permissionMode: "acceptEdits" });
    expect(t.last()).toMatchObject({ ...status, permissionMode: "acceptEdits" });
    const restart = setup({ ledgerStore: t.ledgerStore, sessionStore: t.sessionStore });
    expect(restart.manager.restore()).toEqual(["cs-a"]);
    expect(restart.manager.status("cs-a")).toMatchObject(status);
  });

  test("アカウント確認で再開できない場合は理由を復元し、待ち行列を自動送信しない", async () => {
    const t = await ready();
    t.worker.emit({ t: "error", code: "query_failed", failureKind: "account_switch_required" });
    t.worker.exit();
    const status = { state: "idle", outcome: "failed", error: "account_switch_required", queued: 0 };
    expect(t.last()).toMatchObject({ ...status, restoredTexts: ["two"] });
    expect(t.workers).toHaveLength(1);
    expect(t.ledgerStore.load(CONV).turns.at(-1)).toMatchObject({ error: "account_switch_required" });
    const restart = setup({ ledgerStore: t.ledgerStore, sessionStore: t.sessionStore });
    expect(restart.manager.restore()).toEqual(["cs-a"]);
    expect(restart.manager.status("cs-a")).toMatchObject(status);
  });

  test("安全確認エラーと利用者の中断が重なったときは中断を優先する", async () => {
    const t = await ready();
    t.manager.interrupt("cs-a");
    t.worker.emit({ t: "result", subtype: "success", isError: true, totalCostUsd: 0.03,
      numTurns: 1, sessionId: CONV, terminalReason: "completed", failureKind: "auto_mode_unchecked" });
    t.worker.exit();
    expect(t.last()).toMatchObject({ outcome: "interrupted", restoredTexts: ["two"], usage: { totalUsd: 0.03 } });
    expect(t.last().error).toBeUndefined();
    expect(t.ledgerStore.load(CONV).turns.at(-1)?.error).toBeUndefined();
    expect(t.workers).toHaveLength(1);
  });

  test("ACK 不明のタイムアウト後に発話を自動再送しない", async () => {
    vi.useFakeTimers();
    try {
      const t = await ready();
      const sending = t.manager.sendQueuedNow("cs-a");
      await vi.advanceTimersByTimeAsync(5000);
      expect((await sending).status).toBe("failed");
      expect(t.last().queued).toBe(1);
      expect(t.worker.sent.filter((m) => m.t === "steer")).toHaveLength(1);
      t.manager.dispose("cs-a");
    } finally { vi.useRealTimers(); }
  });

  test("未読で戻った複数の即時反映は FIFO で入力欄へ戻す", async () => {
    const t = await ready();
    const first = t.manager.sendQueuedNow("cs-a"), firstId = latestSteer(t.worker).id;
    t.worker.emit({ t: "steer_result", id: firstId, status: "accepted" });
    await first;
    await t.manager.submit("cs-a", "three");
    const second = t.manager.sendQueuedNow("cs-a"), secondId = latestSteer(t.worker).id;
    t.worker.emit({ t: "steer_result", id: secondId, status: "accepted" });
    await second;
    await t.manager.submit("cs-a", "four");
    t.worker.emit({ t: "steer_result", id: firstId, status: "not_applied" });
    t.worker.emit({ t: "steer_result", id: secondId, status: "not_applied" });
    t.manager.interrupt("cs-a");
    t.worker.succeed(0.02, "error_during_execution");
    expect(t.last()).toMatchObject({ restoredTexts: ["two", "three", "four"], outcome: "interrupted", queued: 0 });
    expect(t.workers).toHaveLength(1);
  });

  test("未読で戻った発話と ACK 不明の発話が混ざっても受理順で入力欄へ戻す", async () => {
    const t = await ready();
    const first = t.manager.sendQueuedNow("cs-a"), firstId = latestSteer(t.worker).id;
    t.worker.emit({ t: "steer_result", id: firstId, status: "accepted" });
    await first;
    await t.manager.submit("cs-a", "three");
    const second = t.manager.sendQueuedNow("cs-a");
    await t.manager.submit("cs-a", "four");
    t.worker.emit({ t: "steer_result", id: firstId, status: "not_applied" });
    t.worker.exit();
    expect((await second).status).toBe("failed");
    expect(t.last().restoredTexts).toEqual(["two", "three", "four"]);
    expect(t.workers).toHaveLength(1);
  });
});

describe("ApiAgentManager", () => {
  test("新規 API 会話の進捗は状態照会でも復元し、終了後は消す", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    await t.manager.submit("cs-a", "hello");
    expect(t.last()).toMatchObject({ state: "running", progress: { phase: "starting" } });
    const worker = t.workers[0]!;
    worker.emit({ t: "progress", progress: { phase: "tool", toolName: "Read" } });
    expect(t.manager.status("cs-a")).toMatchObject({ progress: { phase: "tool", toolName: "Read" } });
    const count = t.statuses.length;
    worker.emit({ t: "progress", progress: { phase: "tool", toolName: "Read" } });
    expect(t.statuses).toHaveLength(count);
    t.manager.configure("cs-a", { ...CONFIG, permissionMode: "plan" });
    expect(t.last()).toMatchObject({ progress: { phase: "tool", toolName: "Read" } });
    worker.succeed(0.01);
    expect(t.last()).not.toHaveProperty("progress");
    worker.emit({ t: "progress", progress: { phase: "thinking" } });
    expect(t.last()).toMatchObject({ state: "idle" });
    expect(t.last()).not.toHaveProperty("progress");
    await t.manager.submit("cs-a", "next");
    expect(t.last()).toMatchObject({ progress: { phase: "starting" } });
  });

  test.each([
    { turnUsd: 0, conversationUsd: 0, expected: 0 },
    { turnUsd: 0.25, conversationUsd: 0, expected: 0.25 },
    { turnUsd: 0, conversationUsd: 1, expected: 0.2 },
    { turnUsd: 0.1, conversationUsd: 1, expected: 0.1 },
  ])("金額上限の組合せ $turnUsd / $conversationUsd を SDK へ渡す", async ({ turnUsd, conversationUsd, expected }) => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "one");
    t.workers[0]!.succeed(0.8);
    t.writeTranscript(0.8);
    t.manager.configure("cs-a", { ...CONFIG, effort: "low", budget: { turnUsd, conversationUsd, maxTurns: 1 } });
    await t.manager.submit("cs-a", "next");
    expect(t.workers[1]!.start.maxBudgetUsd).toBeCloseTo(expected);
    expect(t.workers[1]!.start).toMatchObject({ maxTurns: 1, effort: "low" });
    expect(t.last()).toMatchObject({ permissionMode: "default", effort: "low", budget: { maxTurns: 1 } });
  });

  test("会話上限到達は次の送信を待たず状態へ示し、上限なしで解除する", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "one");
    t.workers[0]!.succeed(1.01);
    expect(t.last()).toMatchObject({ state: "idle", outcome: "success", error: "budget_exhausted" });
    t.manager.configure("cs-a", { ...CONFIG, budget: { ...CONFIG.budget, conversationUsd: 0 } });
    expect(t.last().error).toBeUndefined();
  });

  test("会話予算で止まった持ち越しを、0 へ変更して同じ会話で再開する", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "one");
    await t.manager.submit("cs-a", "続き");
    t.writeTranscript(1.05);
    t.workers[0]!.succeed(1.05, "error_max_budget_usd");
    await vi.waitFor(() => expect(t.last()).toMatchObject({ error: "budget_exhausted", queued: 1 }));
    t.manager.configure("cs-a", { ...CONFIG, budget: { turnUsd: 0, conversationUsd: 0, maxTurns: 0 } });
    await vi.waitFor(() => expect(t.workers).toHaveLength(2));
    expect(t.workers[1]!.start).toMatchObject({ resume: true, conversationId: CONV, prompt: "続き", maxBudgetUsd: 0, maxTurns: 0 });
    t.workers[1]!.succeed(1.1);
    expect(t.last()).toMatchObject({ state: "idle", outcome: "success", queued: 0 });
    expect(t.last().error).toBeUndefined();
  });

  test("新規の会話: 1 ターン目は sessionId で始め、結果の額を台帳へ。2 ターン目は resume", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    expect(await t.manager.submit("cs-a", "hello")).toBe("started");
    const first = t.workers[0]!;
    expect(first.env["ANTHROPIC_API_KEY"]).toBe(KEY);
    expect(first.start).toMatchObject({ conversationId: CONV, resume: false, prompt: "hello", model: "claude-haiku-5-5", maxBudgetUsd: 0.5, maxTurns: 10, permissionMode: "default" });
    expect(t.processing).toEqual(["cs-a:active"]);
    expect(t.last()).toMatchObject({ state: "running", queued: 0 });
    t.writeTranscript(0.0019);
    first.succeed(0.0019);
    expect(t.processing).toEqual(["cs-a:active", "cs-a:done"]);
    expect(t.last()).toMatchObject({ state: "idle", outcome: "success", usage: { totalUsd: 0.0019, turns: 1, unconfirmedTurns: 0, lastTurnUsd: 0.0019 } });

    await t.manager.submit("cs-a", "next");
    const second = t.workers[1]!;
    expect(second.start).toMatchObject({ resume: true });
    // 結果の累計（再開は以前の分を含む）− 基準（JSONL の cost-state）= このターンの額。
    second.succeed(0.0026);
    expect(t.last().usage).toEqual({ totalUsd: 0.0026, turns: 2, unconfirmedTurns: 0, lastTurnUsd: 0.0007 });
    // 状態にもログにもキーは載らない。
    expect(JSON.stringify(t.statuses)).not.toContain(KEY);
    expect(fs.readFileSync(path.join(t.ledgerStore.directory, `${CONV}.json`), "utf8")).not.toContain(KEY);
  });

  test("処理中の発話は次のターンへまとめて持ち越す", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "one");
    expect(await t.manager.submit("cs-a", "two")).toBe("queued");
    expect(await t.manager.submit("cs-a", "three")).toBe("queued");
    expect(t.last()).toMatchObject({ state: "running", queued: 2 });
    t.workers[0]!.succeed(0.01);
    await vi.waitFor(() => expect(t.workers).toHaveLength(2));
    expect(t.workers[1]!.start.prompt).toBe("two\n\nthree");
    expect(t.last()).toMatchObject({ state: "running", queued: 0 });
  });

  test("権限の変更は次のターンへ反映し、モデル・予算・キーの取得元を保つ", async () => {
    const t = setup();
    const keySource = { mode: "file" as const, path: "~/api-key" };
    const config = { ...CONFIG, keySource };
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config, resume: true });
    await t.manager.submit("cs-a", "one");
    await t.manager.submit("cs-a", "two");
    t.manager.configure("cs-a", { ...CONFIG, permissionMode: "auto" });
    expect(t.workers[0]!.start.permissionMode).toBe("default");
    expect(t.last().permissionMode).toBe("auto");
    expect(t.sessionStore.get("cs-a")!.config).toEqual({ ...config, permissionMode: "auto" });
    t.workers[0]!.succeed(0.01);
    await vi.waitFor(() => expect(t.workers).toHaveLength(2));
    expect(t.workers[1]!.start).toMatchObject({
      resume: true, prompt: "two", model: CONFIG.model, permissionMode: "auto",
      maxTurns: CONFIG.budget.maxTurns, maxBudgetUsd: CONFIG.budget.turnUsd,
    });
    t.workers[1]!.succeed(0.02);
    t.manager.configure("cs-a", { ...CONFIG, keySource: { mode: "automatic" } });
    expect(t.sessionStore.get("cs-a")!.config.keySource).toEqual({ mode: "automatic" });
  });

  test("中断: interrupt を送り、終わらなければ強制終了。貯まっていた発話は送らずに返す", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "long");
    await t.manager.submit("cs-a", "later");
    expect(t.manager.interrupt("cs-a")).toBe(true);
    const worker = t.workers[0]!;
    expect(worker.sent.at(-1)).toEqual({ t: "interrupt" });
    expect(t.last().state).toBe("stopping");
    await vi.waitFor(() => expect(worker.killed).toEqual(["SIGTERM"]));
    worker.emit({ t: "result", subtype: "error_during_execution", isError: true, totalCostUsd: 0.0001, numTurns: 2, sessionId: CONV, terminalReason: "aborted_streaming" });
    worker.exit(null);
    expect(t.last()).toMatchObject({ state: "idle", outcome: "interrupted", queued: 0, restoredTexts: ["later"], usage: { totalUsd: 0.0001 } });
    expect(t.workers).toHaveLength(1);
    expect(t.manager.interrupt("cs-a")).toBe(false);
  });

  test("結果を受け取れずに終わったターンは利用額未確認（合計に足さない）", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    t.workers[0]!.emit({ t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: null, cliVersion: null });
    t.workers[0]!.exit(1);
    expect(t.last()).toMatchObject({ outcome: "result_unknown", usage: { totalUsd: 0, turns: 1, unconfirmedTurns: 1 } });
  });

  test("認証が想定外ならモデルを呼んでいないので台帳に残さず、unexpected_auth で止める", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    await t.manager.submit("cs-a", "queued");
    t.workers[0]!.emit({ t: "auth", ok: false, apiKeySource: null, apiProvider: "firstParty", cliVersion: null });
    t.workers[0]!.emit({ t: "error", code: "unexpected_auth" });
    t.workers[0]!.exit(3);
    expect(t.last()).toMatchObject({ error: "unexpected_auth", usage: { turns: 0, unconfirmedTurns: 0 }, restoredTexts: ["queued"] });
    expect(t.workers).toHaveLength(1);
  });

  test("キーが無ければ作業プロセスを起動せずに断る（no_api_key）", async () => {
    const t = setup();
    t.setKey(null);
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    await expect(t.manager.submit("cs-a", "x")).rejects.toMatchObject({ code: "no_api_key" });
    expect(t.workers).toHaveLength(0);
    expect(t.last().error).toBe("no_api_key");
  });

  test("ターン前の確認（SDK 未導入・版のずれ）で止める。作業プロセスもキーも使わない", async () => {
    const t = setup({ preflight: () => "sdk_version_mismatch" });
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    await expect(t.manager.submit("cs-a", "x")).rejects.toMatchObject({ code: "sdk_version_mismatch" });
    expect(t.workers).toHaveLength(0);
    expect(t.last().error).toBe("sdk_version_mismatch");
  });

  test("開いている会話の開き直しでは設定を上書きしない（変更は configure だけ）", () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    t.manager.configure("cs-a", { ...CONFIG, budget: { ...CONFIG.budget, conversationUsd: 9 } });
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    expect(t.last().budget.conversationUsd).toBe(9);
  });

  test("予算: 1 ターンの上限は min(1 ターン上限, 残り)。累計が上限に達したら始めない。上限を上げると持ち越しを続ける", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "a");
    t.workers[0]!.succeed(0.8);
    t.writeTranscript(0.8);
    await t.manager.submit("cs-a", "b");
    expect(t.workers[1]!.start.maxBudgetUsd).toBeCloseTo(0.2, 6);
    // SDK の上限はモデル呼び出しの後で判定するので、直後の 1 回分は超えうる（実測）。
    t.workers[1]!.succeed(1.05, "error_max_budget_usd");
    expect(t.last()).toMatchObject({ outcome: "turn_budget_reached", usage: { totalUsd: 1.05 } });
    await expect(t.manager.submit("cs-a", "c")).rejects.toBeInstanceOf(ApiAgentRejectedError);
    expect(t.last().error).toBe("budget_exhausted");
    expect(t.workers).toHaveLength(2);
    t.manager.configure("cs-a", { ...CONFIG, budget: { ...CONFIG.budget, conversationUsd: 3 } });
    expect(t.last().error).toBeUndefined();
  });

  test("同じ会話を端末側・Tailii 外で開いていれば断る（conversation_in_use）。別名で同じ会話 id も断る", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    expect(() => t.manager.open("cs-b", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true })).toThrow(ApiAgentRejectedError);
    t.setHolders([{ pid: 1, name: "code0630" }]);
    await expect(t.manager.submit("cs-a", "x")).rejects.toMatchObject({ code: "conversation_in_use" });
    expect(t.workers).toHaveLength(0);
  });

  test("承認: API 作業の承認の依頼には「許可してよい形の要約」を載せない（通知の上で許可させない, push v1.1 §6）", async () => {
    const t = setup({ summarizeTool: () => ({ summary: "ls -la" }) });
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    const worker = t.workers[0]!;
    worker.emit({ t: "permission_request", requestId: "r1", toolName: "Bash", input: { command: "ls -la" } });
    await vi.waitFor(() => expect(t.approvals).toHaveLength(1));
    expect(t.approvals[0]).not.toHaveProperty("allowSummary");
    worker.succeed(0.01);
  });

  test("承認: Write は既存の承認カードへ（要約付き）。答えを作業プロセスへ返す", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    const worker = t.workers[0]!;
    worker.emit({ t: "permission_request", requestId: "r1", toolName: "Write", input: { file_path: "/tmp/w/a.txt", content: "hi" } });
    await vi.waitFor(() => expect(worker.sent.at(-1)).toEqual({ t: "permission_response", requestId: "r1", behavior: "allow" }));
    expect(t.approvals).toEqual([expect.objectContaining({ id: "r1", session: "cs-a", tool: "Write", summary: "Write:/tmp/w/a.txt", cwd: "/tmp/w" })]);
    // ターンが終わったら承認待ちを中止する（保留中の承認が残らない）。
    const signal = (t.approvals[0] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);
    worker.succeed(0.01);
    expect(signal.aborted).toBe(true);
  });

  test("同時の設問を順番に表示し、SDK の取消と中断で対応するカードだけを閉じる", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "hello");
    const worker = t.workers[0]!;
    const ask = (requestId: string) => worker.emit({
      t: "permission_request", requestId, toolName: "AskUserQuestion",
      input: { questions: [{ question: "色は？", options: [{ label: "赤" }, { label: "青" }] }] },
    });
    ask("first");
    ask("hidden-cancel");
    ask("second");
    ask("third");
    expect(t.questions).toHaveLength(1);
    expect(t.manager.answerQuestion("api-agent-question-second", [])).toBe(false);
    worker.emit({ t: "permission_cancelled", requestId: "hidden-cancel" });
    expect(t.dismissed).toEqual([]);
    expect(t.manager.answerQuestion(t.questions[0]!.id, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(true);
    expect(worker.sent.at(-1)).toMatchObject({ t: "permission_response", requestId: "first", behavior: "allow" });
    expect(t.questions.map(({ id }) => id)).toEqual(["api-agent-question-first", "api-agent-question-second"]);
    worker.emit({ t: "permission_cancelled", requestId: "second" });
    expect(t.dismissed).toEqual(["api-agent-question-second"]);
    expect(t.questions.at(-1)?.id).toBe("api-agent-question-third");
    ask("waiting-at-interrupt");
    t.manager.interrupt("cs-a");
    ask("late");
    expect(t.questions).toHaveLength(3);
    expect(t.dismissed).toEqual(["api-agent-question-second", "api-agent-question-third"]);
    worker.emit({ t: "permission_cancelled", requestId: "third" });
    worker.exit();
    expect(t.dismissed).toHaveLength(2);
  });

  test.each(["送信エラー", "送信中の取消"])("設問回答の%sで別のカードを消さない", async (failure) => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "hello");
    const worker = t.workers[0]!;
    for (const requestId of ["first", "second"]) {
      worker.emit({
        t: "permission_request", requestId, toolName: "AskUserQuestion",
        input: { questions: [{ question: "色は？", options: [{ label: "赤" }, { label: "青" }] }] },
      });
    }
    const first = "api-agent-question-first";
    const second = "api-agent-question-second";
    const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    vi.spyOn(worker, "send").mockImplementationOnce(() => {
      if (failure === "送信エラー") throw new Error("IPC write failed");
      worker.emit({ t: "permission_cancelled", requestId: "first" });
    });
    expect(t.manager.answerQuestion(first, answers)).toBe(false);
    if (failure === "送信エラー") {
      expect(t.questions.map(({ id }) => id)).toEqual([first]);
      expect(t.dismissed).toEqual([]);
      expect(t.manager.answerQuestion(first, answers)).toBe(true);
      expect(worker.sent.at(-1)).toMatchObject({ t: "permission_response", requestId: "first" });
    } else {
      expect(t.dismissed).toEqual([first]);
    }
    expect(t.questions.map(({ id }) => id)).toEqual([first, second]);
    expect(t.manager.answerQuestion(second, answers)).toBe(true);
    expect(worker.sent.at(-1)).toMatchObject({ t: "permission_response", requestId: "second" });
    worker.exit();
  });

  test("設問: AskUserQuestion を設問カードへ写し、回答を { questions, answers } で返す。ターンが終われば片付ける", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    const worker = t.workers[0]!;
    const raw = [{ question: "色は？", header: "Color", options: [{ label: "赤", description: "a" }, { label: "青", description: "b" }], multiSelect: true }];
    worker.emit({ t: "permission_request", requestId: "q1", toolName: "AskUserQuestion", input: { questions: raw } });
    await vi.waitFor(() => expect(t.questions).toHaveLength(1));
    const event = t.questions[0]!;
    expect(event.questions).toEqual([{ header: "Color", question: "色は？", multiSelect: true, options: [{ label: "赤", description: "a" }, { label: "青", description: "b" }] }]);
    expect(t.manager.answerQuestion(event.id, [{ questionIndex: 0, selectedOptionIndexes: [0, 1], otherText: "緑", multiSelect: true }])).toBe(true);
    expect(worker.sent.at(-1)).toEqual({ t: "permission_response", requestId: "q1", behavior: "allow", updatedInput: { questions: raw, answers: { "色は？": "赤, 青, 緑" } } });
    expect(t.manager.answerQuestion(event.id, [])).toBe(false);

    worker.emit({ t: "permission_request", requestId: "q2", toolName: "AskUserQuestion", input: { questions: raw } });
    await vi.waitFor(() => expect(t.questions).toHaveLength(2));
    worker.succeed(0.01);
    expect(t.dismissed).toEqual([t.questions[1]!.id]);
  });

  test("設問カードが無い構成では AskUserQuestion を断る", async () => {
    const t = setup({ onQuestion: undefined });
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    t.workers[0]!.emit({ t: "permission_request", requestId: "q1", toolName: "AskUserQuestion", input: { questions: [{ question: "?", options: [{ label: "a" }] }] } });
    await vi.waitFor(() => expect(t.workers[0]!.sent.at(-1)).toMatchObject({ t: "permission_response", requestId: "q1", behavior: "deny" }));
  });

  test("終了: 作業プロセスを止め、開いている記録を消す（台帳は残す）。再起動後は記録から待機状態で戻す", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: true });
    t.manager.open("cs-b", { conversationId: "11111111-2222-4333-8444-555555555555", cwd: "/tmp/w", config: CONFIG, resume: true });
    await t.manager.submit("cs-a", "x");
    t.manager.dispose("cs-a");
    expect(t.workers[0]!.killed).toEqual(["SIGTERM"]);
    expect(t.sessionStore.get("cs-a")).toBeNull();
    expect(t.manager.has("cs-a")).toBe(false);
    await expect(t.manager.submit("cs-a", "y")).rejects.toMatchObject({ code: "not_open" });

    // hub の再起動: 前回 running のまま残ったターンは利用額未確認へ。
    await t.manager.submit("cs-b", "z");
    const restarted = setup();
    const again = new ApiAgentManager({
      ...({} as never),
      spawnWorker: () => { throw new Error("unused"); },
      resolveKey: async () => "no_api_key",
      workerEnvironment: () => ({}),
      conversationHolders: () => [],
      approval: async () => "deny",
      ledgerStore: t.ledgerStore, sessionStore: t.sessionStore,
      onStatus: (_s, status) => restarted.statuses.push(status),
    });
    expect(again.restore()).toEqual(["cs-b"]);
    expect(again.status("cs-b")).toMatchObject({ state: "idle", outcome: "result_unknown", usage: { turns: 1, unconfirmedTurns: 1 } });
  });

  test("新規の会話で 1 ターン目が JSONL を書く前に失敗したら、次も resume にしない", async () => {
    const t = setup();
    t.manager.open("cs-a", { conversationId: CONV, cwd: "/tmp/w", config: CONFIG, resume: false });
    await t.manager.submit("cs-a", "x");
    t.workers[0]!.emit({ t: "error", code: "query_failed" });
    t.workers[0]!.exit(5);
    await t.manager.submit("cs-a", "y");
    expect(t.workers[1]!.start.resume).toBe(false);
  });
});
