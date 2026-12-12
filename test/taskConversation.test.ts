import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { connectEngine, EngineTimeoutError, type EngineConnection } from "../src/commands/chat/engineClient.js";
import { isCliSession } from "../src/approval/approvalMailbox.js";
import { apiTaskFailureKind } from "../src/apiAgent/worker.js";
import { liveTailiiSessions, REAPER_IDLE_TIMEOUT_SECONDS } from "../src/hub/reaper.js";
import { gitManagedWorktrees, gitWorktreeCreate, gitWorktreeReopenBase } from "../src/services/gitService.js";
import { changeSessionWorkdir, DEFAULT_WORKDIR_CHANGE_ADAPTERS } from "../src/engine/handlers/sessionWorkdir.js";
import type { HandlerContext } from "../src/engine/context.js";
import { claudeTranscriptCwd } from "../src/sessions/claudeTranscriptLocator.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { createClaudeTerminalWorkdirAdapter } from "../src/workdir/claudeTerminal.js";
import { makeTaskConversationPort, taskLaunchPlan, taskStartFailure, taskUsageResumeLaunch } from "../src/tasks/conversation.js";
import type { StartedSession } from "../src/tasks/driver.js";
import type { TaskFileState } from "../src/tasks/sessionProbe.js";
import type { ControlMessage } from "../src/protocol.js";
import { transitionTask } from "../src/tasks/state.js";
import { tailiiBots } from "../src/tailiiBot/store.js";
import type { TailiiBot } from "../src/tailiiBot/types.js";
import type { Task, TaskLaunchRecord } from "../src/tasks/types.js";
import { ok } from "./helpers.js";
import { task } from "./taskFixtures.js";

const initial = { status: "starting", cwd: os.homedir(), createWorktree: false, attempt: 1 } as const;
const fresh = () => task("task-a", initial);
const empty: TaskFileState = { exists: false, recorded: false, replied: false, state: "not_running" };
const apiExecution = { method: "claude_api", model: "claude-sonnet-4-6", permissionMode: "default", effort: "high",
  budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 }, keySource: { mode: "environment", environmentVariable: "TASK_KEY" },
} as const;

type Options = Parameters<typeof makeTaskConversationPort>[0];

function harness(overrides: Partial<Options> = {}, answer?: (request: Record<string, unknown>) => Partial<ControlMessage> | undefined | Promise<Partial<ControlMessage> | undefined>) {
  const requests: Record<string, unknown>[] = [];
  const saved: [TaskLaunchRecord, StartedSession | undefined][] = [];
  const close = vi.fn(async () => {});
  const fake: EngineConnection = {
    close,
    async request(request) {
      requests.push(request);
      const base = { id: request["id"], v: 2 };
      const overridden = await answer?.(request);
      if (overridden !== undefined) return { ...base, ...overridden } as ControlMessage;
      switch (request["type"]) {
        case "session_start": return { ...base, type: "session_list_response", sessions: [
          { name: request["name"], cwd: request["cwd"], alive: true, providerSessionId: request["resumeSessionId"] ?? "conversation-x" },
        ] } as ControlMessage;
        case "chat_send": return { ...base, type: "chat_send_result", status: "accepted" } as ControlMessage;
        case "codex_turn_start": return { ...base, type: "codex_turn_start_result", status: "started" } as ControlMessage;
        case "codex_thread_title_set": return { ...base, type: "codex_thread_title_set_result", ok: true, error: null } as ControlMessage;
        case "session_alive_query": return { ...base, type: "session_alive_query_result", name: request["name"], alive: true } as ControlMessage;
        case "api_delegate_options_request": return { ...base, type: "api_delegate_options_response", supported: true,
          claudeModels: { models: [{ id: apiExecution.model, name: "Claude", priceKnown: true }] } } as ControlMessage;
        case "pane_key_send": return { ...base, type: "pane_key_send_result", ok: true, error: null } as ControlMessage;
        default: throw new Error(`予想していない依頼 ${String(request["type"])}`);
      }
    },
  };
  const abort = new AbortController();
  const beginDelivery = vi.fn(() => true);
  const connect = vi.fn(async () => fake);
  const port = makeTaskConversationPort({
    connect, metadata: async () => undefined, probe: async () => empty, live: () => ({ running: false }),
    interruptCodex: vi.fn(async () => {}), now: () => 120,
    ...overrides,
  });
  const start = (entry: Task, inheritedWorktreePath?: string, inheritedWorktreeTask?: Task) => port.start(entry, {
    signal: abort.signal, inheritedWorktreePath, inheritedWorktreeTask, beginDelivery,
    checkpoint: async (record, session) => { saved.push([structuredClone(record), structuredClone(session)]); return true; },
  });
  return { port, start, requests, saved, close, connect, beginDelivery, abort };
}

it.each([false, true])("Codex の作成依頼を再開するときは相関済みメタデータだけを採用する (%s)", async (confirmed) => {
  const entry = { ...fresh(), execution: { method: "codex", permissionMode: "default" } } as const;
  const launch = { ...taskLaunchPlan(entry), requested: true };
  const h = harness({
    metadata: async () => ({ name: launch.name, id: "thread-for-attempt", cwd: entry.cwd, method: "codex" }),
    codexStartReply: (name, operationId) => confirmed && name === launch.name && operationId === launch.sendId
      ? { threadId: "thread-for-attempt", cwd: entry.cwd }
      : undefined,
  });
  const result = await h.start({ ...entry, launch });
  expect(h.requests.some(({ type }) => type === "session_start")).toBe(false);
  if (confirmed) {
    expect(result).toMatchObject({ kind: "started", sessionId: "thread-for-attempt" });
    expect(h.requests.find(({ type }) => type === "codex_turn_start"))
      .toMatchObject({ expectedConversationId: "thread-for-attempt" });
  } else {
    expect(result).toMatchObject({ kind: "attention", code: "codex_start_uncertain" });
    expect(h.requests.some(({ type }) => type === "codex_turn_start")).toBe(false);
  }
});

it.each([
  ["launch_failed", undefined],
  ["codex_start_rejected", "retryable"],
  ["bot_context_unavailable", "retryable"],
  ["bot_context_not_found", "permanent"],
  ["provider_consent_required", "permanent"],
] as const)("Codex の作成前の失敗を元の理由と再試行の可否で区別する (%s)", async (code, disposition) => {
  const entry = { ...fresh(), execution: { method: "codex", permissionMode: "default" } } as const;
  const h = harness({}, ({ type }) => type === "session_start" ? { type: "error", code, message: "時間切れ" } : undefined);
  const result = await h.start(entry);
  expect(h.saved.some(([launch]) => launch.requested === true)).toBe(true);
  if (disposition !== undefined) {
    expect(result).toMatchObject({ kind: "failed", code, disposition });
    expect(h.saved.at(-1)?.[0].requested).toBeUndefined();
  } else {
    expect(result).toMatchObject({ kind: "attention", code: "codex_start_uncertain" });
    expect(h.saved.at(-1)?.[0].requested).toBe(true);
  }
});

const taskCodexModel = "task-codex-model";
function taskCodexModels(request: Record<string, unknown>): Partial<ControlMessage> | undefined {
  if (request["type"] !== "codex_model_list_request") return undefined;
  return { type: "codex_model_list_response", models: [
    { id: taskCodexModel, displayName: "Codex", description: "", isDefault: true,
      supportedReasoningEfforts: ["high", "ultra", "persistent"] },
  ] };
}

it.each(["ultra", "persistent"])("Codex の工数 %s は機種の対応を照合し、値をそのまま送る", async (effort) => {
  const h = harness({}, taskCodexModels);
  const execution = { method: "codex", model: taskCodexModel, permissionMode: "default", effort } as const;
  expect(await h.start({ ...fresh(), execution })).toMatchObject({ kind: "started" });
  expect(h.requests.map((request) => request["type"])).toEqual([
    "codex_model_list_request", "session_start", "codex_thread_title_set", "codex_turn_start",
  ]);
  expect(h.requests.at(-1)).toMatchObject({ type: "codex_turn_start", effort });
});

