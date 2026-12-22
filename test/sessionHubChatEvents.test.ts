import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ClaudeTurnLifecycleEvent } from "../src/chat/transcriptTailer.js";
import { CodexSandboxTurnActiveError, CodexTurnNotStartedError, type CodexNativeTurnControllerOptions, type CodexTurnControllerRuntime } from "../src/codex/codexNativeTurnController.js";
import type { ChatEventInput } from "../src/hub/chatEventLog.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { SessionHub, type ApiAgentHubCallbacks, type SessionHubOptions } from "../src/hub/sessionHub.js";
import { readHeartbeat } from "../src/sessions/heartbeat.js";
import type { UsageLimitWaitState } from "../src/shared/usageLimitWait.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const SESSION = "work";
const hubs: SessionHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  vi.useRealTimers();
});

function harness(options: Partial<SessionHubOptions> = {}) {
  const events: ChatEventInput[] = [];
  const received: unknown[] = [];
  const metadataStore = makeTempStore();
  metadataStore.put({ name: SESSION, cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id", claudeSessionId: "old-id" });
  let lifecycle: ((event: ClaudeTurnLifecycleEvent) => void) | undefined;
  let usage: ((state: UsageLimitWaitState | null) => void) | undefined;
  const hub = new SessionHub({
    runner: async () => ok(""), metadataStore, heartbeatDir: makeTempDir("events-hb"), timeoutSeconds: 1800,
    now: () => 100, nowMs: () => 100_000, transcriptPathFor: () => null,
    questionInjector: async () => {}, chatInjector: async () => {},
    chatEvents: { append: (event) => events.push(event) },
    tailFactory: (_write, _codex, callback) => {
      lifecycle = callback;
      return { open() {}, stop() {} };
    },
    previewPumpFactory: (_write, _mode, _interval, callback) => {
      usage = callback;
      return { start() {}, stop() {} };
    },
    ...options,
  });
  hubs.push(hub);
  const client = {};
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  const send = (body: object, session = SESSION) => hub.handleClientMessage(client, JSON.stringify({ session, ...body }));
  const processing = (state: "active" | "done", event?: string, error?: string) =>
    hub.handleRelayMessage({ type: "session_processing", session: SESSION, state, event, error });
  const turnEnds = () => events.filter((event) => event.type === "turn_ended");
  const prompt = (id: string) => hub.handleRelayMessage({ type: "question_event", session: SESSION,
    event: "prompt", id, questions: [{ header: "色", question: "どの色？", multiSelect: false, options: [{ label: "青" }] }] });
  return { hub, events, received, send, processing, turnEnds, prompt, metadataStore,
    lifecycle: (event: ClaudeTurnLifecycleEvent) => lifecycle!(event),
    usage: (state: UsageLimitWaitState | null) => usage!(state) };
}

test("記録の書き手がなくても状態を届け、前面の購読だけを区別する", () => {
  const observe = vi.fn();
  const h = harness({ chatEvents: undefined, onChatObservation: observe });
  h.send({ type: "conversation_subscribe", preview: false, taskForeground: true });
  h.send({ type: "conversation_subscribe", preview: true });
  expect(observe).not.toHaveBeenCalled();
  h.send({ type: "conversation_subscribe", preview: true, taskForeground: true });
  expect(observe).toHaveBeenCalledWith({
    session: SESSION, conversationId: "conv-id", atMs: 100_000, event: { type: "conversation_opened" },
  });
  observe.mockImplementationOnce(() => { throw new Error("受け手の例外"); });
  expect(() => h.processing("active", "UserPromptSubmit")).not.toThrow();
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ event: { type: "turn_started" } }));
  expect(h.hub.processingSessionNames).toEqual([SESSION]);
});

test("通常の Claude 送信を確認済みの場合だけ、本文を永続ログへ残さず一度観測する", async () => {
  const observe = vi.fn();
  const inject = vi.fn<NonNullable<SessionHubOptions["chatInjector"]>>(async (_text, _session, context) => {
    if (context.clientMessageId === "confirmed") context.reviewFeedback?.onInputAccepted();
  });
  const h = harness({ chatInjector: inject, onChatObservation: observe,
    reviewFeedbackTask: (_session, conversationId) => conversationId === "conv-id" ? { taskId: "task-1", generation: "test-1" } : undefined });
  const send = async (id: string, text: string, reviewFeedback?: boolean, expected = "accepted") => {
    h.send({ type: "chat_send", id: "rpc-" + id, clientMessageId: id, text, reviewFeedback });
    await vi.waitFor(() => expect(h.received).toContainEqual({ type: "chat_send_result", id: "rpc-" + id, status: expected }));
  };
  await send("unconfirmed", "送信の証拠なし", true);
  await send("command", "/status");
  await send("confirmed", "/tmp/file.swift の修正をお願いします", true);
  await send("confirmed", "/tmp/file.swift の修正をお願いします", true, "duplicate");
  expect(inject).toHaveBeenCalledTimes(3);
  expect(observe.mock.calls.map(([value]) => value).filter((value) => value.event.type === "review_feedback_delivered"))
    .toEqual([{ session: SESSION, conversationId: "conv-id", atMs: 100_000,
      feedbackText: "/tmp/file.swift の修正をお願いします", reviewGeneration: "test-1",
      event: { type: "review_feedback_delivered", clientMessageId: "confirmed", inputAtMs: 100_000 } }]);
  expect(h.events.filter((event) => event.type === "review_feedback_delivered")).toEqual([{
    type: "review_feedback_delivered", session: SESSION, agent: "claude", conversationId: "conv-id",
    clientMessageId: "confirmed", inputAtMs: 100_000,
  }]);
});

test("確認カードの作成は元の会話が空いているときだけ送り、差し戻しにしない", async () => {
  const observe = vi.fn();
  const inject = vi.fn<NonNullable<SessionHubOptions["chatInjector"]>>(async (_text, _session, context) => {
    context.reviewFeedback?.onInputAccepted();
  });
  const h = harness({ chatInjector: inject, onChatObservation: observe,
    reviewFeedbackTask: () => ({ taskId: "task-1", generation: "test-1" }) });
  const cwd = makeTempDir("review-card-submission");
  h.metadataStore.put({ name: SESSION, cwd, createdAt: 0, providerSessionId: "conv-id" });
  const request = { session: SESSION, conversationId: "conv-id", cwd, method: "claude" as const,
    deliveryId: "tsk-review-1234", text: "確認カードを作ってください" };
  expect(await h.hub.submitTaskReviewCards({ ...request, conversationId: "other" })).toBe("review_cards_session_unavailable");
  h.processing("active", "UserPromptSubmit");
  expect(await h.hub.submitTaskReviewCards(request)).toBe("review_cards_session_busy");
  expect(inject).not.toHaveBeenCalled();
  h.processing("done", "Stop");
  expect(await h.hub.submitTaskReviewCards(request)).toBeUndefined();
  expect(inject).toHaveBeenCalledTimes(1);
  expect(inject.mock.calls[0]?.[2]).toMatchObject({ clientMessageId: request.deliveryId });
  expect(inject.mock.calls[0]?.[2].reviewFeedback).toBeUndefined();
  expect(h.events.filter((event) => event.type === "review_feedback_delivered")).toEqual([]);
});

test.each([true, false])("保留して再起動した発話は元の確認待ちが一致したときだけ差し戻す (%s)", async (sameGeneration) => {
  const receiptsPath = path.join(makeTempDir("review-feedback-restart"), "receipts.json");
  const firstGeneration = { taskId: "task-1", generation: "first" };
  const fixtures: Partial<SessionHubOptions> = { chatReceiptsPath: receiptsPath,
    reviewFeedbackTask: () => firstGeneration };
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const first = harness({ ...fixtures, chatInjector: async () => waiting });
  first.send({ type: "chat_send", id: "first", clientMessageId: "first", text: "already injecting" });
  first.send({ type: "chat_send", id: "queued", clientMessageId: "queued", text: "feedback", reviewFeedback: true });
  const finishing = first.hub.drainForShutdown(5_000, 5);
  release();
  await finishing;
  first.hub.close();
  const injected: string[] = [];
  const restored = harness({ ...fixtures, metadataStore: first.metadataStore,
    reviewFeedbackTask: () => sameGeneration ? firstGeneration : { ...firstGeneration, generation: "second" },
    chatInjector: async (text, _session, context) => {
      injected.push(text);
      context.reviewFeedback?.onInputAccepted();
    } });
  restored.hub.restoreChatReceipts();
  await vi.waitFor(() => expect(restored.events).toContainEqual(expect.objectContaining({
    type: "message_delivered", clientMessageId: "queued",
  })));
  expect(injected).toEqual(["feedback"]);
  expect(restored.events.filter((event) => event.type === "review_feedback_delivered")).toHaveLength(sameGeneration ? 1 : 0);
});

test("Codex の steer を除外し、新規ターンの受理を元スレッドへ結びつける", async () => {
  const h = harness({ reviewFeedbackTask: (_session, conversationId) =>
    conversationId === "conv-id" ? { taskId: "task-1", generation: "first" } : undefined,
    codexTurnControllerFactory: () => ({
      async startTurn(options) {
        if (options.clientUserMessageId === "fresh") options.onNewTurn?.("fresh-turn");
        return "resolved-turn";
      },
      closeSession() {},
      close() {},
    }) });
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id" });
  for (const id of ["steered", "fresh"]) {
    h.send({ type: "codex_turn_submit", id, threadId: "conv-id", cwd: "/tmp/work", clientUserMessageId: id,
      text: "修正をお願いします", reviewFeedback: true, effort: null, sandbox: null });
    await vi.waitFor(() => expect(h.received).toContainEqual(expect.objectContaining({
      type: "codex_turn_result", id, status: "started",
    })));
  }
  expect(h.events.filter((event) => event.type === "review_feedback_delivered")).toEqual([
    { type: "review_feedback_delivered", session: SESSION, conversationId: "conv-id", agent: "codex",
      clientMessageId: "fresh", inputAtMs: 100_000 },
  ]);
});

test("保留中に Claude の作業先を変えた差し戻しは注入せず、非配達として順番から外す", async () => {
  const inject = vi.fn(async () => {});
  const h = harness({ chatInjector: inject });
  const cwd = makeTempDir("task-delivery-target");
  h.metadataStore.put({ name: SESSION, cwd, createdAt: 0, claudeSessionId: "conv-id" });
  h.prompt("keep-held");
  h.send({ type: "chat_send", id: "guarded", clientMessageId: "guarded", text: "差し戻し",
    expectedConversationId: "conv-id", expectedCwd: cwd });
  expect(inject).not.toHaveBeenCalled();
  h.metadataStore.put({ name: SESSION, cwd: makeTempDir("task-moved-away"), createdAt: 0, claudeSessionId: "conv-id" });
  h.hub.handleRelayMessage({ type: "question_event", session: SESSION, event: "dismiss", id: "keep-held" });
  await vi.waitFor(() => expect(h.received).toContainEqual({
    type: "chat_send_result", id: "guarded", status: "failed", error: "task_delivery_target_changed",
  }));
  h.send({ type: "chat_receipt_query", id: "receipt", clientMessageId: "guarded" });
  expect(h.received).toContainEqual({ type: "chat_receipt_query_result", id: "receipt", status: "unknown" });
  expect(inject).not.toHaveBeenCalled();
});