it.each([undefined, taskCodexModel])("起動前はモデル %s の指定だけを照合し、工数はターン側の判定に委ねる", async (model) => {
  const h = harness({}, (request) => {
    if (request["type"] === "codex_model_list_request") return {
      type: "codex_model_list_response", models: [{ id: taskCodexModel, displayName: "Codex", description: "", isDefault: true,
        supportedReasoningEfforts: ["high"] }],
    };
    if (request["type"] === "codex_turn_start") return { type: "codex_turn_start_result", status: "failed", error: "bad_effort" };
    return undefined;
  });
  const execution = { method: "codex", model, permissionMode: "plan", effort: "persistent" } as const;
  expect(await h.start({ ...fresh(), execution })).toMatchObject({ kind: "failed", code: "bad_effort", disposition: "permanent" });
  expect(h.requests.at(-1)).toMatchObject({ type: "codex_turn_start", effort: "persistent", collaborationMode: "plan" });
});

it("作業先が消えた開いている Codex 会話でも、送信側で作業先を復帰できる", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "task-missing-cwd-"));
  const cwd = path.join(root, ".claude", "worktrees", "deleted");
  try {
    const h = harness({ metadata: async () => ({ name: "existing", id: "conversation-x", cwd }) });
    const execution = { method: "codex", model: taskCodexModel, permissionMode: "default", effort: "persistent" } as const;
    expect(await h.start({ ...fresh(), execution, sessionName: "existing", sessionId: "conversation-x" }))
      .toMatchObject({ kind: "started" });
    expect(h.requests.at(-1)).toMatchObject({ type: "codex_turn_start", effort: "persistent" });
    expect(h.requests.at(-1)?.["expectedCwd"]).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("手動完了は同じ会話の稼働・承認待ち・照合中の起動を確認し、会話に操作を送らない", async () => {
  let running = true;
  let file: TaskFileState = { ...empty, approvalId: "pending" };
  let conversationId = "original";
  const probe = vi.fn<Options["probe"]>(async () => file);
  const h = harness({ live: () => ({ running }), probe,
    metadata: async () => ({ name: "work", id: conversationId, cwd: os.homedir() }) });
  const entry = task("held", { status: "attention", attention: { code: "held_externally", sinceMs: 12 },
    sessionName: "work", sessionId: "original" });
  const prepare = () => h.port.prepareManualCompletion!(entry, h.abort.signal);
  expect(await prepare()).toEqual({ error: "task_conversation_busy" });
  expect(probe).not.toHaveBeenCalled();
  running = false;
  expect(await prepare()).toEqual({ error: "task_conversation_busy" });
  file = empty;
  probe.mockImplementationOnce(async () => { running = true; return empty; });
  expect(await prepare()).toEqual({ error: "task_conversation_busy" });
  running = false;
  expect(await prepare()).toEqual({ worktreePath: undefined });
  conversationId = "other";
  expect(await prepare()).toEqual({ error: "invalid_state" });
  expect(h.connect).not.toHaveBeenCalled();
});

it("Codex の開始印だけが残っているときは、記録を開いているプロセスがいなければ手動完了できる", async () => {
  const probeRolloutOpen = vi.fn<NonNullable<Options["probeRolloutOpen"]>>().mockResolvedValueOnce(true)
    .mockResolvedValueOnce(null).mockResolvedValueOnce(false);
  const h = harness({ probe: async () => ({ ...empty, state: "busy", busyCodexRollout: "/rollout.jsonl" }), probeRolloutOpen });
  const entry = task("held-codex", { status: "attention", attention: { code: "held_externally", sinceMs: 12 },
    execution: { method: "codex", permissionMode: "default" }, sessionName: "work", sessionId: "original" });
  const prepare = () => h.port.prepareManualCompletion!(entry, h.abort.signal);
  expect(await prepare()).toEqual({ error: "task_conversation_busy" });
  expect(await prepare()).toEqual({ error: "task_conversation_busy" });
  expect(await prepare()).toEqual({ worktreePath: undefined });
  expect(probeRolloutOpen).toHaveBeenCalledWith("/rollout.jsonl", h.abort.signal);
  expect(h.connect).not.toHaveBeenCalled();
});

it("Claude API タスクの会話でも端末での処理を確認し、稼働中なら手動完了を断る", async () => {
  const probe = vi.fn<Options["probe"]>(async () => ({ ...empty, state: "busy" }));
  const h = harness({ probe });
  const entry = task("held-api", { status: "attention", attention: { code: "held_externally", sinceMs: 12 },
    execution: apiExecution, sessionId: "same-conversation" });
  expect(await h.port.prepareManualCompletion!(entry, h.abort.signal)).toEqual({ error: "task_conversation_busy" });
  expect(probe.mock.calls[0]?.[0]).toMatchObject({ sessionId: "same-conversation", execution: { method: "claude" } });
});

it.each([true, false])("差し戻しの指摘を新しい送信IDで一度届ける (既存会話 %s)", async (hasSession) => {
  const previous = task("already-done", { ...initial, status: "completed", prompt: "当初の依頼",
    ...(hasSession ? { sessionName: "work", sessionId: "original", launch: {
      phase: "sent", generation: 2, name: "work", sendId: "old-send", promptKind: "initial",
    } } : {}),
  });
  const queued = transitionTask(previous, { type: "reopen", note: "例外処理を見直して" }, 120)!;
  const starting = transitionTask(queued, { type: "start" }, 121)!;
  const h = harness();
  expect(await h.start(starting)).toMatchObject({
    kind: "started", sessionId: hasSession ? "original" : "conversation-x",
  });
  expect(h.requests.filter(({ type }) => type === "session_start")).toHaveLength(hasSession ? 0 : 1);
  const sent = h.requests.filter(({ type }) => type === "chat_send");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    clientMessageId: taskLaunchPlan(starting).sendId, text: expect.stringContaining("例外処理を見直して"),
  });
  expect(sent[0]?.["clientMessageId"]).not.toBe("old-send");
  expect(String(sent[0]?.["text"]).includes("当初の依頼")).toBe(!hasSession);
  expect(h.saved.at(-1)?.[0]).toMatchObject({ phase: "sent", turnAttempt: 2 });
});

it("同じ名前が別の会話を指す場合は、差し戻しの受領照会も送信もしない", async () => {
  const fixture = harness({ metadata: async () => ({ name: "work", id: "different", cwd: os.homedir() }) });
  const entry = task("wrong-conversation", { ...initial, sessionName: "work", sessionId: "original",
    launch: { phase: "started", generation: 1, name: "work", sendId: "retry", promptKind: "continue", inputAtMs: 1 },
  });
  expect(await fixture.start(entry)).toMatchObject({ kind: "attention", code: "held_externally", sessionId: "original" });
  expect(fixture.requests).toEqual([]);
});

function recordedInitial() {
  const entry = fresh();
  const name = taskLaunchPlan(entry).name;
  return { ...entry, attempt: 2, sessionName: name, sessionId: "conversation-x", launch: {
    ...taskLaunchPlan(entry), phase: "started" as const, requested: true, inputAtMs: 80, text: "元の指示", turnAttempt: 1,
  } };
}