test("Codex の差し戻しは開始直前の会話IDを照合し、別スレッドに送らない", async () => {
  const startTurn = vi.fn(async () => "turn");
  const h = harness({
    taskCodexConversationPolicy: async () => {
      h.metadataStore.put({ name: SESSION, cwd, createdAt: 0, providerSessionId: "changed", agent: "codex" });
      return undefined;
    },
    codexTurnControllerFactory: () => ({ startTurn, closeSession() {}, close() {} }),
  });
  const cwd = makeTempDir("task-codex-target");
  h.metadataStore.put({ name: SESSION, cwd, createdAt: 0, providerSessionId: "conv-id", agent: "codex" });
  h.send({ type: "codex_turn_submit", id: "guarded", clientUserMessageId: "guarded", text: "差し戻し",
    threadId: "conv-id", cwd, effort: null, approvalPolicy: null, expectedConversationId: "conv-id", expectedCwd: cwd });
  await vi.waitFor(() => expect(h.received).toContainEqual({
    type: "codex_turn_result", id: "guarded", status: "failed", error: "task_delivery_target_changed",
  }));
  expect(startTurn).not.toHaveBeenCalled();
});

test.each([
  [{ kind: "work", sandbox: "read-only" }, undefined, "danger-full-access", undefined, "read-only"],
  [{ kind: "work" }, undefined, null, undefined, undefined],
  [{ kind: "work", sandbox: "read-only" }, true, "workspace-write", undefined, "workspace-write"],
  [{ kind: "work", sandbox: "danger-full-access" }, undefined, "workspace-write", true, "workspace-write"],
  [{ kind: "work", sandbox: "read-only" }, undefined, "workspace-write", true, "read-only"],
  [{ kind: "work", sandbox: "workspace-write" }, undefined, "read-only", true, "read-only"],
  [{ kind: "work", sandbox: "workspace-write" }, undefined, null, true, "workspace-write"],
  [{ kind: "review" }, true, "danger-full-access", undefined, "read-only"],
  [undefined, undefined, "danger-full-access", undefined, "danger-full-access"],
] as const)("Codex の既存スレッドの権限をタスクと一般会話で区別する (%s, %s, %s)", async (policy, override, sandbox, cli, expected) => {
  const startTurn = vi.fn(async (options: Parameters<CodexTurnControllerRuntime["startTurn"]>[0]) => {
    options.onNewTurn?.("started-turn");
    return "started-turn";
  });
  const save = vi.fn();
  const h = harness({
    taskCodexConversationPolicy: async (threadId) => threadId === "conv-id" ? policy : undefined,
    recordTaskCodexSandbox: save,
    codexTurnControllerFactory: () => ({ startTurn, closeSession() {}, close() {} }),
  });
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id" });
  h.send({ type: "codex_turn_submit", id: "message", threadId: "conv-id", cwd: "/tmp/work",
    clientUserMessageId: "message", text: "続き", effort: null, sandbox, taskSandboxOverride: override, cliSandboxPolicy: cli });
  await vi.waitFor(() => expect(h.received).toContainEqual(expect.objectContaining({ type: "codex_turn_result", status: "started" })));
  expect(startTurn).toHaveBeenCalledWith(expect.objectContaining({ sandbox: expected, threadId: "conv-id" }));
  if (policy?.kind === "work" && override === true) expect(save).toHaveBeenCalledWith("conv-id", sandbox);
  else expect(save).not.toHaveBeenCalled();
});

test.each([false, true])("Codex の拒否・steer では明示権限を保存しない (拒否: %s)", async (rejected) => {
  const save = vi.fn();
  const h = harness({
    taskCodexConversationPolicy: () => ({ kind: "work", sandbox: "read-only" }),
    recordTaskCodexSandbox: save,
    codexTurnControllerFactory: () => ({
      async startTurn() {
        if (rejected) throw new Error("rejected");
        return "existing-turn";
      },
      closeSession() {}, close() {},
    }),
  });
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id" });
  h.send({ type: "codex_turn_submit", id: "message", threadId: "conv-id", cwd: "/tmp/work",
    clientUserMessageId: "message", text: "続き", effort: null, sandbox: "workspace-write", taskSandboxOverride: true });
  await vi.waitFor(() => expect(h.received).toContainEqual(expect.objectContaining({
    type: "codex_turn_result", status: rejected ? "failed" : "started",
  })));
  expect(save).not.toHaveBeenCalled();
});

test("実行中の権限変更は未配送を返し、同じ入力IDの再送で適用できる", async () => {
  let active = true;
  const save = vi.fn();
  const h = harness({
    taskCodexConversationPolicy: () => ({ kind: "work", sandbox: "workspace-write" }),
    recordTaskCodexSandbox: save,
    codexTurnControllerFactory: () => ({
      async startTurn(options) {
        expect(options).toMatchObject({ sandbox: "read-only", requireNewTurn: true });
        if (active) throw new CodexSandboxTurnActiveError();
        options.onNewTurn?.("turn-new");
        return "turn-new";
      },
      closeSession() {}, close() {},
    }),
  });
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id" });
  const submit = { type: "codex_turn_submit", threadId: "conv-id", cwd: "/tmp/work",
    clientUserMessageId: "message", text: "続き", effort: null, sandbox: "read-only", taskSandboxOverride: true };
  for (const id of ["first", "second"]) {
    h.send({ ...submit, id, explicitRetry: id === "second" });
    await vi.waitFor(() => expect(h.received).toContainEqual({
      type: "codex_turn_result", id, status: "failed", error: "task_sandbox_turn_active",
    }));
  }
  expect(save).not.toHaveBeenCalled();
  active = false;
  h.send({ ...submit, id: "last", explicitRetry: true });
  await vi.waitFor(() => expect(h.received).toContainEqual({ type: "codex_turn_result", id: "last", status: "started" }));
  expect(save).toHaveBeenCalledExactlyOnceWith("conv-id", "read-only");
});

test("保留中だった Codex タスクの配送が未送信で消えた後も、同じ ID の新規配送は工数を照合する", async () => {
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
  const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>()
    .mockImplementationOnce(() => first)
    .mockRejectedValueOnce(new CodexTurnNotStartedError("bad_effort"));
  const h = harness({ codexTurnControllerFactory: () => ({ startTurn, closeSession() {}, close() {} }) });
  const cwd = makeTempDir("task-effort-retry");
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd, createdAt: 0, providerSessionId: "conv-id" });
  const submit = { type: "codex_turn_submit", threadId: "conv-id", cwd, expectedConversationId: "conv-id",
    clientUserMessageId: "task-delivery", text: "続き", effort: "persistent", validateTaskEffort: true };
  h.send({ ...submit, id: "first" });
  await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1));
  expect(h.hub.chatReceiptStatus(SESSION, submit.clientUserMessageId)).toBe("pending");
  rejectFirst(new CodexTurnNotStartedError("接続失敗"));
  await vi.waitFor(() => expect(h.hub.chatReceiptStatus(SESSION, submit.clientUserMessageId)).toBe("unknown"));
  h.send({ ...submit, id: "again" });
  await vi.waitFor(() => expect(h.received).toContainEqual({ type: "codex_turn_result", id: "again", status: "failed", error: "bad_effort" }));
  expect(h.hub.chatReceiptStatus(SESSION, submit.clientUserMessageId)).toBe("unknown");
  expect(startTurn).toHaveBeenNthCalledWith(2, expect.objectContaining({ effort: "persistent", validateTaskEffort: true }));
});

test("旧 hub の未送信キューでは会話に束縛されたタスク配送だけ工数を照合する", async () => {
  const chatReceiptsPath = path.join(makeTempDir("old-task-effort-queue"), "receipts.json");
  const cwd = makeTempDir("old-task-effort-cwd");
  const taskId = `tsk-${"a".repeat(24)}`;
  const cardId = `tsk-review-${"b".repeat(64)}`;
  const unboundId = `tsk-${"c".repeat(24)}`;
  const common = { type: "codex_turn_submit", session: SESSION, text: "指示", effort: "xhigh", approvalPolicy: null,
    threadId: "conv-id", cwd };
  const queuedCodex = [
    { ...common, id: "task", clientUserMessageId: taskId, expectedConversationId: "conv-id" },
    { ...common, id: "card", clientUserMessageId: cardId, expectedConversationId: "conv-id" },
    { ...common, id: "unbound", clientUserMessageId: unboundId },
    { ...common, id: "chat", clientUserMessageId: "normal-chat", expectedConversationId: "conv-id" },
  ];
  fs.writeFileSync(chatReceiptsPath, JSON.stringify({ version: 1, sessions: { [SESSION]: {
    delivered: [], queued: [], injecting: [], deliveredCodex: [], queuedCodex, startingCodex: [],
    codexOrder: queuedCodex.map((message) => message.clientUserMessageId),
  } } }));
  const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>(async (request) => {
    if (request.validateTaskEffort === true) throw new CodexTurnNotStartedError("bad_effort");
    return "turn";
  });
  const h = harness({ chatReceiptsPath, codexTurnControllerFactory: () => ({ startTurn, closeSession() {}, close() {} }) });
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd, createdAt: 0, providerSessionId: "conv-id" });
  h.hub.restoreChatReceipts();
  await vi.waitFor(() => expect(h.hub.chatReceiptStatus(SESSION, "normal-chat")).toBe("delivered"));
  expect(h.hub.chatReceiptStatus(SESSION, taskId)).toBe("unknown");
  expect(h.hub.chatReceiptStatus(SESSION, cardId)).toBe("unknown");
  expect(h.hub.chatReceiptStatus(SESSION, unboundId)).toBe("delivered");
  expect(startTurn.mock.calls.map(([request]) => request.validateTaskEffort)).toEqual([true, true, undefined, undefined]);
});

test("Codex 確認カードの工数も照合し、非対応を配送不明にしない", async () => {
  const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>().mockRejectedValue(new CodexTurnNotStartedError("bad_effort"));
  const h = harness({ codexTurnControllerFactory: () => ({ startTurn, closeSession() {}, close() {} }) });
  const cwd = makeTempDir("task-card-effort");
  h.metadataStore.put({ name: SESSION, agent: "codex", cwd, createdAt: 0, providerSessionId: "conv-id" });
  const deliveryId = "task-card-delivery";
  expect(await h.hub.submitTaskReviewCards({ session: SESSION, conversationId: "conv-id", cwd, method: "codex",
    deliveryId, text: "確認カード", effort: "persistent" })).toBe("bad_effort");
  expect(h.hub.chatReceiptStatus(SESSION, deliveryId)).toBe("unknown");
  expect(startTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ effort: "persistent", validateTaskEffort: true }));
});

test("API 作業では配送レシートと新規 worker の受理の両方を待つ", async () => {
  let inputAccepted: (() => void) | undefined;
  const h = harness({ reviewFeedbackTask: () => ({ taskId: "task-1", generation: "first" }),
    chatInjector: async (_text, _session, context) => {
      if (context.clientMessageId === "queued") context.reviewFeedback?.onDeferred();
      else inputAccepted = context.reviewFeedback?.onInputAccepted;
    } });
  h.metadataStore.put({ name: SESSION, cwd: "/tmp/work", createdAt: 0, providerSessionId: "conv-id", executionRoute: "api" });
  for (const id of ["queued", "started"]) {
    h.send({ type: "chat_send", id, clientMessageId: id, text: "修正をお願いします", reviewFeedback: true });
    await vi.waitFor(() => expect(h.received).toContainEqual({ type: "chat_send_result", id, status: "accepted" }));
  }
  const feedbackEvents = () => h.events.filter((event) => event.type === "review_feedback_delivered");
  expect(feedbackEvents()).toEqual([]);
  expect(inputAccepted).toBeDefined();
  inputAccepted?.();
  inputAccepted?.();
  expect(feedbackEvents()).toMatchObject([{ clientMessageId: "started", conversationId: "conv-id" }]);
});