describe("タスクの会話の窓口", () => {
  const quotaTask = () => {
    const entry = task("quota", { ...initial, attempt: 2, sessionName: "work", sessionId: "original",
      execution: { method: "codex", permissionMode: "default" } });
    return { ...entry, launch: taskUsageResumeLaunch(entry, 110, 120) };
  };
  const quotaMetadata = async () => ({ name: "work", id: "original", cwd: os.homedir() });

  it("コマンドで作ったタスクも、利用者の設定のまま照合の指定を付けずに送る", async () => {
    const metadata = async (name: string) => ({ name, id: "conversation-x", cwd: os.homedir(), method: "claude" as const });
    const fixture = harness({ metadata });
    const entry = { ...fresh(), opsCreated: true, kindInstruction: "確認事項", promptAppendix: { text: "付加指示" } };
    expect(await fixture.start(entry)).toMatchObject({ kind: "started" });
    const sent = fixture.requests.find(({ type }) => type === "chat_send");
    expect(sent).toMatchObject({ text: `${entry.prompt}\n\n確認事項\n\n付加指示` });
    expect(sent).not.toHaveProperty("opsNormalTurn");
    expect(sent).not.toHaveProperty("opsExpectedPermissionMode");
  });

  it.each([
    ["動いている会話", true, "auto", "started"], ["動いている会話", true, "default", "failed"],
    ["閉じていた会話", false, "auto", "started"],
  ] as const)(
    "設定で許可モードを変えた Claude のタスクは、続きを送る前に会話の許可モードをそろえる（%s・切り替わった=%s）",
    async (_label, alive, reported, result) => {
      const metadata = async (name: string) => ({ name, id: "conversation-x", cwd: os.homedir(), method: "claude" as const });
      let current = "default";
      const fixture = harness({ metadata }, (request) => {
        if (request["type"] === "session_alive_query") return { type: "session_alive_query_result", name: "work", alive };
        if (request["type"] === "session_start") return { type: "session_list_response", sessions: [
          { name: "work", cwd: os.homedir(), alive: true, providerSessionId: "conversation-x" }] };
        if (request["type"] === "mode_get") return { type: "mode_set_response", mode: current };
        if (request["type"] === "mode_set") {
          current = request["mode"] === "auto" ? reported : String(request["mode"]);
          return { type: "mode_set_response", mode: current };
        }
        return undefined;
      });
      const entry: Task = { ...fresh(), attempt: 2, sessionName: "work", sessionId: "conversation-x",
        execution: { method: "claude", permissionMode: "auto" }, reopenPermissionMode: "auto", reviewInstruction: "直して" };
      const outcome = await fixture.start(entry);
      expect(outcome.kind).toBe(result);
      if (result === "failed") expect(outcome).toMatchObject({ code: "permission_mode_change_failed", disposition: "retryable" });
      const types = fixture.requests.map(({ type }) => type);
      expect(fixture.requests.find(({ type }) => type === "mode_set")).toMatchObject({ session: "work", mode: "auto" });
      expect(types.includes("session_start")).toBe(!alive);
      // そろえたことを確かめられたときだけ送る。そろわなければ元のモードへ戻す（ここでは元のままなので戻す必要はない）。
      expect(types.includes("chat_send")).toBe(result === "started");
      if (result === "started") expect(types.indexOf("mode_set")).toBeLessThan(types.indexOf("chat_send"));
      if (result === "failed") expect(current).toBe("default");
    });

  it("許可モードがすでにそろっていれば切り替えない", async () => {
    const metadata = async (name: string) => ({ name, id: "conversation-x", cwd: os.homedir(), method: "claude" as const });
    const fixture = harness({ metadata }, ({ type }) => type === "mode_get" ? { type: "mode_set_response", mode: "auto" } : undefined);
    const entry: Task = { ...fresh(), attempt: 2, sessionName: "work", sessionId: "conversation-x",
      execution: { method: "claude", permissionMode: "auto" }, reopenPermissionMode: "auto", reviewInstruction: "直して" };
    expect((await fixture.start(entry)).kind).toBe("started");
    expect(fixture.requests.some(({ type }) => type === "mode_set")).toBe(false);
  });

  it("ops で中止するタスクの名前が別の会話を指していたら割り込まない", async () => {
    const fixture = harness({ metadata: async (name) => ({ name, id: "different", cwd: os.homedir() }) });
    expect(await fixture.port.stop({ ...fresh(), status: "running", sessionName: "work", sessionId: "original" },
      fixture.abort.signal, true)).toBe(false);
    expect(fixture.requests).toEqual([]);
  });

  it("使用枠が戻ったら同じ Codex スレッドへ続行を一度送り、再起動後は同じ ID の受領を使う", async () => {
    const entry = quotaTask();
    const fixture = harness({ metadata: quotaMetadata, probe: async () => ({ ...empty, state: "idle", exists: true }) });
    expect(await fixture.start(entry)).toMatchObject({ kind: "started", sessionId: "original" });
    expect(fixture.requests.filter(({ type }) => type === "session_start")).toEqual([]);
    expect(fixture.requests.filter(({ type }) => type === "codex_turn_start")).toMatchObject([{
      expectedConversationId: "original", expectedCwd: await realpath(os.homedir()),
      clientUserMessageId: entry.launch.sendId, text: "使用量の上限で止まった作業を続けてください。",
    }]);
    const checkpoint = fixture.saved.find(([launch]) => launch.inputAtMs !== undefined && launch.phase === "started")?.[0];
    const restored = harness({ metadata: quotaMetadata }, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status: "delivered" } : undefined);
    expect(await restored.start({ ...entry, launch: checkpoint, attempt: 3 })).toMatchObject({ kind: "started" });
    expect(restored.requests).toMatchObject([{ type: "chat_receipt_query", clientMessageId: entry.launch.sendId }]);
    expect(restored.saved.at(-1)?.[0]).toMatchObject({ phase: "sent", turnAttempt: 3, sendId: entry.launch.sendId });
  });

  it("制限で止まった後に手動で発話していた場合は自動で続行を送らない", async () => {
    const fixture = harness({ metadata: quotaMetadata, probe: async () => ({
      ...empty, state: "idle", exists: true, latestUserAtMs: 111,
    }) });
    expect(await fixture.start(quotaTask())).toMatchObject({ kind: "attention", code: "held_externally" });
    expect(fixture.requests).toEqual([]);
  });

  it("Codex の利用枠待ちを中止するときは Claude のペインを確認しない", async () => {
    const usageWaiting = vi.fn(async () => true);
    const interruptCodex = vi.fn(async () => {});
    const fixture = harness({ usageWaiting, interruptCodex });
    expect(await fixture.port.stop({ ...quotaTask(), status: "deferred", reason: { code: "usage_limit" } },
      fixture.abort.signal)).toBe(true);
    expect(interruptCodex).toHaveBeenCalledExactlyOnceWith("work");
    expect(usageWaiting).not.toHaveBeenCalled();
  });

  it("選んだ bot の文脈を認証した作業会話へ加え、API 作業の設定はタスクから渡す", async () => {
    const bot: TailiiBot = { id: "selected", name: "作業役", persona: "確認しながら進める", authority: "propose",
      whenUnavailable: "wait", execution: { method: "claude", model: "opus" }, allowedProviders: ["claude", "claude_api"] };
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue(bot);
    const conversation = vi.spyOn(tailiiBots, "conversation").mockReturnValue({
      botId: bot.id, sessionId: "conversation-x", provider: "claude_api", token: "linked", scopes: [{ kind: "main" }],
    });
    const revoke = vi.fn();
    const authorizeExecutionBot = vi.fn(() => ({ token: "launch", revoke }));
    try {
      const fixture = harness({ authorizeExecutionBot });
      const entry = { ...fresh(), execution: apiExecution, executionBotId: bot.id };
      expect(await fixture.start(entry)).toMatchObject({ kind: "started" });
      expect(authorizeExecutionBot).toHaveBeenCalledWith(entry.id, taskLaunchPlan(entry).name, "claude_api");
      expect(fixture.connect).toHaveBeenCalledWith(fixture.abort.signal, "launch");
      expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({
        tailiiBotId: bot.id, agentType: "claude", executionRoute: "api", apiAgent: {
          model: apiExecution.model, budget: apiExecution.budget, keySource: apiExecution.keySource,
        },
      });
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      conversation.mockRestore();
      get.mockRestore();
    }
  });

  it("選んだ bot が削除された場合に別のエージェントで作業を始めない", async () => {
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue(undefined);
    try {
      const fixture = harness({ authorizeExecutionBot: () => ({ token: "launch", revoke: vi.fn() }) });
      expect(await fixture.start({ ...fresh(), executionBotId: "removed" })).toMatchObject({
        kind: "failed", code: "bot_not_found", disposition: "permanent",
      });
      expect(fixture.requests).toEqual([]);
    } finally {
      get.mockRestore();
    }
  });

  it("既存会話を再開するとき、登録した bot の紐付けを照合してから同じ会話を開く", async () => {
    const bot: TailiiBot = { id: "selected", name: "作業役", persona: "", authority: "propose", whenUnavailable: "wait",
      execution: { method: "codex" }, allowedProviders: ["codex"] };
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue(bot);
    const link = vi.spyOn(tailiiBots, "conversation").mockReturnValue({
      botId: bot.id, sessionId: "prior", provider: "codex", token: "linked", scopes: [{ kind: "main" }],
    });
    const entry: Task = { ...fresh(), executionBotId: bot.id, execution: { method: "codex", permissionMode: "plan" },
      sessionName: "work", sessionId: "prior" };
    const options = { authorizeExecutionBot: () => ({ token: "launch", revoke: vi.fn() }) };
    try {
      const existing = harness(options, ({ type }) => type === "session_alive_query"
        ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
      expect(await existing.start(entry)).toMatchObject({ kind: "started", sessionId: "prior" });
      expect(existing.requests.find(({ type }) => type === "session_start")).toMatchObject({
        tailiiBotId: bot.id, resumeSessionId: "prior", agentType: "codex",
      });
      expect(existing.requests.at(-1)).toMatchObject({ type: "codex_turn_start", collaborationMode: "plan" });
      link.mockReturnValue(undefined);
      const missing = harness(options);
      expect(await missing.start(entry)).toMatchObject({
        kind: "failed", code: "session_bot_conflict", disposition: "permanent",
      });
      expect(missing.requests).toEqual([]);
    } finally {
      link.mockRestore();
      get.mockRestore();
    }
  });

  it.each([true, false])("API へ引き継いだ会話での Claude タスクの再開 (API 作業が開いている %s)", async (alive) => {
    const bot: TailiiBot = { id: "selected", name: "作業役", persona: "", authority: "propose", whenUnavailable: "wait",
      execution: { method: "claude" }, allowedProviders: ["claude", "claude_api"] };
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue(bot);
    const previous = { botId: bot.id, sessionId: "prior", token: "linked", scopes: [{ kind: "main" as const }] };
    const link = vi.spyOn(tailiiBots, "conversation").mockReturnValue({ ...previous, provider: "claude_api" });
    const entry: Task = { ...fresh(), executionBotId: bot.id, execution: { method: "claude", permissionMode: "plan" },
      sessionName: "work", sessionId: previous.sessionId };
    try {
      const fixture = harness({ authorizeExecutionBot: () => ({ token: "launch", revoke: vi.fn() }) }, ({ type }) => {
        if (type === "session_alive_query") return { type: "session_alive_query_result", name: "work", alive };
        if (type === "session_start") link.mockReturnValue({ ...previous, provider: "claude" });
      });
      expect(await fixture.start(entry)).toMatchObject(alive
        ? { kind: "attention", code: "held_externally" } : { kind: "started", sessionId: previous.sessionId });
      const resumed = fixture.requests.find(({ type }) => type === "session_start");
      if (alive) expect(resumed).toBeUndefined();
      else expect(resumed).toMatchObject({ tailiiBotId: bot.id, resumeSessionId: previous.sessionId,
        agentType: "claude", permissionMode: "plan" });
      expect(fixture.requests.some(({ type }) => type === "chat_send")).toBe(!alive);
    } finally {
      link.mockRestore();
      get.mockRestore();
    }
  });

  it.each(["claude", "claude_api", "codex"] as const)("%s は 1 本の接続で起動・送信し、各段階を保存する", async (method) => {
    const execution = method === "claude_api" ? apiExecution : { method, permissionMode: "acceptEdits" as const };
    const fixture = harness();
    const result = await fixture.start({ ...fresh(), execution });
    expect(result).toMatchObject({ kind: "started", sessionId: "conversation-x", sessionName: /^s-tsk[0-9a-f]{16}$/ });
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    const { saved, requests } = fixture;
    expect(saved.map(([row]) => [row.phase, row.requested, row.inputAtMs])).toEqual([
      ["starting", undefined, undefined], ["starting", true, undefined], ["started", true, undefined],
      ["started", true, 120], ["sent", true, 120],
    ]);
    const start = requests.find(({ type }) => type === "session_start");
    expect(start).toMatchObject({ title: "task-a", deferSubscribe: true, cwd: os.homedir(), agentType: method === "claude_api" ? "claude" : method });
    if (method === "claude_api") {
      expect(start).toMatchObject({ executionRoute: "api", apiAgent: { keySource: apiExecution.keySource, budget: apiExecution.budget, effort: "high" } });
      expect(requests[0]).toMatchObject({ type: "api_delegate_options_request", claudeModels: { keySource: apiExecution.keySource } });
    }
    const send = requests.at(-1);
    if (method === "codex") {
      expect(start).not.toHaveProperty("codexSandbox");
      expect(requests.at(-2)).toMatchObject({ type: "codex_thread_title_set", threadId: "conversation-x", title: "task-a" });
      expect(send).toMatchObject({ type: "codex_turn_start", clientUserMessageId: saved[0]![0].sendId,
        approvalPolicy: "on-request", collaborationMode: "default", text: fresh().prompt });
      expect(send).not.toHaveProperty("sandbox");
    } else expect(send).toMatchObject({ type: "chat_send", clientMessageId: saved[0]![0].sendId, text: fresh().prompt });
  });

  it("最初の指示には末尾に付ける文言を足して送る", async () => {
    const fixture = harness();
    await fixture.start({ ...fresh(), promptAppendix: { text: "最後にコミット" } });
    expect(fixture.requests.at(-1)).toMatchObject({ type: "chat_send", text: `${fresh().prompt}\n\n最後にコミット` });
  });

  it.each([true, false])("Codex の差し戻しで sandbox を引き継ぎ、確認方法はプランのまま (会話が開いている %s)", async (alive) => {
    const previous = task("done-codex", { ...initial, status: "completed",
      execution: { method: "codex", permissionMode: "plan" }, sessionName: "work", sessionId: "original",
      launch: { phase: "sent", name: "work", sendId: "first-turn", generation: 1, promptKind: "initial" },
    });
    const queued = transitionTask(previous, { type: "reopen", note: "例外処理を見直して" }, 120)!;
    const starting = transitionTask(queued, { type: "start" }, 121)!;
    const fixture = harness({}, ({ type, name }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", name: String(name), alive } : undefined);
    expect(await fixture.start(starting)).toMatchObject({ kind: "started", sessionId: "original", sessionName: "work" });

    const starts = fixture.requests.filter(({ type }) => type === "session_start");
    expect(starts).toHaveLength(alive ? 0 : 1);
    if (!alive) {
      expect(starts[0]).toMatchObject({ name: "work", resumeSessionId: "original", peerCheck: true, agentType: "codex" });
      expect(starts[0]).not.toHaveProperty("codexSandbox");
    }
    const turns = fixture.requests.filter(({ type }) => type === "codex_turn_start");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ session: "work", text: expect.stringContaining("例外処理を見直して"),
      clientUserMessageId: taskLaunchPlan(starting).sendId, approvalPolicy: "on-request", collaborationMode: "plan" });
    expect(turns[0]).not.toHaveProperty("sandbox");
  });

  it.each([true, false])("API キーの差し戻しは、止まっていた会話を開き直してもタスクの設定を当て直す (会話が開いている %s)", async (alive) => {
    const previous = task("done-api", { ...initial, status: "completed", execution: apiExecution, sessionName: "work", sessionId: "original",
      launch: { phase: "sent", name: "work", sendId: "first-turn", generation: 1, promptKind: "initial" },
    });
    const queued = transitionTask(previous, { type: "reopen", note: "見直してください" }, 120)!;
    const starting = transitionTask(queued, { type: "start" }, 121)!;
    const fixture = harness({}, ({ type, name }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", name: String(name), alive }
      : type === "api_agent_configure" ? { type: "api_agent_configure_result", session: "work", ok: true } : undefined);
    expect(await fixture.start(starting)).toMatchObject({ kind: "started", sessionId: "original", sessionName: "work" });
    const types = fixture.requests.map(({ type }) => type)
      .filter((type) => type === "session_start" || type === "api_agent_configure" || type === "chat_send");
    // 30 分使われずに閉じた会話は、host が閉じたときの設定で開き直す。タスクは自分の実行プリセットを当て直してから送る。
    expect(types).toEqual(alive ? ["api_agent_configure", "chat_send"] : ["session_start", "api_agent_configure", "chat_send"]);
    const { method: _, ...config } = apiExecution;
    expect(fixture.requests.find(({ type }) => type === "api_agent_configure")).toMatchObject({ session: "work", config });
  });

  it("消した worktree の Codex 会話を本体のブランチで開き直し、後続には本体を渡さない", async () => {
    const root = await realpath(await mkdtemp(path.join(os.homedir(), "task-reopen-")));
    try {
      const old = path.join(root, ".claude/worktrees/gone");
      const previous = task("done-codex", { ...initial, status: "completed", cwd: root,
        project: { kind: "git", path: root }, createWorktree: true, worktreePath: old,
        execution: { method: "codex", permissionMode: "default" }, sessionName: "work", sessionId: "original",
      });
      const queued = transitionTask(previous, { type: "reopen", note: "見直してください" }, 120)!;
      const starting = transitionTask(queued, { type: "start" }, 121)!;
      for (const metadata of [undefined, { name: "work", id: "original", cwd: old }, { name: "work", id: "original", cwd: root }]) {
        const fixture = harness({ metadata: async () => metadata }, ({ type }) => type === "session_alive_query"
          ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
        expect(await fixture.start(starting)).toEqual({
          kind: "started", sessionId: "original", sessionName: "work", worktreePath: undefined,
        });
        expect(fixture.requests.filter(({ type }) => type === "session_start")).toEqual([
          expect.objectContaining({ cwd: root, resumeSessionId: "original", peerCheck: true }),
        ]);
        expect(fixture.requests.filter(({ type }) => type === "codex_turn_start")).toEqual([
          expect.objectContaining({ text: expect.stringContaining("見直してください") }),
        ]);
        expect(fixture.saved.at(-1)?.[1]).toHaveProperty("worktreePath", undefined);
      }
      const dependent = harness();
      expect(await dependent.start({ ...fresh(), inheritWorktreeFrom: previous.id }, old)).toEqual({
        kind: "failed", code: "worktree_missing", disposition: "permanent",
      });
      expect(dependent.requests).toEqual([]);
      const previouslyInherited = harness({}, ({ type }) => type === "session_alive_query"
        ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
      expect(await previouslyInherited.start({ ...starting, inheritWorktreeFrom: "source" })).toMatchObject({
        kind: "started", sessionId: "original", worktreePath: undefined,
      });
      expect(previouslyInherited.requests.find(({ type }) => type === "session_start")).toMatchObject({
        cwd: root, resumeSessionId: "original",
      });
      await mkdir(old, { recursive: true });
      const reusedPath = harness({ metadata: async () => ({ name: "work", id: "original", cwd: root }) });
      expect(await reusedPath.start({ ...fresh(), inheritWorktreeFrom: previous.id }, old, previous)).toEqual({
        kind: "failed", code: "worktree_missing", disposition: "permanent",
      });
      expect(reusedPath.requests).toEqual([]);
      const missingSubfolder = harness({
        metadata: async () => ({ name: "work", id: "original", cwd: path.join(old, "sub") }),
      }, ({ type }) => type === "session_alive_query"
        ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
      expect(await missingSubfolder.start(starting)).toEqual({
        kind: "failed", code: "invalid_cwd", disposition: "permanent",
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("保留から再開した依頼は、元の worktree の会話にだけ送る", async () => {
    const root = await realpath(await mkdtemp(path.join(os.homedir(), "task-return-hold-")));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
      git("init", "-b", "main");
      git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid", "commit", "--allow-empty", "-m", "Initial");
      const original = await gitWorktreeCreate(root, "main");
      const other = await gitWorktreeCreate(root, "main");
      expect(original.ok && other.ok).toBe(true);
      const subfolder = path.join(original.worktreePath, "old-cwd");
      await mkdir(subfolder);
      const starting = task("hold", { ...initial, cwd: root, project: { path: root, kind: "git" },
        worktreePath: subfolder, sessionName: "work", sessionId: "original", returnedToHold: true });
      const metadata = (cwd: string) => ({ name: "work", id: "original", cwd });
      const moved = harness({ metadata: async () => metadata(other.worktreePath) });
      expect(await moved.start(starting)).toEqual({ kind: "failed", code: "task_delivery_target_changed", disposition: "permanent" });
      expect(moved.beginDelivery).not.toHaveBeenCalled();

      const stable = harness({ metadata: async () => metadata(original.worktreePath) });
      expect(await stable.start(starting)).toMatchObject({ kind: "started", worktreePath: original.worktreePath });
      expect(stable.requests.find(({ type }) => type === "chat_send"))
        .toMatchObject({ expectedCwd: original.worktreePath, expectedConversationId: "original" });

      let latest = original.worktreePath;
      const movedDuringStart = harness({ metadata: async () => metadata(latest) }, ({ type }) => {
        if (type === "session_alive_query") {
          latest = other.worktreePath;
          return { type: "session_alive_query_result", name: "work", alive: true };
        }
        return undefined;
      });
      expect(await movedDuringStart.start(starting)).toEqual({ kind: "failed", code: "task_delivery_target_changed", disposition: "permanent" });
      expect(movedDuringStart.requests.find(({ type }) => type === "chat_send")).toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("同じ会話を後から登録済み worktree の配下へ移して差し戻すと、今の worktree を後続に渡す", async () => {
    const root = await realpath(await mkdtemp(path.join(os.homedir(), "task-reopen-")));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
      git("init", "-b", "main");
      git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid", "commit", "--allow-empty", "-m", "Initial");
      const old = path.join(root, ".claude/worktrees/old");
      git("worktree", "add", "-b", "worktree-old", old);
      git("worktree", "remove", old);
      const current = await gitWorktreeCreate(root, "main");
      expect(current.ok).toBe(true);
      const cwd = path.join(current.worktreePath, "subfolder");
      await mkdir(cwd);
      const freshInWorktree = harness();
      const fromExistingWorktree = { ...fresh(), project: { path: root, kind: "git" as const }, cwd, createWorktree: false };
      expect(await freshInWorktree.start(fromExistingWorktree)).toMatchObject({ kind: "started", worktreePath: cwd });
      expect(freshInWorktree.requests.find(({ type }) => type === "session_start")).toMatchObject({ cwd });
      expect(freshInWorktree.saved[0]?.[1]).toHaveProperty("worktreePath", current.worktreePath);
      git("-C", current.worktreePath, "switch", "-c", "new-branch");
      for (const worktreePath of [undefined, old]) {
        const previous = task("done-codex", { ...initial, status: "completed", cwd: root,
          project: { kind: "git", path: root }, worktreePath,
          execution: { method: "codex", permissionMode: "default" }, sessionName: "work", sessionId: "original",
        });
        const queued = transitionTask(previous, { type: "reopen", note: "見直してください" }, 120)!;
        const inherited = harness({ metadata: async () => ({ name: "work", id: "original", cwd }) });
        expect(await inherited.start({ ...fresh(), inheritWorktreeFrom: previous.id }, worktreePath, previous)).toMatchObject({
          kind: "started", worktreePath: current.worktreePath,
        });
        expect(inherited.requests.find(({ type }) => type === "session_start")).toMatchObject({ cwd: current.worktreePath });
        const starting = transitionTask(queued, { type: "start" }, 121)!;
        for (const alive of [true, false]) {
          const fixture = harness({
            metadata: async () => ({ name: "work", id: "original", cwd }),
          }, ({ type }) => type === "session_alive_query"
            ? { type: "session_alive_query_result", name: "work", alive } : undefined);
          expect(await fixture.start(starting)).toMatchObject({
            kind: "started", sessionId: "original", worktreePath: current.worktreePath,
          });
          const starts = fixture.requests.filter(({ type }) => type === "session_start");
          expect(starts).toHaveLength(alive ? 0 : 1);
          if (!alive) expect(starts[0]).toMatchObject({ cwd, resumeSessionId: "original" });
          expect(fixture.saved.at(-1)?.[1]).toHaveProperty("worktreePath", current.worktreePath);
        }
      }
      const manual = path.join(root, "manual-worktree");
      git("worktree", "add", "-b", "manual", manual);
      const source = task("done-codex", { ...initial, cwd: root, project: { kind: "git", path: root },
        execution: { method: "codex", permissionMode: "default" }, sessionName: "work", sessionId: "original",
        worktreePath: current.worktreePath,
      });
      const unrelated = harness({ metadata: async () => ({ name: "work", id: "original", cwd: manual }) });
      expect(await unrelated.start({ ...fresh(), inheritWorktreeFrom: source.id }, current.worktreePath, source))
        .toEqual({ kind: "failed", code: "worktree_missing", disposition: "permanent" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["codex", "claude", "claude_api"] as const)(
    "%s の差し戻しは移動を確かめるまで送信せず、再試行でも同じ新しい worktree を使う", async (method) => {
      const root = await realpath(await mkdtemp(path.join(os.homedir(), "task-reopen-new-")));
      try {
        const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
        git("init", "-b", "develop");
        const initialCwd = path.join(root, "subdir");
        await mkdir(initialCwd);
        await writeFile(path.join(initialCwd, "tracked"), "fixture\n");
        git("add", "subdir");
        git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid", "commit", "--allow-empty", "-m", "Initial");
        const base = await gitWorktreeReopenBase(initialCwd, root);
        expect(base?.branch).toBe("develop");
        let cwd = initialCwd;
        let loseResponseAfterMove = false;
        const fixture = harness({ metadata: async () => ({ name: "work", id: "original", cwd }) }, (message) => {
          if (message["type"] === "api_agent_configure") return { type: "api_agent_configure_result", ok: true };
          if (message["type"] !== "session_workdir_change") return undefined;
          expect(message).toMatchObject({ session: "work", expectedCwd: initialCwd, expectedConversationId: "original" });
          if (loseResponseAfterMove) cwd = String(message["cwd"]);
          return { type: "session_workdir_change_result", ok: false, error: "busy" };
        });
        const entry = task("reopen-with-worktree", { ...initial, cwd: initialCwd, project: { kind: "git", path: root },
          sessionName: "work", sessionId: "original", reviewInstruction: "依頼の指摘",
          execution: method === "claude_api" ? apiExecution : { method, permissionMode: "default" },
          reopenWorktree: { ...base!, id: "a".repeat(32), cwd: initialCwd },
        });
        git("switch", "-c", "other");
        expect(await fixture.start(entry)).toMatchObject({ kind: "failed", code: "worktree_base_changed" });
        expect((await gitManagedWorktrees(root))?.worktrees).toHaveLength(0);
        git("switch", "develop");
        expect(await fixture.start(entry)).toMatchObject({ kind: "failed", code: "worktree_move_failed" });
        expect(fixture.requests.some(({ type }) => type === "chat_send" || type === "codex_turn_start")).toBe(false);
        const created = (await gitManagedWorktrees(root))?.worktrees;
        expect(created).toHaveLength(1);
        expect(created?.[0]).toMatchObject({ branch: `worktree-reopen-${"a".repeat(32)}`, head: base?.commit });
        git("switch", "other");
        loseResponseAfterMove = true;
        expect(await fixture.start(entry)).toMatchObject({ kind: "failed", code: "worktree_move_failed" });
        expect(cwd).toBe(path.join(created![0]!.path, "subdir"));
        const before = fixture.requests.filter(({ type }) => type === "session_workdir_change").length;
        expect(await fixture.start(entry)).toMatchObject({ kind: "started", sessionId: "original", worktreePath: created?.[0]?.path });
        expect(fixture.requests.filter(({ type }) => type === "chat_send" || type === "codex_turn_start")).toEqual([
          expect.objectContaining({ text: expect.stringContaining("依頼の指摘"), expectedConversationId: "original", expectedCwd: cwd }),
        ]);
        expect((await gitManagedWorktrees(root))?.worktrees).toHaveLength(1);
        expect(fixture.requests.filter(({ type }) => type === "session_workdir_change")).toHaveLength(before);
      } finally { await rm(root, { recursive: true, force: true }); }
    },
  );

  it.each([
    { removed: true, destination: "worktree" },
    { removed: false, destination: "worktree" },
    { removed: false, destination: "main" },
    { removed: true, destination: "main" },
  ] as const)("取り込み後に閉じた会話の実ログを移してから再開する ($destination, removed=$removed)", async ({ removed, destination }) => {
    const fixtureDir = await realpath(await mkdtemp(path.join(os.homedir(), "task-reopen-log-")));
    try {
      const root = path.join(fixtureDir, "repo");
      await mkdir(root);
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" }).toString().trim();
      const commit = (message: string) => git("-c", "user.name=Tailii Test", "-c", "user.email=tailii@example.invalid",
        "commit", "--allow-empty", "-m", message);
      git("init", "-b", "develop");
      commit("Initial");
      const old = await gitWorktreeCreate(root, git("rev-parse", "HEAD"), "b".repeat(32), "develop");
      if (!old.ok) throw new Error("テスト用 worktree を作れない");
      commit("取り込み後の本体");
      if (removed) git("worktree", "remove", "--force", "--force", old.worktreePath);
      const id = "201d3dd7-52b6-4e20-b4fc-54a0758b813e";
      const projects = path.join(fixtureDir, "projects");
      const logFor = (cwd: string) => path.join(projects, claudeProjectSlug(cwd), `${id}.jsonl`);
      const source = logFor(old.worktreePath);
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, JSON.stringify({ type: "user", sessionId: id, cwd: old.worktreePath,
        message: { role: "user", content: "最初の依頼" } }) + "\n");
      const registry = path.join(fixtureDir, "sessions");
      await mkdir(registry);
      const metadata = new SessionMetadataStore(path.join(fixtureDir, "metadata"));
      metadata.put({ name: "work", cwd: old.worktreePath, createdAt: 1, claudeSessionId: id });
      const ctx = {
        state: { negotiatedVersion: 2 }, metadataStore: metadata,
        sessionManager: { list: async () => [] }, processingSessions: new Map(),
        hubRpc: async (request: { type: string; id: string; token: string }) => request.type === "workdir_change_begin"
          ? { type: "workdir_change_begin_result", id: request.id, status: "granted", token: request.token }
          : { type: "session_cwd_set_result", id: request.id, status: "ok" },
        hubLink: { send: () => {} },
      } as unknown as HandlerContext;
      const adapters = { ...DEFAULT_WORKDIR_CHANGE_ADAPTERS, claude_terminal: createClaudeTerminalWorkdirAdapter({
        projectsDir: projects, claudeSessionsDir: registry, log: () => {},
      }) };
      const target = destination === "main" ? root : path.join(root, ".claude", "worktrees", `reopen-${"a".repeat(32)}`);
      const h = harness({ metadata: async () => ({ name: "work", id, cwd: metadata.get("work")!.cwd }) }, async (request) => {
        if (request["type"] === "session_alive_query") return { type: "session_alive_query_result", name: "work", alive: false };
        if (request["type"] === "session_workdir_change") {
          return changeSessionWorkdir(request as Extract<ControlMessage, { type: "session_workdir_change" }>, ctx, adapters);
        }
        if (request["type"] === "session_start") {
          expect(request).toMatchObject({ cwd: target, resumeSessionId: id });
          expect(claudeTranscriptCwd(logFor(target))).toBe(target);
          expect(await readFile(logFor(target), "utf8")).toContain("最初の依頼");
          await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
        }
      });
      const previous = task("merged", { ...initial, status: "completed", cwd: root, project: { kind: "git", path: root },
        sessionName: "work", sessionId: id, worktreePath: old.worktreePath, execution: { method: "claude", permissionMode: "default" } });
      const queued = transitionTask(previous, { type: "reopen", note: "差し戻しの指摘" }, 120)!;
      const starting = transitionTask({ ...queued, reopenWorktree: {
        id: "a".repeat(32), branch: "develop", commit: git("rev-parse", "HEAD"),
        cwd: removed ? root : old.worktreePath, mergedTarget: destination,
      } }, { type: "start" }, 121)!;
      const result = await h.start(starting);
      expect(result).toMatchObject({ kind: "started", sessionId: id });
      expect(result).toHaveProperty("worktreePath", destination === "main" ? undefined : target);
      expect(h.requests.map(({ type }) => type)).toEqual(["session_alive_query", "session_workdir_change", "session_start", "chat_send"]);
      expect(h.requests.at(-1)).toMatchObject({ expectedCwd: target, expectedConversationId: id, text: expect.stringContaining("差し戻しの指摘") });
      if (destination === "worktree") {
        expect(git("-C", target, "rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
      }
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it.each(["read-only", "workspace-write", "danger-full-access"] as const)(
    "Codex タスクの明示 sandbox %s は新規起動とターンの両方へ渡す", async (codexSandbox) => {
      const fixture = harness();
      expect(await fixture.start({ ...fresh(), execution: { method: "codex", permissionMode: "plan", codexSandbox } }))
        .toMatchObject({ kind: "started" });
      expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({ codexSandbox });
      expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({
        sandbox: codexSandbox, approvalPolicy: "on-request", collaborationMode: "plan",
      });
    },
  );

  it("明示操作で既存の Codex 会話を読み取り専用にした後は、自動差し戻しでも維持する", async () => {
    const previous = task("restricted-codex", { ...initial, status: "completed", sessionName: "work", sessionId: "original",
      execution: { method: "codex", permissionMode: "plan", codexSandbox: "workspace-write" },
      conversationCodexSandboxes: { original: "read-only", other: "danger-full-access" },
      launch: { phase: "sent", name: "work", sendId: "first-turn", generation: 1, promptKind: "initial" },
    });
    const queued = transitionTask(previous, { type: "reopen", note: "見直してください" }, 120)!;
    const fixture = harness({}, ({ type }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
    expect(await fixture.start(transitionTask(queued, { type: "start" }, 121)!)).toMatchObject({ kind: "started", sessionId: "original" });
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({
      resumeSessionId: "original", codexSandbox: "read-only",
    });
    expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({ sandbox: "read-only" });
  });

  it("Codex の自動検証はプリセットの全アクセス指定より読み取り専用を優先する", async () => {
    const fixture = harness();
    expect(await fixture.start({ ...fresh(), execution: {
      method: "codex", permissionMode: "plan", codexSandbox: "danger-full-access",
    }, reviewKind: "verifier" }))
      .toMatchObject({ kind: "started" });
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({ codexSandbox: "read-only" });
    expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({
      sandbox: "read-only", approvalPolicy: "never",
    });
  });

  it.each([
    ["delivered", undefined, "started", false], ["pending", undefined, "started", true], ["unknown", undefined, "started", true],
    ["uncertain", undefined, "attention", false], ["pending", true, "attention", false], ["deleted", undefined, "cancelled", false],
  ] as const)("受領が %s（blocked=%s）なら結果は %s", async (status, blocked, result, sends) => {
    const fixture = harness({}, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status, blocked } : undefined);
    const entry = recordedInitial();
    expect((await fixture.start(entry)).kind).toBe(result);
    expect(fixture.requests[0]).toMatchObject({ type: "chat_receipt_query", clientMessageId: entry.launch.sendId });
    expect(fixture.requests.some(({ type }) => type === "session_start")).toBe(false);
    const output = fixture.requests.find(({ type }) => type === "chat_send");
    if (sends) expect(output).toMatchObject({ clientMessageId: entry.launch.sendId, text: "元の指示" });
    else expect(output).toBeUndefined();
  });

  it.each([
    ["bad_effort", "permanent"],
    ["effort_needs_model", "permanent"],
    ["model_list_unavailable", "retryable"],
  ])("Codex の復旧配送に対する %s は本文を渡す前の拒否として返す", async (error, disposition) => {
    const probe = vi.fn(async () => empty);
    const fixture = harness({ probe }, ({ type }) => {
      if (type === "chat_receipt_query") return { type: "chat_receipt_query_result", status: "unknown" };
      if (type === "codex_turn_start") return { type: "codex_turn_start_result", status: "failed", error };
      return undefined;
    });
    const entry = { ...recordedInitial(), execution: { method: "codex", permissionMode: "default", effort: "persistent" } } as const;
    expect(await fixture.start(entry)).toEqual({ kind: "failed", code: error, disposition, deliveryRejected: true });
    expect(probe).toHaveBeenCalledOnce();
    expect(fixture.requests.at(-1)).toMatchObject({ type: "codex_turn_start", clientUserMessageId: entry.launch.sendId });
  });

  it("記録に同じ発話がある場合と照会不能の場合は送り直さない", async () => {
    const entry = recordedInitial();
    const probe = vi.fn(async () => ({ ...empty, exists: true, recorded: true }));
    const transcript = harness({ probe }, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status: "unknown" } : undefined);
    expect((await transcript.start(entry)).kind).toBe("started");
    expect(transcript.requests).toHaveLength(1);
    const unreachable = harness({ probe }, ({ type }) => type === "chat_receipt_query"
      ? { type: "error", code: "chat_receipt_query_failed", message: "接続できない" } : undefined);
    expect(await unreachable.start(entry)).toMatchObject({ kind: "attention", code: "delivery_uncertain" });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(unreachable.requests).toHaveLength(1);
  });

  it("起動済みのメタを採用し、端末が終わった場合は peerCheck 付きで開く", async () => {
    const entry = recordedInitial();
    const fixture = harness({
      metadata: async () => ({ name: entry.sessionName, id: entry.sessionId, cwd: os.homedir() }),
    }, ({ type }) => type === "session_alive_query" ? { type: "session_alive_query_result", alive: false } : undefined);
    const restarted = { ...entry, sessionId: undefined, sessionName: undefined, launch: {
      ...entry.launch, phase: "starting" as const, inputAtMs: undefined, text: undefined,
    } };
    expect((await fixture.start(restarted)).kind).toBe("started");
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({
      resumeSessionId: entry.sessionId, peerCheck: true, name: entry.sessionName,
    });
    const conflict = harness({}, ({ type }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", alive: false }
      : type === "session_start" ? { type: "session_peer_conflict", holder: "tmux", busy: true, canTakeOver: true } : undefined);
    expect(await conflict.start({ ...entry, launch: { ...entry.launch, phase: "sent" } })).toMatchObject({
      kind: "attention", code: "held_externally",
    });
    expect(conflict.requests.some(({type}) => type === "chat_send")).toBe(false);
  });

  it("起動の失敗は最初から、配送済みなら同じ会話で続きから、実行方法指定なら新規会話で始める", async () => {
    const entry = recordedInitial();
    const first = harness();
    await first.start({ ...fresh(), launch: { ...taskLaunchPlan(fresh()), requested: true }, attempt: 2 });
    expect(first.requests.at(-1)).toMatchObject({ text: fresh().prompt });
    const continuation = harness();
    await continuation.start({ ...entry, launch: { ...entry.launch, phase: "sent" } });
    expect(continuation.requests.at(-1)).toMatchObject({ session: entry.sessionName, text: "続きから再開してください",
      clientMessageId: taskLaunchPlan({ ...entry, launch: { ...entry.launch, phase: "sent" } }).sendId });
    expect(continuation.requests.at(-1)?.clientMessageId).not.toBe(entry.launch.sendId);
    const scratch = harness();
    await scratch.start({ ...entry, retryFromScratch: true, sessionName: undefined, sessionId: undefined, launch: { ...entry.launch, phase: "sent" } });
    expect(scratch.requests[0]).toMatchObject({ type: "session_start" });
    expect(scratch.requests[0]?.name).not.toBe(entry.sessionName);
    expect(scratch.requests.at(-1)).toMatchObject({ text: entry.prompt });
    expect(scratch.saved[0]?.[0].generation).toBe(2);
  });

  it("アプリと同じ Git 要求で worktree を作り、引き継ぎは作成より優先する", async () => {
    const folder = await mkdtemp(path.join(os.homedir(), "task-tree-"));
    try {
      const fixture = harness({}, ({ type }) => type === "git_branch_list_request"
        ? { type: "git_branch_list_response", isRepo: true, branches: [{ name: "main", isCurrent: true }] as never }
        : type === "git_worktree_create_request" ? { type: "git_worktree_create_response", ok: true, worktreePath: folder } : undefined);
      expect(await fixture.start({ ...fresh(), createWorktree: true })).toMatchObject({ kind: "started", worktreePath: folder });
      expect(fixture.requests[1]).toMatchObject({ type: "git_worktree_create_request", baseBranch: "main" });
      expect(fixture.requests[2]).toMatchObject({ type: "session_start", cwd: folder });
      const inherit = harness();
      expect(await inherit.start({ ...fresh(), inheritWorktreeFrom: "prior", createWorktree: true }, folder))
        .toMatchObject({ kind: "started", worktreePath: folder });
      expect(inherit.requests[0]).toMatchObject({ type: "session_start", cwd: folder });
      expect(await inherit.start({ ...fresh(), inheritWorktreeFrom: "prior" })).toEqual({ kind: "failed", code: "worktree_missing", disposition: "permanent" });
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  it("指定モデルの照合が失敗したら起動せず、起動・送信の時間切れを分けて接続を閉じる", async () => {
    const bad = harness({}, ({ type }) => type === "claude_model_list_request"
      ? { type: "claude_model_list_response", models: [{ id: "different", displayName: "別のモデル" }] } : undefined);
    expect(await bad.start({ ...fresh(), execution: { method: "claude", model: "missing", permissionMode: "default" } }))
      .toEqual({ kind: "failed", code: "unknown_model", disposition: "permanent" });
    expect(bad.requests).toHaveLength(1);
    for (const stage of ["session_start", "chat_send"]) {
      const fixture = harness({}, ({ type }) => { if (type === stage) throw new EngineTimeoutError(stage); });
      expect(await fixture.start(fresh())).toMatchObject(stage === "session_start"
        ? { kind: "failed", code: "start_timeout", disposition: "retryable" } : { kind: "attention", code: "delivery_uncertain" });
      expect(fixture.close).toHaveBeenCalledTimes(1);
    }
  });

  it("Claude と API 作業は中断キー、Codex は既存の中断口を使い、停止を確認する", async () => {
    const interruptCodex = vi.fn(async () => {});
    const fixture = harness({ interruptCodex });
    for (const execution of [fresh().execution, apiExecution, { method: "codex", permissionMode: "default" } as const]) {
      expect(await fixture.port.stop({ ...fresh(), execution, sessionName: "active", status: "running" }, fixture.abort.signal)).toBe(true);
    }
    expect(interruptCodex).toHaveBeenCalledWith("active");
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests.every((request) => request.type === "pane_key_send" && request.key === "C-c")).toBe(true);
  });

  it("Claude の利用枠の持ち越しを中止し、自動再開の表示が消えたことを確かめる", async () => {
    const usageWaiting = vi.fn(async () => false);
    const fixture = harness({ usageWaiting });
    expect(await fixture.port.stop({ ...fresh(), sessionName: "active", status: "deferred", reason: { code: "usage_limit" } },
      fixture.abort.signal)).toBe(true);
    expect(fixture.requests).toContainEqual(expect.objectContaining({ type: "pane_key_send", key: "Escape" }));
    expect(usageWaiting).toHaveBeenCalledWith("active");
  });

  it("同じ会話で別のターンが動いている間は新しい入力を渡さない", async () => {
    const fixture = harness({ live: () => ({ running: true }) }, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status: "unknown" } : undefined);
    expect(await fixture.start(recordedInitial())).toMatchObject({ kind: "attention", code: "held_externally" });
    expect(fixture.requests.some(({ type }) => type === "chat_send")).toBe(false);
  });

  it("既知の一時障害だけをやり直し、上限と認証と不明な障害を区別する", () => {
    for (const code of ["http_529", "connection_error", "not_delivered", "worker_failed"]) {
      expect(taskStartFailure(code)).toMatchObject({ kind: "failed", disposition: "retryable" });
    }
    for (const code of ["no_api_key", "unexpected_auth", "sdk_unavailable", "folder_not_allowed", "api_agent_failed"]) {
      expect(taskStartFailure(code)).toMatchObject({ kind: "failed", disposition: "permanent" });
    }
    expect(taskStartFailure("budget_exhausted")).toEqual({ kind: "deferred", code: "budget_reached" });
    expect(apiTaskFailureKind({ status: 529, message: "秘密を含むかもしれない本文" })).toBe("server_error");
    expect(apiTaskFailureKind({ code: "ECONNRESET" })).toBe("connection_error");
    expect(apiTaskFailureKind({ message: "529" })).toBeUndefined();
  });
});

it("タスクの会話名でも 30 分の掃除を使い、CLI 専用の即拒否の対象にはならない", async () => {
  const name = taskLaunchPlan(fresh()).name;
  expect(isCliSession(name)).toBe(false);
  expect(isCliSession("s-cli0123456789abcdef")).toBe(true);
  expect(await liveTailiiSessions(async () => ok(`manual\n${name}\n`))).toEqual([name]);
  expect(REAPER_IDLE_TIMEOUT_SECONDS).toBe(30 * 60);
});

it("子 engine が hello を返す前に中断しても接続を終了する", async () => {
  const abort = new AbortController();
  const connecting = connectEngine({ argv: ["-e", "setInterval(() => {}, 1000)"], signal: abort.signal });
  abort.abort();
  await expect(connecting).rejects.toThrow();
});