test("新 hook が無い場合も、対応する時刻の transcript 発話を照合して差し戻す", async () => {
  const transcript = path.join(makeTempDir("review-feedback-transcript"), "transcript.jsonl");
  const h = harness({ transcriptPathFor: () => transcript,
    reviewFeedbackTask: () => ({ taskId: "task-1", generation: "first" }) });
  const prompt = "出力を見直してください";
  const transcriptLine = (text: string, atMs: number) => JSON.stringify({
    type: "user", timestamp: new Date(atMs).toISOString(), message: { role: "user", content: text },
  });
  h.send({ type: "conversation_subscribe" });
  h.send({ type: "chat_send", id: "new", clientMessageId: "new", text: prompt, reviewFeedback: true });
  await vi.waitFor(() => expect(h.received).toContainEqual({ type: "chat_send_result", id: "new", status: "accepted" }));
  fs.writeFileSync(transcript, [
    transcriptLine(prompt, 99_000),
    transcriptLine("端末の別の入力", 100_002),
    transcriptLine(prompt, 100_003),
  ].join("\n") + "\n");
  h.lifecycle({ kind: "turn_start", atMs: 99_000 });
  h.lifecycle({ kind: "turn_start", atMs: 100_002 });
  const feedbackEvents = () => h.events.filter((event) => event.type === "review_feedback_delivered");
  expect(feedbackEvents()).toEqual([]);
  h.lifecycle({ kind: "turn_start", atMs: 100_003 });
  expect(feedbackEvents()).toMatchObject([{ clientMessageId: "new", conversationId: "conv-id" }]);
});

test("開始より先に届いた失敗の hook を発火時刻とともに状態の受け手へ渡す", () => {
  const observe = vi.fn();
  const h = harness({ onChatObservation: observe });
  h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state: "done",
    event: "StopFailure", error: "server_error", atMs: 99_999 });
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ atMs: 99_999,
    event: { type: "turn_ended", outcome: "failed", error: "server_error" },
  }));
  expect(h.events).toEqual([]);
});

test.each(["hook", "marker"])("Claude の中断の hook とマーカーを一つの終端として扱う (%s が先)", (first) => {
  const heartbeatDir = makeTempDir("interrupted-hb");
  const h = harness({ heartbeatDir });
  const promptId = "11111111-2222-3333-4444-555555555555";
  h.send({ type: "conversation_subscribe" });
  h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state: "active",
    event: "UserPromptSubmit", atMs: 99_950, promptId });
  h.prompt("q-interrupted");
  const interrupt = () => h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state: "done",
    event: "Interrupt", atMs: 100_002, promptId });
  const marker = () => h.lifecycle({ kind: "interrupted", atMs: 100_001 });
  if (first === "hook") interrupt();
  marker();
  if (first === "marker") interrupt();
  h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state: "done",
    event: "StopFailure", atMs: 100_003, error: "server_error", promptId });
  expect(h.hub.processingSessionNames).toEqual([]);
  expect(readHeartbeat(heartbeatDir, SESSION)?.state).toBe("idle");
  expect(h.received).toContainEqual(expect.objectContaining({ type: "question_event", event: "dismiss", id: "q-interrupted" }));
  expect(h.turnEnds()).toMatchObject([{ outcome: "interrupted" }]);
});

test("先着した Interrupt は同じ発話だけを閉じ、次の発話への遅着を無視する", () => {
  const observe = vi.fn();
  const h = harness({ onChatObservation: observe });
  const first = "11111111-2222-3333-4444-555555555555";
  const second = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const relay = (state: "active" | "done", event: string, atMs: number, promptId: string) =>
    h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state, event, atMs, promptId });
  relay("done", "Interrupt", 100_000, first);
  relay("active", "UserPromptSubmit", 99_999, first);
  expect(h.hub.processingSessionNames).toEqual([]);
  relay("active", "UserPromptSubmit", 100_001, second);
  relay("done", "Interrupt", 100_002, first);
  h.send({ type: "session_processing", state: "done", event: "prompt-cancelled", atMs: 100_000 });
  expect(h.hub.processingSessionNames).toEqual([SESSION]);
  expect(observe.mock.calls.map(([value]) => value.event)).toEqual([
    { type: "turn_ended", outcome: "interrupted" }, { type: "turn_started" },
  ]);
});

test("Claude の自動再開が前の prompt_id を共有しても、再開後の Stop が効く", () => {
  vi.useFakeTimers();
  let nowMs = 100_000;
  const h = harness({ nowMs: () => nowMs });
  const promptId = "11111111-2222-3333-4444-555555555555";
  const relay = (state: "active" | "done", event: string, atMs = nowMs) =>
    h.hub.handleRelayMessage({ type: "session_processing", session: SESSION, state, event, atMs, promptId });
  relay("active", "UserPromptSubmit");
  relay("done", "Interrupt", ++nowMs);
  nowMs += 4_000;
  relay("active", "PreToolUse");
  relay("done", "Interrupt", 100_001);
  expect(h.hub.processingSessionNames).toEqual([SESSION]);
  relay("done", "Stop", ++nowMs);
  vi.advanceTimersByTime(3_000);
  expect(h.hub.processingSessionNames).toEqual([]);
  expect(h.turnEnds()).toMatchObject([{ outcome: "interrupted" }, { outcome: "completed" }]);
});

test("完了は 3 秒待つ。処理再開・廃棄・close で予約を消す", () => {
  vi.useFakeTimers();
  const h = harness();
  h.processing("active", "UserPromptSubmit");
  h.processing("active", "PreToolUse");
  h.processing("done", "Stop");
  vi.advanceTimersByTime(2_999);
  expect(h.events).toEqual([{ type: "turn_started", session: SESSION, conversationId: "conv-id", agent: "claude" }]);
  h.processing("active", "UserPromptSubmit");
  vi.advanceTimersByTime(1);
  expect(h.turnEnds()).toEqual([]);
  h.processing("done", "Stop");
  vi.advanceTimersByTime(3_000);
  expect(h.turnEnds()).toMatchObject([{ outcome: "completed" }]);
  h.processing("active");
  h.processing("done", "Stop");
  h.send({ type: "session_retire" });
  h.processing("active");
  h.processing("done", "Stop");
  h.hub.close();
  vi.advanceTimersByTime(3_000);
  expect(h.turnEnds()).toHaveLength(1);
});

test("Claude の失敗・制限・中断は処理中を終わらせた経路でだけ記録する", () => {
  vi.useFakeTimers();
  const h = harness();
  h.send({ type: "conversation_subscribe" });
  h.processing("active");
  h.processing("done", "StopFailure", "server_error");
  h.lifecycle({ kind: "api_error", atMs: 100_001, errorKind: "server_error" });
  h.processing("active");
  h.processing("done", "StopFailure", "rate_limit");
  h.usage({ kind: "waiting", resumeAt: "3pm" });
  h.usage({ kind: "resuming" });
  h.processing("active");
  h.lifecycle({ kind: "api_error", atMs: 100_002, errorKind: "rate_limit" });
  h.processing("done", "StopFailure", "rate_limit");
  h.processing("active");
  h.lifecycle({ kind: "interrupted", atMs: 100_003 });
  h.processing("active", "PostToolUse");
  h.processing("active", "UserPromptSubmit");
  h.lifecycle({ kind: "api_error", atMs: 100_004, errorKind: "内部のエラー本文" });
  expect(h.turnEnds()).toMatchObject([
    { outcome: "failed", error: "server_error" }, { outcome: "failed", error: "rate_limit" },
    { outcome: "failed", error: "rate_limit" }, { outcome: "interrupted" }, { outcome: "failed", error: "unknown" },
  ]);
  expect(h.events.filter((event) => event.type === "usage_limit")).toMatchObject([
    { state: "waiting", resumeAt: "3pm" }, { state: "resuming" }, { state: "resumed" },
  ]);
  expect(h.events.filter((event) => event.type === "turn_started")).toHaveLength(5);
});

test("設問の ID ごとに提示と解決を記録する", async () => {
  const h = harness();
  h.prompt("q1");
  h.prompt("q1");
  h.send({ type: "question_answer_submit", id: "answer", questionId: "q1",
    answers: [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }] });
  await vi.waitFor(() => expect(h.received).toContainEqual({
    type: "question_answer_result", id: "answer", status: "accepted",
  }));
  h.prompt("q2");
  for (let i = 0; i < 2; i++) h.hub.handleRelayMessage({ type: "question_event", session: SESSION, event: "dismiss", id: "q2" });
  h.processing("active");
  h.prompt("q3");
  h.processing("done");
  h.prompt("q4");
  h.send({ type: "session_retire" });
  expect(h.events.filter((event) => event.type === "question_asked")).toMatchObject(
    ["q1", "q2", "q3", "q4"].map((questionId) => ({ questionId, blocking: true })),
  );
  expect(h.events.filter((event) => event.type === "question_resolved")).toMatchObject([
    { questionId: "q1", reason: "answered" },
    { questionId: "q2", reason: "dismissed", by: "terminal" },
    { questionId: "q3", reason: "turn_ended" },
    { questionId: "q4", reason: "session_ended" },
  ]);
});

test("承認の知らせを合流し、古い relay と重なっても ID ごとに 1 回ずつ記録する", () => {
  const h = harness();
  const request = { type: "approval_event", event: "request", session: SESSION, id: "a1", tool: "Bash" } as const;
  h.hub.handleRelayMessage(request);
  expect(h.received).toEqual([]);
  h.hub.handleRelayMessage({ type: "remote_pending", kind: "approval", v: 1, session: SESSION,
    id: "a1", tool: "Bash", summary: "承認本文" });
  h.hub.handleRelayMessage({ type: "approval_event", event: "resolved", session: SESSION,
    id: "a1", decision: "allow", by: "app" });
  h.hub.handleRelayMessage({ type: "remote_pending_cleared", kind: "approval", v: 1, session: SESSION, id: "a1" });
  h.hub.handleRelayMessage(request);
  expect(h.hub.requestPush({ kind: "approval", id: "a2", session: SESSION })).toBe(false);
  h.hub.handleRelayMessage({ type: "remote_pending", kind: "approval", v: 1, session: SESSION,
    id: "a3", summary: "承認本文" });
  h.hub.handleRelayMessage({ type: "remote_pending_cleared", kind: "approval", v: 1, session: SESSION, id: "a3" });
  h.send({ type: "session_retire" });
  expect(h.events.filter((event) => event.type.startsWith("approval_"))).toMatchObject([
    { type: "approval_requested", approvalId: "a1", tool: "Bash" },
    { type: "approval_resolved", approvalId: "a1", decision: "allow", by: "app" },
    { type: "approval_requested", approvalId: "a2" },
    { type: "approval_requested", approvalId: "a3" },
    { type: "approval_resolved", approvalId: "a3" },
    { type: "approval_resolved", approvalId: "a2" },
  ]);
  expect(JSON.stringify(h.events)).not.toContain("承認本文");
});

test("配送台帳の設定が無くても CLI とアプリの配送を記録する", async () => {
  const h = harness();
  for (const id of ["cli-one", "app-one"]) {
    h.send({ type: "chat_send", id, clientMessageId: id, text: "送信本文" });
  }
  await vi.waitFor(() => expect(h.events).toMatchObject([
    { type: "message_delivered", origin: "cli", clientMessageId: "cli-one" },
    { type: "message_delivered", origin: "app", clientMessageId: "app-one" },
  ]));
  expect(JSON.stringify(h.events)).not.toContain("送信本文");
});

test("会話の終了理由を変換する。actor が無い場合も記録する", () => {
  const h = harness();
  h.hub["retireSession"](SESSION, "Session was killed");
  h.hub["retireSession"](SESSION, "Agent process ended");
  h.hub["retireSession"](SESSION, "Session disappeared");
  h.send({ type: "session_retire" });
  expect(h.events).toMatchObject(["killed", "agent_exited", "disappeared", "retired"].map((reason) => ({
    type: "session_ended", reason,
  })));
});

test("書き手の例外は会話の処理を変えず、書き手の省略もできる", () => {
  vi.useFakeTimers();
  const log = vi.fn();
  const failing = harness({ log, chatEvents: { append() { throw new Error("書けない"); } } });
  const absent = harness({ chatEvents: undefined });
  for (const h of [failing, absent]) {
    h.processing("active");
    expect(h.hub.actors.get(SESSION)?.processingSince).toBe(100);
    h.processing("done", "Stop");
    vi.advanceTimersByTime(3_000);
    expect(h.hub.actors.get(SESSION)?.processingSince).toBeNull();
  }
  expect(log.mock.calls.filter(([message]) => message.includes("chat events 記録失敗"))).toHaveLength(1);
  expect(absent.events).toEqual([]);
});

test("Codex の承認をアプリに届けられないときは、一覧の承認待ちと通知で知らせる（単純なコマンドだけ通知の上で許可できる）", () => {
  let codex: CodexNativeTurnControllerOptions | undefined;
  const pushes: Array<Record<string, unknown>> = [];
  const h = harness({
    codexTurnControllerFactory: (options) => {
      codex = options;
      return { startTurn: async () => "t1", closeSession() {}, close() {} };
    },
    pushDispatcher: { notify: async (event: Record<string, unknown>) => { pushes.push(event); return { status: "sent" }; },
      cancelTurnDone() {}, setPresence() {}, dispose() {} } as unknown as NonNullable<Parameters<typeof harness>[0]>["pushDispatcher"],
  });
  h.metadataStore.put({ name: "codex", agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "thread-id" });
  h.hub["ensureCodexTurnController"]();
  codex!.onApprovalEvent!({ session: "codex", id: "simple", event: "request", tool: "Bash" });
  codex!.onApprovalEvent!({ session: "codex", id: "simple", event: "pending", tool: "Bash", summary: "git status",
    command: "git status", cwd: "/tmp/work" });
  codex!.onApprovalEvent!({ session: "codex", id: "edit", event: "pending", tool: "Edit", summary: "ファイル変更: a.ts", cwd: "/tmp/work" });
  expect(h.received).toContainEqual({ type: "remote_pending", v: 1, id: "simple", session: "codex", kind: "approval", tool: "Bash", summary: "git status" });
  expect(h.received).toContainEqual({ type: "remote_pending", v: 1, id: "edit", session: "codex", kind: "approval", tool: "Edit", summary: "ファイル変更: a.ts" });
  expect(pushes).toEqual([
    expect.objectContaining({ kind: "approval", session: "codex", id: "simple", tool: "Bash", body: "Bash · /tmp/work $ git status", bodyComplete: true }),
    expect.objectContaining({ kind: "approval", session: "codex", id: "edit", tool: "Edit", body: "Edit · ファイル変更: a.ts" }),
  ]);
  expect(pushes[1]).not.toHaveProperty("bodyComplete");
  const retry = { session: "codex", id: "retry", tool: "Bash", sandboxRetry: true as const, reason: "command failed" };
  codex!.onApprovalEvent!({ ...retry, event: "request" });
  expect(h.events).toContainEqual(expect.objectContaining({
    type: "approval_requested", approvalId: "retry", sandboxRetry: true, reason: "command failed",
  }));
  codex!.onApprovalEvent!({ ...retry, event: "pending", command: "git status", cwd: "/tmp/work", summary: "git status" });
  expect(h.received).toContainEqual({ ...retry, type: "remote_pending", v: 1, kind: "approval", summary: "git status" });
  expect(h.hub.opsChatWaiting("codex")).toMatchObject({
    kind: "tool_approval", approvals: expect.arrayContaining([
      expect.objectContaining({ approvalId: "retry", sandboxRetry: true, reason: "command failed", summary: "git status" }),
    ]),
  });
  expect(pushes[2]).toMatchObject({ kind: "approval", id: "retry", sandboxRetry: true, body: "command failed · Bash · git status" });
  expect(pushes[2]).not.toHaveProperty("bodyComplete");
});

test("Codex の設問を差し替えたら、停止型の旧カードだけを新しいカードの後に閉じる", () => {
  let codex!: CodexNativeTurnControllerOptions;
  const h = harness({
    codexTurnControllerFactory: (options) => {
      codex = options;
      return { startTurn: async () => "t1", closeSession() {}, close() {} };
    },
  });
  h.hub["ensureCodexTurnController"]();
  const questions = [{ header: "h", question: "選択", multiSelect: false, options: [] }];
  const prompt = (id: string) => codex.onQuestion?.({ session: SESSION, id, questions });
  const first = "codex-question:first";
  const second = "codex-question:second";
  const third = "codex-async:third";
  const fourth = "codex-async:fourth";
  for (const id of [first, second, third, fourth]) prompt(id);
  const events = h.received.filter((event) => (event as { type?: string })?.type === "question_event");
  expect(events).toEqual([
    { type: "question_event", session: SESSION, event: "prompt", id: first, questions },
    { type: "question_event", session: SESSION, event: "prompt", id: second, questions },
    { type: "question_event", session: SESSION, event: "dismiss", id: first },
    { type: "question_event", session: SESSION, event: "prompt", id: third, questions },
    { type: "question_event", session: SESSION, event: "dismiss", id: second },
    { type: "question_event", session: SESSION, event: "prompt", id: fourth, questions },
  ]);
  expect(h.hub.pendingQuestionSnapshot).toContainEqual(expect.objectContaining({ id: fourth }));
});

test("API 作業の回答で worker が受理した設問だけを閉じ、同期提示された次の設問を保持する", () => {
  let api!: ApiAgentHubCallbacks;
  const questions = [{ header: "h", question: "選択", multiSelect: false, options: [] }];
  const answerQuestion = vi.fn().mockReturnValueOnce(false).mockImplementationOnce(() => {
    api.onQuestion({ session: SESSION, id: "q-next", questions });
    return true;
  });
  const h = harness({
    apiAgentFactory: (callbacks) => {
      api = callbacks;
      return { restore: () => [], open() {}, configure() {}, submit: async () => "started", interrupt: () => true,
        dispose() {}, close: () => "closed", answerQuestion, has: () => false, status: () => null,
        hasTurnsInFlight: false };
    },
  });
  h.hub.restoreApiAgents();
  api.onProcessing(SESSION, "active");
  api.onQuestion({ session: SESSION, id: "q-first", questions });
  api.onProcessing(SESSION, "done");
  const submit = (id: string) => h.send({ type: "question_answer_submit", id, questionId: "q-first", answers: [] });
  submit("first");
  expect(h.received).toContainEqual({ type: "question_answer_result", id: "first", status: "unknown" });
  expect(h.received).not.toContainEqual(expect.objectContaining({ type: "question_event", event: "dismiss" }));
  expect(h.hub.pendingQuestionSnapshot).toContainEqual(expect.objectContaining({ id: "q-first" }));
  submit("retry");
  expect(h.received).toContainEqual({ type: "question_answer_result", id: "retry", status: "accepted" });
  expect(h.received).toContainEqual({ type: "question_event", session: SESSION, event: "dismiss", id: "q-first" });
  expect(h.hub.pendingQuestionSnapshot).toContainEqual(expect.objectContaining({ id: "q-next" }));
});

test("Codex はターン ID、API 作業は処理中からの遷移で 1 回ずつ終端を記録する", () => {
  vi.useFakeTimers();
  let codex: CodexNativeTurnControllerOptions | undefined;
  let api: ApiAgentHubCallbacks | undefined;
  const h = harness({
    codexTurnControllerFactory: (options) => {
      codex = options;
      return { startTurn: async () => "t1", closeSession() {}, close() {} };
    },
    apiAgentFactory: (callbacks) => {
      api = callbacks;
      return { restore: () => [], open() {}, configure() {}, submit: async () => "started", interrupt: () => true,
        dispose() {}, close: () => "closed", answerQuestion: () => true, has: () => false, status: () => null,
        hasTurnsInFlight: false };
    },
  });
  h.metadataStore.put({ name: "codex", agent: "codex", cwd: "/tmp/work", createdAt: 0, providerSessionId: "thread-id" });
  h.hub["ensureCodexTurnController"]();
  h.hub.restoreApiAgents();
  for (const status of ["completed", "failed", "interrupted"] as const) {
    codex!.onProcessing!("codex", "active");
    const outcome = { status, turnId: status, errorMessage: "エラー本文" };
    codex!.onProcessing!("codex", "done", outcome);
    codex!.onProcessing!("codex", "done", outcome);
    vi.advanceTimersByTime(3_000);
  }
  codex!.onApprovalEvent!({ session: "codex", id: "approval", event: "request", tool: "Bash" });
  codex!.onApprovalEvent!({ session: "codex", id: "approval", event: "resolved", decision: "deny", by: "cli" });
  codex!.onApprovalEvent!({ session: "codex", id: "withdrawn", event: "request", tool: "Bash" });
  codex!.onApprovalEvent!({ session: "codex", id: "withdrawn", event: "resolved" });
  expect(h.received).toContainEqual({ type: "remote_pending_cleared", kind: "approval", v: 1, session: "codex", id: "withdrawn" });
  for (const outcome of ["success", "failed", "interrupted"] as const) {
    api!.onProcessing("api", "active");
    api!.onProcessing("api", "done");
    const status = { type: "api_agent_status", v: 2, session: "api", state: "idle", outcome } as Parameters<ApiAgentHubCallbacks["onStatus"]>[1];
    api!.onStatus("api", status);
    api!.onStatus("api", status);
    vi.advanceTimersByTime(3_000);
  }
  expect(h.turnEnds()).toMatchObject([
    { session: "codex", agent: "codex", outcome: "completed" },
    { session: "codex", outcome: "failed", error: "codex_turn_failed" },
    { session: "codex", outcome: "interrupted" },
    { session: "api", outcome: "completed" },
    { session: "api", outcome: "failed", error: "api_agent_failed" },
    { session: "api", outcome: "interrupted" },
  ]);
  expect(h.events.filter((event) => event.type.startsWith("approval_"))).toMatchObject([
    { type: "approval_requested", agent: "codex", approvalId: "approval" },
    { type: "approval_resolved", agent: "codex", approvalId: "approval", decision: "deny", by: "cli" },
    { type: "approval_requested", agent: "codex", approvalId: "withdrawn" },
    { type: "approval_resolved", agent: "codex", approvalId: "withdrawn" },
  ]);
  const withdrawn = h.events.find((event) => event.type === "approval_resolved" && event.approvalId === "withdrawn");
  expect(withdrawn).not.toHaveProperty("decision");
  expect(withdrawn).not.toHaveProperty("by");
});
