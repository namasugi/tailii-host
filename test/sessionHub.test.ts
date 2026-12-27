// sessionHub.test.ts — SessionActor 状態・fan-out・heartbeat のテスト

import { describe, expect, test, vi } from "vitest";
import * as hubProtocol from "../src/hub/hubProtocol.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { controlMessageCallbackWriter } from "../src/hub/hubDaemon.js";
import { PanePreviewPump } from "../src/hub/panePreviewPump.js";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { bumpHeartbeat, readHeartbeat, writeHeartbeat } from "../src/sessions/heartbeat.js";
import {
  ChatInjectionDeferredError,
  ChatInjectionRejectedError,
  SEND_NOW_BLOCKED_BY_SHUTDOWN,
} from "../src/backend/tmux.js";
import { CodexTurnNotStartedError } from "../src/codex/codexNativeTurnController.js";
import { AGY_IDLE_CLOSE_MS, SessionHub, type AgyTurnControllerRuntime, type ChatInjectContext, type HubTail, type IdleClosedSession } from "../src/hub/sessionHub.js";
import { AgyTurnController, type AgyTurnControllerCallbacks } from "../src/agy/agyTurnController.js";
import { HISTORY_BEGIN_STREAM_ID, HISTORY_DONE_STREAM_ID } from "../src/chat/transcriptTailer.js";
import { ImageService } from "../src/chat/imageService.js";
import { codexCommandActivity, toolActivityMessage } from "../src/codex/codexToolActivity.js";
import { codexAppServerSystemNotice, codexRolloutSystemNotice } from "../src/codex/codexSystemNotice.js";
import { decodeControlMessage, encodeControlMessage, type ControlMessage } from "../src/protocol.js";
import type {
  CodexNativeTurnControllerOptions,
  CodexTurnControllerRuntime,
} from "../src/codex/codexNativeTurnController.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";
import { tempSocketPath } from "./socketHelpers.js";

function makeHub(now = 100) {
  const heartbeatDir = makeTempDir("session-hub-heartbeat");
  const hub = new SessionHub({
    runner: async () => ok(""), heartbeatDir, metadataStore: makeTempStore(),
    timeoutSeconds: 1800, now: () => now,
  });
  return { hub, heartbeatDir };
}

describe("SessionHub actor", () => {
  test("別タブの古い Claude 発言は、切り替え中も同名で API に変わった後も配信しない", async () => {
    const session = "work", conversationId = randomUUID();
    const metadataStore = makeTempStore();
    const meta = { name: session, cwd: "/work", createdAt: 1, claudeSessionId: conversationId };
    metadataStore.put(meta);
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-route-switch"),
      metadataStore, timeoutSeconds: 1800, chatInjector });
    const switching = {}, tab = {};
    const received: unknown[] = [];
    hub.registerClient(switching, () => {});
    hub.registerClient(tab, line => received.push(decodeHubServerLine(line)));
    const send = (client: object, data: Record<string, unknown>) => hub.handleClientMessage(client, JSON.stringify(data));
    const prompt = { type: "chat_send", session, text: "定額プランで書いた文", expectedConversationId: conversationId,
      expectedExecutionRoute: "terminal" };
    try {
      send(switching, { type: "workdir_change_begin", id: "start", session, token: "switch", routeSwitch: true });
      send(tab, { ...prompt, id: "during", clientMessageId: "during" });
      expect(received.at(-1)).toMatchObject({ type: "chat_send_result", id: "during", status: "failed", error: "execution_route_changing" });
      metadataStore.put({ ...meta, executionRoute: "api" });
      send(switching, { type: "workdir_change_end", session, token: "switch" });
      send(tab, { ...prompt, id: "stale", clientMessageId: "stale" });
      expect(received.at(-1)).toMatchObject({ type: "chat_send_result", id: "stale", status: "failed", error: "execution_route_changed" });
      send(tab, { ...prompt, id: "wrong", clientMessageId: "wrong", expectedConversationId: randomUUID(), expectedExecutionRoute: "api" });
      expect(received.at(-1)).toMatchObject({ id: "wrong", status: "failed", error: "execution_route_changed" });
      expect(chatInjector).not.toHaveBeenCalled();
      send(tab, { ...prompt, id: "current", clientMessageId: "current", expectedExecutionRoute: "api" });
      await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ id: "current", status: "accepted" }));
      expect(chatInjector).toHaveBeenCalledOnce();
    } finally { hub.close(); }
  });

  test("Claude の実測値は会話 ID・発火時刻・現在の prompt ID で照合する", () => {
    const sessionId = randomUUID(), otherId = randomUUID();
    const promptId = randomUUID(), nextPromptId = randomUUID();
    const metadataStore = makeTempStore();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-claude-model"), metadataStore, timeoutSeconds: 1800,
    });
    const publish = (atMs: number, id: string, model: string, promptId?: string) => hub.handleRelayMessage({
      type: "claude_model_observed", session: "work", atMs, ...(promptId !== undefined ? { promptId } : {}),
      modelObservation: { sessionId: id, model, contextWindow: 1_000_000 },
    });
    publish(10, sessionId, "claude-haiku-5-5");
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 1, claudeSessionId: sessionId });
    publish(9, sessionId, "claude-opus-5-5");
    publish(11, otherId, "claude-sonnet-5-5");
    expect(hub.claudeModelObservation(sessionId)?.model).toBe("claude-haiku-5-5");
    expect(hub.claudeModelObservation(otherId)?.model).toBe("claude-sonnet-5-5");
    expect(hub.actors.get("work")).toBeUndefined();

    const start = (atMs: number, promptId: string) => hub.handleRelayMessage({
      type: "session_processing", session: "work", state: "active", event: "UserPromptSubmit", atMs, promptId,
    });
    start(20, promptId);
    start(30, nextPromptId);
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Interrupt", atMs: 31,
      promptId, modelObservation: { sessionId, model: "claude-opus-5-5" } });
    expect(hub.claudeModelObservation(sessionId)?.model).toBe("claude-haiku-5-5");
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Stop", atMs: 32,
      promptId: nextPromptId, modelObservation: { sessionId, model: "claude-fable-5-2" } });
    publish(33, sessionId, "claude-opus-5-5", nextPromptId);
    expect(hub.claudeModelObservation(sessionId)?.model).toBe("claude-fable-5-2");
  });

  test("Claude のコピー先へ tail をつなぎ直し、再購読時にも会話 ID を伝える", () => {
    const previousId = randomUUID(), sessionId = randomUUID();
    const metadataStore = makeTempStore();
    const original = { name: "work", cwd: "/tmp/work", createdAt: 123, claudeSessionId: previousId };
    metadataStore.put(original);
    const open = vi.fn(), stop = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-claude-copy"),
      metadataStore, timeoutSeconds: 1800, tailFactory: () => ({ open, stop }),
    });
    const client = {}, reconnect = {};
    const received: unknown[] = [];
    const send = (peer: object, data: Record<string, unknown>) => hub.handleClientMessage(peer, JSON.stringify(data));
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    send(client, { type: "conversation_subscribe", session: "work" });
    expect(open.mock.calls.map((args) => args[1])).toEqual([previousId]);
    const copy = { type: "claude_session_copied", session: "work", previousId, sessionId, createdAt: 123 };
    send(client, { ...copy, createdAt: 122 });
    expect(metadataStore.get("work")).toEqual(original);
    send(client, copy);
    send(client, copy);
    expect(stop).toHaveBeenCalledOnce();
    expect(metadataStore.get("work")).toMatchObject({ providerSessionId: sessionId, claudeCopiedFromSessionId: previousId });
    expect(open.mock.calls.map((args) => args[1])).toEqual([previousId, sessionId]);
    const event = { type: "conversation_event", session: "work", serverSeq: 0,
      payload: { type: "claude_session_copied", v: 1, session: "work", previousId, sessionId } };
    expect(received).toContainEqual(event);
    hub.registerClient(reconnect, (line) => received.push(decodeHubServerLine(line)));
    send(reconnect, { type: "conversation_subscribe", session: "work", afterSeq: 0 });
    expect(received.filter((item) => (item as { payload?: { type?: string } })?.payload?.type === "claude_session_copied"))
      .toEqual([event, event]);
  });

  test("手動完了では名前の記録がないタスクでも、同じ会話の作業フォルダ変更を待つ", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "current", cwd: "/tmp/work", createdAt: 0, claudeSessionId: "shared-id" });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-task-completion"),
      metadataStore, timeoutSeconds: 1800 });
    const client = {};
    hub.registerClient(client, () => {});
    expect(hub.taskCompletionOccupied(undefined, "shared-id")).toBe(false);
    hub.handleClientMessage(client, JSON.stringify({
      type: "workdir_change_begin", id: "begin", session: "current", token: "lease",
    }));
    expect(hub.taskCompletionOccupied(undefined, "shared-id")).toBe(true);
    expect(hub.taskCompletionOccupied("old-name", "shared-id")).toBe(true);
    expect(hub.taskCompletionOccupied(undefined, "other-id")).toBe(false);
    hub.handleClientMessage(client, JSON.stringify({ type: "workdir_change_end", session: "current", token: "lease" }));
    expect(hub.taskCompletionOccupied(undefined, "shared-id")).toBe(false);
  });

  test("presence は購読者数を返し、actor 不在時にも新規作成しない", () => {
    const { hub } = makeHub();
    const requester = {}, subscriberA = {}, subscriberB = {};
    const received: unknown[] = [];
    hub.registerClient(requester, (line) => received.push(decodeHubServerLine(line)));
    hub.registerClient(subscriberA, () => {});
    hub.registerClient(subscriberB, () => {});

    hub.handleClientMessage(requester, JSON.stringify({
      type: "presence_request", id: "missing", session: "missing",
    }));
    expect(received.pop()).toEqual({
      type: "presence_response", id: "missing", session: "missing", subscriberCount: 0,
    });
    expect(hub.actors.has("missing")).toBe(false);

    hub.handleClientMessage(subscriberA, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub.handleClientMessage(subscriberB, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub.handleClientMessage(requester, JSON.stringify({
      type: "presence_request", id: "present", session: "work",
    }));
    expect(received.pop()).toEqual({
      type: "presence_response", id: "present", session: "work", subscriberCount: 2,
    });

    hub.handleClientMessage(subscriberA, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    hub.handleClientMessage(subscriberB, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    hub.handleClientMessage(requester, JSON.stringify({
      type: "presence_request", id: "empty", session: "work",
    }));
    expect(received.pop()).toEqual({
      type: "presence_response", id: "empty", session: "work", subscriberCount: 0,
    });
  });

  test("chat_send は注入完了後に accepted、注入中の同じ clientMessageId は同じ結果へ合流する", async () => {
    let release: (() => void) | undefined;
    const injection = new Promise<void>((resolve) => { release = resolve; });
    const chatInjector = vi.fn(async () => injection);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-ack"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const send = (id: string) => hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id,
      session: "work", clientMessageId: "client-1", text: "hello" }));
    send("one");
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result" }));
    expect(hub.hasInjectionsInFlight).toBe(true);
    send("two");
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result" }));
    release?.();
    await vi.waitFor(() => expect(hub.hasInjectionsInFlight).toBe(false));
    expect(received).toContainEqual({ type: "chat_send_result", id: "one", status: "accepted" });
    expect(received).toContainEqual({ type: "chat_send_result", id: "two", status: "accepted" });
    expect(chatInjector).toHaveBeenCalledOnce();
  });

  test("chat_send の注入には transcript 末尾の直近の発話本文を遅延評価で渡す（restored-prompt-discard）", async () => {
    const transcriptDir = makeTempDir("hub-chat-inject-context");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, claudeSessionId: "id-work" });
    metadataStore.put({ name: "codex", cwd: "/tmp/codex", createdAt: 0, agent: "codex", providerSessionId: "id-codex" });
    const prompt = (text: string) => JSON.stringify({ type: "user", timestamp: "2026-09-08T12:11:11.968Z", uuid: "p",
      message: { role: "user", content: text } });
    fs.writeFileSync(path.join(transcriptDir, "id-work.jsonl"), prompt("中周(r≈175)を1枚足す") + "\n");
    const seen: Array<{ text: string; session: string; recorded: string | null }> = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-inject-context-hb"),
      metadataStore, timeoutSeconds: 1800,
      transcriptPathFor: (meta) => {
        const id = meta.providerSessionId ?? meta.claudeSessionId;
        return id ? path.join(transcriptDir, `${id}.jsonl`) : null;
      },
      chatInjector: async (text, session, context) => {
        seen.push({ text, session, recorded: context.recordedPromptText() });
      },
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "c-1", text: "軌道は抽選でいい" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "two", session: "codex",
      clientMessageId: "c-2", text: "hello" }));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { text: "軌道は抽選でいい", session: "work", recorded: "中周(r≈175)を1枚足す" },
      // codex 会話は transcript 照合の対象外（App Server 経路。書き戻しの概念が無い）。
      { text: "hello", session: "codex", recorded: null },
    ]);
  });

  test("chat_send 注入は actor ごとに FIFO 直列化する", async () => {
    const releases: Array<() => void> = [];
    const order: string[] = [];
    const chatInjector = vi.fn(async (text: string) => {
      order.push(`start:${text}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      order.push(`done:${text}`);
    });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-fifo"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {};
    hub.registerClient(client, () => {});
    for (const [id, text] of [["one", "first"], ["two", "second"]]) {
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id, session: "work",
        clientMessageId: `client-${id}`, text }));
    }
    await vi.waitFor(() => expect(order).toEqual(["start:first"]));
    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual(["start:first", "done:first", "start:second"]));
    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual([
      "start:first", "done:first", "start:second", "done:second",
    ]));
  });

  test("drainForShutdown は実行中の注入の完了を待ち、配送済みを保存する。次の発話は注入せず queued のまま残す", async () => {
    // 2026-10-26: hub の再起動が注入の途中（Enter の後・配送済みの保存の前）に重なると、再起動後に配送不明に
    // なり、アプリの明示再送で同じ発話が 2 回届きうる。終了の前に実行中の注入を終わらせる（graceful shutdown）。
    const receiptsPath = path.join(makeTempDir("hub-shutdown-drain"), "receipts.json");
    const releases: Array<() => void> = [];
    const injected: string[] = [];
    const chatInjector = vi.fn(async (text: string) => {
      injected.push(text);
      await new Promise<void>((resolve) => releases.push(resolve));
    });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-drain-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, chatReceiptsPath: receiptsPath });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    for (const [id, text] of [["one", "first"], ["two", "second"]]) {
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id, session: "work",
        clientMessageId: `client-${id}`, text }));
    }
    await vi.waitFor(() => expect(injected).toEqual(["first"]));
    // 終了の合図。接続は開いたまま、注入が終わるまで待つ。
    let settled = false;
    const drain = hub.drainForShutdown(5_000, 5).then((result) => { settled = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    releases.shift()?.();
    const result = await drain;
    expect(result).toMatchObject({ inFlight: 1, drained: true });
    // 終わった発話の ACK はそのまま届く（接続を閉じるのは待った後）。
    expect(received).toContainEqual({ type: "chat_send_result", id: "one", status: "accepted" });
    // 2 通目は注入しない（次の hub が復元して届ける）。答えもしない（接続を閉じると engine が配送不明にする）。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(injected).toEqual(["first"]);
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result", id: "two" }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: {
        work: {
          delivered: ["client-one"],
          queued: [expect.objectContaining({ clientMessageId: "client-two", text: "second" })],
          injecting: [],
        },
      },
    });

    // 次の hub: 1 通目の明示再送は duplicate（打ち直さない）。2 通目は queued から届ける。
    const restoredInjected: string[] = [];
    const restored = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-drain-hb2"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      chatInjector: async (text) => { restoredInjected.push(text); } });
    restored.restoreChatReceipts();
    const retryClient = {}, retryReceived: unknown[] = [];
    restored.registerClient(retryClient, (line) => retryReceived.push(decodeHubServerLine(line)));
    restored.handleClientMessage(retryClient, JSON.stringify({ type: "chat_send", id: "retry-one", session: "work",
      clientMessageId: "client-one", text: "first", explicitRetry: true }));
    restored.handleClientMessage(retryClient, JSON.stringify({ type: "chat_send", id: "retry-two", session: "work",
      clientMessageId: "client-two", text: "second", explicitRetry: true }));
    expect(retryReceived).toContainEqual({ type: "chat_send_result", id: "retry-one", status: "duplicate" });
    // 2 通目は復元の直後から注入が始まる。再送が注入中に届けば合流して accepted、終わった後なら duplicate。
    await vi.waitFor(() => expect(retryReceived).toContainEqual(expect.objectContaining(
      { type: "chat_send_result", id: "retry-two" })));
    const second = retryReceived.find((message) =>
      (message as { id?: string }).id === "retry-two") as { status: string };
    expect(["accepted", "duplicate"]).toContain(second.status);
    expect(restoredInjected).toEqual(["second"]);
  });

  test("終了の準備に入ると、打ち始める前の注入は見送られて queued へ戻り、待ちはすぐ終わる", async () => {
    // 独立検証 2026-10-26: claude の起動待ち（herdr で最大 30 秒）の注入まで待つと、守るもの（打った本文）が
    // 無いのに終了が 20 秒遅れ、受理記録は injecting のまま残っていた。
    const receiptsPath = path.join(makeTempDir("hub-shutdown-defer"), "receipts.json");
    let releaseWait: (() => void) | undefined;
    const injected: string[] = [];
    const log: string[] = [];
    const chatInjector = vi.fn(async (text: string, _session: string, context: { mayStartTyping?: () => boolean }) => {
      // backend の起動待ちの模型: 待っている間に終了の準備に入ったら、打ち始める前に見送る。
      await new Promise<void>((resolve) => { releaseWait = resolve; });
      if (context.mayStartTyping?.() === false) throw new ChatInjectionDeferredError();
      injected.push(text);
    });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-defer-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, chatReceiptsPath: receiptsPath,
      log: (line) => log.push(line) });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-booting", text: "起動中の会話へ" }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    const drain = hub.drainForShutdown(5_000, 5);
    releaseWait?.();
    expect(await drain).toMatchObject({ inFlight: 1, drained: true });
    expect(injected).toEqual([]);
    expect(log).toContain("audit chat-inject-deferred session=work");
    expect(received).toContainEqual({ type: "pending_message_state", session: "work",
      clientMessageId: "client-booting", kind: "chat", state: "held" });
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result", id: "one" }));
    // 配送不明（uncertain）にしない。queued のまま残り、次の hub が明示再送を待たずに届ける。
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { queued: [expect.objectContaining({ clientMessageId: "client-booting" })], injecting: [] } },
    });
    const restoredInjected: string[] = [];
    const restored = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-defer-hb2"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      chatInjector: async (text) => { restoredInjected.push(text); } });
    restored.restoreChatReceipts();
    await vi.waitFor(() => expect(restoredInjected).toEqual(["起動中の会話へ"]));
  });

  test("終了の準備中は、今すぐ送信を 1 キーも送らずに断り、TUI の設問への回答キーも打たずに unknown で返す", async () => {
    const sendNowInjector = vi.fn(async () => ({ status: "sent" as const }));
    const questionInjector = vi.fn(async () => {});
    const questions = [{ header: "h", question: "q", options: [], multiSelect: false }];
    const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-guards-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, sendNowInjector, questionInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    expect(await hub.drainForShutdown(1_000, 5)).toMatchObject({ inFlight: 0, drained: true });
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send_now", id: "now", session: "other" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_now_result", id: "now", status: "blocked", error: SEND_NOW_BLOCKED_BY_SHUTDOWN,
    }));
    expect(sendNowInjector).not.toHaveBeenCalled();
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "unknown" });
    // 設問は残す（アプリの自動再送を、設問を復元した次の hub が受ける）。
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    expect(received).not.toContainEqual(expect.objectContaining({ type: "question_event", event: "dismiss" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(questionInjector).not.toHaveBeenCalled();
  });

  test("終了の準備中は次の Codex の turn を始めず、queued のまま残す", async () => {
    const startTurn = vi.fn(async () => "turn-1");
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-codex-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) });
    const client = {};
    hub.registerClient(client, () => {});
    await hub.drainForShutdown(1_000, 5);
    hub.handleClientMessage(client, JSON.stringify({ type: "codex_turn_submit", id: "one", session: "work",
      text: "run", clientUserMessageId: "codex-during-shutdown", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(startTurn).not.toHaveBeenCalled();
    expect(hub.actors.get("work")?.codexQueue.map((entry) => entry.message.clientUserMessageId))
      .toEqual(["codex-during-shutdown"]);
  });

  test("終了の準備中は背景コマンドの停止と Codex の目標を断り、始まっていた停止は最後まで待つ", async () => {
    // 独立検証 2026-10-26: 背景コマンドの停止（TERM → 約 3 秒 → KILL）は待つ対象に入っておらず、途中で終わると
    // KILL を送れず結果も届かなかった。Codex の目標は閉じる hub が App Server の接続を RPC の途中で畳みえた。
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    let finishStop: (() => void) | undefined;
    const stopBackgroundCommand = vi.fn(async () => {
      await new Promise<void>((resolve) => { finishStop = resolve; });
      return { status: "stopped" as const };
    });
    const goal = vi.fn(async () => ({ goal: null, cleared: true }));
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-ops-hb"), metadataStore, timeoutSeconds: 1800,
      tailFactory: () => ({ open() {}, stop() {}, stopBackgroundCommand }),
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn: vi.fn(async () => "turn-1"), goal, closeSession: vi.fn(), close: vi.fn() }),
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "background_command_stop", id: "stop-1", session: "work",
      nodeId: "b1" }));
    await vi.waitFor(() => expect(stopBackgroundCommand).toHaveBeenCalledOnce());
    let settled = false;
    const drain = hub.drainForShutdown(5_000, 5).then((result) => { settled = true; return result; });
    // 待っている間に届いた停止・目標は断る（もう一度試せる）。
    hub.handleClientMessage(client, JSON.stringify({ type: "background_command_stop", id: "stop-2", session: "work",
      nodeId: "b2" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "codex_goal_submit", id: "g1", session: "work",
      threadId: "thread-1", cwd: "/tmp/work", action: "clear" }));
    expect(received).toContainEqual(expect.objectContaining({ type: "background_command_stop_result", id: "stop-2", status: "failed" }));
    expect(received).toContainEqual(expect.objectContaining({ type: "codex_goal_result", id: "g1", status: "failed" }));
    expect(stopBackgroundCommand).toHaveBeenCalledOnce();
    expect(goal).not.toHaveBeenCalled();
    // 始まっていた停止は最後まで待ち、結果も届ける。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    finishStop?.();
    expect(await drain).toMatchObject({ inFlight: 1, drained: true });
    expect(received).toContainEqual({ type: "background_command_stop_result", id: "stop-1", status: "stopped" });
  });

  test("restoreChatReceipts({ startDrains: false }) は注入を始めず、startRestoredDrains で始める（起動競合で負けた hub は打たない）", async () => {
    const receiptsPath = path.join(makeTempDir("hub-restore-nodrain"), "receipts.json");
    fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, sessions: { work: {
      delivered: [], queued: [{ type: "chat_send", id: "q", session: "work", clientMessageId: "client-q", text: "queued" }],
      injecting: [], chatOrder: ["client-q"], deliveredCodex: [], queuedCodex: [], startingCodex: [], codexOrder: [],
    } } }));
    const injected: string[] = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-restore-nodrain-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      chatInjector: async (text) => { injected.push(text); } });
    hub.restoreChatReceipts({ startDrains: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(injected).toEqual([]);
    hub.startRestoredDrains();
    await vi.waitFor(() => expect(injected).toEqual(["queued"]));
  });

  test("drainForShutdown は上限を過ぎたら待つのをやめる（従来どおり配送不明として残る）", async () => {
    const chatInjector = vi.fn(async () => new Promise<void>(() => {}));
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-shutdown-timeout-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-one", text: "stuck" }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    const result = await hub.drainForShutdown(40, 5);
    expect(result).toMatchObject({ inFlight: 1, drained: false });
    expect(result.waitedMs).toBeGreaterThanOrEqual(40);
    // 注入が無ければ待たない。
    const idle = makeHub().hub;
    expect(await idle.drainForShutdown(5_000, 5)).toMatchObject({ inFlight: 0, drained: true });
  });

  test("pending message delete は durable queued chat を host から先に削除する", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-delete"), "receipts.json");
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-delete-hb"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      chatInjector,
      chatReceiptsPath: receiptsPath,
    });
    hub.handleRelayMessage({
      type: "question_event",
      session: "work",
      event: "prompt",
      id: "question-blocks-delete",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }],
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "chat_send",
      id: "send-1",
      session: "work",
      clientMessageId: "client-delete-1",
      text: "delete me",
    }));
    hub.handleClientMessage(client, JSON.stringify({
      type: "pending_message_delete",
      id: "delete-1",
      session: "work",
      clientMessageId: "client-delete-1",
      kind: "chat",
    }));

    expect(received).toContainEqual({
      type: "pending_message_delete_result", id: "delete-1", status: "deleted",
    });
    expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "send-1", status: "failed",
    }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      version: 1,
      sessions: {
        work: {
          deleted: ["client-delete-1"],
          queued: [],
          injecting: [],
          chatOrder: [],
        },
      },
    });
    hub.handleRelayMessage({
      type: "question_event", session: "work", event: "dismiss", id: "question-blocks-delete",
    });
    await Promise.resolve();
    expect(chatInjector).not.toHaveBeenCalled();

    // host 削除成功と client 保存の間で crash しても、同じ ID を再実行しない。
    const restoredInjector = vi.fn(async () => {});
    const restored = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-delete-restored-hb"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      chatInjector: restoredInjector,
      chatReceiptsPath: receiptsPath,
    });
    restored.restoreChatReceipts();
    const retryClient = {}, retryReceived: unknown[] = [];
    restored.registerClient(
      retryClient,
      (line) => retryReceived.push(decodeHubServerLine(line)),
    );
    restored.handleClientMessage(retryClient, JSON.stringify({
      type: "chat_send",
      id: "retry-after-client-crash",
      session: "work",
      clientMessageId: "client-delete-1",
      text: "delete me",
    }));
    expect(retryReceived).toContainEqual({
      type: "chat_send_result",
      id: "retry-after-client-crash",
      status: "failed",
      error: "pending_message_deleted",
    });
    expect(restoredInjector).not.toHaveBeenCalled();
  });

  test("pending message delete は対象不在を成功扱いにしてtombstoneを残す", () => {
    const { hub } = makeHub();
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "pending_message_delete",
      id: "delete-missing",
      session: "missing",
      clientMessageId: "client-missing",
      kind: "chat",
    }));

    expect(received).toEqual([{
      type: "pending_message_delete_result", id: "delete-missing", status: "not_found",
    }]);
    expect(hub.actors.has("missing")).toBe(true);
    hub.handleClientMessage(client, JSON.stringify({
      type: "chat_send",
      id: "send-after-missing-delete",
      session: "missing",
      clientMessageId: "client-missing",
      text: "must not run",
    }));
    expect(received).toContainEqual({
      type: "chat_send_result",
      id: "send-after-missing-delete",
      status: "failed",
      error: "pending_message_deleted",
    });
  });

  test("pending message delete のjournal失敗はqueueを復元して削除失敗にする", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-delete-write-fail"), "receipts.json");
    let writeCount = 0;
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-delete-write-fail-hb"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      chatInjector,
      chatReceiptsPath: receiptsPath,
      chatReceiptsWriter: (target, contents) => {
        writeCount += 1;
        if (writeCount === 2) throw new Error("disk full during delete");
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
      },
    });
    hub.handleRelayMessage({
      type: "question_event",
      session: "work",
      event: "prompt",
      id: "question-blocks-delete-failure",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }],
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "chat_send",
      id: "send-delete-failure",
      session: "work",
      clientMessageId: "client-delete-failure",
      text: "must remain queued",
    }));
    hub.handleClientMessage(client, JSON.stringify({
      type: "pending_message_delete",
      id: "delete-failure",
      session: "work",
      clientMessageId: "client-delete-failure",
      kind: "chat",
    }));

    expect(received).toContainEqual(expect.objectContaining({
      type: "pending_message_delete_result", id: "delete-failure", status: "failed",
    }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { queued: [{ clientMessageId: "client-delete-failure" }] } },
    });
    hub.handleRelayMessage({
      type: "question_event",
      session: "work",
      event: "dismiss",
      id: "question-blocks-delete-failure",
    });
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledWith(
      "must remain queued", "work", expect.objectContaining({ recordedPromptText: expect.any(Function) }),
    ));
  });

  test("pending message delete は注入開始済みchatを失敗扱いにして処理を続ける", async () => {
    let release!: () => void;
    const injection = new Promise<void>((resolve) => { release = resolve; });
    const chatInjector = vi.fn(async () => injection);
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-delete-processing"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      chatInjector,
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "chat_send",
      id: "send-processing",
      session: "work",
      clientMessageId: "client-processing",
      text: "keep processing",
    }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    hub.handleClientMessage(client, JSON.stringify({
      type: "pending_message_delete",
      id: "delete-processing",
      session: "work",
      clientMessageId: "client-processing",
      kind: "chat",
    }));

    expect(received).toContainEqual({
      type: "pending_message_delete_result", id: "delete-processing", status: "processing",
    });
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "send-processing", status: "accepted",
    }));
  });

  test("pending message delete は開始待ちCodex turnだけを削除し先行turnを続ける", async () => {
    let release!: () => void;
    const firstStart = new Promise<string>((resolve) => { release = () => resolve("turn-1"); });
    const startTurn = vi.fn()
      .mockImplementationOnce(async () => firstStart)
      .mockResolvedValue("turn-2");
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-codex-delete"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({
        startTurn, closeSession: vi.fn(), close: vi.fn(),
      }),
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const submit = (id: string, clientUserMessageId: string, text: string) => {
      hub.handleClientMessage(client, JSON.stringify({
        type: "codex_turn_submit", id, session: "work", text, clientUserMessageId,
        effort: null, approvalPolicy: null, sandbox: null,
        threadId: "thread-1", cwd: "/tmp/work",
      }));
    };
    submit("turn-first", "client-first", "first");
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    submit("turn-second", "client-second", "second");
    hub.handleClientMessage(client, JSON.stringify({
      type: "pending_message_delete",
      id: "delete-second",
      session: "work",
      clientMessageId: "client-second",
      kind: "codex",
    }));

    expect(received).toContainEqual({
      type: "pending_message_delete_result", id: "delete-second", status: "deleted",
    });
    expect(received).toContainEqual(expect.objectContaining({
      type: "codex_turn_result", id: "turn-second", status: "failed",
    }));
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_turn_result", id: "turn-first", status: "started",
    }));
    expect(startTurn).toHaveBeenCalledOnce();
  });

  test("chat_send receipt は queued→injecting→delivered を永続化してから ACK する", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-receipt"), "receipts.json");
    let release!: () => void;
    const injection = new Promise<void>((resolve) => { release = resolve; });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-receipt-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      chatInjector: async () => injection });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "hello" }));

    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8")))
      .toMatchObject({ sessions: { work: { injecting: [{ clientMessageId: "client-1" }] } } }));
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result" }));
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(received).not.toContainEqual(expect.objectContaining({ type: "pending_message_state" }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { delivered: ["client-1"], queued: [], injecting: [] } },
    });
  });

  test("delivered receipt は200件を越えて保持し、TTLを過ぎたIDだけ再利用可能にする", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-receipt-retention"), "receipts.json");
    const now = Date.now();
    const retained = Array.from({ length: 201 }, (_, index) => `retained-${index}`);
    const expired = "expired-id";
    fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, sessions: { work: {
      delivered: [...retained, expired],
      deliveredAtMs: Object.fromEntries([
        ...retained.map((id) => [id, now] as const),
        [expired, now - 31 * 24 * 60 * 60 * 1_000],
      ]),
      queued: [], injecting: [], chatOrder: [], deliveredCodex: [], startingCodex: [],
    } } }));
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-receipt-retention-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector });
    hub.restoreChatReceipts();
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "retained",
      session: "work", clientMessageId: retained[0], text: "duplicate" }));
    expect(received).toContainEqual({
      type: "chat_send_result", id: "retained", status: "duplicate",
    });

    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "expired",
      session: "work", clientMessageId: expired, text: "allowed after ttl" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "expired", status: "accepted",
    }));
    expect(chatInjector).toHaveBeenCalledOnce();
  });

  test("Hub restart の injecting は明示retryで解決し、後続queuedは先頭を待たずに流す（send-past-uncertain）", async () => {
    const message = { type: "chat_send", id: "old", session: "work",
      clientMessageId: "client-uncertain", text: "do not duplicate" };
    const following = { type: "chat_send", id: "following", session: "work",
      clientMessageId: "client-following", text: "after uncertain" };
    const receiptsPath = path.join(makeTempDir("hub-chat-uncertain"), "receipts.json");
    fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, sessions: { work: {
      delivered: [], queued: [following], injecting: [message],
      chatOrder: [message.clientMessageId, following.clientMessageId],
      deliveredCodex: [], startingCodex: [],
    } } }));
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-uncertain-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector });
    hub.restoreChatReceipts();
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    // 後続の queued は、利用者の判断を待つ uncertain の後ろで止めずに流す（届く順番は入れ替わる）。
    hub.handleClientMessage(client, JSON.stringify(following));
    await vi.waitFor(() => expect(chatInjector.mock.calls.map((call) => call[0])).toEqual(["after uncertain"]));

    // uncertain は自動では二重に打たない。明示の再送だけが流す。
    hub.handleClientMessage(client, JSON.stringify({ ...message, id: "retry" }));
    expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "retry", status: "failed",
      error: expect.stringContaining("explicit retry"),
    }));
    expect(chatInjector).toHaveBeenCalledOnce();

    hub.handleClientMessage(client, JSON.stringify({ ...message, id: "force", explicitRetry: true }));
    await vi.waitFor(() => expect(chatInjector.mock.calls.map((call) => call[0])).toEqual([
      "after uncertain", "do not duplicate",
    ]));
    expect(received).toContainEqual({ type: "chat_send_result", id: "force", status: "accepted" });
  });

  test("注入後のdelivered receipt保存失敗はacceptedを返しdirty retryで二重注入を防ぐ", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-persist-failure"), "receipts.json");
    let writeCount = 0;
    const firstInjector = vi.fn(async () => {});
    const first = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-persist-failure-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector: firstInjector,
      chatReceiptsWriter: (target, contents) => {
        writeCount += 1;
        if (writeCount === 3) throw new Error("disk full after injection");
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
      } });
    const client = {}, received: unknown[] = [];
    first.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const message = { type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-persist-failure", text: "run once" };
    first.handleClientMessage(client, JSON.stringify(message));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(firstInjector).toHaveBeenCalledOnce();
    await first.tick();

    const retryInjector = vi.fn(async () => {});
    const restored = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-persist-retry-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector: retryInjector });
    restored.restoreChatReceipts();
    const retryClient = {}, retryReceived: unknown[] = [];
    restored.registerClient(retryClient, (line) => retryReceived.push(decodeHubServerLine(line)));
    restored.handleClientMessage(retryClient, JSON.stringify({ ...message, id: "retry", explicitRetry: true }));
    await vi.waitFor(() => expect(retryReceived).toContainEqual({
      type: "chat_send_result", id: "retry", status: "duplicate",
    }));
    expect(retryInjector).not.toHaveBeenCalled();
  });

  test("session_retire は待機中queueとreceiptを消し、同名の新セッションへ注入しない", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-retire"), "receipts.json");
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-retire-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q-retire",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "old", session: "work",
      clientMessageId: "old-client", text: "old command" }));
    await Promise.resolve();
    expect(chatInjector).not.toHaveBeenCalled();

    hub.handleClientMessage(client, JSON.stringify({ type: "session_retire", session: "work" }));
    expect(hub.actors.has("work")).toBe(false);
    // 会話ごと消えた設問も片付けを 1 回だけ流し（一覧の「回答待ち」と設問シートを残さない）、
    // 次に接続する engine への設問 snapshot にも載せない（pending-question-snapshot）。
    expect(received.filter((m) => {
      const event = m as { type?: string; session?: string; event?: string; id?: string };
      return event.type === "question_event" && event.session === "work" && event.event === "dismiss" &&
        event.id === "q-retire";
    })).toHaveLength(1);
    expect(hub.pendingQuestionSnapshot).toEqual([]);
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toEqual({ version: 1, sessions: {} });
    expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "old", status: "failed",
    }));

    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "new", session: "work",
      clientMessageId: "new-client", text: "new command" }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    expect(chatInjector).toHaveBeenCalledWith("new command", "work", expect.objectContaining({ recordedPromptText: expect.any(Function) }));
  });

  test("chat_receipt_query は何も登録せず配送状態だけを答え、retire 後も配送済みを答える", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-receipt-query"), "receipts.json");
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-receipt-query-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const query = (id: string, session: string, clientMessageId: string) =>
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_receipt_query", id, session, clientMessageId }));

    // 未知の ID: 新規として受け付けず（注入しない・actor も作らない）unknown を返す。
    query("q-unknown", "work", "never-sent");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-unknown", status: "unknown" });
    expect(hub.actors.has("work")).toBe(false);

    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "send", session: "work",
      clientMessageId: "delivered-client", text: "run once" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "send", status: "accepted",
    }));
    query("q-delivered", "work", "delivered-client");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-delivered", status: "delivered" });

    // 片付け（reaper kill 等）で actor ごと消えても、配送済みの事実は台帳から答える。
    hub.handleClientMessage(client, JSON.stringify({ type: "session_retire", session: "work" }));
    expect(hub.actors.has("work")).toBe(false);
    query("q-after-retire", "work", "delivered-client");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-after-retire", status: "delivered" });
    expect(hub.actors.has("work")).toBe(false);

    // Hub の再起動もまたぐ（receipts ファイルの台帳から復元）。
    const restartedInjector = vi.fn(async () => {});
    const restarted = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-receipt-query-hb2"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector: restartedInjector });
    restarted.restoreChatReceipts();
    const restartedClient = {}, restartedReceived: unknown[] = [];
    restarted.registerClient(restartedClient, (line) => restartedReceived.push(decodeHubServerLine(line)));
    restarted.handleClientMessage(restartedClient, JSON.stringify({
      type: "chat_receipt_query", id: "q-restart", session: "work", clientMessageId: "delivered-client" }));
    expect(restartedReceived).toContainEqual({
      type: "chat_receipt_query_result", id: "q-restart", status: "delivered" });
    expect(restartedInjector).not.toHaveBeenCalled();
    expect(chatInjector).toHaveBeenCalledOnce();
  });

  test("chat_receipt_query は削除済み・キュー中を区別して答える", async () => {
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-receipt-query-states-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector: vi.fn(async () => {}) });
    // 設問中は通常発話を保留する（キュー中のまま）。
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q-hold",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "held", session: "work",
      clientMessageId: "held-client", text: "held" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_receipt_query", id: "q-pending",
      session: "work", clientMessageId: "held-client" }));
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-pending", status: "pending" });

    hub.handleClientMessage(client, JSON.stringify({ type: "pending_message_delete", id: "del",
      session: "work", clientMessageId: "held-client", kind: "chat" }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "pending_message_delete_result", id: "del", status: "deleted" })));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_receipt_query", id: "q-deleted",
      session: "work", clientMessageId: "held-client" }));
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-deleted", status: "deleted" });
  });

  test("restore は同名でもsession世代が異なる旧queueを新paneへ注入しない", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-generation"), "receipts.json");
    const metadataStore = makeTempStore();
    metadataStore.put({
      name: "work", cwd: "/tmp/old", createdAt: 100, agent: "claude",
      providerSessionId: "old-conversation", tmuxPaneId: "%1",
    });
    const first = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-generation-first-hb"), metadataStore,
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector: async () => {} });
    first.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q-old",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const client = {};
    first.registerClient(client, () => {});
    first.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "old", session: "work",
      clientMessageId: "old-client", text: "must stay in old conversation" }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { queued: [{ clientMessageId: "old-client" }] } },
    });

    metadataStore.put({
      name: "work", cwd: "/tmp/new", createdAt: 101, agent: "claude",
      providerSessionId: "new-conversation", tmuxPaneId: "%2",
    });
    const restoredInjector = vi.fn(async () => {});
    const restored = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-generation-restored-hb"), metadataStore,
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath, chatInjector: restoredInjector });
    restored.restoreChatReceipts();
    await Promise.resolve();

    expect(restoredInjector).not.toHaveBeenCalled();
    expect(restored.actors.has("work")).toBe(false);
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toEqual({ version: 1, sessions: {} });
  });

  test("session_retire は注入await中actorの後続queueも停止する", async () => {
    let releaseFirst: (() => void) | null = null;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const chatInjector = vi.fn(async (text: string, _session: string, _context: ChatInjectContext) => {
      if (text === "first") await firstGate;
    });
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-retire-inflight-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-one", text: "first" }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    const context = chatInjector.mock.calls[0]?.[2];
    expect(context?.isSessionCurrent?.()).toBe(true);
    expect(context?.mayStartTyping?.()).toBe(true);
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "two", session: "work",
      clientMessageId: "client-two", text: "second" }));

    hub.handleClientMessage(client, JSON.stringify({ type: "session_retire", session: "work" }));
    expect(context?.isSessionCurrent?.()).toBe(false);
    expect(context?.mayStartTyping?.()).toBe(false);
    releaseFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(chatInjector.mock.calls.map((call) => call[0])).toEqual(["first"]);
    expect(hub.actors.has("work")).toBe(false);
  });

  test("session_retire 後に注入awaitがrejectしても同名actorを復活させない", async () => {
    let rejectFirst: ((error: Error) => void) | null = null;
    const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    const chatInjector = vi.fn(async () => firstGate);
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-chat-retire-reject-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-one", text: "first" }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());

    hub.handleClientMessage(client, JSON.stringify({ type: "session_retire", session: "work" }));
    rejectFirst?.(new Error("pane disappeared"));
    await vi.waitFor(() => expect(hub.hasInjectionsInFlight).toBe(false));

    expect(hub.actors.has("work")).toBe(false);
  });

  test("pendingQuestion 中の chat_send は dismiss 後まで保留する", async () => {
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-question"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "after answer" }));
    await Promise.resolve();
    expect(received).not.toContainEqual(expect.objectContaining({ type: "chat_send_result" }));
    expect(chatInjector).not.toHaveBeenCalled();
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledWith("after answer", "work", expect.objectContaining({ recordedPromptText: expect.any(Function) })));
  });

  test("設問で保留したチャットは waiter と照会元に held、回答後に started を通知する", async () => {
    let release!: () => void;
    const injection = new Promise<void>((resolve) => { release = resolve; });
    const chatInjector = vi.fn(async () => injection);
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-pending-message-state"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector, questionInjector: async () => {} });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, joined = {}, observer = {}, unrelated = {};
    const received: unknown[] = [], joinedReceived: unknown[] = [], observed: unknown[] = [], otherReceived: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.registerClient(joined, (line) => joinedReceived.push(decodeHubServerLine(line)));
    hub.registerClient(observer, (line) => observed.push(decodeHubServerLine(line)));
    hub.registerClient(unrelated, (line) => otherReceived.push(decodeHubServerLine(line)));
    const message = { type: "chat_send", session: "work", clientMessageId: "client-1", text: "保留中" };
    const held = { type: "pending_message_state", session: "work", clientMessageId: "client-1", kind: "chat", state: "held" };
    const started = { ...held, state: "started" };
    const finished = { ...held, state: "finished" };
    const query = { type: "chat_receipt_query", session: "work", clientMessageId: "client-1", watchPendingMessage: true };
    hub.handleClientMessage(client, JSON.stringify({ ...message, id: "send" }));
    hub.handleClientMessage(joined, JSON.stringify({ ...message, id: "join" }));
    hub.handleClientMessage(observer, JSON.stringify({ ...query, id: "held-query" }));
    expect(received).toContainEqual(held);
    expect(joinedReceived).toEqual([held]);
    expect(observed).toEqual([held, { type: "chat_receipt_query_result", id: "held-query", status: "pending" }]);
    expect(chatInjector).not.toHaveBeenCalled();

    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer",
      session: "work", questionId: "q1", answers: ANSWER }));
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
    expect(received).toContainEqual(started);
    expect(joinedReceived).toContainEqual(started);
    expect(observed).toContainEqual(started);
    expect(otherReceived).not.toContainEqual(expect.objectContaining({ type: "pending_message_state" }));
    hub.handleClientMessage(observer, JSON.stringify({ ...query, id: "started-query" }));
    expect(observed.slice(-2)).toEqual([started,
      { type: "chat_receipt_query_result", id: "started-query", status: "pending" }]);
    release();
    await vi.waitFor(() => expect(observed).toContainEqual(finished));
    expect(joinedReceived).toContainEqual({ type: "chat_send_result", id: "join", status: "accepted" });
    expect(observed).not.toContainEqual(expect.objectContaining({ type: "chat_send_result" }));
  });

  test("注入開始の受理記録を書けなければ、発話をキューへ戻して held を知らせる", () => {
    let writes = 0;
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-held-on-inject-write-failure"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector, chatReceiptsPath: path.join(makeTempDir("hub-held-receipts"), "receipts.json"),
      chatReceiptsWriter: () => { if (++writes === 2) throw new Error("disk full"); } });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "send", session: "work",
      clientMessageId: "client-1", text: "保留" }));
    expect(chatInjector).not.toHaveBeenCalled();
    expect(received).not.toContainEqual(expect.objectContaining({ type: "pending_message_state", state: "started" }));
    expect(received).toContainEqual({ type: "pending_message_state", session: "work",
      clientMessageId: "client-1", kind: "chat", state: "held" });
    hub.handleClientMessage(client, JSON.stringify({ type: "pending_message_delete", id: "delete",
      session: "work", clientMessageId: "client-1", kind: "chat" }));
    expect(received).toContainEqual({ type: "pending_message_delete_result", id: "delete", status: "deleted" });
  });

  test("保存の失敗で止まった会話は、別の会話の保存が先に成功したあとでも定期処理で再開する", async () => {
    let writes = 0;
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-resume-after-other-save"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatInjector,
      chatReceiptsPath: path.join(makeTempDir("hub-resume-receipts"), "receipts.json"),
      chatReceiptsWriter: () => { if (++writes === 2) throw new Error("disk full"); } });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "a", session: "work",
      clientMessageId: "client-a", text: "止まる発話" }));
    expect(received).toContainEqual({ type: "pending_message_state", session: "work",
      clientMessageId: "client-a", kind: "chat", state: "held" });
    // 別の会話の送信で保存が成功し、hub 共通の dirty が落ちる。
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "b", session: "other",
      clientMessageId: "client-b", text: "別の会話" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "b", status: "accepted",
    }));
    expect(chatInjector).not.toHaveBeenCalledWith("止まる発話", "work", expect.anything());

    await hub.tick();
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledWith("止まる発話", "work", expect.anything()));
    expect(received).toContainEqual({ type: "pending_message_state", session: "work",
      clientMessageId: "client-a", kind: "chat", state: "started" });
  });

  // MARK: chat-cancel-choice（設問に答えずに送る）

  const QUESTIONS = [{ header: "h", question: "q", options: [], multiSelect: false }];
  const ANSWER = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];

  test("cancelQuestionId が未回答の設問を指す chat_send は保留せず、設問を閉じる指定で注入して片付ける", async () => {
    const chatInjector = vi.fn(async (_text: string, _session: string, context: { onChoiceCancelled: () => void }) => {
      // backend が Esc で閉じたのを見届けた。
      context.onChoiceCancelled();
    });
    const log = vi.fn();
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-choice"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, log });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(chatInjector).toHaveBeenCalledWith("その前に相談です", "work",
      expect.objectContaining({ cancelChoice: true }));
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    expect(hub.actors.get("work")?.cancellingQuestionId).toBeNull();
    // dismiss は 1 回だけ（閉じた時点と注入成功後の 2 か所で片付けるが、二重に配らない）。
    expect(received.filter((message) => (message as { type?: string }).type === "question_event"))
      .toEqual([{ type: "question_event", session: "work", event: "dismiss", id: "q1" }]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("audit chat-cancel-choice session=work question=q1"));
    // 片付いた設問への回答は first-wins の敗者と同じ扱い。
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "late", session: "work",
      questionId: "q1", answers: ANSWER }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "late", status: "already_resolved" });
  });

  test("cancelQuestionId が別の設問を指す chat_send は、利用者が見ていない設問を閉じずに保留する", async () => {
    // queue に残っていた送信（hub 再起動・先頭の uncertain 待ち等）が、後から出た設問に出会う場合。
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-other"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q2", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "q1 を見て送った発話", cancelQuestionId: "q1" }));
    await Promise.resolve();
    expect(chatInjector).not.toHaveBeenCalled();
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q2");
    // q2 が解決したら、選択肢を閉じる指定なしで通常どおり届く。
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "dismiss", id: "q2" });
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledWith("q1 を見て送った発話", "work",
      expect.objectContaining({ cancelChoice: false })));
  });

  test("設問が無いときの cancelQuestionId 付き送信は、選択肢を閉じる指定を backend へ渡さない", async () => {
    // hub が設問を持っていないのに Esc を許すと、無関係な確認ダイアログ（モデル切替など）を潰す。
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-none"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "ふつうの発話", cancelQuestionId: "q1" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(chatInjector).toHaveBeenCalledWith("ふつうの発話", "work",
      expect.objectContaining({ cancelChoice: false }));
  });

  test("cancelQuestionId 付きの送信は、先に保留されていた発話も FIFO のまま一緒に流す", async () => {
    const injected: Array<{ text: string; cancelChoice: boolean }> = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-fifo"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      chatInjector: async (text, _session, context) => {
        injected.push({ text, cancelChoice: context.cancelChoice });
      } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "held", session: "work",
      clientMessageId: "client-held", text: "設問を見る前に送った発話" }));
    await Promise.resolve();
    expect(injected).toEqual([]);
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "skip", session: "work",
      clientMessageId: "client-skip", text: "答えずに送る", cancelQuestionId: "q1" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "skip", status: "accepted",
    }));
    // 先頭の注入が設問を閉じる（backend が閉じたと言わなくても、本文が届いた時点で片付ける）。
    // 2 通目の時点で設問はもう無いので、閉じる指定は付かない。
    expect(injected).toEqual([
      { text: "設問を見る前に送った発話", cancelChoice: true },
      { text: "答えずに送る", cancelChoice: false },
    ]);
    expect(received).toContainEqual({ type: "chat_send_result", id: "held", status: "accepted" });
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
  });

  test("選択肢を閉じられず注入が拒否されたら、設問を保持したまま失敗を返し、回答をまた受け付ける", async () => {
    const chatInjector = vi.fn()
      .mockRejectedValueOnce(new ChatInjectionRejectedError("選択肢を閉じられなかったため、メッセージを送信しませんでした"));
    const questionInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-stuck"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, questionInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "failed",
      error: "選択肢を閉じられなかったため、メッセージを送信しませんでした",
    }));
    // 設問は TUI に残っている。アプリから答え直せるよう hub も保持する（dismiss を配らない）。
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    expect(received).not.toContainEqual(expect.objectContaining({ type: "question_event", event: "dismiss" }));
    // 非配達が確定しているので uncertain に積まない（同じ id で送り直せる）。
    expect(hub.actors.get("work")?.uncertainChatMessages.size).toBe(0);
    // 諦めた後は、その設問への回答をまた受け付ける。
    expect(hub.actors.get("work")?.cancellingQuestionId).toBeNull();
    expect(hub.actors.get("work")?.choiceCancelFailed?.questionId).toBe("q1");
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "accepted" });
    await vi.waitFor(() => expect(questionInjector).toHaveBeenCalledTimes(1));
  });

  test("設問ダイアログが TUI に出ていなければ回答キーを打たず stale で返し、設問を復元しない（question-stale）", async () => {
    const questionInjector = vi.fn(async () => {});
    const log: string[] = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-stale"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector,
      questionDialogVisible: async () => false, staleQuestionRecheckMs: 10, log: (line) => log.push(line) });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "stale" }));
    expect(received).not.toContainEqual(expect.objectContaining({ type: "question_answer_result", status: "accepted" }));
    expect(questionInjector).not.toHaveBeenCalled();
    // 設問は閉じたまま（再提示しない）。
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    expect(received).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(received.filter((m) => (m as { type?: string; event?: string }).type === "question_event" &&
      (m as { event?: string }).event === "prompt")).toEqual([]);
    expect(log.some((line) => line.includes("audit question-stale session=work question=q1"))).toBe(true);
    // 少し後の確認でも出ていなければ戻さない。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    // 回答注入中の保留も残さない（次の chat がすぐ流れる）。
    await vi.waitFor(() => expect(hub.actors.get("work")?.questionAnswerInjections).toBe(0));
  });

  describe("画面外に隠れて戻せない設問へは、回答を文字で送る（scrolled-hiding-bottom）", () => {
    const HIDDEN_QUESTIONS = [{ header: "版", question: "新しい版はどうしますか？", multiSelect: false,
      options: [{ label: "1.1", description: "" }, { label: "1.0.1", description: "" }] }];
    type InjectContext = {
      cancelChoice: boolean; onChoiceCancelled: () => void; onResidueDiscarded?: (text: string) => void;
      recordedPromptText: () => string | null;
    };
    const setup = (chatInjector: (text: string, session: string, context: InjectContext) => Promise<void>) => {
      const questionInjector = vi.fn(async () => {});
      const log: string[] = [];
      const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-hidden"),
        metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector, chatInjector,
        questionDialogVisible: async () => "hidden", staleQuestionRecheckMs: 10, log: (line) => log.push(line) });
      hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: HIDDEN_QUESTIONS });
      const client = {}, received: unknown[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
      hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
        questionId: "q1", answers: [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }] }));
      return { hub, received, questionInjector, log };
    };
    const marker = (streamId: string, text?: string) => expect.objectContaining({
      type: "conversation_event", session: "work",
      payload: expect.objectContaining({ streamId, role: "system", ...(text === undefined ? {} : { text: expect.stringContaining(text) }) }),
    });

    test("回答キーは打たず、設問を閉じる指定で「設問への回答」を chat として送り、会話内に知らせる", async () => {
      const chatInjector = vi.fn(async (_text: string, _session: string, context: InjectContext) => {
        context.onChoiceCancelled();
      });
      const { hub, received, questionInjector, log } = setup(chatInjector);
      await vi.waitFor(() => expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "accepted" }));
      await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledTimes(1));
      expect(chatInjector.mock.calls[0]![0]).toBe("（設問への回答）\n・新しい版はどうしますか？ → 1.1");
      expect(chatInjector.mock.calls[0]![1]).toBe("work");
      expect(chatInjector.mock.calls[0]![2]).toEqual(expect.objectContaining({ cancelChoice: true }));
      expect(questionInjector).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(received).toContainEqual(marker("question-answer-as-text-q1", "回答を文字で送りました")));
      expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
      expect(log.some((line) => line.includes("audit question-answer-as-text session=work question=q1"))).toBe(true);
      await vi.waitFor(() => expect(hub.actors.get("work")?.questionAnswerInjections).toBe(0));
    });

    test("通常の chat と同じく直前の発話を照合材料に渡し、消した残り物も会話内に出す", async () => {
      let recorded: string | null | undefined;
      const chatInjector = vi.fn(async (_text: string, _session: string, context: InjectContext) => {
        recorded = context.recordedPromptText();
        context.onChoiceCancelled();
        context.onResidueDiscarded?.("1");
      });
      const { hub, received } = (() => {
        const made = setup(chatInjector);
        vi.spyOn(made.hub as unknown as { trailingUserPromptText: (session: string) => string | null },
          "trailingUserPromptText").mockReturnValue("直前の発話");
        return made;
      })();
      await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledTimes(1));
      expect(recorded).toBe("直前の発話");
      await vi.waitFor(() => expect(received).toContainEqual(marker("chat-residue-discarded-question-q1", "「1」は送らずに消しました")));
      expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    });

    test("設問を閉じずに送れた（画面が戻ったら設問がもう無かった）なら、閉じたとは言わない", async () => {
      const chatInjector = vi.fn(async () => {});
      const { received } = setup(chatInjector);
      await vi.waitFor(() => expect(received).toContainEqual(marker("question-answer-as-text-q1", "見つからなかったため")));
    });

    test("閉じる前に諦めた（打つ前の拒否）なら、設問を戻して再提示し、理由を会話内に出す", async () => {
      const chatInjector = vi.fn(async () => {
        throw new ChatInjectionRejectedError("ホスト側の画面が上へスクロールされていて入力欄が見えないため、メッセージを送信しませんでした");
      });
      const { hub, received } = setup(chatInjector);
      await vi.waitFor(() => expect(received).toContainEqual({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: HIDDEN_QUESTIONS }));
      expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
      await vi.waitFor(() => expect(received).toContainEqual(marker("question-answer-rejected-q1", "上へスクロールされていて")));
    });

    test("設問を閉じた後に本文を送れなかったら、設問は戻さず（TUI にもう無い）メッセージで答え直すよう出す", async () => {
      const chatInjector = vi.fn(async (_text: string, _session: string, context: InjectContext) => {
        context.onChoiceCancelled();
        throw new ChatInjectionRejectedError("typed text did not reach the input box");
      });
      const { hub, received } = setup(chatInjector);
      await vi.waitFor(() => expect(received).toContainEqual(marker("question-answer-as-text-failed-q1", "メッセージで回答を送り直して")));
      expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
      // 再提示しない（設問カードを出し直すと、TUI に無い設問へ答えさせることになる）。
      expect(received.filter((m) => (m as { type?: string; event?: string }).type === "question_event" &&
        (m as { event?: string }).event === "prompt")).toHaveLength(0);
    });
  });

  test("backend が入力欄の残り文字を送らずに消したら、消した内容を会話内に出す（residue-clear）", async () => {
    const chatInjector = vi.fn(async (_text: string, _session: string, context: { onResidueDiscarded?: (text: string) => void }) => {
      context.onResidueDiscarded?.("1");
    });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-residue-clear"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "どういう状況？" }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "chat_send_result", id: "one", status: "accepted" }));
    expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", session: "work",
      payload: expect.objectContaining({
        streamId: "chat-residue-discarded-one", role: "system",
        text: "ℹ️ ホスト側の入力欄に残っていた「1」は送らずに消しました。",
      }),
    }));
    // 長い残りは 1 行にして先頭だけ見せる。
    const longInjector = vi.fn(async (_text: string, _session: string, context: { onResidueDiscarded?: (text: string) => void }) => {
      context.onResidueDiscarded?.(`${"あ".repeat(70)}\n二行目`);
    });
    const hub2 = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-residue-clear-long"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector: longInjector });
    const received2: unknown[] = [];
    hub2.registerClient(client, (line) => received2.push(decodeHubServerLine(line)));
    hub2.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub2.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "two", session: "work",
      clientMessageId: "client-2", text: "本文" }));
    await vi.waitFor(() => expect(received2).toContainEqual(expect.objectContaining({
      type: "conversation_event",
      payload: expect.objectContaining({
        streamId: "chat-residue-discarded-two",
        text: `ℹ️ ホスト側の入力欄に残っていた「${"あ".repeat(60)}…」は送らずに消しました。`,
      }),
    })));
  });

  test("stale で捨てた設問は、少し後にダイアログが出ていたら戻して再提示する（遅い hook で描画前に答えた, question-stale）", async () => {
    const questionInjector = vi.fn(async () => {});
    const visible = [false, true];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-stale-restore"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector, staleQuestionRecheckMs: 10,
      questionDialogVisible: async () => visible.shift() ?? true });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "stale" }));
    // 回答時の確認では見えず stale。少し後の確認で見えたので設問を戻して再提示する。
    await vi.waitFor(() => expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1"));
    expect(received).toContainEqual({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    expect(questionInjector).not.toHaveBeenCalled();
    // 戻した設問へは改めて答えられる。
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer-2", session: "work",
      questionId: "q1", answers: ANSWER }));
    await vi.waitFor(() => expect(questionInjector).toHaveBeenCalledTimes(1));
  });

  test("stale 後の再確認は間隔を広げて数回まで続け、CLI 側で片付いた・hub を閉じたら止める（question-stale）", async () => {
    // 3 回目の確認で初めて見える（遅い hook）。
    const calls: number[] = [];
    const visibleAt = (n: number) => async () => { calls.push(Date.now()); return calls.length >= n; };
    const make = (visible: () => Promise<boolean>) => {
      const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-stale-multi"),
        metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector: vi.fn(async () => {}),
        staleQuestionRecheckMs: 10, questionDialogVisible: visible });
      hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
      const client = {}, received: unknown[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
        questionId: "q1", answers: ANSWER }));
      return { hub, received };
    };

    const first = make(visibleAt(3));
    await vi.waitFor(() => expect(first.received).toContainEqual({
      type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS,
    }));
    expect(first.hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    // 回答時 1 回 + 再確認 2 回目で見えた。
    expect(calls.length).toBe(3);
    first.hub.close();

    // CLI 側で設問が片付いた（PostToolUse の dismiss）ら確認をやめる。
    calls.length = 0;
    const second = make(visibleAt(99));
    await vi.waitFor(() => expect(second.received).toContainEqual(expect.objectContaining({ status: "stale" })));
    second.hub.handleRelayMessage({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    const afterDismiss = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls.length).toBe(afterDismiss);
    expect(second.hub.actors.get("work")?.pendingQuestion).toBeNull();
    second.hub.close();

    // hub を閉じたら確認をやめる。
    calls.length = 0;
    const third = make(visibleAt(99));
    await vi.waitFor(() => expect(third.received).toContainEqual(expect.objectContaining({ status: "stale" })));
    third.hub.close();
    const afterClose = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls.length).toBe(afterClose);
  });

  test("ターン終了で失効した設問を、画面上の別のダイアログから復元しない", async () => {
    let completeProbe!: (visible: boolean) => void;
    const startedProbe = Promise.withResolvers<void>();
    const questionDialogVisible = vi.fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
        completeProbe = resolve;
        startedProbe.resolve();
      }));
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-stale-stop"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionDialogVisible, staleQuestionRecheckMs: 1 });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    await startedProbe.promise;
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Stop" });
    completeProbe(true);
    await Promise.resolve();
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    expect(received.filter((message) => (message as { event?: string }).event === "prompt")).toHaveLength(1);
    hub.close();
  });

  test("後続の TUI 設問が来たら、置き換わった設問をクライアントから閉じる", () => {
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-replaced-question"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800 });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q2", questions: QUESTIONS });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(received).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q2");
    hub.close();
  });

  test("設問ダイアログが出ている / 判定できないときは受理して回答キーを打つ（question-stale）", async () => {
    for (const visible of [true, null] as const) {
      const questionInjector = vi.fn(async () => {});
      const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-visible"),
        metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector,
        questionDialogVisible: async () => visible });
      hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
      const client = {}, received: unknown[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
        questionId: "q1", answers: ANSWER }));
      await vi.waitFor(() => expect(questionInjector).toHaveBeenCalledTimes(1));
      expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "accepted" });
    }
  });

  test("設問を Esc で閉じている最中に届いた回答は、再試行できる失敗で返す（回答キーを入力欄へ落とさない）", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const questionInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-race-b"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector,
      chatInjector: async () => { await gate; } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await Promise.resolve();
    // chat の注入が Esc → 消滅確認の途中。ここで再表示ピル / 別端末から回答が来る。
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    // 「回答済み」とは返さない（閉じるのを諦めた場合に、アプリが回答を捨ててしまう）。
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "unknown" });
    expect(questionInjector).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(questionInjector).not.toHaveBeenCalled();
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    // アプリの自動再送が届く頃には決着している: 閉じ終えていれば「解決済み」。
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer-retry",
      session: "work", questionId: "q1", answers: ANSWER }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer-retry", status: "already_resolved" });
  });

  test("閉じている最中に届いた回答は、閉じるのを諦めた後の再送で受理する（答える手段を失わない）", async () => {
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, reject) => { fail = reject; });
    const questionInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-race-b2"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector,
      chatInjector: async () => { await gate; } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await Promise.resolve();
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "unknown" });
    fail(new ChatInjectionRejectedError("選択肢を閉じられなかったため、メッセージを送信しませんでした"));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "one", status: "failed",
    })));
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer-retry",
      session: "work", questionId: "q1", answers: ANSWER }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer-retry", status: "accepted" });
    await vi.waitFor(() => expect(questionInjector).toHaveBeenCalledTimes(1));
  });

  test("設問を閉じられなかったら、保留していた残りの発話で Esc を撃ち直さず保留へ戻す", async () => {
    const injected: string[] = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-once"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      chatInjector: async (text) => {
        injected.push(text);
        if (injected.length === 1) {
          throw new ChatInjectionRejectedError("選択肢を閉じられなかったため、メッセージを送信しませんでした");
        }
      } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const send = (id: string, text: string, cancelQuestionId?: string): void =>
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id, session: "work",
        clientMessageId: `client-${id}`, text, ...(cancelQuestionId !== undefined ? { cancelQuestionId } : {}) }));
    send("m1", "保留 1");
    send("m2", "保留 2");
    send("m3", "答えずに送る", "q1");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "m1", status: "failed",
    })));
    await Promise.resolve();
    // Esc を試すのは先頭の 1 回だけ。残りは失敗にせず保留のまま。
    expect(injected).toEqual(["保留 1"]);
    expect(received.filter((message) => (message as { type?: string }).type === "chat_send_result"))
      .toHaveLength(1);
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    // 失敗させた発話そのものの再送（アプリの自動再送）では、Esc を撃ち直さない。
    send("m1", "保留 1", "q1");
    await Promise.resolve();
    await Promise.resolve();
    expect(injected).toEqual(["保留 1"]);
    // 利用者が新しい発話で改めて「答えずに送る」を送ったら、もう一度だけ試す（今度は閉じられた）。
    send("m4", "もう一度、答えずに送る", "q1");
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "m4", status: "accepted",
    }));
    expect(injected).toEqual(["保留 1", "保留 2", "答えずに送る", "保留 1", "もう一度、答えずに送る"]);
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
  });

  test("回答キーの注入が同期 throw しても、chat の保留は解ける", async () => {
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-sync-throw"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector,
      questionInjector: () => { throw new Error("sync boom"); } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    await vi.waitFor(() => expect(hub.actors.get("work")?.questionAnswerInjections).toBe(0));
    // 注入失敗で設問は復元される（既存の自己修復）。設問が解決すれば chat は流れる。
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "あとから送る" }));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledTimes(1));
  });

  test("設問の回答キーを注入している最中は chat を注入しない（注入が終わってから流す）", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-race-a"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      questionInjector: async () => { order.push("answer:start"); await gate; order.push("answer:end"); },
      chatInjector: async (text, _session, context) => {
        order.push(`chat:${text}:cancelChoice=${String(context.cancelChoice)}`);
      } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer", session: "work",
      questionId: "q1", answers: ANSWER }));
    // 受理の時点で pendingQuestion は clear 済みだが、pane にはまだ設問が出ている。
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "follow", session: "work",
      clientMessageId: "client-follow", text: "追撃", cancelQuestionId: "q1" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "plain", session: "work",
      clientMessageId: "client-plain", text: "通常" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["answer:start"]);
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "plain", status: "accepted",
    }));
    // 回答済みの設問を閉じる指定は付かない（Esc を撃たせない）。
    expect(order).toEqual(["answer:start", "answer:end", "chat:追撃:cancelChoice=false", "chat:通常:cancelChoice=false"]);
  });

  test("注入の途中で別の設問へ替わっていたら、新しい設問は片付けない", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-swap"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector: async () => { await gate; } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await Promise.resolve();
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q2", questions: QUESTIONS });
    release();
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "chat_send_result", id: "one", status: "accepted",
    }));
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q2");
    expect(received).not.toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q2" });
  });

  test("Codex の設問（App Server の request）は cancelQuestionId でも保留を解かない", async () => {
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-cancel-codex"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const actor = hub.actors.get("work")!;
    actor.pendingQuestion = { ...actor.pendingQuestion!, answerRoute: "codex_native" };
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "one", session: "work",
      clientMessageId: "client-1", text: "その前に相談です", cancelQuestionId: "q1" }));
    await Promise.resolve();
    expect(chatInjector).not.toHaveBeenCalled();
    expect(actor.pendingQuestion?.id).toBe("q1");
  });

  test("chat_send 注入の部分失敗はmarker+failedにしてuncertain receiptで再注入を抑止する", async () => {
    const receiptsPath = path.join(makeTempDir("hub-chat-partial"), "receipts.json");
    const chatInjector = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-fail"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, chatReceiptsPath: receiptsPath });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const send = (id: string) => hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id,
      session: "work", clientMessageId: "client-1", text: "retry me" }));
    send("one");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "one", status: "failed",
    })));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", session: "work",
      payload: expect.objectContaining({ streamId: "chat-send-error-one", role: "system" }),
    })));
    send("two");
    expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "two", status: "failed",
      error: expect.stringContaining("uncertain"),
    }));
    expect(chatInjector).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { injecting: [{ clientMessageId: "client-1" }] } },
    });
  });

  test("uncertain の後ろで結果不明になった送信は、前の uncertain を待たずに明示の再送で流せる（send-past-uncertain）", async () => {
    const chatInjector = vi.fn()
      .mockRejectedValueOnce(new Error("boom-1"))
      .mockRejectedValueOnce(new Error("boom-2"))
      .mockResolvedValue(undefined);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-second-uncertain"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const send = (id: string, clientMessageId: string, text: string, explicitRetry = false) =>
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id, session: "work", clientMessageId, text,
        ...(explicitRetry ? { explicitRetry } : {}) }));
    const result = (id: string, status: string) => vi.waitFor(() => expect(received).toContainEqual(
      expect.objectContaining({ type: "chat_send_result", id, status })));
    send("one", "c-1", "one");
    await result("one", "failed");
    send("two", "c-2", "two");
    await result("two", "failed");
    send("three", "c-3", "three");
    await result("three", "accepted");
    // c-1 は uncertain のまま。c-2 は前にあるのが uncertain だけなので再送できる。
    send("retry-two", "c-2", "two", true);
    await result("retry-two", "accepted");
    expect(chatInjector.mock.calls.map((call) => call[0])).toEqual(["one", "two", "three", "two"]);
    const query = (id: string, clientMessageId: string) => hub.handleClientMessage(client,
      JSON.stringify({ type: "chat_receipt_query", id, session: "work", clientMessageId }));
    query("q-1", "c-1");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-1", status: "uncertain" });
  });

  test("先頭の uncertain の後ろの送信は止めずに流し、先頭はあとから明示の再送で流せる（send-past-uncertain）", async () => {
    // 実機 2026-12-03: 入力欄待ちで失敗した 1 通（uncertain）の後ろで、次の送信がずっと届かなかった。
    const chatInjector = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-blocked"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "first", session: "work",
      clientMessageId: "c-first", text: "first" }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "first", status: "failed" })));
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "second", session: "work",
      clientMessageId: "c-second", text: "second" }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "second", status: "accepted" })));
    const query = (id: string, clientMessageId: string) => hub.handleClientMessage(client,
      JSON.stringify({ type: "chat_receipt_query", id, session: "work", clientMessageId }));
    query("q-second", "c-second");
    query("q-first", "c-first");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-second", status: "delivered" });
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-first", status: "uncertain" });
    expect(chatInjector.mock.calls.map((call) => call[0])).toEqual(["first", "second"]);

    // 先頭に残った uncertain は、利用者の明示の再送でそのまま流れる。
    hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "retry-first", session: "work",
      clientMessageId: "c-first", text: "first", explicitRetry: true }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "retry-first", status: "accepted" })));
    expect(chatInjector.mock.calls.map((call) => call[0])).toEqual(["first", "second", "first"]);
  });

  test("1 キーも打たずに拒否された chat_send は uncertain に積まず、後続の送信を止めない", async () => {
    // ダイアログ表示中・残存を流し切れない等の拒否は**非配達が確定**している。
    // uncertain（配送不明）へ積むと削除不能・後続ブロックのゾンビになり、
    // 原因が持続する状況では明示再送しても同じ拒否に落ちて iPhone から 1 通も送れなくなる。
    const receiptsPath = path.join(makeTempDir("hub-chat-rejected"), "receipts.json");
    const chatInjector = vi.fn()
      .mockRejectedValueOnce(new ChatInjectionRejectedError("ダイアログの表示中はメッセージを送信できません"))
      .mockResolvedValueOnce(undefined);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-chat-rej"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatInjector, chatReceiptsPath: receiptsPath });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const send = (id: string, clientMessageId: string, text: string) =>
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id, session: "work", clientMessageId, text }));

    send("one", "client-1", "ダイアログ中の送信");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "one", status: "failed",
      error: expect.stringContaining("ダイアログの表示中"),
    })));

    // 別メッセージは通る（先頭に居座る uncertain でブロックされない）。
    send("two", "client-2", "次のメッセージ");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "chat_send_result", id: "two", status: "accepted",
    })));
    expect(chatInjector).toHaveBeenCalledTimes(2);
    // uncertain は 1 件も残らない（明示再送を強要されない）。
    expect(received).not.toContainEqual(expect.objectContaining({
      type: "chat_send_result", error: expect.stringContaining("uncertain"),
    }));
  });

  test("codex turn は遅延生成した Hub controller へ渡し clientUserMessageId で重複排除する", async () => {
    const startTurn = vi.fn(async () => "turn-1");
    let controllerOptions: CodexNativeTurnControllerOptions | null = null;
    const controller: CodexTurnControllerRuntime = {
      startTurn, closeSession: vi.fn(), close: vi.fn(), answerQuestion: vi.fn(() => true),
    };
    const appServerFactory = vi.fn(() => ({
      openThread: async () => { throw new Error("unused"); },
    }));
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-turn"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, codexAppServerFactory: appServerFactory,
      codexTurnControllerFactory: (options) => { controllerOptions = options; return controller; } });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    expect(appServerFactory).not.toHaveBeenCalled();
    const submit = (id: string) => hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id, session: "work", text: "run",
      clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work",
    }));
    submit("one");
    expect(hub.hasCodexTurnsInFlight).toBe(true);
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_turn_result", id: "one", status: "started",
    }));
    submit("two");
    expect(received).toContainEqual({ type: "codex_turn_result", id: "two", status: "duplicate" });
    expect(appServerFactory).toHaveBeenCalledOnce();
    expect(controllerOptions).not.toBeNull();
    expect(startTurn).toHaveBeenCalledOnce();
    expect(startTurn).toHaveBeenCalledWith({ session: "work", threadId: "thread-1", cwd: "/tmp/work",
      text: "run", clientUserMessageId: "client-1", effort: null,
      approvalPolicy: null, sandbox: null });
  });

  test("Codex開始後のdelivered保存失敗もstartedを返しdirty retryで重複開始を防ぐ", async () => {
    const receiptsPath = path.join(makeTempDir("hub-codex-persist-failure"), "receipts.json");
    let writeCount = 0;
    const startTurn = vi.fn(async () => "turn-1");
    const first = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-codex-persist-failure-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      chatReceiptsWriter: (target, contents) => {
        writeCount += 1;
        if (writeCount === 3) throw new Error("disk full after turn start");
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
      },
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) });
    const client = {}, received: unknown[] = [];
    first.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const message = { type: "codex_turn_submit", id: "one", session: "work", text: "run",
      clientUserMessageId: "codex-persist-failure", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" };
    first.handleClientMessage(client, JSON.stringify(message));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_turn_result", id: "one", status: "started",
    }));
    expect(startTurn).toHaveBeenCalledOnce();
    await first.tick();

    const restoredStart = vi.fn(async () => "must-not-start");
    const restored = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-codex-persist-restored-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn: restoredStart, closeSession: vi.fn(), close: vi.fn() }) });
    restored.restoreChatReceipts();
    const retryClient = {}, retryReceived: unknown[] = [];
    restored.registerClient(retryClient, (line) => retryReceived.push(decodeHubServerLine(line)));
    restored.handleClientMessage(retryClient, JSON.stringify({ ...message, id: "retry", explicitRetry: true }));
    expect(retryReceived).toContainEqual({ type: "codex_turn_result", id: "retry", status: "duplicate" });
    expect(restoredStart).not.toHaveBeenCalled();
  });

  test("codex turn は startTurn 成功後だけ started を返し、失敗は failed+marker にする", async () => {
    let failNext = true;
    const startTurn = vi.fn(async () => {
      if (failNext) { failNext = false; throw new Error("boom"); }
      return "turn-2";
    });
    const controller: CodexTurnControllerRuntime = {
      startTurn, closeSession: vi.fn(), close: vi.fn(), answerQuestion: vi.fn(() => true),
    };
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-fail"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => controller });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const submit = (id: string) => hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id, session: "work", text: "run",
      clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work",
    }));
    submit("one");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "codex_turn_result", id: "one", status: "failed",
    })));
    // 失敗 → 全 client が見えるエラーマーカーを conversation_event で配信。
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", session: "work",
      payload: expect.objectContaining({ streamId: "codex-turn-error-one" }),
    })));
    // startTurn 自体が部分成功してから throw した可能性を排除できないため、同一 ID は
    // uncertain として自動再試行しない。
    submit("two");
    expect(received).toContainEqual(expect.objectContaining({
      type: "codex_turn_result", id: "two", status: "failed",
      error: expect.stringContaining("uncertain"),
    }));
    expect(startTurn).toHaveBeenCalledOnce();
    hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id: "force", session: "work", text: "run",
      clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work", explicitRetry: true,
    }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_turn_result", id: "force", status: "started",
    }));
    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  test("復元starting Codexは明示retryで解決し、後続queued turnを順番に開始する", async () => {
    const first = { type: "codex_turn_submit", id: "old", session: "work", text: "first",
      clientUserMessageId: "codex-first", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" };
    const second = { ...first, id: "second", text: "second", clientUserMessageId: "codex-second" };
    const receiptsPath = path.join(makeTempDir("hub-codex-uncertain"), "receipts.json");
    fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, sessions: { work: {
      delivered: [], queued: [], injecting: [], chatOrder: [], deliveredCodex: [],
      queuedCodex: [second], startingCodex: [first],
      codexOrder: [first.clientUserMessageId, second.clientUserMessageId],
    } } }));
    const startTurn = vi.fn(async () => "turn");
    const hub = new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-codex-uncertain-hb"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) });
    hub.restoreChatReceipts();
    await Promise.resolve();
    expect(startTurn).not.toHaveBeenCalled();
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ ...first, id: "force", explicitRetry: true }));
    await vi.waitFor(() => expect(startTurn.mock.calls.map((call) => call[0].text)).toEqual(["first", "second"]));
    expect(received).toContainEqual({ type: "codex_turn_result", id: "force", status: "started" });
  });

  test("Codex started receipt は ACK 前に永続化し、Hub再起動後の同一IDを duplicate にする", async () => {
    const receiptsPath = path.join(makeTempDir("hub-codex-receipt"), "receipts.json");
    const makeController = () => ({
      startTurn: vi.fn(async () => "turn-1"), closeSession: vi.fn(), close: vi.fn(),
    } satisfies CodexTurnControllerRuntime);
    const firstController = makeController();
    const options = (controller: CodexTurnControllerRuntime) => ({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-receipt-hb"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, chatReceiptsPath: receiptsPath,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => controller,
    });
    const message = { type: "codex_turn_submit", id: "one", session: "work", text: "run",
      clientUserMessageId: "client-codex-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" };
    const first = new SessionHub(options(firstController));
    const firstClient = {}, firstReceived: unknown[] = [];
    first.registerClient(firstClient, (line) => firstReceived.push(decodeHubServerLine(line)));
    first.handleClientMessage(firstClient, JSON.stringify(message));
    await vi.waitFor(() => expect(firstReceived).toContainEqual({
      type: "codex_turn_result", id: "one", status: "started",
    }));
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { deliveredCodex: ["client-codex-1"], startingCodex: [] } },
    });

    const secondController = makeController();
    const second = new SessionHub(options(secondController));
    second.restoreChatReceipts();
    const secondClient = {}, secondReceived: unknown[] = [];
    second.registerClient(secondClient, (line) => secondReceived.push(decodeHubServerLine(line)));
    second.handleClientMessage(secondClient, JSON.stringify({ ...message, id: "retry" }));
    expect(secondReceived).toContainEqual({
      type: "codex_turn_result", id: "retry", status: "duplicate",
    });
    expect(secondController.startTurn).not.toHaveBeenCalled();
  });

  test("codex_turn_interrupt は controller へ渡し、失敗を全 client へマーカー配信する", async () => {
    const interruptTurn = vi.fn<(session: string) => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("interrupt boom"));
    const controller: CodexTurnControllerRuntime = {
      startTurn: vi.fn(async () => "turn-1"), interruptTurn,
      closeSession: vi.fn(), close: vi.fn(),
    };
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-interrupt"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => controller });
    const clients = [{}, {}], received: unknown[][] = [[], []];
    clients.forEach((client, index) => {
      hub.registerClient(client, (line) => received[index]!.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    });
    // controller は turn submit と同じ遅延生成経路で用意する。
    hub.handleClientMessage(clients[0]!, JSON.stringify({ type: "codex_turn_submit", id: "turn",
      session: "work", text: "run", clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" }));
    await vi.waitFor(() => expect(received[0]).toContainEqual({
      type: "codex_turn_result", id: "turn", status: "started",
    }));
    await vi.waitFor(() => expect(received[0]).toContainEqual({
      type: "codex_turn_result", id: "turn", status: "started",
    }));

    hub.handleClientMessage(clients[0]!, JSON.stringify({
      type: "codex_turn_interrupt", id: "interrupt-1", session: "work",
    }));
    await vi.waitFor(() => expect(interruptTurn).toHaveBeenCalledWith("work"));
    hub.handleClientMessage(clients[0]!, JSON.stringify({
      type: "codex_turn_interrupt", id: "interrupt-2", session: "work",
    }));
    for (const lines of received) {
      await vi.waitFor(() => expect(lines).toContainEqual(expect.objectContaining({
        type: "conversation_event", session: "work",
        payload: expect.objectContaining({
          streamId: "codex-interrupt-error-interrupt-2",
          text: expect.stringContaining("⚠️"),
        }),
      })));
    }
  });

  test("Hub controller callback は processing・marker を購読 client 全てへ fan-out する", async () => {
    let callbacks!: CodexNativeTurnControllerOptions;
    const logs: string[] = [];
    const controller: CodexTurnControllerRuntime = {
      startTurn: vi.fn(async () => "turn-1"), closeSession: vi.fn(), close: vi.fn(),
    };
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-fanout"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      log: (message) => logs.push(message),
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: (options) => { callbacks = options; return controller; } });
    const clients = [{}, {}], received: unknown[][] = [[], []];
    clients.forEach((client, index) => {
      hub.registerClient(client, (line) => received[index]!.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    });
    hub.handleClientMessage(clients[0]!, JSON.stringify({ type: "codex_turn_submit", id: "turn",
      session: "work", text: "run", clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" }));
    await vi.waitFor(() => expect(controller.startTurn).toHaveBeenCalledOnce());
    callbacks.onProcessing?.("work", "active");
    callbacks.onModel?.("work", "gpt-test");
    callbacks.onTokenUsage?.("work", 123, 456);
    for (const lines of received) {
      expect(lines).toContainEqual({ type: "session_processing", session: "work", state: "active", sinceMs: expect.any(Number) });
      expect(lines).toContainEqual(expect.objectContaining({ type: "conversation_event", session: "work",
        payload: expect.objectContaining({ type: "chat_output", streamId: "pc:model", text: "gpt-test" }) }));
      expect(lines).toContainEqual(expect.objectContaining({ type: "conversation_event", session: "work",
        payload: expect.objectContaining({ streamId: "pc:context", text: "123" }) }));
      expect(lines).toContainEqual(expect.objectContaining({ type: "conversation_event", session: "work",
        payload: expect.objectContaining({ streamId: "pc:context-window", text: "456" }) }));
    }
    expect(hub.hasCodexTurnsInFlight).toBe(true);
    callbacks.onThreadTitle?.({
      session: "work", threadId: "thread-1", title: "AIタイトル",
      source: "model", attempts: 1, error: null,
    });
    callbacks.onThreadTitle?.({
      session: "work", threadId: "thread-2", title: "先頭60文字",
      source: "promptFallback", attempts: 2, error: null,
    });
    expect(logs).toContain(
      "Codex title AI生成成功 session=work thread=thread-1 title=AIタイトル",
    );
    expect(logs).toContain(
      "Codex title 先頭文fallback session=work thread=thread-2 attempts=2 title=先頭60文字",
    );
    callbacks.onProcessing?.("work", "done");
    await vi.waitFor(() => expect(hub.hasCodexTurnsInFlight).toBe(false));
  });

  test("codex native 設問は first-wins で controller.answerQuestion へ1回だけ振り分ける", async () => {
    let callbacks!: CodexNativeTurnControllerOptions;
    const answerQuestion = vi.fn(() => true);
    const controller: CodexTurnControllerRuntime = {
      startTurn: vi.fn(async () => "turn-1"), closeSession: vi.fn(), close: vi.fn(), answerQuestion,
    };
    const injector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-native-question"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector: injector,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: (options) => { callbacks = options; return controller; } });
    const clients = [{}, {}], received: unknown[][] = [[], []];
    clients.forEach((client, i) => hub.registerClient(client,
      (line) => received[i]!.push(decodeHubServerLine(line))));
    hub.handleClientMessage(clients[0]!, JSON.stringify({ type: "codex_turn_submit", id: "turn",
      session: "work", text: "run", clientUserMessageId: "client-1", effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work" }));
    await vi.waitFor(() => expect(controller.startTurn).toHaveBeenCalledOnce());
    callbacks.onQuestion?.({ session: "work", id: "native-q", questions: [
      { header: "h", question: "q", options: [], multiSelect: false },
    ] });
    callbacks.onProcessing?.("work", "done");
    expect(hub.pendingQuestionSnapshot).toContainEqual(expect.objectContaining({ session: "work", id: "native-q" }));
    const answers = [{ questionIndex: 0, selectedOptionIndexes: [], multiSelect: false }];
    clients.forEach((client, index) => hub.handleClientMessage(client, JSON.stringify({
      type: "question_answer_submit", id: `answer-${index}`, session: "work",
      questionId: "native-q", answers,
    })));
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    expect(answerQuestion).toHaveBeenCalledWith("native-q", answers);
    expect(injector).not.toHaveBeenCalled();
    expect(received[0]).toContainEqual({ type: "question_answer_result", id: "answer-0", status: "accepted" });
    expect(received[1]).toContainEqual({ type: "question_answer_result", id: "answer-1", status: "already_resolved" });
  });

  test("下書き待ちの設問を片付けず、解除後の回答だけ通す", async () => {
    let waiting = true;
    const questionInjector = vi.fn(async () => {});
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-draft"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, questionInjector,
      questionDialogVisible: async () => waiting ? "waiting-for-draft" : true });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const reply = (id: string) => hub.handleClientMessage(client, JSON.stringify({
      type: "question_answer_submit", id, session: "work", questionId: "q1", answers: ANSWER,
    }));
    reply("blocked");
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "question_answer_result", id: "blocked", status: "dialog_waiting_for_draft",
    }));
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    expect(received).not.toContainEqual(expect.objectContaining({ type: "question_event", event: "dismiss" }));
    expect(questionInjector).not.toHaveBeenCalled();
    waiting = false;
    reply("ready");
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "question_answer_result", id: "ready", status: "accepted",
    }));
    expect(questionInjector).toHaveBeenCalledOnce();
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    hub.close();
  });

  test("設問回答は first-wins で注入を1回だけ実行し全 client へ dismiss する", async () => {
    let injections = 0;
    let release!: () => void;
    const injectionGate = new Promise<void>((resolve) => { release = resolve; });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      questionInjector: async () => { injections += 1; await injectionGate; } });
    const clients = [{}, {}], received: unknown[][] = [[], []];
    clients.forEach((client, i) => hub.registerClient(client, (line) => received[i]!.push(decodeHubServerLine(line))));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const answer = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    hub.handleClientMessage(clients[0]!, JSON.stringify({ type: "question_answer_submit", id: "a", session: "work", questionId: "q1", answers: answer }));
    hub.handleClientMessage(clients[1]!, JSON.stringify({ type: "question_answer_submit", id: "b", session: "work", questionId: "q1", answers: answer }));
    expect(received[0]).toContainEqual({ type: "question_answer_result", id: "a", status: "accepted" });
    expect(received[1]).toContainEqual({ type: "question_answer_result", id: "b", status: "already_resolved" });
    expect(received[0]).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(received[1]).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(injections).toBe(1);
    expect(hub.hasInjectionsInFlight).toBe(true);
    release();
    await vi.waitFor(() => expect(hub.hasInjectionsInFlight).toBe(false));
  });

  test("設問注入が失敗したら pendingQuestion を復元し prompt を再配信する（詰み防止）", async () => {
    let reject!: (error: Error) => void;
    const injectionGate = new Promise<void>((_resolve, doReject) => { reject = doReject; });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-restore"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      questionInjector: async () => { await injectionGate; } });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const questions = [{ header: "h", question: "q", options: [], multiSelect: false }];
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions });
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "a",
      session: "work", questionId: "q1",
      answers: [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }] }));
    // 受理時点で pending は clear（first-wins）。
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    reject(new Error("AskUserQuestion dialog still visible after key injection"));
    // 注入失敗 → pending 復元 + prompt 再配信（アプリはシートを再提示し再回答できる）。
    await vi.waitFor(() => expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1"));
    const prompts = received.filter((message) =>
      (message as { type?: string; event?: string }).type === "question_event" &&
      (message as { event?: string }).event === "prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts.at(-1)).toMatchObject({ id: "q1", session: "work", questions });
  });

  test("設問の再提示は1回まで・以降は保持+会話内エラー通知", async () => {
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-question-restore-once"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      questionInjector: async () => { throw new Error("AskUserQuestion dialog still visible after key injection"); } });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const countPrompts = () => received.filter((message) =>
      (message as { type?: string; event?: string }).type === "question_event" &&
      (message as { event?: string }).event === "prompt").length;
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const answer = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "a",
      session: "work", questionId: "q1", answers: answer }));
    // 1回目の失敗 → 復元 + prompt 再配信。
    await vi.waitFor(() => expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1"));
    expect(countPrompts()).toBe(2);
    // 復元済み設問への再回答が再び失敗しても、prompt の再配信はしない（再提示ループ防止）。
    // ただし pendingQuestion は保持し続ける（会話を開き直せば設問が再提示される権威）。
    hub.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "b",
      session: "work", questionId: "q1", answers: answer }));
    await vi.waitFor(() => expect(hub.hasInjectionsInFlight).toBe(false));
    await vi.waitFor(() => expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1"));
    expect(countPrompts()).toBe(2);
    // 2回目以降は会話内 system メッセージで状況を伝える。
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", session: "work",
      payload: expect.objectContaining({ streamId: "question-inject-error-q1", role: "system" }),
    })));
  });

  test("input_claim は重複を拒否し200件を超えると古いIDを捨てる", () => {
    const { hub } = makeHub();
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const claim = (id: string) => hub.handleClientMessage(client, JSON.stringify({ type: "input_claim", id, session: "work", clientMessageId: id }));
    claim("m0"); claim("m0");
    expect(received.slice(-2)).toMatchObject([{ status: "granted" }, { status: "duplicate" }]);
    for (let i = 1; i <= 200; i += 1) claim(`m${i}`);
    claim("m0");
    expect(received.at(-1)).toMatchObject({ status: "granted" });
    expect(hub.actors.get("work")?.seenClientMessageIds.size).toBe(200);
  });

  test("runtime_claim は保持・TTL失効・切断解放を扱う", () => {
    let now = 100;
    const log = vi.fn();
    const heartbeatDir = makeTempDir("hub-runtime");
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir, metadataStore: makeTempStore(),
      timeoutSeconds: 1800, now: () => now, log });
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    hub.registerClient(a, (line) => ar.push(decodeHubServerLine(line)));
    hub.registerClient(b, (line) => br.push(decodeHubServerLine(line)));
    const request = (client: object, id: string) => hub.handleClientMessage(client,
      JSON.stringify({ type: "runtime_claim", id, session: "work" }));
    request(a, "a1"); request(b, "b1");
    expect(ar.at(-1)).toMatchObject({ status: "granted" });
    expect(br.at(-1)).toMatchObject({ status: "held" });
    expect(log).toHaveBeenCalledWith("audit runtime_claim_held session=work holder_present=true");
    now = 115; request(b, "b2");
    expect(br.at(-1)).toMatchObject({ status: "granted" });
    hub.unregisterClient(b); request(a, "a2");
    expect(ar.at(-1)).toMatchObject({ status: "granted" });
  });
  test("prompt/dismiss と processing active/done を actor に反映する", () => {
    const { hub } = makeHub();
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1",
      questions: [{ header: "確認", question: "続ける?", options: [], multiSelect: false }] });
    expect(hub.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    expect(hub.actors.get("work")?.processingSince).toBe(100);
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done" });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(hub.actors.get("work")?.pendingQuestion).toBeNull();
    expect(received).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
  });

  test("transcript の中断マーカーは処理開始以降のものだけ処理完了へ写像する（Stop hook 不発の補完）", () => {
    let now = 100;
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const heartbeatDir = makeTempDir("session-hub-interrupt");
    const lifecycles: Array<(event: { kind: "interrupted"; atMs: number }) => void> = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => now, nowMs: () => now * 1000 + 250,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => {
        if (onClaudeTurnLifecycle !== undefined) lifecycles.push(onClaudeTurnLifecycle);
        return { open() {}, stop() {} };
      },
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    expect(lifecycles).toHaveLength(1);
    const interrupt = lifecycles[0]!;

    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    expect(hub.actors.get("work")?.processingSince).toBe(100);
    // 開始時刻は ms 精度で heartbeat にも残す（再起動後の照合用。bump しても保持）。
    expect(readHeartbeat(heartbeatDir, "work")?.sinceMs).toBe(100_250);
    received.length = 0;

    // 履歴再生で流れる過去ターンのマーカー（処理開始 100_250ms より前）は無視する。
    // 中断→即再送信（マーカーが新ターンの hook 受信より数十 ms 前）も同じ境界で棄却される。
    interrupt({ kind: "interrupted", atMs: 99_500 });
    interrupt({ kind: "interrupted", atMs: 100_200 });
    expect(hub.actors.get("work")?.processingSince).toBe(100);
    expect(received).toEqual([]);

    // 現ターンの中断（処理開始以降）は done へ写像し、engine へ broadcast・heartbeat も idle に落とす。
    now = 130;
    interrupt({ kind: "interrupted", atMs: 125_000 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(received).toContainEqual({ type: "session_processing", session: "work", state: "done" });
    expect(readHeartbeat(heartbeatDir, "work")?.state).toBe("idle");

    // 処理中でなければ何もしない（重複 done を流さない）。
    received.length = 0;
    interrupt({ kind: "interrupted", atMs: 126_000 });
    expect(received).toEqual([]);
  });

  test("API エラー終端マーカー（使用量上限 429 等）も処理開始以降のものだけ処理完了へ写像する", () => {
    // 実機 2026-09-07: 「You've hit your session limit」で止まった会話は Stop hook が発火せず、hub が
    // 処理中のまま残る → 停止ボタン点灯・背景購読の継続（開き直しても履歴再生が走らず送信が queued
    // で止まる）・reaper の計時停止。中断マーカーと同じ副チャネルで done へ写像する。
    let now = 100;
    const log = vi.fn();
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const heartbeatDir = makeTempDir("session-hub-api-error");
    const lifecycles: Array<(event: { kind: "interrupted" | "api_error"; atMs: number }) => void> = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => now, nowMs: () => now * 1000 + 250, log,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => {
        if (onClaudeTurnLifecycle !== undefined) lifecycles.push(onClaudeTurnLifecycle);
        return { open() {}, stop() {} };
      },
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const lifecycle = lifecycles[0]!;
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    expect(hub.actors.get("work")?.processingSince).toBe(100);
    received.length = 0;

    // 開き直しの全履歴再生で流れる過去ターンの終端行（処理開始 100_250ms より前）は無視する。
    lifecycle({ kind: "api_error", atMs: 100_200 });
    expect(hub.actors.get("work")?.processingSince).toBe(100);
    expect(received).toEqual([]);

    // 現ターンの終端（Stop hook は発火しない）→ done を配信し heartbeat も idle。
    now = 125;
    lifecycle({ kind: "api_error", atMs: 125_000 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(received).toContainEqual({ type: "session_processing", session: "work", state: "done" });
    expect(readHeartbeat(heartbeatDir, "work")?.state).toBe("idle");
    expect(log).toHaveBeenCalledWith("api-error marker で処理完了を補完 session=work");

    // 処理中でなければ done を流さない（終端時刻だけ覚える）。
    received.length = 0;
    lifecycle({ kind: "api_error", atMs: 126_000 });
    expect(received).toEqual([]);
    expect(hub.actors.get("work")?.lastTurnEndMs).toBe(126_000);
    // API エラーは中断用の 3 秒残響窓を武装しない（自動 dequeue / task-notification の再開を握り潰さない）。
    expect(hub.actors.get("work")?.lastInterruptDoneMs).toBeNull();
  });

  test("発火時刻付き hook はターン終端マーカーとの前後で採否を決める（連続 API エラー・遅着 PostToolUse・自動再開）", () => {
    // 実測 2026-09-06 d62be8b1: api error(t=48.688s) → 69ms 後に queued 発話が自動 dequeue（ターン N+1）→
    // 1.15s 後に再び api error。hook は別プロセス起動 + relay で遅れるため、tail が 2 本目のマーカーを
    // N+1 の UserPromptSubmit より先に届け得る。hook の発火時刻（プロセス開始時刻）で判定する。
    let nowMs = 1_000_000;
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    const heartbeatDir = makeTempDir("hub-hook-fired-at");
    const log = vi.fn();
    let lifecycle: ((event: { kind: "interrupted" | "api_error"; atMs: number }) => void) | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800, log,
      now: () => Math.floor(nowMs / 1000), nowMs: () => nowMs,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => ({ open() { lifecycle = onClaudeTurnLifecycle; }, stop() {} }),
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const relay = (state: "active" | "done", event: string, atMs?: number) =>
      hub.handleRelayMessage({ type: "session_processing", session: "work", state, event, ...(atMs !== undefined ? { atMs } : {}) });

    // ターン N: 発話（hook 発火 1_000_000）→ 処理中。
    relay("active", "UserPromptSubmit", 1_000_000);
    expect(hub.actors.get("work")?.processingSince).toBe(1000);
    // ターン N が api error で終端（transcript 1_048_688）→ done。
    nowMs = 1_048_750;
    lifecycle!({ kind: "api_error", atMs: 1_048_688 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    // ターン N+1（自動 dequeue。発話 1_048_757 で hook 発火）も api error で終端（1_049_910）。tail が
    // 先に届け、hook の relay はその後に遅着する。
    lifecycle!({ kind: "api_error", atMs: 1_049_910 });
    expect(hub.actors.get("work")?.lastTurnEndMs).toBe(1_049_910);
    received.length = 0;
    nowMs = 1_050_100;
    writeHeartbeat(heartbeatDir, "work", { ts: 1050, state: "active", event: "UserPromptSubmit" });
    relay("active", "UserPromptSubmit", 1_048_757);
    // 終端（1_049_910）より前に発火した hook = 既に終わったターン → 処理中へ戻さず、hook が直書きした
    // heartbeat も idle へ戻す。broadcast もしない。
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(received).toEqual([]);
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "idle", event: "late-hook-before-turn-end" });
    expect(log).toHaveBeenCalledWith(
      "audit late-hook-before-turn-end ignored session=work event=UserPromptSubmit firedAtMs=1048757 turnEndMs=1049910",
    );
    // 即応答の 429 と競合して遅着した前ターンの PostToolUse（発火 1_049_800）も同様に無視する。
    relay("active", "PostToolUse", 1_049_800);
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    // 終端より後に発火した継続 hook（task-notification による自動再開。UserPromptSubmit は出ない）は
    // API エラー後なら即採用する（API エラーは 3 秒窓を武装しない）。
    nowMs = 1_050_500;
    relay("active", "PreToolUse", 1_050_400);
    expect(hub.actors.get("work")?.processingSince).toBe(1050);
    expect(received).toContainEqual({
      type: "session_processing", session: "work", state: "active", event: "PreToolUse", atMs: 1_050_400, sinceMs: 1_050_500,
    });
    relay("done", "Stop", 1_051_000);
    expect(hub.actors.get("work")?.processingSince).toBeNull();

    // 古さの上限: 終端より 3 秒超前に発火した hook は「遅着」では説明できない（配送遅延は高々数秒）ので
    // 採用する。queued 発話の UserPromptSubmit が enqueue 時に発火する版でも、生きたターンを idle に
    // 固定しない。
    nowMs = 1_056_000;
    lifecycle!({ kind: "api_error", atMs: 1_055_000 });
    relay("active", "UserPromptSubmit", 1_049_000); // 終端の 6 秒前に発火
    expect(hub.actors.get("work")?.processingSince).toBe(1056);
    relay("done", "Stop", 1_056_500);

    // 中断: 発火時刻の有無に関わらず 3 秒窓は保つ（Esc で abort されたツールの PostToolUse は
    // マーカーの数百 ms 後に発火し得る）。窓を過ぎれば採用する。
    nowMs = 1_060_000;
    relay("active", "UserPromptSubmit", 1_059_900);
    nowMs = 1_061_050;
    lifecycle!({ kind: "interrupted", atMs: 1_061_000 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(hub.actors.get("work")?.lastInterruptDoneMs).toBe(1_061_050);
    nowMs = 1_061_300;
    relay("active", "PostToolUse", 1_061_200); // 終端の 200ms 後 → 残響
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    nowMs = 1_061_900;
    relay("active", "PreToolUse", 1_061_800); // 終端の 800ms 後でも窓内 → 残響
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    nowMs = 1_064_100;
    relay("active", "PreToolUse", 1_064_000); // 窓（3 秒）を過ぎた → 採用
    expect(hub.actors.get("work")?.processingSince).toBe(1064);
    relay("done", "Stop", 1_064_500);

    // 遅着 Stop: queued 発話の自動 dequeue で前ターンの Stop と新ターンの UserPromptSubmit がほぼ同時に
    // 発火し、到着順が入れ替わっても現ターンを落とさない（発火時刻を現ターンの開始発火時刻と比べる）。
    nowMs = 1_070_300;
    relay("active", "UserPromptSubmit", 1_070_100);
    expect(hub.actors.get("work")?.turnStartFiredAtMs).toBe(1_070_100);
    received.length = 0;
    relay("done", "Stop", 1_070_050); // 前ターンの Stop（開始より前に発火）
    expect(hub.actors.get("work")?.processingSince).toBe(1070);
    expect(received).toEqual([]);
    // 短いターンの正規の Stop（UserPromptSubmit の hub 到着より前に発火し得る）は採用する。
    relay("done", "Stop", 1_070_150);
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(hub.actors.get("work")?.turnStartFiredAtMs).toBeNull();
  });

  test("終端マーカーより後に発話が transcript に現れていれば、終端より前に発火した UserPromptSubmit も新ターンとして採用する", () => {
    // queued 発話の UserPromptSubmit が enqueue 時に発火する版への保険: 発火時刻だけでは
    // 「終わったターンの遅着」と区別できないので、transcript の発話観測（turn_start）を権威にする。
    let nowMs = 1_000_000;
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    const heartbeatDir = makeTempDir("hub-turn-start-rescue");
    let lifecycle: ((event: { kind: "interrupted" | "api_error" | "turn_start"; atMs: number }) => void) | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => Math.floor(nowMs / 1000), nowMs: () => nowMs,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => ({ open() { lifecycle = onClaudeTurnLifecycle; }, stop() {} }),
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    const relay = (state: "active" | "done", event: string, atMs?: number) =>
      hub.handleRelayMessage({ type: "session_processing", session: "work", state, event, ...(atMs !== undefined ? { atMs } : {}) });

    // ターン N: 発話 → 処理中 → 2 秒後に api error で終端。
    lifecycle!({ kind: "turn_start", atMs: 1_000_000 });
    relay("active", "UserPromptSubmit", 1_000_050);
    nowMs = 1_002_100;
    lifecycle!({ kind: "api_error", atMs: 1_002_000 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    // 発話の観測が無いまま、終端より前（1 秒前）に発火した UserPromptSubmit が届く → 遅着として無視。
    nowMs = 1_002_300;
    relay("active", "UserPromptSubmit", 1_001_000);
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    // 終端の後に新しい発話が transcript に現れた（queued 発話の dequeue）→ 同じ hook でも採用する。
    lifecycle!({ kind: "turn_start", atMs: 1_002_050 });
    relay("active", "UserPromptSubmit", 1_001_000);
    expect(hub.actors.get("work")?.processingSince).toBe(1002);
    // 継続 hook には発話観測の救済を適用しない（前ターンのツールの遅着は依然として残響）。
    relay("done", "Stop", 1_002_500);
    nowMs = 1_003_100;
    lifecycle!({ kind: "api_error", atMs: 1_003_000 });
    lifecycle!({ kind: "turn_start", atMs: 1_003_050 });
    relay("active", "PostToolUse", 1_002_900);
    expect(hub.actors.get("work")?.processingSince).toBeNull();
  });

  test("遅着 Stop を無視したとき、Stop hook が直書きした idle の heartbeat を現ターンの active へ戻す", () => {
    let nowMs = 1_000_000;
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    const heartbeatDir = makeTempDir("hub-late-stop-heartbeat");
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => Math.floor(nowMs / 1000), nowMs: () => nowMs,
    });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "UserPromptSubmit", atMs: 1_000_000 });
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "active", sinceMs: 1_000_000 });
    // 前ターンの Stop hook（発火 999_900）が relay より先に heartbeat を idle で直書きしてから遅着。
    nowMs = 1_000_400;
    writeHeartbeat(heartbeatDir, "work", { ts: 1000, state: "idle", event: "Stop" });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Stop", atMs: 999_900 });
    expect(hub.actors.get("work")?.processingSince).toBe(1000);
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "active", event: "hub-processing", sinceMs: 1_000_000 });
    // 別の書込に置き換わっていれば触らない。
    writeHeartbeat(heartbeatDir, "work", { ts: 1000, state: "active", event: "PreToolUse" });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Stop", atMs: 999_950 });
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "active", event: "PreToolUse" });
  });

  test("retire は購読者へ conversation_retired を送り、engine が背景購読の台帳を同期できるようにする", () => {
    const { hub } = makeHub();
    const subscriber = {}, bystander = {};
    const subscriberReceived: unknown[] = [], bystanderReceived: unknown[] = [];
    hub.registerClient(subscriber, (line) => subscriberReceived.push(decodeHubServerLine(line)));
    hub.registerClient(bystander, (line) => bystanderReceived.push(decodeHubServerLine(line)));
    hub.handleClientMessage(subscriber, JSON.stringify({ type: "conversation_subscribe", session: "work", preview: false }));
    hub.handleClientMessage(bystander, JSON.stringify({ type: "session_retire", session: "work" }));
    expect(subscriberReceived).toContainEqual({ type: "conversation_retired", session: "work" });
    expect(bystanderReceived.some((m) => (m as { type?: string }).type === "conversation_retired")).toBe(false);
    expect(hub.actors.has("work")).toBe(false);
  });

  test("復元後は heartbeat の sinceMs（無ければ復元時刻）以降の中断マーカーだけを採用する", () => {
    const heartbeatDir = makeTempDir("hub-restore-since");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "with-since", cwd: "/tmp/a", createdAt: 0 });
    metadataStore.put({ name: "legacy", cwd: "/tmp/b", createdAt: 0 });
    // ts は tick の bump で進んでいる（=開始時刻ではない）。sinceMs が真の開始時刻。
    writeHeartbeat(heartbeatDir, "with-since", { ts: 100, state: "active", event: "hub-processing", sinceMs: 60_000 });
    // hook 直書き（sinceMs 無し）: 復元時刻 100_000ms を境界にする。
    writeHeartbeat(heartbeatDir, "legacy", { ts: 100, state: "active", event: "PreToolUse" });
    // 共有 tail は open(cwd) で会話を識別できるので cwd 別に lifecycle callback を控える。
    const perCwd = new Map<string, (event: { kind: "interrupted"; atMs: number }) => void>();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => 100, nowMs: () => 100_000,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => ({
        open(cwd) { if (onClaudeTurnLifecycle) perCwd.set(cwd, onClaudeTurnLifecycle); },
        stop() {},
      }),
    });
    hub.restoreFromHeartbeats();
    expect(hub.actors.get("with-since")?.processingSinceMs).toBe(60_000);
    expect(hub.actors.get("legacy")?.processingSinceMs).toBe(100_000);
    const client = {};
    hub.registerClient(client, () => {});
    for (const session of ["with-since", "legacy"]) {
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session }));
    }
    // sinceMs（60s）より前の履歴マーカーは棄却、以降は採用。
    perCwd.get("/tmp/a")!({ kind: "interrupted", atMs: 59_000 });
    expect(hub.actors.get("with-since")?.processingSince).toBe(100);
    perCwd.get("/tmp/a")!({ kind: "interrupted", atMs: 61_000 });
    expect(hub.actors.get("with-since")?.processingSince).toBeNull();
    // 開き直しの全履歴再生で流れる過去ターンのマーカー（進行中ターンより前）は進行中ターンを落とさない。
    perCwd.get("/tmp/b")!({ kind: "interrupted", atMs: 99_999 });
    expect(hub.actors.get("legacy")?.processingSince).toBe(100);
    perCwd.get("/tmp/b")!({ kind: "interrupted", atMs: 100_000 });
    expect(hub.actors.get("legacy")?.processingSince).toBeNull();
  });

  test("ターン開始は UserPromptSubmit だけが進め、継続 hook（Pre/PostToolUse）はマーカーより後に遅着しても境界を動かさない", () => {
    let nowMs = 1_000_000;
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    const heartbeatDir = makeTempDir("hub-turn-start");
    let interrupt: ((event: { kind: "interrupted"; atMs: number }) => void) | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => Math.floor(nowMs / 1000), nowMs: () => nowMs,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => ({ open() { interrupt = onClaudeTurnLifecycle; }, stop() {} }),
    });
    const client = {};
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "UserPromptSubmit" });
    expect(hub.actors.get("work")?.processingSinceMs).toBe(1_000_000);
    // ツール実行中の継続 hook は開始時刻を進めない（heartbeat の sinceMs も据え置き）。
    nowMs = 1_005_200;
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "PostToolUse" });
    expect(hub.actors.get("work")?.processingSinceMs).toBe(1_000_000);
    expect(readHeartbeat(heartbeatDir, "work")?.sinceMs).toBe(1_000_000);
    // PostToolUse の受信（1_005_200）より前に書かれたマーカー（1_005_080）でも中断として採用する。
    received.length = 0;
    interrupt!({ kind: "interrupted", atMs: 1_005_080 });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(received).toContainEqual({ type: "session_processing", session: "work", state: "done" });
    // 中断直後に遅着した継続 hook の active は残響として無視し、broadcast もしない。hook が直書きした
    // active の heartbeat はその hook の書込のままなら idle へ戻す。
    received.length = 0;
    nowMs = 1_005_400;
    writeHeartbeat(heartbeatDir, "work", { ts: 1005, state: "active", event: "PreToolUse" });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "PreToolUse" });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(received).toEqual([]);
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "idle", event: "late-hook-after-interrupt" });
    // 別の書込（新ターンの UserPromptSubmit 直書き）に置き換わっていれば触らない（reaper 保護を剥がさない）。
    writeHeartbeat(heartbeatDir, "work", { ts: 1005, state: "active", event: "UserPromptSubmit" });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "PostToolUse" });
    expect(hub.actors.get("work")?.processingSince).toBeNull();
    expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ state: "active", event: "UserPromptSubmit" });
    // 新しい発話（UserPromptSubmit）は直後でも新ターンとして採用する。
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "UserPromptSubmit" });
    expect(hub.actors.get("work")?.processingSinceMs).toBe(1_005_400);
    expect(received).toContainEqual({ type: "session_processing", session: "work", state: "active", event: "UserPromptSubmit", sinceMs: 1_005_400 });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done", event: "Stop" });
    // 窓（3s）を過ぎた継続 hook は通常どおり採用する（UserPromptSubmit の relay 欠落時の回復路）。
    nowMs = 1_010_000;
    interrupt!({ kind: "interrupted", atMs: 1_009_000 }); // 処理中でないので no-op（lastInterruptDoneMs も更新しない）
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active", event: "PreToolUse" });
    expect(hub.actors.get("work")?.processingSince).toBe(1010);
  });

  test("復元時に transcript 末尾が開始以降の中断マーカーなら処理中に戻さず idle へ確定する", () => {
    const heartbeatDir = makeTempDir("hub-restore-transcript");
    const transcriptDir = makeTempDir("hub-restore-transcript-jsonl");
    const metadataStore = makeTempStore();
    for (const name of ["interrupted", "resumed", "no-id"]) {
      metadataStore.put({ name, cwd: `/tmp/${name}`, createdAt: 0,
        ...(name === "no-id" ? {} : { claudeSessionId: `id-${name}` }) });
      writeHeartbeat(heartbeatDir, name, { ts: 100, state: "active", event: "hub-processing", sinceMs: 50_000 });
    }
    const marker = (ts: string) => JSON.stringify({ type: "user", timestamp: ts, uuid: `m-${ts}`,
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    const prompt = (ts: string) => JSON.stringify({ type: "user", timestamp: ts, uuid: `p-${ts}`,
      message: { role: "user", content: "続けて" } });
    const toolResult = JSON.stringify({ type: "user", timestamp: "1970-01-01T00:01:05.000Z", uuid: "tr",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    // 開始 50s 以降の中断で終わっている（末尾の tool_result 行は発話ではない）。
    fs.writeFileSync(path.join(transcriptDir, "id-interrupted.jsonl"),
      [prompt("1970-01-01T00:00:51.000Z"), marker("1970-01-01T00:01:00.000Z"), toolResult].join("\n") + "\n");
    // 中断後に新しい発話がある = 進行中の可能性。復元する。
    fs.writeFileSync(path.join(transcriptDir, "id-resumed.jsonl"),
      [marker("1970-01-01T00:01:00.000Z"), prompt("1970-01-01T00:01:10.000Z")].join("\n") + "\n");
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800, now: () => 100,
      transcriptPathFor: (meta) => meta.claudeSessionId ? path.join(transcriptDir, `${meta.claudeSessionId}.jsonl`) : null,
    });
    hub.restoreFromHeartbeats();
    expect(hub.actors.has("interrupted")).toBe(false);
    expect(readHeartbeat(heartbeatDir, "interrupted")).toMatchObject({ state: "idle", ts: 100 });
    expect(hub.actors.get("resumed")?.processingSince).toBe(100);
    expect(hub.actors.get("no-id")?.processingSince).toBe(100);
  });

  test("復元時に transcript 末尾が開始以降の API エラー終端なら処理中に戻さず idle へ確定する", () => {
    const heartbeatDir = makeTempDir("hub-restore-api-error");
    const transcriptDir = makeTempDir("hub-restore-api-error-jsonl");
    const metadataStore = makeTempStore();
    for (const name of ["rate-limited", "resumed-after-limit"]) {
      metadataStore.put({ name, cwd: `/tmp/${name}`, createdAt: 0, claudeSessionId: `id-${name}` });
      // 実機 2026-09-07: 制限到達で止まった会話は tick の bump（daemon-agent-alive）で active のまま残っていた。
      writeHeartbeat(heartbeatDir, name, { ts: 100, state: "active", event: "daemon-agent-alive", sinceMs: 50_000 });
    }
    const prompt = (ts: string) => JSON.stringify({ type: "user", timestamp: ts, uuid: `p-${ts}`,
      message: { role: "user", content: "続けて" } });
    const apiError = (ts: string) => JSON.stringify({ type: "assistant", timestamp: ts, uuid: `e-${ts}`,
      message: { model: "<synthetic>", role: "assistant",
        content: [{ type: "text", text: "You've hit your session limit · resets 2am (Asia/Tokyo)" }] },
      error: "rate_limit", isApiErrorMessage: true, apiErrorStatus: 429 });
    const turnDuration = JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1,
      timestamp: "1970-01-01T00:01:00.100Z", uuid: "td" });
    // 開始 50s 以降に使用量上限で止まったまま（Stop hook 不発）放置された会話。
    fs.writeFileSync(path.join(transcriptDir, "id-rate-limited.jsonl"),
      [prompt("1970-01-01T00:00:51.000Z"), apiError("1970-01-01T00:01:00.000Z"), turnDuration].join("\n") + "\n");
    // 制限解除後に再送信された = 進行中の可能性。復元する。
    fs.writeFileSync(path.join(transcriptDir, "id-resumed-after-limit.jsonl"),
      [apiError("1970-01-01T00:01:00.000Z"), prompt("1970-01-01T00:01:10.000Z")].join("\n") + "\n");
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800, now: () => 100,
      transcriptPathFor: (meta) => meta.claudeSessionId ? path.join(transcriptDir, `${meta.claudeSessionId}.jsonl`) : null,
    });
    hub.restoreFromHeartbeats();
    expect(hub.actors.has("rate-limited")).toBe(false);
    expect(readHeartbeat(heartbeatDir, "rate-limited")).toMatchObject({ state: "idle", ts: 100 });
    expect(hub.actors.get("resumed-after-limit")?.processingSince).toBe(100);
  });

  test("復元の中断判定中に hook が heartbeat を更新していたら idle へ倒さず復元する", () => {
    const heartbeatDir = makeTempDir("hub-restore-race");
    const transcriptDir = makeTempDir("hub-restore-race-jsonl");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "racy", cwd: "/tmp/racy", createdAt: 0, claudeSessionId: "id-racy" });
    writeHeartbeat(heartbeatDir, "racy", { ts: 100, state: "active", event: "hub-processing", sinceMs: 50_000 });
    fs.writeFileSync(path.join(transcriptDir, "id-racy.jsonl"), JSON.stringify({ type: "user",
      timestamp: "1970-01-01T00:01:00.000Z", uuid: "m",
      message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800, now: () => 100,
      transcriptPathFor: (meta) => {
        // 照合の最中に hook が新ターンの active を直書きした状況を再現する。
        writeHeartbeat(heartbeatDir, "racy", { ts: 101, state: "active", event: "UserPromptSubmit" });
        return path.join(transcriptDir, `${meta.claudeSessionId}.jsonl`);
      },
    });
    hub.restoreFromHeartbeats();
    expect(hub.actors.get("racy")?.processingSince).toBe(100);
    expect(readHeartbeat(heartbeatDir, "racy")).toMatchObject({ ts: 101, state: "active" });
  });

  test("heartbeat の bump は sinceMs を保持する", () => {
    const heartbeatDir = makeTempDir("hub-heartbeat-since");
    writeHeartbeat(heartbeatDir, "s", { ts: 10, state: "active", event: "hub-processing", sinceMs: 9_500 });
    bumpHeartbeat(heartbeatDir, "s", 20, "daemon-agent-alive", "active");
    expect(readHeartbeat(heartbeatDir, "s")).toEqual({ ts: 20, state: "active", event: "daemon-agent-alive", sinceMs: 9_500 });
    writeHeartbeat(heartbeatDir, "s", { ts: 30, state: "idle", event: "hook" });
    expect(readHeartbeat(heartbeatDir, "s")?.sinceMs).toBeUndefined();
  });

  test("active heartbeat から processingSince を復元する（codex と鮮度切れは除外）", () => {
    const heartbeatDir = makeTempDir("hub-restore-heartbeat");
    writeHeartbeat(heartbeatDir, "active-session", { ts: 90, state: "active", event: "hook" });
    writeHeartbeat(heartbeatDir, "idle-session", { ts: 89, state: "idle", event: "stop" });
    // 鮮度切れ active(クラッシュ残骸): 復元すると tick bump で計時が止まるため捨てる。
    writeHeartbeat(heartbeatDir, "stale-session", { ts: 100 - 1800, state: "active", event: "hook" });
    // codex active: hub 再起動を越えた turn は駆動者不在。bump 停止=死亡シグナルを保つ。
    writeHeartbeat(heartbeatDir, "codex-session", { ts: 95, state: "active", event: "turn" });
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "codex-session", cwd: "/tmp", createdAt: 1, agent: "codex" });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir,
      metadataStore, timeoutSeconds: 1800, now: () => 100 });
    hub.restoreFromHeartbeats();
    expect(hub.actors.get("active-session")?.processingSince).toBe(90);
    expect(hub.actors.has("idle-session")).toBe(false);
    expect(hub.actors.has("stale-session")).toBe(false);
    expect(hub.actors.has("codex-session")).toBe(false);
  });

  test("巡回中に開始した Codex 会話のログ購読とライブビューを保持する", async () => {
    const heartbeatDir = makeTempDir("hub-launch-during-reaper");
    const metadataStore = makeTempStore();
    let releaseList!: () => void;
    let listStarted!: () => void;
    const listing = new Promise<void>((resolve) => { listStarted = resolve; });
    const staleList = new Promise<void>((resolve) => { releaseList = resolve; });
    const tailStop = vi.fn();
    const previewStop = vi.fn();
    const closeSession = vi.fn();
    let tailWrite!: (payload: ControlMessage) => void;
    let previewWrite!: (payload: ControlMessage) => void;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir, metadataStore,
      timeoutSeconds: 1800, now: () => 100,
      herdrOps: {
        list: async () => { listStarted(); await staleList; return []; },
        agentProcessAlive: async () => true,
        kill: async () => {},
      },
      tailFactory: (write) => {
        tailWrite = write;
        return { open() {}, stop: tailStop };
      },
      previewPumpFactory: (write) => {
        previewWrite = write;
        return { start() {}, stop: previewStop };
      },
      codexTurnControllerFactory: () => ({
        startTurn: async () => "turn-new",
        closeSession,
        subscribeSession: async () => ({
          itemIds: new Set(), contentCounts: new Map(), liveSubscribed: false,
        }),
      }),
    });
    const tick = hub.tick();
    await listing;
    metadataStore.put({ name: "s-new", cwd: "/w", createdAt: 100, backend: "herdr",
      agent: "codex", providerSessionId: "thread-new" });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "s-new", preview: true,
    }));
    tailWrite({ type: "chat_output", v: 1, streamId: HISTORY_DONE_STREAM_ID,
      role: "system", text: "", eof: true });
    await Promise.resolve(); // 初回 turn 前の rollout fallback が確定。
    releaseList();
    const result = await tick;

    const reply: ControlMessage = { type: "chat_output", v: 1, streamId: "reply-new",
      role: "assistant", text: "最初の返答", eof: true };
    const preview: ControlMessage = { type: "pane_preview", v: 2, session: "s-new", seq: 1,
      active: true, text: "• Working (2s • esc to interrupt)", mode: "codex_terminal" };
    tailWrite(reply);
    previewWrite(preview);
    expect(result.reclaimed).toEqual([]);
    expect(received).not.toContainEqual({ type: "conversation_retired", session: "s-new" });
    expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_event", session: "s-new", payload: reply,
    }));
    expect(received).toContainEqual({ type: "conversation_pane_preview", session: "s-new", payload: preview });
    expect(tailStop).not.toHaveBeenCalled();
    expect(previewStop).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    hub.unregisterClient(client);
  });

  test("reaper の demote/reclaimでactorをretireし旧queueの持越しを防ぐ", async () => {
    const heartbeatDir = makeTempDir("hub-demote-sync");
    const receiptsPath = path.join(makeTempDir("hub-demote-receipts"), "receipts.json");
    // tmux には cs-work だけが生存し、pane_current_command はシェル(=agent 死亡)を返す。
    const runner = async (args: string[]) => {
      if (args[0] === "ls") return ok("cs-work\n");
      if (args[0] === "list-clients") return ok("");
      if (args[0] === "display-message") return ok("zsh\n");
      return ok("");
    };
    const hub = new SessionHub({ runner, heartbeatDir, metadataStore: makeTempStore(),
      timeoutSeconds: 1800, now: () => 100, chatReceiptsPath: receiptsPath });
    writeHeartbeat(heartbeatDir, "cs-work", { ts: 90, state: "active", event: "hook" });
    writeHeartbeat(heartbeatDir, "cs-gone", { ts: 90, state: "active", event: "hook" });
    hub.restoreFromHeartbeats();
    expect(hub.actors.get("cs-work")?.processingSince).toBe(90);
    expect(hub.actors.get("cs-gone")?.processingSince).toBe(90);
    const client = {};
    hub.registerClient(client, () => {});
    for (const session of ["cs-work", "cs-gone"]) {
      hub.handleRelayMessage({ type: "question_event", session, event: "prompt", id: `q-${session}`,
        questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
      hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: `send-${session}`, session,
        clientMessageId: `client-${session}`, text: "must not survive" }));
    }
    expect(Object.keys(JSON.parse(fs.readFileSync(receiptsPath, "utf8")).sessions)).toHaveLength(2);
    const result = await hub.tick();
    // demote(agent 死亡)と残骸掃除の両方で actor 自体を破棄する。
    expect(result.demoted).toEqual(["cs-work"]);
    expect(result.reclaimed).toEqual(["cs-gone"]);
    expect(hub.actors.has("cs-work")).toBe(false);
    expect(hub.actors.has("cs-gone")).toBe(false);
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toEqual({ version: 1, sessions: {} });
    // 以後の tick は bump しない → heartbeat の ts が進まず通常計時で kill 対象になる。
    await hub.tick();
    expect(readHeartbeat(heartbeatDir, "cs-work")?.ts).toBe(100);
    expect(readHeartbeat(heartbeatDir, "cs-work")?.state).toBe("idle");
  });

  test("reaper が放置で閉じた会話を、作業フォルダと会話 id 付きで知らせる（worktree の後片付け）", async () => {
    const heartbeatDir = makeTempDir("hub-idle-closed");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "cs-idle", cwd: "/repo/.claude/worktrees/20261125-000000", createdAt: 1,
      agent: "claude", claudeSessionId: "c1", providerSessionId: "c1" });
    const runner = async (args: string[]) => {
      if (args[0] === "ls") return ok("cs-idle\n");
      if (args[0] === "list-clients") return ok("");
      return ok("");
    };
    const closed: IdleClosedSession[][] = [];
    const hub = new SessionHub({ runner, heartbeatDir, metadataStore, timeoutSeconds: 1800, now: () => 10_000,
      herdrOps: null, claudeSessionsDir: null, onSessionsIdleClosed: (entries) => closed.push(entries) });
    writeHeartbeat(heartbeatDir, "cs-idle", { ts: 1, state: "idle", event: "stop" });
    const result = await hub.tick();
    expect(result.idleClosed).toEqual(["cs-idle"]);
    expect(closed).toEqual([[{ session: "cs-idle", cwd: "/repo/.claude/worktrees/20261125-000000" }]]);
    // 何も閉じなかった巡回では知らせない。
    await hub.tick();
    expect(closed).toHaveLength(1);
    hub.close();
  });

  test("TUI pendingQuestion を永続化・復元し、回答 clear も保存する", () => {
    const dir = makeTempDir("hub-pending-store");
    const pendingQuestionsPath = path.join(dir, "hub", "pending-questions.json");
    const options = { runner: async () => ok(""), heartbeatDir: path.join(dir, "heartbeat"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, pendingQuestionsPath };
    const first = new SessionHub(options);
    first.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    expect(JSON.parse(fs.readFileSync(pendingQuestionsPath, "utf8"))).toMatchObject({
      work: { id: "q1", answerRoute: "tui" },
    });

    const second = new SessionHub(options);
    second.restorePendingQuestions();
    expect(second.actors.get("work")?.pendingQuestion?.id).toBe("q1");
    const client = {}, received: unknown[] = [];
    second.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    second.handleClientMessage(client, JSON.stringify({ type: "question_answer_submit", id: "answer",
      session: "work", questionId: "q1", answers: [] }));
    expect(received).toContainEqual({ type: "question_answer_result", id: "answer", status: "accepted" });
    expect(JSON.parse(fs.readFileSync(pendingQuestionsPath, "utf8"))).toEqual({});
  });

  test("端末で回答・拒否された設問は、hook が不達でも再接続・再起動時に復元しない", () => {
    const dir = makeTempDir("hub-resolved-pending");
    const pendingQuestionsPath = path.join(dir, "pending-questions.json");
    const transcript = path.join(dir, "thread.jsonl");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: dir, createdAt: 0, claudeSessionId: "thread" });
    const options = { runner: async () => ok(""), heartbeatDir: path.join(dir, "heartbeat"), metadataStore,
      timeoutSeconds: 1800, pendingQuestionsPath, transcriptPathFor: () => transcript };
    const first = new SessionHub(options);
    first.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions: QUESTIONS });
    const result = (id: string) => JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: id, is_error: true, content: "User rejected this tool use" },
    ] } }) + "\n";
    fs.writeFileSync(transcript, result("other"));
    const second = new SessionHub(options);
    second.restorePendingQuestions();
    expect(second.pendingQuestionSnapshot.map((entry) => entry.id)).toEqual(["q1"]);
    fs.appendFileSync(transcript, result("q1"));
    const third = new SessionHub(options);
    third.restorePendingQuestions();
    expect(third.pendingQuestionSnapshot).toEqual([]);
    expect(JSON.parse(fs.readFileSync(pendingQuestionsPath, "utf8"))).toEqual({});

    const client = {}, received: unknown[] = [];
    second.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    second.handleClientMessage(client, JSON.stringify({ type: "hub_state_request", id: "state", session: "work" }));
    expect(received).toContainEqual({ type: "question_event", session: "work", event: "dismiss", id: "q1" });
    expect(received).toContainEqual(expect.objectContaining({ type: "hub_state_response", pendingQuestion: null }));
    first.close();
    second.close();
    third.close();
  });

  test("codex_native pendingQuestion は復元せず dismiss して永続ファイルから除く", () => {
    const dir = makeTempDir("hub-pending-native");
    const pendingQuestionsPath = path.join(dir, "pending-questions.json");
    fs.writeFileSync(pendingQuestionsPath, JSON.stringify({ work: { id: "native-q",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }],
      answerRoute: "codex_native" } }));
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: path.join(dir, "heartbeat"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800, pendingQuestionsPath });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.restorePendingQuestions();
    expect(hub.actors.has("work")).toBe(false);
    expect(received).toContainEqual({
      type: "question_event", session: "work", event: "dismiss", id: "native-q",
    });
    expect(JSON.parse(fs.readFileSync(pendingQuestionsPath, "utf8"))).toEqual({});
  });

  test("focus の移動と切断で focusedBy を掃除し pending は保持する", () => {
    const { hub } = makeHub();
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "one" }));
    expect(hub.actors.get("one")?.focusedBy.has(client)).toBe(true);
    hub.handleRelayMessage({ type: "question_event", session: "one", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "one" }));
    expect(hub.actors.get("one")?.focusedBy.size).toBe(0);
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "one" }));
    hub.unregisterClient(client);
    expect(hub.actors.get("one")?.focusedBy.size).toBe(0);
    expect(hub.actors.get("one")?.pendingQuestion?.id).toBe("q1");
  });

  test("relay event を全 client へ同一 fan-out する", () => {
    const { hub } = makeHub();
    const received: unknown[][] = [[], []];
    [{}, {}].forEach((client, index) => hub.registerClient(client, (line) => received[index]!.push(decodeHubServerLine(line))));
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    expect(received[0]).toEqual(received[1]);
    expect(received[0]?.[0]).toMatchObject({ type: "session_processing", session: "work", state: "active" });
  });

  test("tick は focused・processing・pending question の heartbeat を bump する", async () => {
    const heartbeatDir = makeTempDir("session-hub-heartbeat");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "s-busy", cwd: "/tmp/s-busy", createdAt: 0, agent: "codex" });
    const hub = new SessionHub({
      runner: async (args) => args[0] === "ls" ? ok("s-focused\ns-busy\ns-question\n") : ok(""),
      heartbeatDir, metadataStore, timeoutSeconds: 1800, now: () => 321,
    });
    const client = {};
    hub.registerClient(client, () => {});
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "s-focused" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "session_processing", session: "s-busy", state: "active" }));
    hub.handleRelayMessage({ type: "question_event", session: "s-question", event: "prompt", id: "q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const ticking = hub.tick();
    // reaper 自身の active 生存 bump より前に、Hub の設問保護 bump が実行される。
    expect(readHeartbeat(heartbeatDir, "s-question")).toMatchObject({
      ts: 321, state: "active", event: "hub-question",
    });
    await ticking;
    expect(readHeartbeat(heartbeatDir, "s-focused")).toMatchObject({ ts: 321, event: "hub-tick" });
    expect(readHeartbeat(heartbeatDir, "s-busy")).toMatchObject({ ts: 321, state: "active", event: "hub-processing" });
    expect(readHeartbeat(heartbeatDir, "s-question")).toMatchObject({ ts: 321, state: "active" });
  });
});

function makeStreamingHub(replayLimit = 500) {
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
  const writes: Array<(payload: ControlMessage) => void> = [];
  const tails: Array<HubTail & { stopped: boolean }> = [];
  const hub = new SessionHub({
    runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-stream"), metadataStore,
    timeoutSeconds: 1800, replayLimit,
    tailFactory: (write) => {
      writes.push(write);
      const tail = { stopped: false, open() {}, stop() { tail.stopped = true; } };
      tails.push(tail);
      return tail;
    },
  });
  return { hub, writes, tails };
}

function subscribe(hub: SessionHub, client: object, received: unknown[], extra: object = {}): void {
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work", ...extra }));
}

describe("SessionHub conversation stream", () => {
  const output = (streamId: string): ControlMessage =>
    ({ type: "chat_output", v: 1, streamId, role: "assistant", text: streamId, eof: true });

  test("broadcast は接続があるときだけ一度エンコードし、書き込みに失敗した接続の次にも配る", () => {
    const { hub } = makeHub();
    const message = { type: "session_processing", session: "work", state: "active" } as const;
    const encode = vi.spyOn(hubProtocol, "encodeHubMessage");
    try {
      hub.broadcast(message);
      expect(encode).not.toHaveBeenCalled();
      const a = vi.fn<(line: string) => void>();
      const b = vi.fn<(line: string) => void>();
      hub.registerClient({}, a);
      hub.registerClient({}, () => { throw new Error("closed"); });
      hub.registerClient({}, b);
      hub.broadcast(message);
      expect(encode).toHaveBeenCalledExactlyOnceWith(message);
      expect(a).toHaveBeenCalledTimes(1);
      expect(b.mock.calls).toEqual(a.mock.calls);
      expect(decodeHubServerLine(a.mock.calls[0]![0])).toEqual(message);
    } finally {
      encode.mockRestore();
    }
  });

  describe("再開のヒント（afterSeq + newerThanMs, 10-20 実障害の再接続）", () => {
    function makeHintHub(replayLimit = 500) {
      const metadataStore = makeTempStore();
      metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
      const writes: Array<(payload: ControlMessage) => void> = [];
      const opens: Array<number | null> = [];
      const hub = new SessionHub({
        runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-hint"), metadataStore,
        timeoutSeconds: 1800, replayLimit,
        tailFactory: (write) => {
          writes.push(write);
          return { open(_cwd: string, _id: string | null, newerThanMs: number | null) { opens.push(newerThanMs); }, stop() {} };
        },
      });
      return { hub, writes, opens };
    }
    const done: ControlMessage = { type: "chat_output", v: 1, streamId: HISTORY_DONE_STREAM_ID, role: "system", text: "1", eof: true };
    const unsubscribe = (hub: SessionHub, client: object): void => {
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
      hub.unregisterClient(client);
    };

    test("止まった共有 tail が再生を完走し、afterSeq 以降が replay buffer にあれば境界付きで開き直して buffer から補う", () => {
      const { hub, writes, opens } = makeHintHub();
      const a = {}, ar: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(output("old")); writes[0]!(done); writes[0]!(output("live-1"));
      writes[0]!(output("live-2")); // seq 4: a には届かなかったとする
      unsubscribe(hub, a);
      const b = {}, br: unknown[] = [];
      subscribe(hub, b, br, { afterSeq: 3, newerThanMs: 5_000 });
      expect(opens).toEqual([null, 5_000]);
      expect(br).toMatchObject([{ serverSeq: 4, payload: { streamId: "live-2" } }]);
    });

    test("再生の途中で止まった共有 tail は境界を信用せず、頭から読み直す", () => {
      const { hub, writes, opens } = makeHintHub();
      const a = {}, ar: unknown[] = [];
      subscribe(hub, a, ar, { newerThanMs: 1_000 }); // 開き直しの差分再生
      writes[0]!(output("history-1"));
      unsubscribe(hub, a); // pc:history-done の前に切れた
      const b = {}, br: unknown[] = [];
      subscribe(hub, b, br, { afterSeq: 1, newerThanMs: 9_000 });
      expect(opens).toEqual([1_000, null]);
    });

    test("afterSeq 以降が replay buffer から溢れていれば、境界を信用せず頭から読み直す", () => {
      const { hub, writes, opens } = makeHintHub(2);
      const a = {}, ar: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(done); writes[0]!(output("x")); writes[0]!(output("y")); writes[0]!(output("z"));
      unsubscribe(hub, a);
      const b = {}, br: unknown[] = [];
      subscribe(hub, b, br, { afterSeq: 1, newerThanMs: 9_000 });
      expect(opens).toEqual([null, null]);
    });

    test("他の購読者が tail を生かしている間は、溢れた未配送を境界付きでなく全履歴の backfill で取り直す", () => {
      const { hub, writes, opens } = makeHintHub(2);
      const keeper = {}, kr: unknown[] = [];
      subscribe(hub, keeper, kr);
      writes[0]!(done); writes[0]!(output("x")); writes[0]!(output("y")); writes[0]!(output("z"));
      const b = {}, br: unknown[] = [];
      subscribe(hub, b, br, { afterSeq: 1, newerThanMs: 9_000 });
      expect(opens).toEqual([null, null]); // 2 本目は b 専用の backfill
    });

    test("既存の購読者が再開のヒントを送っても、境界付きの backfill は始めず afterSeq の replay で扱う", () => {
      const { hub, writes, opens } = makeHintHub();
      const a = {}, ar: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(done); writes[0]!(output("live-1")); writes[0]!(output("live-2"));
      ar.length = 0;
      hub.handleClientMessage(a, JSON.stringify({
        type: "conversation_subscribe", session: "work", afterSeq: 2, newerThanMs: 9_000,
      }));
      expect(opens).toEqual([null]);
      expect(ar).toMatchObject([{ serverSeq: 3, payload: { streamId: "live-2" } }]);
    });
  });

  test("2 subscriber に同じ serverSeq で fan-out し共有 tail は1つ、最後の離脱で stop", () => {
    const { hub, writes, tails } = makeStreamingHub();
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    subscribe(hub, a, ar);
    subscribe(hub, b, br, { afterSeq: 0 });
    expect(tails).toHaveLength(1);
    const encode = vi.spyOn(hubProtocol, "encodeHubMessage");
    try {
      writes[0]!(output("one"));
      writes[0]!(output("two"));
      expect(encode).toHaveBeenCalledTimes(2);
    } finally {
      encode.mockRestore();
    }
    expect(ar).toEqual(br);
    expect(ar).toMatchObject([{ serverSeq: 1 }, { serverSeq: 2 }]);
    hub.handleClientMessage(a, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    expect(tails[0]!.stopped).toBe(false);
    hub.handleClientMessage(b, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    expect(tails[0]!.stopped).toBe(true);
  });

  test("リプレイ容量の2倍を超える配信後も、直近のイベントだけを順に再生して live に続く", () => {
    const { hub, writes, tails } = makeStreamingHub(3);
    subscribe(hub, {}, []);
    for (let seq = 1; seq <= 8; seq += 1) writes[0]!(output(`event-${seq}`));
    expect([...(hub.actors.get("work")?.replayBuffer ?? [])].map(({ serverSeq }) => serverSeq))
      .toEqual([6, 7, 8]);

    const replay: unknown[] = [];
    subscribe(hub, {}, replay, { afterSeq: 5 });
    expect(tails).toHaveLength(1);
    expect(replay).toEqual([6, 7, 8].map((serverSeq) => ({
      type: "conversation_event", session: "work", serverSeq, payload: output(`event-${serverSeq}`),
    })));

    writes[0]!(output("event-9"));
    expect(replay.at(-1)).toMatchObject({ serverSeq: 9, payload: output("event-9") });
  });

  // backfilling 中の購読者は publishConversationEvent が丸ごと飛ばす。センチネルが来ない会話で
  // 旗が立ちっぱなしになり「接続は健全なのに会話だけ永久に更新されない」実障害になった。
  test("Claude の全履歴が途中で停滞したら、再生を中止してから live へ戻す", async () => {
    vi.useFakeTimers();
    try {
      const { hub, writes } = makeStreamingHub();
      const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(output("before"));
      subscribe(hub, b, br, { afterSeq: 999 });
      writes[1]!({ type: "chat_output", v: 1, streamId: "pc:history-begin", role: "system", text: "", eof: true });
      writes[1]!(output("historical-narration"));
      writes[0]!(output("live-narration"));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(br).toMatchObject([
        { payload: { streamId: "pc:history-begin" } },
        { payload: { streamId: "historical-narration" } },
        { payload: { streamId: "pc:history-cancelled" } },
        { payload: { streamId: "live-narration" } },
        // 履歴の後に今の作業フォルダ（session-workdir-change）。
        { payload: { streamId: "pc:cwd", text: "/tmp/work" } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("履歴 backfill が停滞しても live 配信へ復帰し、境界後のイベントを取りこぼさない", async () => {
    vi.useFakeTimers();
    try {
      const { hub, writes } = makeStreamingHub();
      const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(output("before"));
      // buffer 範囲外の afterSeq で 2 人目が購読 → backfill 経路に入る。
      subscribe(hub, b, br, { afterSeq: 999 });
      br.length = 0;
      // 履歴 tail は 1 行も流さない（transcript を開けない会話の再現）。
      writes[0]!(output("during-stall"));
      expect(br).toEqual([]);

      await vi.advanceTimersByTimeAsync(15_000);
      // 停滞中に発生したイベントは replay で埋め戻す（無音の欠落を作らない）。
      expect(br).toContainEqual(expect.objectContaining({
        payload: expect.objectContaining({ streamId: "during-stall" }),
      }));
      writes[0]!(output("after-recovery"));
      expect(br).toContainEqual(expect.objectContaining({
        payload: expect.objectContaining({ streamId: "after-recovery" }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  // 同じ client オブジェクトが離脱→再購読すると SubscriberState と tail が入れ替わる。
  // 前回の停滞タイマーが無条件に後始末すると、新しい購読の backfilling を履歴再生の途中で
  // 落として履歴と live を混線させ、さらに新しい tail を管理表から外して停止不能にする。
  test("停滞 backfill の離脱→再購読で、古いタイマーが新しい購読を壊さない", async () => {
    vi.useFakeTimers();
    try {
      const { hub, writes, tails } = makeStreamingHub();
      const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
      subscribe(hub, a, ar);
      writes[0]!(output("before"));
      subscribe(hub, b, br, { afterSeq: 999 });
      await vi.advanceTimersByTimeAsync(10_000);

      hub.handleClientMessage(b, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
      subscribe(hub, b, br, { afterSeq: 999 });
      br.length = 0;
      // 1 回目の停滞タイマーが発火する時刻をまたぐ。2 回目の backfill はまだ進行中。
      await vi.advanceTimersByTimeAsync(6_000);

      writes[0]!(output("during-second-backfill"));
      expect(br).toEqual([]);
      // 2 回目の tail が管理表に残っていること（離脱で確実に stop できること）。
      hub.handleClientMessage(b, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
      expect(tails[2]!.stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("履歴 tail を開けなくても live 配信を止めない", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const writes: Array<(payload: ControlMessage) => void> = [];
    let created = 0;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-open-fail"), metadataStore,
      timeoutSeconds: 1800, replayLimit: 500,
      tailFactory: (write) => {
        writes.push(write);
        const shouldFail = ++created > 1;
        return {
          open() { if (shouldFail) throw new Error("transcript missing"); },
          stop() {},
        };
      },
    });
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    subscribe(hub, a, ar);
    writes[0]!(output("before"));
    subscribe(hub, b, br, { afterSeq: 999 });
    br.length = 0;
    writes[0]!(output("after-open-failure"));
    expect(br).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ streamId: "after-open-failure" }),
    }));
  });

  test("初回購読時にmetadata未作成でも出現後に自動でtailを開始する", async () => {
    vi.useFakeTimers();
    try {
    const metadataStore = makeTempStore();
    const tails: Array<{ opened: unknown[]; stopped: boolean }> = [];
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("session-hub-late-meta"),
      metadataStore,
      timeoutSeconds: 1800,
      tailFactory: () => {
        const tail = {
          opened: [] as unknown[],
          stopped: false,
          open(...args: unknown[]) { tail.opened.push(args); },
          stop() { tail.stopped = true; },
        };
        tails.push(tail);
        return tail;
      },
    });
    const client = {};
    hub.registerClient(client, () => {});

    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "vscode-session",
    }));
    expect(tails).toHaveLength(0);

    metadataStore.put({
      name: "vscode-session",
      cwd: "/tmp/vscode",
      createdAt: 1,
      providerSessionId: "vscode-conversation-id",
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(tails).toHaveLength(1);
    expect(tails[0]!.opened).toEqual([[
      "/tmp/vscode", "vscode-conversation-id", null, "claude", false,
    ]]);
    hub.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("afterSeq が buffer 内なら欠落なく replay して live へ戻る", () => {
    const { hub, writes, tails } = makeStreamingHub();
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    subscribe(hub, a, ar); writes[0]!(output("one")); writes[0]!(output("two"));
    subscribe(hub, b, br, { afterSeq: 1 });
    writes[0]!(output("three"));
    expect(tails).toHaveLength(1);
    expect(br).toMatchObject([{ serverSeq: 2 }, { serverSeq: 3 }]);
  });

  test("preview=false→true と unsubscribe後の再購読は afterSeq gap の image/subagent を replay する", () => {
    const { hub, writes } = makeStreamingHub();
    const client = {}, received: unknown[] = [];
    subscribe(hub, client, received, { preview: false });
    writes[0]!(output("one"));
    writes[0]!({
      type: "image_available", v: 1, id: "image-1", path: "/tmp/a.png",
      mime: "image/png", thumbnail: "AA==", width: 1, height: 1,
    });
    writes[0]!({
      type: "subagent_node", v: 2,
      node: { nodeId: "agent-1", toolUseId: "tool-1", parentNodeId: null,
        agentType: "Explore", label: "調査", depth: 1, status: "running", ts: 1 },
    });
    writes[0]!(output("four"));

    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "work", afterSeq: 1, preview: true,
    }));
    expect(received).toMatchObject([
      { serverSeq: 2, payload: { type: "image_available", id: "image-1" } },
      { serverSeq: 3, payload: { type: "subagent_node", node: { nodeId: "agent-1" } } },
      { serverSeq: 4, payload: { type: "chat_output", streamId: "four" } },
    ]);

    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "work", afterSeq: 1, preview: true,
    }));
    expect(received).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverSeq: 2, payload: expect.objectContaining({ type: "image_available" }) }),
      expect.objectContaining({ serverSeq: 3, payload: expect.objectContaining({ type: "subagent_node" }) }),
    ]));
  });

  test("切断した同じ engine は再接続後の afterSeq 再購読で replay と live を受け取る", () => {
    const { hub, writes } = makeStreamingHub();
    const engine = {}, keeper = {}, before: unknown[] = [], after: unknown[] = [];
    subscribe(hub, engine, before);
    subscribe(hub, keeper, [], { afterSeq: 0 });
    writes[0]!(output("one")); writes[0]!(output("two"));

    hub.unregisterClient(engine);
    subscribe(hub, engine, after, { afterSeq: 1 });
    expect(after).toMatchObject([{ serverSeq: 2 }]);
    writes[0]!(output("three"));
    expect(after).toMatchObject([{ serverSeq: 2 }, { serverSeq: 3 }]);
  });

  test("特性化: Hub 再起動後に旧 afterSeq を渡すと新 actor は全履歴を backfill する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const make = () => new SessionHub({ runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-restart-characterization"), metadataStore, timeoutSeconds: 1800,
      tailFactory: (write) => ({
        open() { write(output("already-visible")); write(output(HISTORY_DONE_STREAM_ID)); }, stop() {},
      }),
    });
    const first = make(), firstReceived: unknown[] = [];
    subscribe(first, {}, firstReceived);
    expect(firstReceived).toContainEqual(expect.objectContaining({
      serverSeq: 1, payload: expect.objectContaining({ streamId: "already-visible" }),
    }));
    first.close();

    const second = make(), secondReceived: unknown[] = [];
    subscribe(second, {}, secondReceived, { afterSeq: 1 });
    expect(secondReceived).toContainEqual(expect.objectContaining({
      serverSeq: 1, payload: expect.objectContaining({ streamId: "already-visible" }),
    }));
  });

  test("buffer 範囲外は backfill、完了まで live を止め完了同期処理で接続する", () => {
    const { hub, writes, tails } = makeStreamingHub(1);
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    subscribe(hub, a, ar); writes[0]!(output("one")); writes[0]!(output("two"));
    subscribe(hub, b, br, { afterSeq: 0, newerThanMs: 123 });
    expect(tails).toHaveLength(2);
    writes[0]!(output("during"));
    expect(br).toEqual([]);
    writes[1]!(output("history"));
    writes[1]!(output(HISTORY_DONE_STREAM_ID));
    // 履歴・完了印・今の作業フォルダ（session-workdir-change）。
    expect(br).toMatchObject([{ serverSeq: 0 }, { serverSeq: 0 }, { serverSeq: 0, payload: { streamId: "pc:cwd" } }]);
    expect(tails[1]!.stopped).toBe(true);
    writes[0]!(output("live"));
    expect(br.at(-1)).toMatchObject({ serverSeq: 4 });
  });

  test("後から開いた client にもサブエージェントの最新状態を購読開始時と backfill 完了時に届ける", () => {
    // 共有 tail は状態が変わったときしか subagent_node を配らない。backfill tail は本文の history-done で
    // 止まるので、そこで捨てられると次の状態変化までピルが出なかった。
    const { hub, writes } = makeStreamingHub(1);
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    const node = (nodeId: string, status: "running" | "completed"): ControlMessage => ({
      type: "subagent_node", v: 2,
      node: { nodeId, toolUseId: `t-${nodeId}`, parentNodeId: "root", agentType: "Explore", label: nodeId, depth: 1, status, ts: 1 },
    });
    subscribe(hub, a, ar);
    writes[0]!(node("agent-1", "running"));
    writes[0]!(output("one"));
    const brAll: unknown[] = [];
    subscribe(hub, b, brAll, { afterSeq: 0, newerThanMs: 123 });
    // 会話の流れ（conversation_event）だけを見る（エージェント数の配信 session_agents は別の話）。
    const conversationEvents = () => brAll.filter((event) => (event as { type?: string }).type === "conversation_event");
    const syncBr = () => { br.length = 0; br.push(...conversationEvents()); };
    syncBr();
    // 購読開始の時点で今の状態が届く（本文の読み直しを待たない）。
    expect(br).toEqual([expect.objectContaining({ serverSeq: 0, payload: node("agent-1", "running") })]);
    // 読み直し中に変わった状態は backfilling の client へ流れない → 完了時に最新状態で補う。
    writes[0]!(node("agent-1", "completed"));
    writes[0]!(node("agent-2", "running"));
    syncBr();
    expect(br).toHaveLength(1);
    writes[1]!(output(HISTORY_DONE_STREAM_ID));
    syncBr();
    // 最新状態は履歴の完了印より前（後に送ると engine が「読み直し途中」と取り違えて再接続ごとに全履歴を取り直す）。
    const payloads = br.map((event) => (event as { payload: ControlMessage }).payload);
    expect(payloads.slice(1, 3)).toEqual([node("agent-1", "completed"), node("agent-2", "running")]);
    expect(payloads.at(-2)).toMatchObject({ type: "chat_output", streamId: HISTORY_DONE_STREAM_ID });
    // 完了印の後に今の作業フォルダ（session-workdir-change）。
    expect(payloads.at(-1)).toMatchObject({ type: "chat_output", streamId: "pc:cwd" });
  });

  test("背景購読中の開き直し（newerThanMs, reattach-since）はその時刻以降を読み直し履歴完了まで届ける", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const writes: Array<(payload: ControlMessage) => void> = [];
    const opened: Array<number | null> = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-reattach-since"), metadataStore,
      timeoutSeconds: 1800,
      tailFactory: (write) => {
        writes.push(write);
        return { open(_cwd, _id, newerThanMs) { opened.push(newerThanMs); }, stop() {} };
      },
    });
    const client = {}, received: unknown[] = [];
    subscribe(hub, client, received, { preview: false });
    writes[0]!(output("background"));
    received.length = 0;

    subscribe(hub, client, received, { newerThanMs: 500, preview: true });
    expect(opened).toEqual([null, 500]);
    writes[1]!(output("since-500"));
    writes[1]!(output(HISTORY_DONE_STREAM_ID));
    expect(received).toContainEqual(expect.objectContaining({
      serverSeq: 0, payload: expect.objectContaining({ streamId: "since-500" }),
    }));
    expect(received).toContainEqual(expect.objectContaining({
      serverSeq: 0, payload: expect.objectContaining({ streamId: HISTORY_DONE_STREAM_ID }),
    }));
  });

  test("起点 0 の開き直しは進行中の差分を置き換え、transcript の先頭から届ける", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const tails: Array<{ write: (payload: ControlMessage) => void; stop: ReturnType<typeof vi.fn> }> = [];
    const opened: Array<number | null> = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-reattach-full"), metadataStore,
      timeoutSeconds: 1800,
      tailFactory: (write) => {
        const stop = vi.fn();
        tails.push({ write, stop });
        return { open(_cwd, _id, newerThanMs) { opened.push(newerThanMs); }, stop };
      },
    });
    const client = {}, received: unknown[] = [];
    subscribe(hub, client, received, { preview: false });
    subscribe(hub, client, received, { newerThanMs: 500, preview: false });
    expect(opened).toEqual([null, 500]);
    subscribe(hub, client, received, { newerThanMs: 0, preview: true });
    expect(opened).toEqual([null, 500, null]);
    expect(tails[1]!.stop).toHaveBeenCalledOnce();
    received.length = 0;

    tails[2]!.write(output(HISTORY_BEGIN_STREAM_ID));
    tails[1]!.write(output("stale"));
    tails[1]!.write(output(HISTORY_DONE_STREAM_ID));
    tails[2]!.write(output("older-notice"));
    tails[2]!.write(output(HISTORY_DONE_STREAM_ID));
    const streamIds = received.flatMap((event) => {
      const payload = (event as { payload?: ControlMessage }).payload;
      return payload?.type === "chat_output" ? [payload.streamId] : [];
    });
    expect(streamIds.filter((id) => id !== "pc:cwd")).toEqual([
      HISTORY_BEGIN_STREAM_ID, "older-notice", HISTORY_DONE_STREAM_ID,
    ]);
  });

  test("履歴ページ（history-page）: 最新は読み直し、遡るページは直近の読み取りから切り出す", async () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    let opens = 0;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-history-page"), metadataStore,
      timeoutSeconds: 1800,
      tailFactory: (write) => ({
        open() {
          opens += 1;
          for (const id of ["a1", "a2", "a3", "a4"]) write(output(id));
          write(output(HISTORY_DONE_STREAM_ID));
        },
        stop() {},
      }),
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const request = (extra: object) => hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_history_page_request", session: "work", ...extra,
    }));
    const responses = () => received.filter((m) =>
      (m as { type?: string }).type === "conversation_history_page_response") as Array<{
      id: string; lines: string[]; hasMore: boolean; failed?: boolean;
    }>;
    const streamIds = (lines: string[]) => lines.map((line) => (JSON.parse(line) as { streamId: string }).streamId);

    request({ id: "p1", limit: 2 });
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    expect(streamIds(responses()[0]!.lines)).toEqual(["a3", "a4"]);
    expect(responses()[0]!.hasMore).toBe(true);

    request({ id: "p2", limit: 2, beforeStreamId: "a3" });
    await vi.waitFor(() => expect(responses()).toHaveLength(2));
    expect(streamIds(responses()[1]!.lines)).toEqual(["a1", "a2"]);
    expect(responses()[1]!.hasMore).toBe(false);
    expect(opens).toBe(1);

    request({ id: "p3", limit: 2 });
    await vi.waitFor(() => expect(responses()).toHaveLength(3));
    expect(opens).toBe(2);

    // 終端の行が host に無い: 「過去なし」と区別して返す（iOS は次の行を終端に取り直す）。
    request({ id: "p4", limit: 2, beforeStreamId: "live-only" });
    await vi.waitFor(() => expect(responses()).toHaveLength(4));
    expect(responses()[3]).toMatchObject({ lines: [], hasMore: false, anchorMissing: true });
  });

  test("背景購読中の開き直しで会話の記録が無ければ history-cancelled を返す（取り込み中表示を残さない）", () => {
    const { hub } = makeStreamingHub();
    const client = {}, received: unknown[] = [];
    hub.handleClientMessage = hub.handleClientMessage.bind(hub);
    subscribe(hub, client, received, { preview: false });
    received.length = 0;
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "missing", newerThanMs: 1, preview: true,
    }));
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_subscribe", session: "missing", newerThanMs: 1, preview: true,
    }));
    expect(received).toContainEqual(expect.objectContaining({
      session: "missing", payload: expect.objectContaining({ streamId: "pc:history-cancelled" }),
    }));
  });

  test("履歴ページ: 会話の記録が無ければ failed で返す（空のページと取り違えさせない）", async () => {
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("session-hub-history-page-fail"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      tailFactory: () => ({ open() {}, stop() {} }),
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_history_page_request", id: "p1", session: "missing", limit: 24,
    }));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_history_page_response", id: "p1", lines: [], failed: true,
    })));
  });

  test("pump の permission mode 通知を preview subscriber だけへ conversation_mode で配る", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let onMode: ((mode: string) => void) | undefined;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-mode-push"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: (_write, onPermissionMode) => {
        onMode = onPermissionMode;
        return { start() {}, stop() {} };
      } });
    const a = {}, b = {}, ar: unknown[] = [], br: unknown[] = [];
    subscribe(hub, a, ar, { preview: false });
    subscribe(hub, b, br, { afterSeq: 0, preview: true });
    onMode?.("auto");
    onMode?.("default");
    const modesOf = (received: unknown[]) =>
      received.filter((m) => (m as { type?: string }).type === "conversation_mode");
    expect(modesOf(ar)).toEqual([]);
    expect(modesOf(br)).toEqual([
      { type: "conversation_mode", session: "work",
        payload: { type: "mode_set_response", v: 1, id: "mode-watch-1", mode: "auto" } },
      { type: "conversation_mode", session: "work",
        payload: { type: "mode_set_response", v: 1, id: "mode-watch-2", mode: "default" } },
    ]);
  });

  test("preview subscriber の有無で pump を開始・停止する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let starts = 0, stops = 0;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-preview"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: () => ({ start() { starts += 1; }, stop() { stops += 1; } }) });
    const a = {}, b = {};
    subscribe(hub, a, [], { preview: false });
    subscribe(hub, b, [], { afterSeq: 0, preview: true });
    expect(starts).toBe(1);
    hub.handleClientMessage(b, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    expect(stops).toBe(1);
  });

  test("一覧 watch の pump を作り直さず、前面購読の追加・解除を優先度へ反映する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let isForeground: (() => boolean) | undefined;
    let interval: (() => number) | undefined;
    let starts = 0, refreshes = 0;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-preview-priority"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: (_write, _mode, poll, _usage, _idle, foreground) => {
        isForeground = foreground;
        interval = poll;
        return { start() { starts++; }, stop() {}, requestRefresh() { refreshes++; } };
      },
    });
    const watcher = {}, front = {};
    hub.registerClient(watcher, () => {});
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    expect(isForeground?.()).toBe(false);
    expect(interval?.()).toBe(1000);
    expect(refreshes).toBe(0);
    subscribe(hub, front, [], { preview: true });
    expect(isForeground?.()).toBe(true);
    expect(interval?.()).toBe(250);
    expect(refreshes).toBe(1);
    hub.handleClientMessage(front, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    expect(isForeground?.()).toBe(false);
    expect(interval?.()).toBe(1000);
    expect(refreshes).toBe(1);
    // 同じ購読の preview=false → true でも休止を解除する。
    subscribe(hub, front, [], { preview: false });
    subscribe(hub, front, [], { preview: true });
    expect(refreshes).toBe(2);
    expect(starts).toBe(1);
    hub.close();
  });

  test("前面購読が始まったときだけ、最新位置へ戻す準備をする（jump-to-latest）", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let arms = 0;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-jump-arm"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: () => ({ start() {}, stop() {}, armJumpToLatest() { arms += 1; } }) });
    const a = {}, b = {};
    // 一覧 watch・前面でない購読では準備しない（Mac 側の読み位置を奪わない）。
    subscribe(hub, a, [], { preview: false });
    expect(arms).toBe(0);
    // iPhone が会話を開いた（新しい前面購読）。
    subscribe(hub, b, [], { afterSeq: 0, preview: true });
    expect(arms).toBe(1);
    // 同じ前面購読の再送（開いたまま）では準備し直さない。
    subscribe(hub, b, [], { afterSeq: 0, preview: true });
    expect(arms).toBe(1);
    // 前面でなくなって再び前面になった（開き直し）。
    subscribe(hub, b, [], { afterSeq: 0, preview: false });
    subscribe(hub, b, [], { afterSeq: 0, preview: true });
    expect(arms).toBe(2);
    // 前面でない購読の昇格も開いたのと同じ。
    subscribe(hub, a, [], { afterSeq: 0, preview: true });
    expect(arms).toBe(3);
  });

  test("発話の注入が始まったら直ちに残留バナーを解消し、新しい前面購読者へ再送しない", async () => {
    vi.useFakeTimers();
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let finishInjection: () => void = () => {};
    const injection = new Promise<void>((resolve) => { finishInjection = resolve; });
    const chatInjector = vi.fn(() => injection);
    const draft = "Mac の下書き";
    const rule = "─".repeat(40);
    const ansi = [rule, `❯ ${draft}`, rule, "  ⏵⏵ auto mode on"].join("\n");
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-preview-residue"), metadataStore,
      timeoutSeconds: 1800, chatInjector,
      previewPumpFactory: (write, _mode, _poll, _usage, isIdle, isForeground) => new PanePreviewPump({
        writer: controlMessageCallbackWriter(write),
        capture: async () => "static",
        captureInputPreview: async () => ({ ansi, residueText: draft }),
        pollIntervalMs: 10, suggestionIntervalMs: 20, residueStableMs: 20, isIdle, isForeground,
      }),
    });
    const first = {}, second = {};
    const firstMessages: unknown[] = [], secondMessages: unknown[] = [];
    const residue = (text: string) => ({
      type: "conversation_pane_preview", session: "work", payload: { type: "input_residue", session: "work", v: 2, text },
    });
    try {
      subscribe(hub, first, firstMessages, { preview: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(firstMessages).toContainEqual(residue(draft));
      firstMessages.length = 0;

      hub.handleClientMessage(first, JSON.stringify({
        type: "chat_send", id: "new", session: "work", clientMessageId: "new", text: draft,
      }));
      expect(chatInjector).toHaveBeenCalledOnce();
      expect(firstMessages).toContainEqual(residue(""));
      subscribe(hub, second, secondMessages, { preview: true });
      expect(secondMessages).toContainEqual(residue(""));
      expect(secondMessages).not.toContainEqual(residue(draft));
    } finally {
      finishInjection();
      await Promise.resolve();
      hub.close();
      vi.useRealTimers();
    }
  });

  test("一覧 watch は処理中会話の pump を前面購読なしで起動し、処理完了で停止する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let starts = 0, stops = 0;
    const startOpts: unknown[] = [];
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-watch"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: () => ({
        start(_session: string, _mode?: unknown, opts?: unknown) { starts += 1; startOpts.push(opts); },
        stop() { stops += 1; },
      }) });
    const watcher = {};
    hub.registerClient(watcher, () => {});
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    expect(starts).toBe(0);
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "session_processing", session: "work", state: "active",
    }));
    expect(starts).toBe(1);
    // 静止 pane（承認ダイアログ等）でカードが空にならないよう初回フレームから送る。
    expect(startOpts[0]).toEqual({ emitInitial: true });
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "session_processing", session: "work", state: "done",
    }));
    expect(stops).toBe(1);
  });

  test("処理中会話がある状態での watch 有効化/無効化で pump を起動/停止する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let starts = 0, stops = 0;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-watch-late"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: () => ({ start() { starts += 1; }, stop() { stops += 1; } }) });
    const watcher = {};
    hub.registerClient(watcher, () => {});
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "session_processing", session: "work", state: "active",
    }));
    expect(starts).toBe(0);
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    expect(starts).toBe(1);
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: false }));
    expect(stops).toBe(1);
    // watcher の切断でも同様に停止する（再有効化→切断）。
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    expect(starts).toBe(2);
    hub.unregisterClient(watcher);
    expect(stops).toBe(2);
  });

  test("watcher は処理中会話の pane_preview を購読なしで受け取り、前面購読との重複配信はしない", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let pumpWrite: ((payload: ControlMessage) => void) | undefined;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-watch-fanout"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: (write) => { pumpWrite = write; return { start() {}, stop() {} }; } });
    const watcher = {}, wr: unknown[] = [];
    hub.registerClient(watcher, (line) => wr.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "session_processing", session: "work", state: "active",
    }));
    const frame: ControlMessage = {
      type: "pane_preview", v: 2, session: "work", seq: 1, active: true, text: "✻ Baking…",
    };
    const framesOf = (received: unknown[]) =>
      received.filter((m) => (m as { type?: string }).type === "conversation_pane_preview");
    pumpWrite?.(frame);
    expect(framesOf(wr)).toEqual([{ type: "conversation_pane_preview", session: "work", payload: frame }]);
    // watcher 自身が同じ会話の前面購読者になってもフレームは 1 通のまま。
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "conversation_subscribe", session: "work", afterSeq: 0, preview: true,
    }));
    wr.length = 0;
    pumpWrite?.({ ...frame, seq: 2 });
    expect(framesOf(wr)).toHaveLength(1);
  });

  test("処理完了後の watcher 配信は消灯フレームのみ通す", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    let pumpWrite: ((payload: ControlMessage) => void) | undefined;
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-watch-off"),
      metadataStore, timeoutSeconds: 1800,
      previewPumpFactory: (write) => { pumpWrite = write; return { start() {}, stop() {} }; } });
    // 前面購読者が別にいる（pump が処理完了後も生き続ける）状況を作る。
    const fg = {};
    subscribe(hub, fg, [], { afterSeq: 0, preview: true });
    const watcher = {}, wr: unknown[] = [];
    hub.registerClient(watcher, (line) => wr.push(decodeHubServerLine(line)));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    hub.handleClientMessage(watcher, JSON.stringify({
      type: "session_processing", session: "work", state: "done",
    }));
    const framesOf = (received: unknown[]) =>
      received.filter((m) => (m as { type?: string }).type === "conversation_pane_preview");
    pumpWrite?.({ type: "pane_preview", v: 2, session: "work", seq: 3, active: true, text: "idle 画面" });
    expect(framesOf(wr)).toEqual([]);
    pumpWrite?.({ type: "pane_preview", v: 2, session: "work", seq: 4, active: false, text: "" });
    expect(framesOf(wr)).toHaveLength(1);
  });

  test("中断済みCodexのstale Working frameを消灯へ正規化する", () => {
    const metadataStore = makeTempStore();
    metadataStore.put({
      name: "codex-work",
      cwd: "/tmp/work",
      createdAt: 0,
      agent: "codex",
      providerSessionId: "thread-1",
    });
    let pumpWrite: ((payload: ControlMessage) => void) | undefined;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-codex-aborted-preview"),
      metadataStore,
      timeoutSeconds: 1800,
      previewPumpFactory: (write) => {
        pumpWrite = write;
        return { start() {}, stop() {} };
      },
    });
    const client = {}, received: unknown[] = [];
    subscribe(hub, client, received, { afterSeq: 0, preview: true, session: "codex-work" });
    hub.handleClientMessage(client, JSON.stringify({
      type: "session_processing",
      session: "codex-work",
      state: "done",
    }));

    pumpWrite?.({
      type: "pane_preview",
      v: 2,
      session: "codex-work",
      seq: 1,
      active: true,
      text: [
        "■ Conversation interrupted",
        "• Working (24m 12s • esc to interrupt)",
        "› Improve documentation in @filename",
      ].join("\n"),
      mode: "codex_terminal",
    });

    expect(received.find((message) =>
      (message as { type?: string }).type === "conversation_pane_preview")).toEqual({
      type: "conversation_pane_preview",
      session: "codex-work",
      payload: {
        type: "pane_preview",
        v: 2,
        session: "codex-work",
        seq: 1,
        active: false,
        text: "",
        mode: "codex_terminal",
      },
    });

    received.length = 0;
    const resumedFrame: ControlMessage = {
      type: "pane_preview",
      v: 2,
      session: "codex-work",
      seq: 2,
      active: true,
      text: [
        "■ Conversation interrupted",
        "› 修正を続けて",
        "• Working (2s • esc to interrupt)",
        "› Improve documentation in @filename",
      ].join("\n"),
      mode: "codex_terminal",
    };
    pumpWrite?.(resumedFrame);
    expect(received.find((message) =>
      (message as { type?: string }).type === "conversation_pane_preview")).toEqual({
      type: "conversation_pane_preview",
      session: "codex-work",
      payload: resumedFrame,
    });
  });
});

function makeCodexStreamingHub(options: {
  subscribeFails?: boolean;
  liveSubscribed?: boolean;
  imageService?: ImageService;
  snapshot?: { itemIds: ReadonlySet<string>; contentCounts: ReadonlyMap<string, number>; toolIds?: ReadonlySet<string> };
  /** 購読時に App Server が返す thread の現在モデル（thread/resume 応答）。 */
  model?: string | null;
  /** true なら subscribeSession を `releaseSubscribe()` まで解決させない（購読より先に rollout が EOF に達する順序）。 */
  holdSubscribe?: boolean;
  /** turn の開始を差し替える（既定は常に成功）。 */
  startTurn?: CodexTurnControllerRuntime["startTurn"];
  /** 受理記録の保存先（復元を確かめるテスト用）。 */
  chatReceiptsPath?: string;
  /** hub の時計（会話の動きの時刻を確かめるテスト用）。 */
  nowMs?: () => number;
} = {}) {
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0,
    agent: "codex", providerSessionId: "thread-1" });
  const writes: Array<(payload: ControlMessage) => void> = [];
  const lifecycleWrites: Array<((event: {
    state: "active" | "done";
    turnId: string;
  }) => void) | undefined> = [];
  const tails: Array<HubTail & { stopped: boolean; openedNewerThanMs: number | null | undefined }> = [];
  let callbacks!: CodexNativeTurnControllerOptions;
  const reconcileCompletedTurn = vi.fn((session: string, _turnId: string) => {
    callbacks.onProcessing?.(session, "done");
    return true;
  });
  let releaseSubscribe: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseSubscribe = resolve; });
  const controller: CodexTurnControllerRuntime = {
    subscribeSession: async () => {
      if (options.holdSubscribe) await gate;
      if (options.subscribeFails) throw new Error("app server unavailable");
      return { itemIds: options.snapshot?.itemIds ?? new Set(["history-item"]),
        contentCounts: options.snapshot?.contentCounts ?? new Map([["assistant\u0000履歴", 1]]),
        toolIds: options.snapshot?.toolIds ?? new Set(),
        liveSubscribed: options.liveSubscribed ?? true,
        model: options.model ?? null };
    },
    startTurn: options.startTurn ?? (async () => "turn-1"),
    reconcileCompletedTurn,
    closeSession: vi.fn(),
    close: vi.fn(),
  };
  const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-live"),
    metadataStore, timeoutSeconds: 1800,
    ...(options.imageService ? { imageService: options.imageService } : {}),
    ...(options.chatReceiptsPath ? { chatReceiptsPath: options.chatReceiptsPath } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    tailFactory: (write, onCodexTurnLifecycle) => {
      writes.push(write);
      lifecycleWrites.push(onCodexTurnLifecycle);
      const tail = {
        stopped: false,
        // 開いた起点（差分購読の newerThanMs）。open 前は undefined。
        openedNewerThanMs: undefined as number | null | undefined,
        open(_cwd: string, _sessionId: string | null, newerThanMs?: number | null) {
          tail.openedNewerThanMs = newerThanMs ?? null;
        },
        stop() { tail.stopped = true; },
      };
      tails.push(tail);
      return tail;
    },
    codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
    codexTurnControllerFactory: (value) => { callbacks = value; return controller; },
  });
  return {
    hub,
    controller,
    writes,
    lifecycleWrites,
    tails,
    reconcileCompletedTurn,
    getCallbacks: () => callbacks,
    releaseSubscribe: () => releaseSubscribe(),
  };
}

describe("SessionHub Codex App Server live stream", () => {
  const chat = (role: "user" | "assistant" | "system", text: string, streamId: string): ControlMessage =>
    ({ type: "chat_output", v: 1, streamId, role, text, eof: true });

  test("確定権限は rollout の無い作成元購読から初回と途中参加へ配り、所有接続が切れたら消す", () => {
    const { hub, writes } = makeCodexStreamingHub({ holdSubscribe: true });
    const creator = {}, late = {}, unrelated = {};
    const firstLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    const lateLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    hub.registerClient(creator, (line) => firstLines.push(decodeHubServerLine(line)));
    hub.registerClient(unrelated, () => {});
    const bootstrap = (client: object, threadId: string, approvalPolicy: "never" | "untrusted"): void => {
      hub.handleClientMessage(client, JSON.stringify({ type: "codex_bootstrap_permissions", session: "work",
        threadId, snapshot: { state: "confirmed", sandboxType: "readOnly", approvalPolicy } }));
    };
    const permissions = (lines: typeof firstLines) => lines.flatMap((entry) =>
      entry?.type === "conversation_event" && entry.payload.type === "codex_confirmed_permissions" ? [entry.payload] : []);
    bootstrap(creator, "thread-1", "never");
    hub.handleClientMessage(creator, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    expect(permissions(firstLines)).toEqual([expect.objectContaining({ state: "confirmed", approvalPolicy: "never" })]);
    subscribe(hub, late, lateLines);
    expect(permissions(lateLines)).toEqual([expect.objectContaining({ state: "confirmed", approvalPolicy: "never" })]);
    bootstrap(creator, "child-thread", "untrusted");
    bootstrap(unrelated, "thread-1", "untrusted");
    expect(permissions(lateLines)).toHaveLength(1);
    bootstrap(creator, "thread-1", "untrusted");
    expect(permissions(lateLines).at(-1)).toMatchObject({ state: "confirmed", approvalPolicy: "untrusted" });
    // 先に値を受け取った端末は、履歴ファイルが現れて EOF を待っている間も切断で値を消せる。
    writes[0]!(chat("system", "", HISTORY_BEGIN_STREAM_ID));
    hub.unregisterClient(creator);
    expect(permissions(lateLines).at(-1)).toEqual({
      type: "codex_confirmed_permissions", v: 1, session: "work", state: "disconnected",
    });
    hub.close();
  });

  test("Hub が作成した Codex の確定権限は初回の rollout を待たずに配る", () => {
    const { hub, getCallbacks } = makeCodexStreamingHub({ holdSubscribe: true });
    const firstLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    const lateLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    const permissions = (lines: typeof firstLines) => lines.flatMap((entry) =>
      entry?.type === "conversation_event" && entry.payload.type === "codex_confirmed_permissions" ? [entry.payload] : []);
    try {
      subscribe(hub, {}, firstLines);
      const callbacks = getCallbacks();
      callbacks.onConfirmedPermissions?.("work", "wrong-thread", { state: "confirmed", sandboxType: "dangerFullAccess" }, true);
      expect(permissions(firstLines)).toEqual([]);
      callbacks.onConfirmedPermissions?.("work", "thread-1", { state: "confirmed", sandboxType: "readOnly" }, true);
      expect(permissions(firstLines)).toEqual([expect.objectContaining({ state: "confirmed", sandboxType: "readOnly" })]);
      subscribe(hub, {}, lateLines);
      expect(permissions(lateLines)).toEqual(permissions(firstLines));
      callbacks.onDisconnect?.("work", new Error("closed"));
      expect(permissions(firstLines).at(-1)).toMatchObject({ state: "disconnected" });
      expect(permissions(lateLines).at(-1)).toMatchObject({ state: "disconnected" });
    } finally {
      hub.close();
    }
  });

  test("確定権限は履歴境界で最新値を配り、接続断と制御復旧を同じ会話に反映する", async () => {
    const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({ holdSubscribe: true });
    const first = {}, late = {};
    const firstLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    const lateLines: Array<ReturnType<typeof decodeHubServerLine>> = [];
    const permissions = (lines: typeof firstLines) => lines.flatMap((entry) =>
      entry?.type === "conversation_event" && entry.payload.type === "codex_confirmed_permissions" ? [entry.payload] : []);
    subscribe(hub, first, firstLines);
    const callbacks = getCallbacks();
    const report = (threadId: string, sandboxType: "workspaceWrite" | "readOnly" | "dangerFullAccess"): void => {
      callbacks.onConfirmedPermissions?.("work", threadId, { state: "confirmed", sandboxType });
    };
    report("thread-1", "workspaceWrite");
    report("thread-1", "readOnly");
    report("other-thread", "dangerFullAccess");
    expect(permissions(firstLines)).toEqual([]);
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    releaseSubscribe();
    await vi.waitFor(() => expect(permissions(firstLines)).toEqual([expect.objectContaining({ sandboxType: "readOnly" })]));
    subscribe(hub, late, lateLines);
    report("thread-1", "workspaceWrite");
    expect(permissions(lateLines)).toEqual([]);
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(permissions(lateLines)).toEqual([expect.objectContaining({ sandboxType: "workspaceWrite" })]);
    callbacks.onDisconnect?.("work", new Error("closed"));
    expect(permissions(lateLines).at(-1)).toEqual({
      type: "codex_confirmed_permissions", v: 1, session: "work", state: "disconnected",
    });
    report("thread-1", "readOnly");
    expect(permissions(lateLines).at(-1)).toMatchObject({ state: "confirmed", sandboxType: "readOnly" });
    hub.close();
  });

  test.each([false, true])("snapshot 内の完了画像は rollout 既出分と照合し1回だけ出す（既出=%s）", async (inRollout) => {
    const root = makeTempDir("hub-codex-snapshot-image");
    const imagePath = path.join(root, "design.png");
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const thumbnailer = vi.fn(async () => ({ thumbnailBase64: "QUFB", width: 8, height: 6 }));
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });
    const activity = { id: "image-snapshot", name: "Read", file: imagePath, label: "既読 design.png",
      commandTruncated: false, descriptionTruncated: false };
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ imageService, snapshot: {
      itemIds: new Set(["image-snapshot", "image-snapshot#tool-0"]),
      contentCounts: new Map([["tool\u0000Read\u0000image-snapshot", 1]]),
    } });
    const received: any[] = [];
    subscribe(hub, {}, received);
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.snapshotReady).toBe(true));
    getCallbacks().onChatItem?.({ session: "work", itemId: "image-snapshot#tool-0",
      payload: { type: "tool_activity", v: 1, activity } });
    if (inRollout) {
      writes[0]!(toolActivityMessage(activity));
      writes[0]!({ type: "image_available", v: 1, id: "read-image-snapshot", path: imagePath,
        mime: "image/png", thumbnail: "QUFB", width: 8, height: 6 });
    }
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.filter((m) => m?.payload?.type === "tool_activity")).toHaveLength(1);
    expect(received.filter((m) => m?.payload?.type === "image_available")).toHaveLength(1);
    expect(thumbnailer).toHaveBeenCalledTimes(inRollout ? 0 : 1);
    hub.close();
  });

  test.each(["snapshot待ち", "履歴待ち"])("%s の間に完了した画像を live 切替後に補完する", async (order) => {
    const root = makeTempDir("hub-codex-boundary-image");
    const imagePath = path.join(root, "design.png");
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const imageService = new ImageService({ indexBase: path.join(root, "index"),
      thumbnailer: async () => ({ thumbnailBase64: "QUFB", width: 8, height: 6 }) });
    const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({
      imageService, holdSubscribe: order === "snapshot待ち",
    });
    const received: any[] = [];
    subscribe(hub, {}, received);
    if (order === "snapshot待ち") writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    else await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.snapshotReady).toBe(true));
    getCallbacks().onChatItem?.({ session: "work", itemId: "boundary#tool-0", payload: {
      type: "tool_activity", v: 1, activity: { id: "boundary", name: "Read", file: imagePath,
        label: "生成済み design.png", commandTruncated: false, descriptionTruncated: false },
    } });
    if (order === "snapshot待ち") releaseSubscribe();
    else writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.filter((m) => m?.payload?.type === "image_available")).toMatchObject([
      { payload: { id: "read-boundary", path: imagePath } },
    ]);
    hub.close();
  });

  test.each([false, true])("添付サムネと画像閲覧が同時でも画像を1回だけ配信する（添付失敗=%s）", async (attachmentFails) => {
    const root = makeTempDir("hub-codex-attachment-read-race");
    const imagePath = path.join(root, ".tailii", "uploads", "design.png");
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let attempts = 0;
    const thumbnailer = vi.fn(async () => {
      const attempt = ++attempts;
      if (attempt === 1) await pending;
      return attempt === 1 && attachmentFails ? null : { thumbnailBase64: "QUFB", width: 8, height: 6 };
    });
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ imageService });
    const received: any[] = [];
    subscribe(hub, {}, received);
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.snapshotReady).toBe(true));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    getCallbacks().onChatItem?.({ session: "work", itemId: "user",
      payload: chat("user", imagePath, "codex-user-image") });
    await vi.waitFor(() => expect(thumbnailer).toHaveBeenCalledOnce());
    getCallbacks().onChatItem?.({ session: "work", itemId: "view#tool-0", payload: {
      type: "tool_activity", v: 1, activity: { id: "view", name: "Read", file: imagePath,
        label: "既読 design.png", commandTruncated: false, descriptionTruncated: false },
    } });
    release();
    await vi.waitFor(() => expect(received.filter((m) => m?.payload?.type === "image_available").length).toBeGreaterThan(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.filter((m) => m?.payload?.type === "image_available")).toMatchObject([
      { payload: { id: attachmentFails ? "read-view" : "att-codex-user-image-0" } },
    ]);
    expect(thumbnailer).toHaveBeenCalledTimes(attachmentFails ? 2 : 1);
    hub.close();
  });

  test.each(["live", "fallback"])("%s の画像閲覧・生成サムネはカードの後へ1回配信する", async (mode) => {
    const root = makeTempDir("hub-codex-read-thumbnail");
    const imagePath = path.join(root, "design.png");
    fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const imageService = new ImageService({ indexBase: path.join(root, "index"),
      thumbnailer: async () => ({ thumbnailBase64: "QUFB", width: 8, height: 6 }) });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ imageService });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    const payload: ControlMessage = { type: "tool_activity", v: 1, activity: {
      id: "image-1", name: "Read", file: imagePath, label: "生成済み design.png",
      commandTruncated: false, descriptionTruncated: false,
    } };
    if (mode === "fallback") {
      getCallbacks().onDisconnect?.("work", new Error("closed"));
      writes[1]!(payload);
      writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    } else {
      getCallbacks().onChatItem?.({ session: "work", itemId: "image-1#tool-0", payload });
      getCallbacks().onChatItem?.({ session: "work", itemId: "image-1#tool-0", payload });
    }
    await vi.waitFor(() => expect(received.filter((m) => m?.payload?.type === "image_available")).toHaveLength(1));
    const image = received.find((m) => m?.payload?.type === "image_available");
    expect(image).toMatchObject({ session: "work", payload: { id: "read-image-1", path: imagePath } });
    expect(image.serverSeq).toBeGreaterThan(received.find((m) => m?.payload?.type === "tool_activity").serverSeq);
    if (mode === "live") {
      getCallbacks().onDisconnect?.("work", new Error("closed"));
      writes[1]!(payload); // live と同じ閲覧を再走査しても画像を追加しない。
      writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(received.filter((m) => m?.payload?.type === "image_available")).toHaveLength(1);
    }
    hub.close();
  });

  test.each(["live", "buffered", "fallback"])("%s の添付は元発話の ID でサムネを1回配信する", async (mode) => {
    const root = makeTempDir("hub-codex-thumbnail");
    const imagePath = path.join(root, ".tailii", "uploads", "img-A7BCDDF4.jpg");
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    fs.writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff]));
    const imageService = new ImageService({ indexBase: path.join(root, "index"),
      thumbnailer: async () => ({ thumbnailBase64: "QUFB", width: 8, height: 6 }) });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ imageService });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const streamId = mode === "fallback" ? "codex-turn-2" : "codex-item-image";
    const payload = chat("user", `${imagePath} codexが繋がらない`, streamId);
    const emitNative = () => getCallbacks().onChatItem?.({ session: "work", itemId: "image", payload });
    if (mode === "buffered") {
      emitNative();
      expect(received.filter((m) => m?.payload?.type === "image_available")).toHaveLength(0);
    }
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    if (mode === "fallback") {
      getCallbacks().onDisconnect?.("work", new Error("closed"));
      writes[1]!(payload);
      writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    } else {
      emitNative(); // buffered の場合も同じ item を再通知し、二重配信されないことを確認。
    }
    await vi.waitFor(() => expect(received.filter((m) => m?.payload?.type === "image_available"))
      .toHaveLength(1));
    const imageEvent = received.find((m) => m?.payload?.type === "image_available");
    expect(imageEvent).toMatchObject({ session: "work", payload: {
      id: `att-${streamId}-0`, path: imagePath, thumbnail: "QUFB",
    } });
    const userEvent = received.find((m) => m?.payload?.streamId === streamId);
    expect(imageEvent.serverSeq).toBeGreaterThan(userEvent.serverSeq);
    expect([...(hub.actors.get("work")?.replayBuffer ?? [])].map((event) => event.payload)).toContainEqual(imageEvent.payload);
    hub.close();
  });

  test.each(["attachment", "read"])("%s のサムネ生成中に離脱・再購読したら古い購読の画像を配信しない", async (source) => {
    const root = makeTempDir("hub-codex-late-thumbnail");
    const imagePath = path.join(root, ".tailii", "uploads", "image.jpg");
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    fs.writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff]));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const thumbnailer = vi.fn(async () => {
      await pending;
      return { thumbnailBase64: "QUFB", width: 8, height: 6 };
    });
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ imageService });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    getCallbacks().onChatItem?.({ session: "work", itemId: "image",
      payload: source === "attachment" ? chat("user", imagePath, "codex-user-client-image") : {
        type: "tool_activity", v: 1, activity: { id: "view-1", name: "Read", file: imagePath,
          label: "既読 image.jpg", commandTruncated: false, descriptionTruncated: false },
      } });
    await vi.waitFor(() => expect(thumbnailer).toHaveBeenCalledOnce());
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "work" }));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.filter((m) => m?.payload?.type === "image_available")).toHaveLength(0);
    expect([...(hub.actors.get("work")?.replayBuffer ?? [])].filter((event) => event.payload.type === "image_available"))
      .toHaveLength(0);
    hub.close();
  });

  // 履歴表示は rollout だけで完結する。App Server 購読（daemon 起動・resume・履歴スナップショット。
  // 巨大 thread では items/list の 3 秒 timeout 後に復旧接続へ進む）を待ってから rollout を開くと、
  // その間 iOS は「会話を読み込み中…」のまま止まって見える（2026-09-08 実障害）。
  test("rollout backfill は App Server 購読の完了を待たず、history-done を先に配信する", async () => {
    const { hub, writes, tails, getCallbacks, releaseSubscribe } =
      makeCodexStreamingHub({ holdSubscribe: true, model: "gpt-current" });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    // 購読は未解決のまま rollout tail が同期的に開く。
    expect(writes).toHaveLength(1);
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    const streamIds = () => received.flatMap((message) => message?.payload?.streamId ? [message.payload.streamId] : []);
    expect(streamIds()).toEqual(["codex-turn-1", HISTORY_DONE_STREAM_ID]);

    // snapshot 待ちの間: live 通知は buffer、EOF 以降の rollout 追記は backfill 経路で配信する。
    getCallbacks().onChatItem?.({ session: "work", itemId: "history-item",
      payload: chat("assistant", "履歴", "codex-item-history-item") });
    getCallbacks().onChatItem?.({ session: "work", itemId: "live-item",
      payload: chat("assistant", "境界の新着", "codex-item-live-item") });
    writes[0]!(chat("assistant", "EOF 後の追記", "codex-turn-2"));
    const texts = () => received.flatMap((message) => message?.payload?.role === "assistant"
      ? [message.payload.text] : []);
    expect(texts()).toEqual(["履歴", "EOF 後の追記"]);

    // snapshot 到着で境界照合: snapshot item は rollout 済みなので捨て、新着だけ flush して live へ。
    releaseSubscribe();
    await vi.waitFor(() => expect(texts()).toEqual(["履歴", "EOF 後の追記", "境界の新着"]));
    expect(received.flatMap((message) =>
      message?.payload?.streamId === "pc:model" ? [message.payload.text] : [])).toEqual(["gpt-current"]);
    expect(tails[0]!.stopped).toBe(false);
    getCallbacks().onChatItem?.({ session: "work", itemId: "live-2",
      payload: chat("assistant", "live 本文", "codex-item-live-2") });
    writes[0]!(chat("assistant", "live 本文", "codex-turn-3")); // live 移行後の rollout 本文は無視。
    expect(texts()).toEqual(["履歴", "EOF 後の追記", "境界の新着", "live 本文"]);
    hub.close();
  });

  test("history-done 後に購読が不成立なら、同じ rollout tail のまま fallback-live へ降格する", async () => {
    const { hub, writes, tails, getCallbacks, releaseSubscribe } =
      makeCodexStreamingHub({ holdSubscribe: true, liveSubscribed: false });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    expect(writes).toHaveLength(1);
    writes[0]!(chat("assistant", "初期履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    // 降格前に届いた live item は rollout と同文を別 streamId で持ち得るので捨てる。
    getCallbacks().onChatItem?.({ session: "work", itemId: "partial-live",
      payload: chat("assistant", "初回ターンの新着", "codex-item-partial-live") });
    releaseSubscribe();
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("fallback-live"));
    writes[0]!(chat("assistant", "初回ターンの新着", "codex-turn-2"));
    expect(writes).toHaveLength(1); // 履歴を頭から二重再生する開き直しはしない。
    expect(tails[0]!.stopped).toBe(false);
    expect(received.filter((message) => message?.payload?.text === "初回ターンの新着")).toHaveLength(1);
    hub.close();
  });

  test("snapshot 待ちの間の接続断は同じ tail で即 fallback-live へ移行する", async () => {
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ holdSubscribe: true });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    getCallbacks().onDisconnect?.("work", new Error("closed"));
    expect(hub.actors.get("work")?.codexLive?.phase).toBe("fallback-live");
    writes[0]!(chat("assistant", "切断後の新着", "codex-turn-2"));
    expect(writes).toHaveLength(1);
    expect(received.filter((message) => message?.payload?.text === "切断後の新着")).toHaveLength(1);
    hub.close();
  });

  test("購読を先に開き、backfill 境界の item を欠落・重複なく live へ切り替える", async () => {
    const { hub, writes, tails, getCallbacks } = makeCodexStreamingHub();
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    getCallbacks().onChatItem?.({ session: "work", itemId: "history-item",
      payload: chat("assistant", "履歴", "codex-item-history-item") });
    getCallbacks().onChatItem?.({ session: "work", itemId: "live-item",
      payload: chat("assistant", "境界の新着", "codex-item-live-item") });
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    // snapshot 後の新着を rollout も EOF 前に取り込んだ場合は occurrence が重なる。
    writes[0]!(chat("assistant", "境界の新着", "codex-turn-2"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));

    const texts = received.flatMap((message) => message?.payload?.role === "assistant"
      ? [message.payload.text] : []);
    expect(texts).toEqual(["履歴", "境界の新着"]);
    // 本文は App Server へ切り替えるが、rollout は lifecycle の副監視として残す。
    expect(tails[0]!.stopped).toBe(false);

    getCallbacks().onChatItem?.({ session: "work", itemId: "live-2",
      payload: chat("assistant", "TUI からの turn", "codex-item-live-2") });
    getCallbacks().onModel?.("work", "gpt-one-source");
    writes[0]!(chat("system", "gpt-one-source", "pc:model")); // stop と競合しても rollout marker は無視。
    expect(received.filter((message) => message?.payload?.text === "TUI からの turn")).toHaveLength(1);
    expect(received.filter((message) => message?.payload?.text === "gpt-one-source")).toHaveLength(1);
  });

  // 強制完了（停滞）でも codex の二重表示打ち消しを迂回しない。rollout(履歴) と
  // app-server(live) が同じ発話を表すため、境界後の replay を素通しすると重複する。
  test("codex は強制完了でも履歴と live の二重表示を打ち消す", async () => {
    vi.useFakeTimers();
    try {
      const { hub, writes, getCallbacks } = makeCodexStreamingHub();
      const a = {}, ar: any[] = [];
      subscribe(hub, a, ar);
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(1);
      writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));

      // 2 人目は buffer 範囲外の afterSeq で backfill 経路に入る。
      const b = {}, br: any[] = [];
      subscribe(hub, b, br, { afterSeq: 999 });
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(2);
      br.length = 0;

      // 境界後の live 発話（backfilling 中なので B へは配信されず replayBuffer に載る）と、
      // 同じ発話を B の履歴 tail も rollout 由来で配信する。
      getCallbacks().onChatItem?.({ session: "work", itemId: "dup",
        payload: chat("assistant", "重複候補", "codex-item-dup") });
      writes[1]!(chat("assistant", "重複候補", "codex-turn-dup"));

      // センチネルは来ないまま停滞 → 強制完了。
      await vi.advanceTimersByTimeAsync(15_000);

      expect(br.filter((message) => message?.payload?.text === "重複候補")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("snapshot 前の同文履歴だけでは snapshot 後の正当な再投稿を除外しない", async () => {
    const { hub, writes, getCallbacks } = makeCodexStreamingHub();
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    getCallbacks().onChatItem?.({ session: "work", itemId: "live-same-text",
      payload: chat("assistant", "履歴", "codex-item-live-same-text") });
    writes[0]!(chat("assistant", "履歴", "codex-turn-history"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));

    expect(received.filter((message) => message?.payload?.text === "履歴")).toHaveLength(2);
  });

  // 失敗・中断の注記（codex-turn-end-notice, 2026-10-23）。旧 host は出していなかったので、端末の
  // キャッシュは起点より前の注記の streamId を知らない。起点より前を新着として配ると、古い中断・失敗が
  // 末尾にまとめて並ぶ（独立レビューで再現）。
  describe("失敗・中断の注記（codex-turn-end-notice）", () => {
    const interruptedFromRollout = (turnId: string) =>
      codexRolloutSystemNotice({ type: "turn_aborted", turn_id: turnId, reason: "interrupted" })!;
    const interruptedFromLive = (turnId: string) =>
      codexAppServerSystemNotice("turn/completed", {
        threadId: "thread-1", turn: { id: turnId, status: "interrupted" },
      })!;
    const noticeStreamIds = (messages: any[]): string[] => messages.flatMap((message) =>
      message?.type === "conversation_event" && message.payload?.type === "chat_output" &&
        message.payload.streamId.startsWith("codex-notice-")
        ? [message.payload.streamId]
        : []);

    test("差分購読の後に App Server が切断されても、再走査は共有 tail と同じ起点から読む", async () => {
      const { hub, writes, tails, getCallbacks } = makeCodexStreamingHub();
      const client = {}, received: any[] = [];
      subscribe(hub, client, received, { newerThanMs: 5_000 });
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(tails[0]!.openedNewerThanMs).toBe(5_000);
      writes[0]!(chat("assistant", "境界後の応答", "codex-item-new"));
      writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));

      getCallbacks().onDisconnect?.("work", new Error("closed"));
      expect(writes).toHaveLength(2);
      expect(tails[0]!.stopped).toBe(true);
      // 起点より前の行（端末のキャッシュに無い注記を含む）は再走査でも出さない。
      expect(tails[1]!.openedNewerThanMs).toBe(5_000);
      // 同じ範囲の配信済み本文は読み飛ばし、切断後に増えた行だけを配る。
      received.length = 0;
      writes[1]!(chat("assistant", "境界後の応答", "codex-turn-1"));
      writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      const interrupted = interruptedFromRollout("turn-after-disconnect");
      writes[1]!(interrupted.payload);
      expect(received.flatMap((message) =>
        message?.type === "conversation_event" && message.payload?.type === "chat_output" &&
          !message.payload.streamId.startsWith("pc:")
          ? [message.payload.text]
          : [])).toEqual(["⏹️ 中断しました"]);
      hub.close();
    });

    test("履歴に前の中断があっても、backfill 中に届いた新しい中断を配信済み扱いにしない", async () => {
      const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({ holdSubscribe: true });
      const client = {}, received: any[] = [];
      subscribe(hub, client, received);
      expect(writes).toHaveLength(1);
      const previous = interruptedFromRollout("turn-old");
      writes[0]!(previous.payload);
      writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      // snapshot 待ちの間に新しい turn が中断された（live 通知は buffer される）。本文は前の中断と同じ。
      const next = interruptedFromLive("turn-new");
      expect(next.payload.text).toBe(previous.payload.text);
      getCallbacks().onChatItem?.({ session: "work", itemId: next.itemId, payload: next.payload });
      releaseSubscribe();
      await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));
      // live へ移った後に届いた rollout の同じ中断は読まない（live が一次ソース）。
      writes[0]!(interruptedFromRollout("turn-new").payload);

      expect(noticeStreamIds(received)).toEqual([previous.payload.streamId, next.payload.streamId]);
      hub.close();
    });

    test("backfill 中に rollout と live の両方から届いた同じ中断は 1 回だけ配る", async () => {
      const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({ holdSubscribe: true });
      const client = {}, received: any[] = [];
      subscribe(hub, client, received);
      writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      const live = interruptedFromLive("turn-1");
      getCallbacks().onChatItem?.({ session: "work", itemId: live.itemId, payload: live.payload });
      // EOF の後に rollout へ追記された同じ中断は、snapshot 待ちの backfill 経路で先に配られる。
      writes[0]!(interruptedFromRollout("turn-1").payload);
      releaseSubscribe();
      await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));

      expect(noticeStreamIds(received)).toEqual([live.payload.streamId]);
      hub.close();
    });

    test("2 台目の端末の履歴取得中に起きた中断を、履歴にある前の中断と取り違えずに届ける", async () => {
      const { hub, writes, getCallbacks } = makeCodexStreamingHub();
      const a = {}, ar: any[] = [];
      subscribe(hub, a, ar);
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
      await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));

      // 2 台目は buffer 範囲外の afterSeq で履歴（rollout）から読み直す。
      const b = {}, br: any[] = [];
      subscribe(hub, b, br, { afterSeq: 999 });
      await vi.waitFor(() => expect(writes).toHaveLength(2));
      const previous = interruptedFromRollout("turn-old");
      writes[1]!(previous.payload);
      // 2 台目の履歴取得中に新しい turn が中断された（live。2 台目へは取得後の replay で届く）。
      const next = interruptedFromLive("turn-new");
      getCallbacks().onChatItem?.({ session: "work", itemId: next.itemId, payload: next.payload });
      writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));

      expect(noticeStreamIds(br)).toEqual([previous.payload.streamId, next.payload.streamId]);
      expect(noticeStreamIds(ar)).toEqual([next.payload.streamId]);
      hub.close();
    });
  });

  test("App Server 不達時は rollout を history 後も tail し、model marker は通す", async () => {
    const { hub, writes, tails } = makeCodexStreamingHub({ subscribeFails: true });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    writes[0]!(chat("assistant", "fallback live", "codex-turn-2"));
    // fallback 中は rollout の turn_context が実際に使うモデルの唯一の記録。同値は 1 回。
    writes[0]!(chat("system", "gpt-fallback", "pc:model"));
    writes[0]!(chat("system", "gpt-fallback", "pc:model"));
    // token 系 marker は App Server の tokenUsage と意味が違うので従来どおり混ぜない。
    writes[0]!(chat("system", "123", "pc:context"));

    expect(tails[0]!.stopped).toBe(false);
    expect(received.filter((message) => message?.payload?.text === "fallback live")).toHaveLength(1);
    expect(received.filter((message) => message?.payload?.text === "gpt-fallback")).toHaveLength(1);
    expect(received.filter((message) => message?.payload?.streamId === "pc:context")).toHaveLength(0);
  });

  // 会話を開いていない間の /model・設定変更は thread/settings/updated が誰にも届かない。
  // 購読時の thread モデル（thread/resume 応答）を backfill 完了後に配信して開き直しで揃える。
  test("購読時の thread モデルを backfill 後に配信し、同値の marker は経路をまたいで 1 回に畳む", async () => {
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ model: "gpt-current" });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const models = () => received.flatMap((message) =>
      message?.payload?.streamId === "pc:model" ? [message.payload.text] : []);

    writes[0]!(chat("system", "gpt-old", "pc:model")); // 履歴の turn_context（最後の turn は旧モデル）
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(models()).toEqual(["gpt-old", "gpt-current"]);

    // live 中: 新 turn の turn_context は通し、App Server 通知と同値なら畳む。
    writes[0]!(chat("system", "gpt-current", "pc:model"));
    expect(models()).toEqual(["gpt-old", "gpt-current"]);
    getCallbacks().onModel?.("work", "gpt-new");
    writes[0]!(chat("system", "gpt-new", "pc:model"));
    expect(models()).toEqual(["gpt-old", "gpt-current", "gpt-new"]);
    writes[0]!(chat("system", "gpt-turn", "pc:model"));
    expect(models()).toEqual(["gpt-old", "gpt-current", "gpt-new", "gpt-turn"]);

    // 後から加わった client の履歴には turn を伴わない設定変更が無い。現在モデルを最後に添える。
    const late = {}, lateReceived: any[] = [];
    subscribe(hub, late, lateReceived);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!(chat("system", "gpt-old", "pc:model"));
    writes[1]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    const historyDoneIndex = lateReceived.findIndex((message) => message?.payload?.streamId === HISTORY_DONE_STREAM_ID);
    const lastModelIndex = lateReceived.findLastIndex((message) => message?.payload?.streamId === "pc:model");
    expect(historyDoneIndex).toBeGreaterThanOrEqual(0);
    expect(lastModelIndex).toBeGreaterThan(historyDoneIndex);
    expect(lateReceived[lastModelIndex]).toMatchObject({ type: "conversation_event", serverSeq: 0,
      payload: { streamId: "pc:model", text: "gpt-turn" } });
  });

  test("切断後の rollout 再走査は途中の旧モデルを配らず、走査完了時に最新値だけを 1 回配る", async () => {
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ model: "gpt-current" });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const models = () => received.flatMap((message) =>
      message?.payload?.streamId === "pc:model" ? [message.payload.text] : []);
    writes[0]!(chat("system", "gpt-old", "pc:model"));
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(models()).toEqual(["gpt-old", "gpt-current"]);

    getCallbacks().onDisconnect?.("work", new Error("closed"));
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    // 再走査: 旧 turn の marker → 履歴 → 切断中に進んだ新 turn の marker → EOF。
    writes[1]!(chat("system", "gpt-old", "pc:model"));
    writes[1]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[1]!(chat("system", "gpt-current", "pc:model"));
    writes[1]!(chat("system", "gpt-rescan-latest", "pc:model"));
    expect(models()).toEqual(["gpt-old", "gpt-current"]); // 走査中は配らない
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(models()).toEqual(["gpt-old", "gpt-current", "gpt-rescan-latest"]);
    // fallback-live に入った後の turn_context はそのまま通す（同値は畳む）。
    writes[1]!(chat("system", "gpt-rescan-latest", "pc:model"));
    writes[1]!(chat("system", "gpt-after", "pc:model"));
    expect(models()).toEqual(["gpt-old", "gpt-current", "gpt-rescan-latest", "gpt-after"]);
  });

  test("旧 App Server（購読時モデル不明）は購読時配信をしない", async () => {
    const { hub, writes } = makeCodexStreamingHub({ model: null });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "gpt-old", "pc:model"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(received.flatMap((message) =>
      message?.payload?.streamId === "pc:model" ? [message.payload.text] : [])).toEqual(["gpt-old"]);
  });

  test("未materialize threadは rollout を history 後も tail して初回turnをライブ反映する", async () => {
    const { hub, writes, tails, getCallbacks } =
      makeCodexStreamingHub({ liveSubscribed: false });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);

    // liveSubscribed:false の解決前に届いて buffer された item も、fallback 確定時に
    // rollout と別 streamId で再放出しない。
    getCallbacks().onChatItem?.({ session: "work", itemId: "partial-live",
      payload: chat("assistant", "初回ターンの新着", "codex-item-partial-live") });
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("assistant", "初期履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    writes[0]!(chat("assistant", "初回ターンの新着", "codex-turn-2"));

    expect(tails[0]!.stopped).toBe(false);
    expect(received.filter((message) => message?.payload?.text === "初回ターンの新着"))
      .toHaveLength(1);
  });

  test("通常live移行後もrollout task_completeでApp Server完了通知の欠落を自己修復する", async () => {
    const {
      hub,
      writes,
      lifecycleWrites,
      tails,
      reconcileCompletedTurn,
      getCallbacks,
    } = makeCodexStreamingHub();
    const client = {};
    subscribe(hub, client, []);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(tails[0]!.stopped).toBe(false);

    getCallbacks().onProcessing?.("work", "active");
    expect(hub.processingSessionNames).toEqual(["work"]);

    lifecycleWrites[0]?.({ state: "done", turnId: "turn-1" });

    expect(reconcileCompletedTurn).toHaveBeenCalledWith("work", "turn-1");
    expect(hub.processingSessionNames).toEqual([]);
  });

  test("処理中の会話があれば、取り残された herdr サーバーを止めない理由を返す", async () => {
    const { hub, writes, lifecycleWrites, getCallbacks } = makeCodexStreamingHub();
    subscribe(hub, {}, []);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(hub.herdrServerStopBlocker(["work", "unknown"])).toBeNull();

    getCallbacks().onProcessing?.("work", "active");
    expect(hub.herdrServerStopBlocker(["work"])).toBe("会話 work が処理中の");
    expect(hub.herdrServerStopBlocker(["other"])).toBeNull();

    lifecycleWrites[0]?.({ state: "done", turnId: "turn-1" });
    expect(hub.herdrServerStopBlocker(["work"])).toBeNull();

    // ターンが終わっても、まだ流していない送信待ちがあれば止めない。
    const actor = (hub as any).actors.get("work");
    actor.chatQueue.push({} as never);
    expect(hub.herdrServerStopBlocker(["work"])).toBe("会話 work に送信待ちがある");
    actor.chatQueue.length = 0;
  });

  test("tool_activity は backfill 中の live 側を捨て、live 配信後の再走査で重複しない", async () => {
    const toolCard = (id: string, command: string): ControlMessage =>
      toolActivityMessage(codexCommandActivity(id, command));
    const { hub, writes, getCallbacks } = makeCodexStreamingHub();
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    // backfill 中: rollout 由来のカードは配信、live item 由来は捨てる（rollout が履歴の正）。
    writes[0]!(toolCard("call_a", "ls"));
    getCallbacks().onChatItem?.({ session: "work", itemId: "exec-a#tool-0",
      payload: toolCard("exec-a", "ls") });
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    const toolsOf = (messages: any[]) => messages.flatMap((message) =>
      message?.payload?.type === "tool_activity" ? [message.payload.activity.id] : []);
    expect(toolsOf(received)).toEqual(["call_a"]);

    // live: 新しい item のカードは配信する。
    getCallbacks().onChatItem?.({ session: "work", itemId: "exec-b#tool-0",
      payload: toolCard("exec-b", "pwd") });
    expect(toolsOf(received)).toEqual(["call_a", "exec-b"]);

    // 接続断 fallback の再走査: 既配信カード（backfill 分 + live 分）は同一キーの
    // occurrence として除外し、切断中の新カードだけ配信する。
    getCallbacks().onDisconnect?.("work", new Error("closed"));
    expect(writes).toHaveLength(2);
    writes[1]!(toolCard("call_a", "ls"));
    writes[1]!(toolCard("call_b", "pwd"));
    writes[1]!(toolCard("call_c", "npm test"));
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(toolsOf(received)).toEqual(["call_a", "exec-b", "call_c"]);
  });

  test("live へ切り替わるまでに終わったコマンドのカードは、切り替わった後に読んだ rollout の行で補う", async () => {
    const card = (id: string, command: string): ControlMessage => toolActivityMessage(codexCommandActivity(id, command));
    const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({
      holdSubscribe: true,
      // 購読が成立する前に終わったものは完了の通知が来ず、購読の応答にだけ入っている。
      snapshot: { itemIds: new Set(["exec-0"]), contentCounts: new Map(), toolIds: new Set(["exec-0"]) },
    });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    getCallbacks().onChatItem?.({ session: "work", itemId: "exec-a#tool-0", payload: card("exec-a", "npm test") });
    releaseSubscribe();
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));
    writes[0]!(card("exec-0", "npm ci"));
    writes[0]!(card("exec-a", "npm test"));
    getCallbacks().onChatItem?.({ session: "work", itemId: "exec-b#tool-0", payload: card("exec-b", "ls") });
    writes[0]!(card("exec-b", "ls")); // live で配ったものは、rollout から重ねて配らない。
    expect(received.flatMap((message) => message?.payload?.type === "tool_activity" ? [message.payload.activity.id] : []))
      .toEqual(["exec-0", "exec-a", "exec-b"]);
    hub.close();
  });

  test("live へ切り替わるまでに断られたコマンドは、rollout の行の番号が合わなくても出す（codex-auto-review）", async () => {
    const card = (id: string, command: string): ControlMessage => toolActivityMessage({
      ...codexCommandActivity(id, command), label: `実行 ${command}`, denial: "auto-review" });
    const { hub, writes, getCallbacks, releaseSubscribe } = makeCodexStreamingHub({ holdSubscribe: true });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    writes[0]!(card("codex-refused-earlier", "touch /b")); // 前のターンで断られた、同じコマンド。
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    for (const [id, command] of [["codex-refused-a", "touch /a"], ["codex-refused-b", "touch /b"]] as const) {
      getCallbacks().onChatItem?.({ session: "work", itemId: `${id}#tool-0`, payload: card(id, command) });
    }
    writes[0]!(card("codex-refused-a", "touch /a")); // もう読めたものは、重ねて出さない。
    releaseSubscribe();
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));
    // 2 つ以上のコマンドを呼ぶスクリプトは、どれが断られたか記録に無いので、全体のカードになる。
    writes[0]!(card("codex-refused-script", "ls\ntouch /b"));
    expect(received.flatMap((message) => message?.payload?.type === "tool_activity" ? [message.payload.activity.id] : []))
      .toEqual(["codex-refused-earlier", "codex-refused-a", "codex-refused-b"]);
    hub.close();
  });

  test("Codex subagent_node は backfill 境界を越えて workflow UI へ配信する", async () => {
    const node = (status: "running" | "completed"): ControlMessage => ({
      type: "subagent_node",
      v: 2,
      node: {
        nodeId: "thread-child", toolUseId: "collab-spawn", parentNodeId: "root",
        agentType: "explorer", label: "調査", depth: 1, status, ts: 1_000,
      },
    });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub();
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    // subscribe 直後の spawn は backfill 完了まで保持し、rollout に存在しない ephemeral
    // workflow event として境界 flush で必ず配信する。
    getCallbacks().onChatItem?.({
      session: "work", itemId: "subagent:thread-child:0", payload: node("running"),
    });
    expect(received.some((message) => message?.payload?.type === "subagent_node")).toBe(false);
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));

    getCallbacks().onChatItem?.({
      session: "work", itemId: "subagent:thread-child:1", payload: node("completed"),
    });
    expect(received.flatMap((message) =>
      message?.payload?.type === "subagent_node" ? [message.payload.node.status] : []
    )).toEqual(["running", "completed"]);
  });

  test("接続断 fallback の再走査は既配信本文を occurrence 単位で除外する", async () => {
    const { hub, writes, getCallbacks } = makeCodexStreamingHub();
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    getCallbacks().onChatItem?.({ session: "work", itemId: "live-1",
      payload: chat("assistant", "同じ本文", "codex-item-live-1") });
    getCallbacks().onDisconnect?.("work", new Error("closed"));
    expect(writes).toHaveLength(2);

    writes[1]!(chat("assistant", "履歴", "codex-turn-1"));
    writes[1]!(chat("assistant", "同じ本文", "codex-turn-2"));
    writes[1]!(chat("assistant", "切断中の新着", "codex-turn-3"));
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    expect(received.filter((message) => message?.payload?.text === "同じ本文")).toHaveLength(1);
    expect(received.filter((message) => message?.payload?.text === "切断中の新着")).toHaveLength(1);
  });
});

describe("SessionHub Codex の発話の印での配送確定（codex-echo-settle）", () => {
  const chat = (role: "user" | "assistant" | "system", text: string, streamId: string): ControlMessage =>
    ({ type: "chat_output", v: 1, streamId, role, text, eof: true });
  const turn = (id: string, clientUserMessageId: string, text: string) => ({
    type: "codex_turn_submit", id, session: "work", text, clientUserMessageId,
    effort: null, sandbox: null, threadId: "thread-1", cwd: "/tmp/work",
  });
  const timedOut = (): Error => new Error("Codex App Server request timed out: turn/start");
  const results = (received: any[]): any[] => received.filter((message) => message?.type === "codex_turn_result");
  const held = (clientMessageId: string) => expect.objectContaining({
    type: "pending_message_state", session: "work", kind: "codex", clientMessageId, state: "held",
  });

  test("turn/start の応答が時間切れでも、rollout に発話の印が出たら配送済みにして、待たせていた次の送信を流す", async () => {
    // 2026-12-14 実機: 応答待ちが時間切れで届いたか不明になり、その約 0.5 秒後に発話が rollout へ書かれた。
    // アプリは同じ印で先の発話を送信済みにするので、hub が自分で解かないと次の送信が「送信待ち」のまま残る。
    const receiptsPath = path.join(makeTempDir("hub-codex-echo-settle"), "receipts.json");
    let callbacks: () => CodexNativeTurnControllerOptions = () => { throw new Error("not ready"); };
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>(async (options) => {
      if (options.clientUserMessageId !== "id-a") return "turn-2";
      // 実物は、応答しなかった接続を捨てて rollout の読み取りへ切り替えてから失敗を返す。
      callbacks().onDisconnect?.("work", timedOut());
      throw timedOut();
    });
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ startTurn, chatReceiptsPath: receiptsPath });
    callbacks = getCallbacks;
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    await vi.waitFor(() => expect(hub.actors.get("work")?.codexLive?.phase).toBe("live"));

    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    await vi.waitFor(() => expect(results(received)).toContainEqual(expect.objectContaining({ id: "one", status: "failed" })));
    expect(writes).toHaveLength(2);
    hub.handleClientMessage(client, JSON.stringify(turn("two", "id-b", "次の発話")));
    await Promise.resolve();
    // 先頭が届いたか不明の間は、次の送信を始めない。
    expect(startTurn).toHaveBeenCalledOnce();
    expect(received).toContainEqual(held("id-b"));

    // 同じ本文でも、この送信の ID が付いていない発話は証拠にしない。
    writes[1]!(chat("user", "先の発話", "codex-item-other"));
    writes[1]!(chat("user", "先の発話", "codex-user-someone-else"));
    writes[1]!(chat("assistant", "先の発話", "codex-user-id-a"));
    writes[1]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    await Promise.resolve();
    expect(startTurn).toHaveBeenCalledOnce();
    expect([...hub.actors.get("work")!.uncertainCodexMessages.keys()]).toEqual(["id-a"]);

    writes[1]!(chat("user", "先の発話", "codex-user-id-a"));
    await vi.waitFor(() => expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
    expect(startTurn.mock.calls.map((call) => call[0].text)).toEqual(["先の発話", "次の発話"]);
    expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { deliveredCodex: ["id-a", "id-b"], startingCodex: [], queuedCodex: [], codexOrder: [] } },
    });
    // 配送済みになった先の発話は、同じ ID の再送を重複として返す（二重に届けない）。
    hub.handleClientMessage(client, JSON.stringify({ ...turn("again", "id-a", "先の発話"), explicitRetry: true }));
    expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "again", status: "duplicate" });
    expect(startTurn).toHaveBeenCalledTimes(2);
    hub.close();
  });

  test("開始の結果を待つ間に App Server が発話の印を知らせていたら、応答の時間切れを失敗にしない", async () => {
    let fail: (error: Error) => void = () => {};
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>()
      .mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue("turn-2");
    const { hub, writes, getCallbacks } = makeCodexStreamingHub({ startTurn });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));

    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    hub.handleClientMessage(client, JSON.stringify(turn("two", "id-b", "次の発話")));
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    getCallbacks().onChatItem?.({ session: "work", itemId: "item-1", payload: chat("user", "先の発話", "codex-user-id-a") });
    fail(timedOut());

    await vi.waitFor(() => expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
    expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "one", status: "started" });
    expect(results(received).filter((result) => result.status === "failed")).toEqual([]);
    // 届いている発話に「開始失敗」の注記を出さない。
    expect(received.filter((message) => message?.type === "conversation_event" &&
      String(message.payload?.streamId).startsWith("codex-turn-error-"))).toEqual([]);
    const actor = hub.actors.get("work")!;
    expect(actor.uncertainCodexMessages.size).toBe(0);
    expect(actor.echoedCodexMessageIds.size).toBe(0);
    expect(actor.codexOrder).toEqual([]);
    hub.close();
  });

  test("印を見ていた送信が失敗で返ったとき、購読者も待っている送信も無ければ接続を畳む（失敗の経路と同じ）", async () => {
    let fail: (error: Error) => void = () => {};
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>(() =>
      new Promise<string>((_resolve, reject) => { fail = reject; }));
    const { hub, controller, getCallbacks } = makeCodexStreamingHub({ startTurn });
    const client = {}, received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    getCallbacks().onChatItem?.({ session: "work", itemId: "item-1", payload: chat("user", "先の発話", "codex-user-id-a") });
    expect(controller.closeSession).not.toHaveBeenCalled();
    fail(timedOut());
    await vi.waitFor(() => expect(results(received)).toEqual([{ type: "codex_turn_result", id: "one", status: "started" }]));
    expect(controller.closeSession).toHaveBeenCalledWith("work");
    hub.close();
  });

  test("購読者がいなくても、App Server が知らせた発話の印で届いたか不明の送信を解く", async () => {
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>()
      .mockRejectedValueOnce(timedOut()).mockResolvedValue("turn-2");
    const now = { value: 5_000 };
    const { hub, getCallbacks } = makeCodexStreamingHub({ startTurn, nowMs: () => now.value });
    const client = {}, received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    await vi.waitFor(() => expect(results(received)).toContainEqual(expect.objectContaining({ id: "one", status: "failed" })));
    hub.handleClientMessage(client, JSON.stringify(turn("two", "id-b", "次の発話")));
    await Promise.resolve();
    expect(startTurn).toHaveBeenCalledOnce();
    const actor = hub.actors.get("work")!;
    expect(actor.codexActivityAtMs).toBeUndefined();

    now.value = 60_000;
    getCallbacks().onChatItem?.({ session: "work", itemId: "item-1", payload: chat("user", "先の発話", "codex-user-id-a") });
    // 会話の動きの時刻は、印を見た時刻（60 秒）ではなく、先の発話の開始を頼んだ時刻（5 秒）で進める。
    expect(actor.codexActivityAtMs).toBe(5_000);
    expect(actor.uncertainCodexSubmittedAtMs.size).toBe(0);
    await vi.waitFor(() => expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
    expect(startTurn.mock.calls.map((call) => call[0].text)).toEqual(["先の発話", "次の発話"]);
    expect(actor.codexActivityAtMs).toBe(60_000);
    hub.close();
  });

  test("hub の再起動で復元した届いたか不明の送信は、会話を開いたときの履歴の印で解き、先の発話を送り直さない", async () => {
    const first = turn("old", "codex-first", "先の発話");
    const second = { ...turn("second", "codex-second", "次の発話"), approvalPolicy: "on-request" };
    const receiptsPath = path.join(makeTempDir("hub-codex-echo-restored"), "receipts.json");
    fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, sessions: { work: {
      delivered: [], queued: [], injecting: [], chatOrder: [], deliveredCodex: [],
      queuedCodex: [second], startingCodex: [first],
      codexOrder: [first.clientUserMessageId, second.clientUserMessageId],
    } } }));
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>(async () => "turn-2");
    const { hub, writes } = makeCodexStreamingHub({ startTurn, chatReceiptsPath: receiptsPath });
    hub.restoreChatReceipts();
    await Promise.resolve();
    expect(startTurn).not.toHaveBeenCalled();

    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    // 履歴の読み込み（backfill）の途中でも、印を見た時点で解く。
    writes[0]!(chat("user", "先の発話", "codex-user-codex-first"));
    // 復元した送信は開始を頼んだ時刻が分からないので、会話の動きの時刻を進めない。
    expect(hub.actors.get("work")?.codexActivityAtMs).toBeUndefined();
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    expect(startTurn.mock.calls[0]![0]).toMatchObject({
      text: "次の発話", clientUserMessageId: "codex-second", approvalPolicy: "on-request",
    });
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(receiptsPath, "utf8"))).toMatchObject({
      sessions: { work: { deliveredCodex: ["codex-first", "codex-second"], startingCodex: [], queuedCodex: [], codexOrder: [] } },
    }));
    hub.close();
  });

  test("あとから加わった client 向けの履歴の読み直しに出た印でも解く", async () => {
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>()
      .mockRejectedValueOnce(timedOut()).mockResolvedValue("turn-2");
    const { hub, writes } = makeCodexStreamingHub({ startTurn });
    const client = {}, received: any[] = [];
    subscribe(hub, client, received);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    await vi.waitFor(() => expect(results(received)).toContainEqual(expect.objectContaining({ id: "one", status: "failed" })));
    hub.handleClientMessage(client, JSON.stringify(turn("two", "id-b", "次の発話")));
    await Promise.resolve();
    expect(startTurn).toHaveBeenCalledOnce();

    const late = {}, lateReceived: any[] = [];
    subscribe(hub, late, lateReceived);
    expect(writes).toHaveLength(2);
    writes[1]!(chat("user", "先の発話", "codex-user-id-a"));
    await vi.waitFor(() => expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
    expect(startTurn).toHaveBeenCalledTimes(2);
    hub.close();
  });

  test("履歴のページの読み取りに出た印でも解く（渡すページに載らない古い行でもよい）", async () => {
    const startTurn = vi.fn<CodexTurnControllerRuntime["startTurn"]>()
      .mockRejectedValueOnce(timedOut()).mockResolvedValue("turn-2");
    const { hub, writes } = makeCodexStreamingHub({ startTurn });
    const client = {}, received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify(turn("one", "id-a", "先の発話")));
    await vi.waitFor(() => expect(results(received)).toContainEqual(expect.objectContaining({ id: "one", status: "failed" })));
    hub.handleClientMessage(client, JSON.stringify(turn("two", "id-b", "次の発話")));
    await Promise.resolve();
    expect(startTurn).toHaveBeenCalledOnce();

    hub.handleClientMessage(client, JSON.stringify({
      type: "conversation_history_page_request", id: "page", session: "work", limit: 1,
    }));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    writes[0]!(chat("user", "先の発話", "codex-user-id-a"));
    writes[0]!(chat("assistant", "返事", "codex-item-answer"));
    writes[0]!(chat("system", "", HISTORY_DONE_STREAM_ID));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      type: "conversation_history_page_response", id: "page",
    })));
    await vi.waitFor(() => expect(results(received)).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
    expect(startTurn.mock.calls.map((call) => call[0].text)).toEqual(["先の発話", "次の発話"]);
    hub.close();
  });
});

describe("usage-limit-wait: 制限待ちの見張り（武装 / push / reaper 保護 / 解除）", () => {
  type Lifecycle = (event: { kind: "interrupted" | "api_error" | "turn_start"; atMs: number; errorKind?: string | null }) => void;
  type WaitState = { kind: "waiting"; resumeAt: string | null } | { kind: "resuming" } | { kind: "needs_enter" } | { kind: "stopped" };

  function makeWaitHub(initialNow = 100) {
    let now = initialNow;
    const log = vi.fn();
    const notify = vi.fn();
    const metadataStore = makeTempStore();
    metadataStore.put({ name: "cs-work", cwd: "/tmp/work", createdAt: 0, providerSessionId: "provider-1" });
    const heartbeatDir = makeTempDir("session-hub-usage-limit");
    const lifecycles: Lifecycle[] = [];
    let onWait: ((state: WaitState | null) => void) | undefined;
    let pollMs: (() => number) | undefined;
    let pumpStarts = 0;
    let pumpStops = 0;
    // reaper の tick で tmux が「work」を生存（claude 稼働中）として返す runner。
    const runner = async (args: string[]) => {
      if (args[0] === "ls") return ok("cs-work\n");
      if (args[0] === "list-clients") return ok("");
      if (args[0] === "display-message") return ok("claude\n");
      return ok("");
    };
    const hub = new SessionHub({
      runner, heartbeatDir, metadataStore, timeoutSeconds: 1800,
      now: () => now, nowMs: () => now * 1000 + 250, log,
      tailFactory: (_write, _codex, onClaudeTurnLifecycle) => {
        if (onClaudeTurnLifecycle !== undefined) lifecycles.push(onClaudeTurnLifecycle as Lifecycle);
        return { open() {}, stop() {} };
      },
      previewPumpFactory: (_write, _onMode, pollIntervalMs, onUsageLimitWait) => {
        pollMs = pollIntervalMs;
        onWait = onUsageLimitWait as ((state: WaitState | null) => void) | undefined;
        return { start() { pumpStarts += 1; }, stop() { pumpStops += 1; } };
      },
      usageLimitNotify: notify,
    });
    return {
      hub, heartbeatDir, log, notify, lifecycles,
      setNow: (value: number) => { now = value; },
      onWait: () => onWait!, pollMs: () => pollMs!,
      pumps: () => ({ starts: pumpStarts, stops: pumpStops }),
    };
  }

  function subscribeWork(hub: SessionHub, client: object): unknown[] {
    const received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "cs-work", preview: true }));
    return received;
  }

  test("待機表示を観測した見張りは 12 時間で上限解除される", () => {
    vi.useFakeTimers();
    try {
      const h = makeWaitHub();
      const client = {};
      subscribeWork(h.hub, client);
      h.hub.handleRelayMessage({ type: "session_processing", session: "cs-work", state: "active" });
      h.setNow(125);
      h.lifecycles[0]!({ kind: "api_error", atMs: 125_000, errorKind: "rate_limit" });
      const actor = h.hub.actors.get("cs-work")!;
      h.onWait()({ kind: "waiting", resumeAt: "3pm" });
      vi.advanceTimersByTime(12 * 60 * 60 * 1000 - 1);
      expect(actor.usageLimitWatch).not.toBeNull();
      vi.advanceTimersByTime(2);
      expect(actor.usageLimitWatch).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("直近の rate_limit で武装し、購読者が居なくても pump を保ち、遷移ごとに push・reaper から保護する", async () => {
    vi.useFakeTimers();
    const h = makeWaitHub();
    const client = {};
    subscribeWork(h.hub, client);
    const lifecycle = h.lifecycles[0]!;
    h.hub.handleRelayMessage({ type: "session_processing", session: "cs-work", state: "active" });
    h.setNow(125);
    // 現ターンの終端 = 使用量制限（rate_limit）。done へ写像しつつ見張りを武装する。
    lifecycle({ kind: "api_error", atMs: 125_000, errorKind: "rate_limit" });
    const actor = h.hub.actors.get("cs-work")!;
    expect(actor.processingSince).toBeNull();
    expect(actor.usageLimitWatch).not.toBeNull();
    expect(actor.usageLimitWatch?.state).toBeNull();
    // 前面購読がある間は 250ms（従来）。
    expect(h.pollMs()()).toBe(250);

    // 前面購読が外れても見張り中は pump を止めない（待機表示の未観測中は 5s）。
    h.hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "cs-work" }));
    expect(actor.subscribers.size).toBe(0);
    expect(h.pumps().stops).toBe(0);
    expect(h.pollMs()()).toBe(5000);

    // 待機フッターの観測 → push（購読者なし）。観測後も 5s ポーリング（数時間の静止画面を回すため）。
    h.onWait()({ kind: "waiting", resumeAt: "3:45pm" });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenLastCalledWith("cs-work", { kind: "waiting", resumeAt: "3:45pm" });
    expect(actor.usageLimitWatch?.state).toEqual({ kind: "waiting", resumeAt: "3:45pm" });
    expect(h.pollMs()()).toBe(5000);

    // 同じ状態の再通知は pump が抑えるが、hub 側は繰り返し到達（2 本目の rate_limit）で見張りを壊さない:
    // 観測済みの見張りは上限タイマーのまま（猶予タイマーへ差し替わると猶予発火で永久化する）。
    lifecycle({ kind: "api_error", atMs: 125_500, errorKind: "rate_limit" });
    expect(actor.usageLimitWatch?.state).toEqual({ kind: "waiting", resumeAt: "3:45pm" });
    vi.advanceTimersByTime(120_001);
    expect(actor.usageLimitWatch?.state).toEqual({ kind: "waiting", resumeAt: "3:45pm" });

    // reaper 保護: idle のまま 1800s 超えても tick が heartbeat を進める（kill 対象にならない）。
    h.setNow(125 + 1900);
    const tick = await h.hub.tick();
    expect(tick.killed).toEqual([]);
    expect(tick.reclaimed).toEqual([]);
    expect(readHeartbeat(h.heartbeatDir, "cs-work")?.ts).toBe(125 + 1900);
    expect(h.hub.actors.get("cs-work")).toBe(actor);

    // 処理へ戻った（自動再開）= 「再開した」を push し、見張りを畳む。
    h.hub.handleRelayMessage({ type: "session_processing", session: "cs-work", state: "active" });
    expect(h.notify).toHaveBeenLastCalledWith("cs-work", { kind: "resumed" });
    expect(actor.usageLimitWatch).toBeNull();
    // 見張りが無く購読者も居ないので pump は止まる。
    expect(h.pumps().stops).toBe(1);
    vi.useRealTimers();
  });

  test("履歴再生の古い rate_limit では武装せず、武装外の観測は push しない", () => {
    const h = makeWaitHub();
    const client = {};
    subscribeWork(h.hub, client);
    const lifecycle = h.lifecycles[0]!;
    // 1 時間前の終端マーカー（開き直しの履歴再生）。
    lifecycle({ kind: "api_error", atMs: 100_250 - 60 * 60 * 1000, errorKind: "rate_limit" });
    expect(h.hub.actors.get("cs-work")?.usageLimitWatch ?? null).toBeNull();
    // 前面購読の pump が待機行を拾っても、武装外なら push しない（前ターンの残存行の誤報を塞ぐ）。
    h.hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "cs-work" }));
    h.onWait()({ kind: "waiting", resumeAt: "3pm" });
    expect(h.notify).not.toHaveBeenCalled();
    // server_error（529）は武装しない。
    lifecycle({ kind: "api_error", atMs: 100_250 - 1000, errorKind: "server_error" });
    expect(h.hub.actors.get("cs-work")?.usageLimitWatch ?? null).toBeNull();
  });

  test("購読者が居る間は push せず、待機表示の消失は猶予後に畳む（過渡の 1 フレームでは畳まない / resuming からの消失は再開 push）", () => {
    vi.useFakeTimers();
    try {
      const h = makeWaitHub();
      const client = {};
      subscribeWork(h.hub, client);
      const lifecycle = h.lifecycles[0]!;
      h.hub.handleRelayMessage({ type: "session_processing", session: "cs-work", state: "active" });
      h.setNow(125);
      lifecycle({ kind: "api_error", atMs: 125_000, errorKind: "rate_limit" });
      const actor = h.hub.actors.get("cs-work")!;
      // 前面で見ている（購読者あり）→ push なし。状態は記録する。
      h.onWait()({ kind: "needs_enter" });
      expect(h.notify).not.toHaveBeenCalled();
      expect(actor.usageLimitWatch?.state).toEqual({ kind: "needs_enter" });
      // 過渡フレームでフッターが 1 回写らなくても、猶予内に再観測すれば畳まない・再通知もしない。
      h.hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "cs-work" }));
      h.onWait()(null);
      expect(actor.usageLimitWatch).not.toBeNull();
      vi.advanceTimersByTime(10_000);
      h.onWait()({ kind: "needs_enter" });
      expect(h.notify).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(actor.usageLimitWatch).not.toBeNull();
      // 再開中 → 消失が猶予を超えて続く: 「再開した」を 1 回 push し、見張りは解除。
      h.onWait()({ kind: "resuming" });
      expect(h.notify).toHaveBeenCalledTimes(1);
      h.onWait()(null);
      expect(actor.usageLimitWatch).not.toBeNull();
      vi.advanceTimersByTime(30_000);
      expect(h.notify).toHaveBeenLastCalledWith("cs-work", { kind: "resumed" });
      expect(actor.usageLimitWatch).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SessionHub codex goal（codex-goal）", () => {
  test("codex_goal_submit を controller.goal へ渡し、結果を codex_goal_result で返す", async () => {
    const goalInfo = {
      threadId: "thread-1", objective: "ベンチ整備", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const goal = vi.fn(async (options: { action: string }) =>
      options.action === "clear" ? { goal: null, cleared: true } : { goal: goalInfo });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-goal"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({
        startTurn: vi.fn(async () => "turn-1"), goal, closeSession: vi.fn(), close: vi.fn(),
      }),
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "codex_goal_submit", id: "g1", session: "work", threadId: "thread-1", cwd: "/tmp/work",
      action: "set", objective: "ベンチ整備", status: "active",
    }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_goal_result", id: "g1", status: "ok", goal: goalInfo,
    }));
    expect(goal).toHaveBeenCalledWith({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", action: "set", objective: "ベンチ整備", status: "active",
    });
    hub.handleClientMessage(client, JSON.stringify({
      type: "codex_goal_submit", id: "g2", session: "work", threadId: "thread-1", cwd: "/tmp/work", action: "clear",
    }));
    await vi.waitFor(() => expect(received).toContainEqual({
      type: "codex_goal_result", id: "g2", status: "ok", cleared: true,
    }));
  });

  test("目標が active な会話は購読者ゼロで turn が終わっても thread 接続を畳まず、目標解除で畳む", async () => {
    let controllerOptions: CodexNativeTurnControllerOptions | null = null;
    const closeSession = vi.fn();
    let active = true;
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-goal-hold"), metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: (options) => {
        controllerOptions = options;
        return { startTurn: vi.fn(async () => "turn-1"), hasActiveGoal: () => active, closeSession, close: vi.fn() };
      },
    });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id: "one", session: "work", text: "run", clientUserMessageId: "client-1",
      effort: null, approvalPolicy: null, sandbox: null, threadId: "thread-1", cwd: "/tmp/work",
    }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "codex_turn_result", id: "one", status: "started" }));
    controllerOptions!.onProcessing?.("work", "done");
    expect(closeSession).not.toHaveBeenCalled();
    active = false;
    controllerOptions!.onGoal?.("work", null);
    expect(closeSession).toHaveBeenCalledWith("work");
  });
});

describe("SessionHub codex collaboration mode（pc:collab の配信）", () => {
  test("controller の onCollaborationMode を pc:collab として配り、後から加わった購読者にも backfill 完了時に添える", async () => {
    let controllerOptions: CodexNativeTurnControllerOptions | null = null;
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "codex", providerSessionId: "thread-1" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-collab"), metadataStore: store,
      timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: (options) => {
        controllerOptions = options;
        return { startTurn: vi.fn(async () => "turn-1"), closeSession: vi.fn(), close: vi.fn() };
      },
      // 履歴は空: open 即 history-done（共有 tail も後から加わった client の backfill も同じ）。
      tailFactory: (write) => ({
        open() {
          write({ type: "chat_output", v: 1, streamId: HISTORY_DONE_STREAM_ID, role: "system", text: "", eof: true });
        },
        stop() {},
      }),
    });
    const first = {}, firstReceived: unknown[] = [];
    hub.registerClient(first, (line) => firstReceived.push(decodeHubServerLine(line)));
    // turn を 1 回流して controller を作らせる。
    hub.handleClientMessage(first, JSON.stringify({
      type: "codex_turn_submit", id: "one", session: "work", text: "run", clientUserMessageId: "client-1",
      effort: null, approvalPolicy: null, sandbox: null, threadId: "thread-1", cwd: "/tmp/work",
    }));
    await vi.waitFor(() => expect(controllerOptions).not.toBeNull());
    hub.handleClientMessage(first, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    controllerOptions!.onCollaborationMode?.("work", "plan");
    const collab = (events: unknown[]): string[] => events.flatMap((event) => {
      const record = event as { type?: string; payload?: { streamId?: string; text?: string } };
      return record.type === "conversation_event" && record.payload?.streamId === "pc:collab"
        ? [record.payload.text ?? ""] : [];
    });
    expect(collab(firstReceived)).toEqual(["plan"]);
    // 後から加わった client は境界前の live 配信を受け取れないので、backfill 完了時に現在値が添えられる。
    const second = {}, secondReceived: unknown[] = [];
    hub.registerClient(second, (line) => secondReceived.push(decodeHubServerLine(line)));
    hub.handleClientMessage(second, JSON.stringify({ type: "conversation_subscribe", session: "work" }));
    await vi.waitFor(() => expect(collab(secondReceived)).toContain("plan"));
  });
});

describe("chat_receipt_query の Codex の turn（tailii-host chat の Codex 対応）", () => {
  test("Codex の turn の配送状態（届いた・届いたか分からない）と、先頭の不明な turn の後ろの blocked を答える", async () => {
    const startTurn = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue("turn-2");
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-receipt"),
      metadataStore: makeTempStore(), timeoutSeconds: 1800,
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
      codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) as never });
    const client = {}, received: unknown[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    const submit = (id: string, clientUserMessageId: string) => hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id, session: "work", text: id, clientUserMessageId, effort: null, sandbox: null,
      threadId: "thread-1", cwd: "/tmp/work",
    }));
    const query = (id: string, clientMessageId: string) => hub.handleClientMessage(client,
      JSON.stringify({ type: "chat_receipt_query", id, session: "work", clientMessageId }));
    submit("one", "cli-one");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "codex_turn_result", id: "one", status: "failed" })));
    submit("two", "cli-two");
    query("q-one", "cli-one");
    query("q-two", "cli-two");
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-one", status: "uncertain" });
    expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q-two", status: "pending", blocked: true });

    const observer = {}, observed: unknown[] = [];
    hub.registerClient(observer, (line) => observed.push(decodeHubServerLine(line)));
    for (const clientMessageId of ["cli-one", "cli-two"]) {
      hub.handleClientMessage(observer, JSON.stringify({
        type: "chat_receipt_query", id: clientMessageId, session: "work", clientMessageId, watchPendingMessage: true,
      }));
    }
    const held = { type: "pending_message_state", session: "work", clientMessageId: "cli-two", kind: "codex", state: "held" };
    expect(observed).toEqual([
      { type: "chat_receipt_query_result", id: "cli-one", status: "uncertain" },
      held,
      { type: "chat_receipt_query_result", id: "cli-two", status: "pending", blocked: true },
    ]);

    hub.handleClientMessage(client, JSON.stringify({
      type: "codex_turn_submit", id: "retry-one", session: "work", text: "one", clientUserMessageId: "cli-one",
      effort: null, sandbox: null, threadId: "thread-1", cwd: "/tmp/work", explicitRetry: true,
    }));
    await vi.waitFor(() => expect(observed.slice(3)).toEqual([
      { ...held, state: "started" }, { ...held, state: "finished" },
    ]));
  });
});

test("Codex の turn を始める途中の会話は、購読者が居なくても目標の読み取りなどで畳まない（tailii-host chat の送信）", async () => {
  const closeSession = vi.fn();
  let options: { onGoal?: (session: string, goal: null) => void } | null = null;
  let release!: () => void;
  const startTurn = vi.fn(() => new Promise<string>((resolve) => {
    // 開く途中で目標の読み取り（goal なし）が届く。
    options?.onGoal?.("work", null);
    release = () => resolve("turn-1");
  }));
  const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-starting-close"),
    metadataStore: makeTempStore(), timeoutSeconds: 1800,
    codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
    codexTurnControllerFactory: (controllerOptions) => {
      options = controllerOptions as never;
      return { startTurn, closeSession, close: vi.fn() } as never;
    } });
  const client = {}, received: unknown[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  hub.handleClientMessage(client, JSON.stringify({
    type: "codex_turn_submit", id: "one", session: "work", text: "run", clientUserMessageId: "cli-1",
    effort: null, sandbox: null, threadId: "thread-1", cwd: "/tmp/work",
  }));
  await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
  expect(closeSession).not.toHaveBeenCalled();
  release();
  await vi.waitFor(() => expect(received).toContainEqual({ type: "codex_turn_result", id: "one", status: "started" }));
});

test("Codex の turn を始める前の失敗は配送不明にせず順番から外す（後ろの送信を止めない・同じ ID で打ち直せる）", async () => {
  const startTurn = vi.fn()
    .mockRejectedValueOnce(new CodexTurnNotStartedError("接続できない"))
    .mockResolvedValue("turn-2");
  const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-not-started"),
    metadataStore: makeTempStore(), timeoutSeconds: 1800,
    codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
    codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) as never });
  const client = {}, received: unknown[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  const submit = (id: string, clientUserMessageId: string) => hub.handleClientMessage(client, JSON.stringify({
    type: "codex_turn_submit", id, session: "work", text: "run", clientUserMessageId, effort: null, sandbox: null,
    threadId: "thread-1", cwd: "/tmp/work",
  }));
  submit("one", "cli-a");
  await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "codex_turn_result", id: "one", status: "failed" })));
  hub.handleClientMessage(client, JSON.stringify({ type: "chat_receipt_query", id: "q", session: "work", clientMessageId: "cli-a" }));
  expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q", status: "unknown" });
  submit("two", "cli-a");
  await vi.waitFor(() => expect(received).toContainEqual({ type: "codex_turn_result", id: "two", status: "started" }));
});

test("明示の再送が turn を始める前に失敗したら、配送不明のまま残す（確かめのない新規として通さない）", async () => {
  const startTurn = vi.fn()
    .mockRejectedValueOnce(new Error("boom"))
    .mockRejectedValueOnce(new CodexTurnNotStartedError("接続できない"));
  const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("hub-codex-retry-not-started"),
    metadataStore: makeTempStore(), timeoutSeconds: 1800,
    codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused"); } }),
    codexTurnControllerFactory: () => ({ startTurn, closeSession: vi.fn(), close: vi.fn() }) as never });
  const client = {}, received: unknown[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  const submit = (id: string, explicitRetry: boolean) => hub.handleClientMessage(client, JSON.stringify({
    type: "codex_turn_submit", id, session: "work", text: "run", clientUserMessageId: "c-x", effort: null, sandbox: null,
    threadId: "thread-1", cwd: "/tmp/work", ...(explicitRetry ? { explicitRetry: true } : {}),
  }));
  submit("one", false);
  await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "codex_turn_result", id: "one", status: "failed" })));
  submit("two", true);
  await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "codex_turn_result", id: "two", status: "failed" })));
  hub.handleClientMessage(client, JSON.stringify({ type: "chat_receipt_query", id: "q", session: "work", clientMessageId: "c-x" }));
  expect(received).toContainEqual({ type: "chat_receipt_query_result", id: "q", status: "uncertain" });
});

describe("SessionHub agy wiring", () => {
  const chat = (
    role: "user" | "assistant" | "system",
    text: string,
    streamId: string,
  ): ControlMessage => ({
    type: "chat_output",
    v: 1,
    streamId,
    role,
    text,
    eof: true,
  });

  function makeFakeAgyRuntime(overrides: Partial<AgyTurnControllerRuntime> = {}): AgyTurnControllerRuntime {
    const sessions = new Map<string, { connected: boolean }>();
    const customOpen = overrides.openSession;
    const openSession = vi.fn(async (params) => {
      if (customOpen !== undefined) {
        const res = await customOpen(params);
        sessions.set(params.session, { connected: true });
        return res;
      }
      sessions.set(params.session, { connected: true });
      return {
        providerSessionId: params.providerSessionId ?? "agy-sid-1",
        history: [],
      };
    });
    const customClose = overrides.closeSession;
    const closeSession = vi.fn((session: string) => {
      sessions.delete(session);
      customClose?.(session);
    });
    return {
      ...overrides,
      openSession,
      startTurn:
        overrides.startTurn ??
        vi.fn(async (params) => {
          const state = sessions.get(params.session);
          if (state === undefined) {
            throw new Error(`Agy session is not open: ${params.session}`);
          }
          state.connected = true;
          return { status: "started" as const };
        }),
      interruptTurn: overrides.interruptTurn ?? vi.fn(async () => {}),
      answerQuestion: overrides.answerQuestion ?? vi.fn(async () => true),
      listModels: overrides.listModels ?? vi.fn(() => []),
      currentModelId: overrides.currentModelId ?? vi.fn(() => undefined),
      setModel: overrides.setModel ?? vi.fn(async () => {}),
      closeSession,
      closeAll:
        overrides.closeAll ??
        vi.fn(() => {
          sessions.clear();
        }),
      hasSession:
        overrides.hasSession ??
        vi.fn((session: string) => sessions.get(session)?.connected === true),
      isConnected:
        overrides.isConnected ??
        vi.fn((session: string) => sessions.get(session)?.connected === true),
      canReconnect:
        overrides.canReconnect ??
        (overrides.hasSession !== undefined
          ? overrides.hasSession
          : vi.fn((session: string) => sessions.has(session))),
    };
  }

  test("購読時に openSession の履歴を pc:history-begin … pc:history-done (serverSeq 0) で流し、その後の live 発言が続き、previewPump / tail は動かさない", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd: "/tmp/agy-work",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-1",
    });
    const historyItems: ControlMessage[] = [
      chat("user", "前の質問", "agy-hist-u1"),
      chat("assistant", "前の回答", "agy-hist-a1"),
      chat("system", "1000", "pc:context-window"),
      chat("system", "100", "pc:context"),
    ];
    const openSession = vi.fn(async () => ({
      providerSessionId: "agy-sid-1",
      history: historyItems,
    }));
    const closeSession = vi.fn();
    const tailOpen = vi.fn();
    const previewStart = vi.fn();

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-backfill"),
      metadataStore: store,
      timeoutSeconds: 1800,
      tailFactory: () => ({ open: tailOpen, stop: vi.fn() }),
      previewPumpFactory: () => ({ start: previewStart, stop: vi.fn() }),
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({
          openSession,
          closeSession,
          currentModelId: () => "gemini-2.5-pro",
        });
      },
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-work", preview: true }),
    );

    await vi.waitFor(() => {
      expect(
        received.some(
          (m) =>
            m.type === "conversation_event" &&
            m.payload?.streamId === HISTORY_DONE_STREAM_ID,
        ),
      ).toBe(true);
    });

    // tailFactory も previewPumpFactory も agy では起動しない
    expect(tailOpen).not.toHaveBeenCalled();
    expect(previewStart).not.toHaveBeenCalled();
    expect(openSession).toHaveBeenCalledWith({
      session: "agy-work",
      cwd: "/tmp/agy-work",
      providerSessionId: "agy-sid-1",
    });

    const convEvents = received.filter((m) => m.type === "conversation_event");
    expect(convEvents.map((e) => [e.serverSeq, e.payload.streamId])).toEqual([
      [0, HISTORY_BEGIN_STREAM_ID],
      [0, "pc:model"],
      [0, "agy-hist-u1"],
      [0, "agy-hist-a1"],
      [0, "pc:context-window"],
      [0, "pc:context"],
      [0, HISTORY_DONE_STREAM_ID],
    ]);

    // 続けてリアルタイムの onChatItem が serverSeq > 0 で届く
    callbacks.onChatItem?.("agy-work", chat("assistant", "リアルタイム応答", "agy-live-a1"));
    const liveEvent = received.find(
      (m) => m.type === "conversation_event" && m.payload?.streamId === "agy-live-a1",
    );
    expect(liveEvent).toBeDefined();
    expect(liveEvent.serverSeq).toBe(1);

    callbacks.onChatItem("agy-work", chat("system", "2000", "pc:context-window"));
    callbacks.onChatItem("agy-work", chat("system", "250", "pc:context"));
    expect(received.slice(-2).map((e) => [e.serverSeq, e.payload.text])).toEqual([
      [2, "2000"],
      [3, "250"],
    ]);

    // 別の購読者にはモデルの後に最新の測定値だけを再送する。
    const nextClient = {};
    const replay: any[] = [];
    hub.registerClient(nextClient, (line) => replay.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      nextClient,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-work" }),
    );
    expect(replay.filter((e) => e.type === "conversation_event" &&
      ["pc:model", "pc:context-window", "pc:context"].includes(e.payload.streamId))
      .map((e) => [e.serverSeq, e.payload.streamId, e.payload.text])).toEqual([
      [0, "pc:model", "gemini-2.5-pro"],
      [0, "pc:context-window", "2000"],
      [0, "pc:context", "250"],
    ]);
    hub.handleClientMessage(
      nextClient,
      JSON.stringify({ type: "conversation_unsubscribe", session: "agy-work" }),
    );

    // 最後の購読者が去っても即座には閉じず（30 分アイドル TTL で保持）、明示終了（session_retire）で即座に closeSession する
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_unsubscribe", session: "agy-work" }),
    );
    expect(closeSession).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "session_retire", session: "agy-work" }),
    );
    expect(closeSession).toHaveBeenCalledWith("agy-work");
    expect(hub.openAgySessionCount).toBe(0);
    hub.close();
  });

  test("pane_control_begin は実際の会話 ID を持つ agy だけに入力リースを発行する", () => {
    const store = makeTempStore();
    store.put({ name: "agy-work", cwd: "/tmp/agy-work", createdAt: 1, agent: "agy", providerSessionId: "agy-sid-1" });
    store.put({ name: "agy-draft", cwd: "/tmp/agy-work", createdAt: 1, agent: "agy" });
    const capturedAt = 100_000;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-pane-control"),
      metadataStore: store,
      timeoutSeconds: 1800,
      nowMs: () => capturedAt,
    });
    const client = {};
    const received: ReturnType<typeof decodeHubServerLine>[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    const begin = (session: string, id: string): void => hub.handleClientMessage(client, JSON.stringify({
      type: "pane_control_begin", session, id, capturedAt,
    }));
    begin("agy-draft", "draft");
    begin("agy-work", "real");
    begin("agy-work", "overlap");
    expect(received).toEqual([
      { type: "pane_control_begin_result", id: "draft" },
      { type: "pane_control_begin_result", id: "real", leaseUntil: expect.any(Number) },
      { type: "pane_control_begin_result", id: "overlap" },
    ]);
    hub.close();
  });

  test("agy_turn_submit は clientUserMessageId で重複を弾き、onProcessing(active/done) と interruptTurn を処理する", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const heartbeatDir = makeTempDir("hub-agy-turn");
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd: "/tmp/agy-work",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-1",
    });
    const startTurn = vi.fn(async () => ({ status: "started" as const }));
    const interruptTurn = vi.fn(async () => {});
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir,
      metadataStore: store,
      timeoutSeconds: 1800,
      now: () => 500,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({ startTurn, interruptTurn });
      },
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "t-1",
        session: "agy-work",
        text: "テストを書いて",
        clientUserMessageId: "c-agy-1",
      }),
    );

    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "t-1",
        status: "started",
      });
    });
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(startTurn).toHaveBeenCalledWith({
      session: "agy-work",
      text: "テストを書いて",
      clientUserMessageId: "c-agy-1",
    });

    // 同一 clientUserMessageId の再送は duplicate で弾く
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "t-2",
        session: "agy-work",
        text: "テストを書いて",
        clientUserMessageId: "c-agy-1",
      }),
    );
    expect(received).toContainEqual({
      type: "agy_turn_result",
      id: "t-2",
      status: "duplicate",
    });
    expect(startTurn).toHaveBeenCalledTimes(1);

    // onProcessing(active -> done)
    callbacks.onProcessing?.("agy-work", "active");
    expect(hub.hasAgyTurnsInFlight).toBe(true);
    expect(readHeartbeat(heartbeatDir, "agy-work")).toMatchObject({ state: "active" });
    expect(received).toContainEqual({
      type: "session_processing",
      session: "agy-work",
      state: "active",
      sinceMs: expect.any(Number),
    });

    // agy_turn_interrupt
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_interrupt",
        id: "int-1",
        session: "agy-work",
      }),
    );
    await vi.waitFor(() => {
      expect(interruptTurn).toHaveBeenCalledWith("agy-work");
    });

    callbacks.onProcessing?.("agy-work", "done");
    expect(hub.hasAgyTurnsInFlight).toBe(false);
    expect(readHeartbeat(heartbeatDir, "agy-work")).toMatchObject({ state: "idle" });
    expect(received).toContainEqual({
      type: "session_processing",
      session: "agy-work",
      state: "done",
    });
  });

  test("agy の設問は turn 完了(done)でも消えず、question_answer_submit が first-wins で controller.answerQuestion を呼ぶ", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const answerQuestion = vi.fn(async () => true);
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-question"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({ answerQuestion });
      },
    });

    const clients = [{}, {}];
    const received: any[][] = [[], []];
    clients.forEach((c, idx) =>
      hub.registerClient(c, (line) => received[idx]!.push(decodeHubServerLine(line))),
    );

    // controller を遅延初期化させる
    hub.handleClientMessage(
      clients[0]!,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-1",
        session: "agy-work",
        cwd: "/tmp/agy-work",
      }),
    );
    await vi.waitFor(() => expect(callbacks).toBeDefined());

    const questions = [
      {
        header: "方針",
        question: "どちらにしますか？",
        options: [{ label: "A", description: "案A" }],
        multiSelect: false,
      },
    ];
    callbacks.onProcessing?.("agy-work", "active");
    callbacks.onQuestion?.("agy-work", { id: "agy-q-1", questions });
    // ask_question 呼び出し直後に agy のターン自体は end_turn で終わるが、設問は未回答のまま残る
    callbacks.onProcessing?.("agy-work", "done");

    expect(hub.actors.get("agy-work")?.pendingQuestion).toMatchObject({
      id: "agy-q-1",
      answerRoute: "agy",
    });
    expect(received[0]).toContainEqual({
      type: "question_event",
      session: "agy-work",
      event: "prompt",
      id: "agy-q-1",
      questions,
    });

    const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    hub.handleClientMessage(
      clients[0]!,
      JSON.stringify({
        type: "question_answer_submit",
        id: "ans-1",
        session: "agy-work",
        questionId: "agy-q-1",
        answers,
      }),
    );
    hub.handleClientMessage(
      clients[1]!,
      JSON.stringify({
        type: "question_answer_submit",
        id: "ans-2",
        session: "agy-work",
        questionId: "agy-q-1",
        answers,
      }),
    );

    await vi.waitFor(() => expect(received[0]).toContainEqual({
      type: "question_answer_result",
      id: "ans-1",
      status: "accepted",
    }));
    expect(received[1]).toContainEqual({
      type: "question_answer_result",
      id: "ans-2",
      status: "unknown",
    });
    expect(received[0]).toContainEqual({
      type: "question_event",
      session: "agy-work",
      event: "dismiss",
      id: "agy-q-1",
    });
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    expect(answerQuestion).toHaveBeenCalledWith("agy-work", "agy-q-1", answers);
  });

  test("requestApproval は approvalBridge を経由して approval_request を書き approval_decision を返し、AbortSignal で null を返す", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const receivedRequests: ControlMessage[] = [];
    const socketPath = tempSocketPath(`agy-hub-ap-${randomUUID().slice(0, 6)}`);
    let autoRespond = true;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = decodeControlMessage(line);
          if (msg.type === "approval_request") {
            receivedRequests.push(msg);
            if (autoRespond) {
              socket.write(
                encodeControlMessage({
                  type: "approval_decision",
                  v: 1,
                  id: msg.id,
                  decision: "allow",
                }) + "\n",
              );
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-approval"),
        metadataStore: makeTempStore(),
        timeoutSeconds: 1800,
        approvalSocketPathResolver: () => socketPath,
        agyApprovalBridgeOptions: { retryIntervalMs: 15, connectTimeoutMs: 50 },
        agyTurnControllerFactory: (cb) => {
          callbacks = cb;
          return makeFakeAgyRuntime();
        },
      });

      const client = {};
      hub.registerClient(client, () => {});
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-1",
          session: "agy-work",
          cwd: "/tmp/agy-work",
        }),
      );
      await vi.waitFor(() => expect(callbacks).toBeDefined());

      // 1) allow 決定の往復
      const abort1 = new AbortController();
      const pendingDecision = callbacks.requestApproval!("agy-work", {
        id: "agy:sid-1:req-1",
        tool: "run_command",
        summary: "Run command: npm test",
        cwd: "/tmp/agy-work",
        signal: abort1.signal,
      });
      await expect(pendingDecision).resolves.toBe("allow");
      expect(receivedRequests[0]).toEqual({
        type: "approval_request",
        v: 1,
        id: "agy:sid-1:req-1",
        tool: "run_command",
        summary: "Run command: npm test",
        cwd: "/tmp/agy-work",
      });

      // 2) AbortSignal で待ちをやめて null（取り下げ）を返す
      autoRespond = false;
      const abort2 = new AbortController();
      const pendingAborted = callbacks.requestApproval!("agy-work", {
        id: "agy:sid-1:req-2",
        tool: "run_command",
        summary: "Run command: rm -rf",
        cwd: "/tmp/agy-work",
        signal: abort2.signal,
      });
      await vi.waitFor(() => expect(receivedRequests).toHaveLength(2));
      abort2.abort();
      await expect(pendingAborted).resolves.toBeNull();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("hub 再起動時、処理中だった agy のターンと設問は復元しない", () => {
    const heartbeatDir = makeTempDir("hub-agy-restore-hb");
    const pendingQuestionsPath = path.join(makeTempDir("hub-agy-restore-q"), "questions.json");
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd: "/tmp/agy-work",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-1",
    });

    // 再起動前に active だった agy の heartbeat と設問ファイルを用意する
    writeHeartbeat(heartbeatDir, "agy-work", { ts: 100, state: "active", event: "agy-turn" });
    fs.writeFileSync(
      pendingQuestionsPath,
      JSON.stringify({
        version: 1,
        questions: {
          "agy-work": {
            id: "agy-q-old",
            questions: [{ header: "h", question: "q", options: [], multiSelect: false }],
            answerRoute: "agy",
          },
        },
      }),
    );

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir,
      metadataStore: store,
      timeoutSeconds: 1800,
      now: () => 200,
      pendingQuestionsPath,
    });
    hub.restoreFromHeartbeats();
    hub.restorePendingQuestions();

    expect(hub.processingSessionNames).not.toContain("agy-work");
    expect(readHeartbeat(heartbeatDir, "agy-work")).toMatchObject({
      state: "idle",
      event: "hub-restart-agy-reset",
    });
    expect(hub.actors.get("agy-work")?.pendingQuestion ?? null).toBeNull();
  });

  test("[指摘1] 購読前の agy_turn_submit・未購読アイドル保持中の送信・アイドル期限後の agy_turn_submit で正しく openSession(load) される", async () => {
    vi.useFakeTimers();
    try {
      const store = makeTempStore();
      store.put({
        name: "agy-work",
        cwd: "/tmp/agy-work",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-1",
      });

      // 本物の AgyTurnController に hasSession が実装されていることも検証する
      expect(typeof (AgyTurnController.prototype as any).hasSession).toBe("function");

      const openSet = new Set<string>();
      const runtime = makeFakeAgyRuntime({
        openSession: vi.fn(async (params) => {
          openSet.add(params.session);
          return {
            providerSessionId: params.providerSessionId ?? "agy-sid-1",
            history: [],
          };
        }),
        startTurn: vi.fn(async (params) => {
          if (!openSet.has(params.session)) {
            throw new Error(`Agy session is not open: ${params.session}`);
          }
          return { status: "started" as const };
        }),
        closeSession: vi.fn((session: string) => {
          openSet.delete(session);
        }),
        hasSession: vi.fn((session: string) => openSet.has(session)),
      });
      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-reopen-submit"),
        metadataStore: store,
        timeoutSeconds: 1800,
        agyIdleCloseMs: 10_000,
        agyTurnControllerFactory: () => runtime,
      });

      const client = {};
      const received: any[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

      // 1) 購読前の agy_turn_submit（背景送信 / hub 再起動直後）
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_turn_submit",
          id: "sub-before-sub",
          session: "agy-work",
          text: "購読前の発言",
          clientUserMessageId: "msg-1",
        }),
      );

      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_turn_result",
          id: "sub-before-sub",
          status: "started",
        });
      });
      expect(runtime.openSession).toHaveBeenCalledTimes(1);
      expect(runtime.openSession).toHaveBeenLastCalledWith({
        session: "agy-work",
        cwd: "/tmp/agy-work",
        providerSessionId: "agy-sid-1",
      });

      // 2) 購読 → 購読解除直後はまだアイドル保持中（再オープン無しで即 started になる）
      hub.handleClientMessage(
        client,
        JSON.stringify({ type: "conversation_subscribe", session: "agy-work", preview: true }),
      );
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) =>
              m.type === "conversation_event" &&
              m.payload?.streamId === HISTORY_DONE_STREAM_ID,
          ),
        ).toBe(true);
      });
      hub.handleClientMessage(
        client,
        JSON.stringify({ type: "conversation_unsubscribe", session: "agy-work" }),
      );
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_turn_submit",
          id: "sub-while-warm",
          session: "agy-work",
          text: "アイドル保持中の発言",
          clientUserMessageId: "msg-warm",
        }),
      );
      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_turn_result",
          id: "sub-while-warm",
          status: "started",
        });
      });
      expect(runtime.openSession).toHaveBeenCalledTimes(1);
      expect(runtime.startTurn).toHaveBeenCalledTimes(2);

      // 3) アイドル TTL 経過で idle close される
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runtime.closeSession).toHaveBeenCalledWith("agy-work");
      expect(runtime.hasSession?.("agy-work")).toBe(false);
      expect(hub.openAgySessionCount).toBe(0);

      // 4) idle close 後の agy_turn_submit → 再度 openSession(load) されて started になる
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_turn_submit",
          id: "sub-after-close",
          session: "agy-work",
          text: "idle close 後の発言",
          clientUserMessageId: "msg-2",
        }),
      );

      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_turn_result",
          id: "sub-after-close",
          status: "started",
        });
      });
      expect(runtime.openSession).toHaveBeenCalledTimes(2);
      expect(runtime.startTurn).toHaveBeenCalledTimes(3);

      // 5) controller 側だけ閉じた場合（hasSession === false）でも agy_turn_submit が openSession し直す
      openSet.delete("agy-work");
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_turn_submit",
          id: "sub-after-controller-drop",
          session: "agy-work",
          text: "controller 切断後の発言",
          clientUserMessageId: "msg-3",
        }),
      );
      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_turn_result",
          id: "sub-after-controller-drop",
          status: "started",
        });
      });
      expect(runtime.openSession).toHaveBeenCalledTimes(3);
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("[指摘2] agy_session_open や購読の openSession 最中に session_retire が来たら、完了後 openAgySessionCount === 0 になり closeSession される", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-retire-open",
      cwd: "/tmp/agy-retire",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-retire",
    });

    let resolveOpen1!: (val: { providerSessionId: string; history: ControlMessage[] }) => void;
    let resolveOpen2!: (val: { providerSessionId: string; history: ControlMessage[] }) => void;
    let openCalls = 0;
    const openSet = new Set<string>();
    const closeSession = vi.fn((s: string) => {
      openSet.delete(s);
    });
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn((params) => {
        openCalls += 1;
        return new Promise((resolve) => {
          if (openCalls === 1) {
            resolveOpen1 = (v) => {
              openSet.add(params.session);
              resolve(v);
            };
          } else {
            resolveOpen2 = (v) => {
              openSet.add(params.session);
              resolve(v);
            };
          }
        });
      }),
      closeSession,
      hasSession: (s) => openSet.has(s),
    });

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-retire-open"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    hub.registerClient(client, () => {});

    // 1) agy_session_open の最中に retire
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-r1",
        session: "agy-retire-open",
        cwd: "/tmp/agy-retire",
      }),
    );
    await vi.waitFor(() => expect(openCalls).toBe(1));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "session_retire", session: "agy-retire-open" }),
    );
    resolveOpen1({ providerSessionId: "agy-sid-retire", history: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(hub.openAgySessionCount).toBe(0);
    expect(openSet.has("agy-retire-open")).toBe(false);

    // 2) startAgySharedStream (subscribe) の最中に retire
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "conversation_subscribe",
        session: "agy-retire-open",
        preview: true,
      }),
    );
    await vi.waitFor(() => expect(openCalls).toBe(2));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "session_retire", session: "agy-retire-open" }),
    );
    resolveOpen2({ providerSessionId: "agy-sid-retire", history: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(hub.openAgySessionCount).toBe(0);
    expect(openSet.has("agy-retire-open")).toBe(false);
  });

  test("[指摘3] agy_session_open だけして購読しない会話は期限後に closeSession され、prepare → reattach では openSession が 1 回だけ呼ばれる", async () => {
    vi.useFakeTimers();
    try {
      const store = makeTempStore();
      store.put({
        name: "agy-unsub",
        cwd: "/tmp/agy-unsub",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-unsub",
      });
      store.put({
        name: "agy-prep",
        cwd: "/tmp/agy-prep",
        createdAt: 1,
        agent: "agy",
        providerSessionId: "agy-sid-prep",
      });

      const openSet = new Set<string>();
      const runtime = makeFakeAgyRuntime({
        openSession: vi.fn(async (params) => {
          openSet.add(params.session);
          return {
            providerSessionId:
              params.providerSessionId ??
              (params.session === "agy-unsub" ? "agy-sid-unsub" : "agy-sid-prep"),
            history: [chat("assistant", "初期履歴", "agy-h1")],
          };
        }),
        closeSession: vi.fn((s: string) => {
          openSet.delete(s);
        }),
        hasSession: vi.fn((s: string) => openSet.has(s)),
      });

      const hub = new SessionHub({
        runner: async () => ok(""),
        heartbeatDir: makeTempDir("hub-agy-unsub-ttl"),
        metadataStore: store,
        timeoutSeconds: 1800,
        agyTurnControllerFactory: () => runtime,
      });

      const client = {};
      const received: any[] = [];
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

      // A) open だけして購読しない → AGY_IDLE_CLOSE_MS（30 分）後に closeSession され openAgySessionCount === 0
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-unsub",
          session: "agy-unsub",
          cwd: "/tmp/agy-unsub",
        }),
      );
      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_session_open_result",
          id: "open-unsub",
          providerSessionId: "agy-sid-unsub",
        });
      });
      expect(hub.openAgySessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
      expect(runtime.closeSession).not.toHaveBeenCalled();
      expect(hub.openAgySessionCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtime.closeSession).toHaveBeenCalledWith("agy-unsub");
      expect(hub.openAgySessionCount).toBe(0);

      // B) prepare (agy_session_open) → 再度 agy_session_open しても高速経路 → subscribe (reattach) でも openSession は最初の 1 回だけ
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-prep-1",
          session: "agy-prep",
          cwd: "/tmp/agy-prep",
        }),
      );
      await vi.waitFor(() => {
        expect(received).toContainEqual({
          type: "agy_session_open_result",
          id: "open-prep-1",
          providerSessionId: "agy-sid-prep",
        });
      });

      // 既に open 済みなら 2 回目の agy_session_open は openSession を呼ばない
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "agy_session_open",
          id: "open-prep-2",
          session: "agy-prep",
          cwd: "/tmp/agy-prep",
          providerSessionId: "agy-sid-prep",
        }),
      );
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "open-prep-2",
        providerSessionId: "agy-sid-prep",
      });

      // reattach (conversation_subscribe) が来たら openSession を呼び直さず履歴を送る
      hub.handleClientMessage(
        client,
        JSON.stringify({
          type: "conversation_subscribe",
          session: "agy-prep",
          preview: true,
        }),
      );
      const prepOpenCalls = (runtime.openSession as any).mock.calls.filter(
        (c: any[]) => c[0]?.session === "agy-prep",
      );
      expect(prepOpenCalls).toHaveLength(1);
      expect(
        received.some(
          (m) =>
            m.type === "conversation_event" &&
            m.session === "agy-prep" &&
            m.payload?.streamId === HISTORY_DONE_STREAM_ID,
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("[指摘4] 既存購読者が newerThanMs 付きで再購読したとき pc:history-begin が 1 回だけ届く", async () => {
    const store = makeTempStore();
    const runtime = makeFakeAgyRuntime();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-dedup-history"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 初回購読時はまだ metadata が無い、または agy_session_open 直後で freshlyOpened の状態を作る
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-dup",
        session: "agy-dup",
        cwd: "/tmp/agy-dup",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "open-dup",
        providerSessionId: "agy-sid-1",
      });
    });

    // 初回 subscribe の時点では metadata 未保存 → startSharedTail は待機
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "conversation_subscribe",
        session: "agy-dup",
        preview: false,
      }),
    );
    store.put({
      name: "agy-dup",
      cwd: "/tmp/agy-dup",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-1",
    });

    // 同じ client が newerThanMs 付きで再購読 → startSharedTail(startAgySharedStream) が走るが、後続の startBackfill で二重送信しない
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "conversation_subscribe",
        session: "agy-dup",
        newerThanMs: 1000,
        preview: true,
      }),
    );

    const historyBegins = received.filter(
      (m) =>
        m.type === "conversation_event" &&
        m.session === "agy-dup" &&
        m.payload?.streamId === HISTORY_BEGIN_STREAM_ID,
    );
    expect(historyBegins).toHaveLength(1);
  });

  test("[指摘6] agy_turn_submit 進行中の同一 clientUserMessageId 再送は完了を待ち、失敗時は両方 failed になって後の再送を受け付ける", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-retry",
      cwd: "/tmp/agy-retry",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-retry",
    });

    let rejectFirstTurn!: (err: Error) => void;
    let callCount = 0;
    const runtime = makeFakeAgyRuntime({
      startTurn: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<{ status: "started" }>((_resolve, reject) => {
            rejectFirstTurn = reject;
          });
        }
        return Promise.resolve({ status: "started" as const });
      }),
    });

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-retry"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 1 回目の送信（まだ完了しない）
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "req-1",
        session: "agy-retry",
        text: "大事な発言",
        clientUserMessageId: "u-retry-1",
      }),
    );
    await vi.waitFor(() => expect(callCount).toBe(1));

    // 1 回目の進行中に同じ clientUserMessageId で再送が来る → 即 duplicate を返さず合流する
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "req-2",
        session: "agy-retry",
        text: "大事な発言",
        clientUserMessageId: "u-retry-1",
      }),
    );
    expect(received.filter((m) => m.type === "agy_turn_result")).toHaveLength(0);

    // 1 回目が失敗すると、待機していた req-1 / req-2 の両方に failed が返る
    rejectFirstTurn(new Error("RPC error"));
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "req-1",
        status: "failed",
        error: "RPC error",
      });
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "req-2",
        status: "failed",
        error: "RPC error",
      });
    });

    // その後もう一度同じ clientUserMessageId で再送すると今度は受け付けられて started になる
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "req-3",
        session: "agy-retry",
        text: "大事な発言",
        clientUserMessageId: "u-retry-1",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "req-3",
        status: "started",
      });
    });
  });

  test("[指摘8] syncPreview で不要な metadataStore.get を繰り返さない", () => {
    const store = makeTempStore();
    store.put({
      name: "claude-work",
      cwd: "/tmp/claude-work",
      createdAt: 1,
      agent: "claude",
    });
    const getSpy = vi.spyOn(store, "get");

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-syncpreview"),
      metadataStore: store,
      timeoutSeconds: 1800,
    });

    // 作業フォルダを照合する done 遷移とは別に、preview の同期だけを繰り返して確認する。
    const watcher = {};
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    hub.handleRelayMessage({ type: "session_processing", session: "claude-work", state: "active" });
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: false }));
    hub.handleClientMessage(watcher, JSON.stringify({ type: "session_preview_watch", enabled: true }));
    expect(getSpy).not.toHaveBeenCalledWith("claude-work");
  });

  test("[指摘N1] 閉じた会話へ別々の clientUserMessageId で agy_turn_submit を 2 件ほぼ同時に送ると openSession は 1 回だけで、1 件目のターンが閉じられない", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-concurrent-sub",
      cwd: "/tmp/agy-concurrent",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-conc",
    });

    const openSet = new Set<string>();
    const activeTurnSessions = new Set<string>();
    let firstTurnAbortedByReopen = false;

    const closeSession = vi.fn((session: string) => {
      if (activeTurnSessions.has(session)) {
        firstTurnAbortedByReopen = true;
      }
      activeTurnSessions.delete(session);
      openSet.delete(session);
    });

    const openSession = vi.fn(async (params: { session: string; cwd: string; providerSessionId?: string }) => {
      // 本物の performOpenSession と同じく、既に開いていれば closeSession する
      if (openSet.has(params.session)) {
        closeSession(params.session);
      }
      await new Promise((r) => setTimeout(r, 20));
      openSet.add(params.session);
      return {
        providerSessionId: params.providerSessionId ?? "agy-sid-conc",
        history: [],
      };
    });

    const startTurn = vi.fn(async (params: { session: string; text: string }) => {
      if (!openSet.has(params.session)) {
        throw new Error(`Agy session is not open: ${params.session}`);
      }
      activeTurnSessions.add(params.session);
      return { status: "started" as const };
    });

    const runtime = makeFakeAgyRuntime({
      openSession,
      startTurn,
      closeSession,
      hasSession: vi.fn((session: string) => openSet.has(session)),
    });

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-n1"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 閉じた会話へ別々の clientUserMessageId で 2 件ほぼ同時に submit する
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "sub-c1",
        session: "agy-concurrent-sub",
        text: "1件目の発言",
        clientUserMessageId: "msg-c1",
      }),
    );
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "sub-c2",
        session: "agy-concurrent-sub",
        text: "2件目の発言",
        clientUserMessageId: "msg-c2",
      }),
    );

    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "sub-c1",
        status: "started",
      });
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "sub-c2",
        status: "started",
      });
    });

    expect(openSession).toHaveBeenCalledTimes(1);
    expect(closeSession).not.toHaveBeenCalled();
    expect(firstTurnAbortedByReopen).toBe(false);
    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  test("[指摘N2] 長い回答（多数のチャンク）と複数ターンの履歴は切り詰めず streamId ごとに 1 件の全文 chat_output(eof:true) と最新 tool_activity に畳まれ、2 人目の購読者が全ターン・全文を同じ streamId で受け取る", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    store.put({
      name: "agy-long",
      cwd: "/tmp/agy-long",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-long",
    });

    // openSession(load) が返す履歴にもチャンク列が含まれるケースを含める
    const initialHistory: ControlMessage[] = [
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t0-u",
        role: "user",
        text: "最初の質問",
        eof: true,
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        type: "chat_output" as const,
        v: 1 as const,
        streamId: "agy-agy-sid-long-t0-a0",
        role: "assistant" as const,
        text: `loadChunk${i} `,
        eof: false,
      })),
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t0-a0",
        role: "assistant",
        text: "",
        eof: true,
      },
    ];

    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async () => ({
        providerSessionId: "agy-sid-long",
        history: initialHistory,
      })),
      hasSession: vi.fn(() => true),
    });

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-n2"),
      metadataStore: store,
      timeoutSeconds: 1800,
      replayLimit: 5, // 小さい replayLimit でも履歴が切り詰められないことを検証
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });

    const client1 = {};
    const received1: any[] = [];
    hub.registerClient(client1, (line) => received1.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client1,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-long", preview: true }),
    );
    await vi.waitFor(() => {
      expect(
        received1.some(
          (m) =>
            m.type === "conversation_event" &&
            m.payload?.streamId === HISTORY_DONE_STREAM_ID,
        ),
      ).toBe(true);
    });

    // Turn 1 をライブで流す（多数のチャンク + tool_activity の更新）
    callbacks.onChatItem?.("agy-long", {
      type: "chat_output",
      v: 1,
      streamId: "agy-agy-sid-long-t1-u",
      role: "user",
      text: "2回目の質問",
      eof: true,
    });
    for (let i = 0; i < 15; i++) {
      callbacks.onChatItem?.("agy-long", {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t1-a0",
        role: "assistant",
        text: `livePart${i} `,
        eof: false,
      });
    }
    callbacks.onChatItem?.("agy-long", {
      type: "chat_output",
      v: 1,
      streamId: "agy-agy-sid-long-t1-a0",
      role: "assistant",
      text: "",
      eof: true,
    });
    callbacks.onChatItem?.(
      "agy-long",
      toolActivityMessage({ ...codexCommandActivity("agy-tool-1", "ls"), label: "実行中 ls" }),
    );
    callbacks.onChatItem?.(
      "agy-long",
      toolActivityMessage(codexCommandActivity("agy-tool-1", "ls")),
    );
    for (let i = 0; i < 15; i++) {
      callbacks.onChatItem?.("agy-long", {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t1-a1",
        role: "assistant",
        text: `afterTool${i} `,
        eof: false,
      });
    }
    callbacks.onChatItem?.("agy-long", {
      type: "chat_output",
      v: 1,
      streamId: "agy-agy-sid-long-t1-a1",
      role: "assistant",
      text: "",
      eof: true,
    });

    // 2 人目の購読者が参加して履歴 backfill を受け取る
    const client2 = {};
    const received2: any[] = [];
    hub.registerClient(client2, (line) => received2.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client2,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-long", preview: true }),
    );

    const historyEvents = received2
      .filter((m) => m.type === "conversation_event" && m.serverSeq === 0)
      .map((m) => m.payload as ControlMessage);

    expect(historyEvents[0]).toMatchObject({ streamId: HISTORY_BEGIN_STREAM_ID });
    expect(historyEvents[historyEvents.length - 1]).toMatchObject({
      streamId: HISTORY_DONE_STREAM_ID,
    });

    const bodyEvents = historyEvents.slice(1, -1);
    expect(bodyEvents).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t0-u",
        role: "user",
        text: "最初の質問",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t0-a0",
        role: "assistant",
        text: Array.from({ length: 10 }, (_, i) => `loadChunk${i} `).join(""),
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t1-u",
        role: "user",
        text: "2回目の質問",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t1-a0",
        role: "assistant",
        text: Array.from({ length: 15 }, (_, i) => `livePart${i} `).join(""),
        eof: true,
      },
      toolActivityMessage(codexCommandActivity("agy-tool-1", "ls")),
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-agy-sid-long-t1-a1",
        role: "assistant",
        text: Array.from({ length: 15 }, (_, i) => `afterTool${i} `).join(""),
        eof: true,
      },
    ]);
  });

  test("[指摘N3] 回答の途中で 2 人目が購読しても、書いている途中の発言は eof:false のまま履歴で届き、続きのチャンクと確定がつながる", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    store.put({
      name: "agy-mid",
      cwd: "/tmp/agy-mid",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-mid",
    });
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async () => ({ providerSessionId: "agy-sid-mid", history: [] })),
      hasSession: vi.fn(() => true),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-n3"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return runtime;
      },
    });
    const isHistoryDone = (m: any) =>
      m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID;

    const client1 = {};
    const received1: any[] = [];
    hub.registerClient(client1, (line) => received1.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client1,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-mid", preview: true }),
    );
    await vi.waitFor(() => expect(received1.some(isHistoryDone)).toBe(true));

    const streamId = "agy-agy-sid-mid-t0-a0";
    const chunk = (text: string, eof: boolean): ControlMessage => ({
      type: "chat_output", v: 1, streamId, role: "assistant", text, eof,
    });
    callbacks.onChatItem?.("agy-mid", chunk("A", false));
    callbacks.onChatItem?.("agy-mid", chunk("B", false));

    // 回答の途中で 2 人目が購読する
    const client2 = {};
    const received2: any[] = [];
    hub.registerClient(client2, (line) => received2.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client2,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-mid", preview: true }),
    );
    await vi.waitFor(() => expect(received2.some(isHistoryDone)).toBe(true));

    callbacks.onChatItem?.("agy-mid", chunk("CD", false));
    callbacks.onChatItem?.("agy-mid", chunk("", true));

    const forStream = received2
      .filter((m) => m.type === "conversation_event" && m.payload?.streamId === streamId)
      .map((m) => [m.serverSeq === 0 ? "history" : "live", m.payload.text, m.payload.eof]);
    expect(forStream).toEqual([
      ["history", "AB", false],
      ["live", "CD", false],
      ["live", "", true],
    ]);

    // 確定後に購読した 3 人目には、畳まれた全文が eof:true で届く
    const client3 = {};
    const received3: any[] = [];
    hub.registerClient(client3, (line) => received3.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client3,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-mid", preview: true }),
    );
    await vi.waitFor(() => expect(received3.some(isHistoryDone)).toBe(true));
    expect(
      received3
        .filter((m) => m.type === "conversation_event" && m.payload?.streamId === streamId)
        .map((m) => [m.payload.text, m.payload.eof]),
    ).toEqual([["ABCD", true]]);
  });

  test("[指摘Low] agy プロセスが落ちただけ（hasSession は false・canReconnect は true）なら、agy_session_open は開き直さずに既存の providerSessionId を返す", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-dead",
      cwd: "/tmp/agy-dead",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-dead",
    });
    let processAlive = true;
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async () => ({ providerSessionId: "agy-sid-dead", history: [] })),
      hasSession: vi.fn(() => processAlive),
      canReconnect: vi.fn(() => true),
    });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-dead-open"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-dead", preview: true }),
    );
    await vi.waitFor(() => expect(runtime.openSession).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(hub.openAgySessionCount).toBe(1));

    // agy プロセスが落ちた後に engine の reattach が agy_session_open を送る
    processAlive = false;
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "reopen-1",
        session: "agy-dead",
        cwd: "/tmp/agy-dead",
        providerSessionId: "agy-sid-dead",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "reopen-1",
        providerSessionId: "agy-sid-dead",
      });
    });
    // mapper を load から作り直す openSession は呼ばれない（再接続は次の送信で controller が行う）
    expect(runtime.openSession).toHaveBeenCalledTimes(1);
    expect(runtime.closeSession).not.toHaveBeenCalled();
  });

  test("[指摘Low] プロセス切断時（hasSession===false だが state が残っている）は openSession ではなく startTurn 内部の再接続に任せる", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-disc",
      cwd: "/tmp/agy-disc",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-sid-disc",
    });

    let openState: "closed" | "connected" | "disconnected" = "closed";
    const openSession = vi.fn(async () => {
      openState = "connected";
      return {
        providerSessionId: "agy-sid-disc",
        history: [],
      };
    });
    const startTurn = vi.fn(async () => {
      if (openState === "closed") {
        throw new Error("Agy session is not open");
      }
      // disconnected なら controller.ensureConnected 相当で再接続して mapper を引き継ぐ
      openState = "connected";
      return { status: "started" as const };
    });

    const runtime = makeFakeAgyRuntime({
      openSession,
      startTurn,
      closeSession: vi.fn(() => {
        openState = "closed";
      }),
      hasSession: vi.fn(() => openState === "connected"),
      canReconnect: vi.fn(() => openState === "disconnected"),
    } as any);

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-disc"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 初回購読で openSession が 1 回呼ばれる
    hub.handleClientMessage(
      client,
      JSON.stringify({ type: "conversation_subscribe", session: "agy-disc", preview: true }),
    );
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledTimes(1));

    // プロセスだけ死んで disconnected になった（controller に state は残っている）
    openState = "disconnected";
    expect(runtime.hasSession("agy-disc")).toBe(false);

    // ここで submit すると、hub は openSession を呼ばず startTurn に任せる
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_turn_submit",
        id: "sub-disc-1",
        session: "agy-disc",
        text: "切断後の発言",
        clientUserMessageId: "m-disc-1",
      }),
    );

    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_turn_result",
        id: "sub-disc-1",
        status: "started",
      });
    });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(startTurn).toHaveBeenCalledTimes(1);
  });

  test("H7/H11: agy_session_open の起動時 model 指定・agy_model_list の modes/commands・agy_mode_set・agy_commands_update が動く", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-h7",
      cwd: "/tmp/agy-h7",
      createdAt: 1,
      agent: "agy",
    });

    const openSession = vi.fn(async () => ({
      providerSessionId: "agy-sid-h7",
      history: [],
    }));
    let currentModel = "gemini-4-neon-high";
    const setModel = vi.fn(async (_session: string, modelId: string) => {
      currentModel = modelId;
    });
    const setMode = vi.fn(async (session: string, modeId: string) => {
      if (modeId === "invalid") {
        throw new Error(`mode not found: ${modeId} (${session})`);
      }
    });
    let currentMode = "agent";
    let capturedCallbacks: AgyTurnControllerCallbacks | undefined;

    const runtime = makeFakeAgyRuntime({
      openSession,
      setModel,
      listModels: vi.fn(() => [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
      ]),
      currentModelId: vi.fn(() => currentModel),
      listModes: vi.fn(() => [
        { modeId: "agent", name: "Agent" },
        { modeId: "plan", name: "Plan" },
      ]),
      currentModeId: vi.fn(() => currentMode),
      setMode: vi.fn(async (session: string, modeId: string) => {
        await setMode(session, modeId);
        currentMode = modeId;
      }),
      listCommands: vi.fn(() => [
        { name: "goal", description: "自律ゴールを開始" },
        { name: "/compact", description: "会話を要約" },
      ]),
    } as any);

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-h7"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (callbacks) => {
        capturedCallbacks = callbacks;
        return runtime;
      },
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 1. agy_session_open with initial model
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-h7-1",
        session: "agy-h7",
        cwd: "/tmp/agy-h7",
        model: "gemini-3.8-flash-low",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "open-h7-1",
        providerSessionId: "agy-sid-h7",
      });
    });
    expect(setModel).toHaveBeenCalledWith("agy-h7", "gemini-3.8-flash-low");

    // 2. agy_model_list returns models, modes, currentModeId, normalized commands
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_model_list",
        id: "list-h7-1",
        session: "agy-h7",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_model_list_result",
        id: "list-h7-1",
        models: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
        ],
        currentModelId: "gemini-3.8-flash-low",
        modes: [
          { modeId: "agent", name: "Agent" },
          { modeId: "plan", name: "Plan" },
        ],
        currentModeId: "agent",
        commands: [
          { name: "/goal", summary: "自律ゴールを開始" },
          { name: "/compact", summary: "会話を要約" },
        ],
      });
    });

    // 3. agy_mode_set success and failure
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_mode_set",
        id: "mset-ok",
        session: "agy-h7",
        modeId: "plan",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_mode_set_result",
        id: "mset-ok",
        ok: true,
      });
    });
    expect(setMode).toHaveBeenCalledWith("agy-h7", "plan");

    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_mode_set",
        id: "mset-ng",
        session: "agy-h7",
        modeId: "invalid",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_mode_set_result",
        id: "mset-ng",
        ok: false,
        error: "mode not found: invalid (agy-h7)",
      });
    });

    // 4. H11 onCommands broadcasts normalized agy_commands_update
    capturedCallbacks?.onCommands?.("agy-h7", [
      { name: "plan", description: "計画モード" },
      { name: "/goal", description: "自律ゴール" },
    ]);
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_commands_update",
        session: "agy-h7",
        commands: [
          { name: "/plan", summary: "計画モード" },
          { name: "/goal", summary: "自律ゴール" },
        ],
      });
    });
  });

  test("新しい会話の起動時 mode 指定: 開いた応答より前に session/set_mode し、同じモードや失敗では止めない", async () => {
    const store = makeTempStore();
    for (const name of ["agy-mode-a", "agy-mode-b", "agy-mode-c"]) {
      store.put({ name, cwd: `/tmp/${name}`, createdAt: 1, agent: "agy" });
    }
    const modeBySession = new Map<string, string>();
    const events: string[] = [];
    const setMode = vi.fn(async (session: string, modeId: string) => {
      events.push(`setMode:${session}:${modeId}`);
      if (session === "agy-mode-c") throw new Error("mode not available");
      modeBySession.set(session, modeId);
    });
    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async (params: { session: string }) => ({
        providerSessionId: `sid-${params.session}`,
        history: [],
      })),
      setModel: vi.fn(async () => {}),
      listModels: vi.fn(() => []),
      currentModeId: vi.fn((session: string) => modeBySession.get(session) ?? "default"),
      setMode,
    } as any);
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-launch-mode"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => {
      const message = decodeHubServerLine(line);
      if ((message as { type?: string } | null)?.type === "agy_session_open_result") {
        events.push(`opened:${(message as { id: string }).id}`);
      }
      received.push(message);
    });

    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open", id: "open-a", session: "agy-mode-a", cwd: "/tmp/agy-mode-a", mode: "plan",
    }));
    await vi.waitFor(() => {
      expect(received).toContainEqual({ type: "agy_session_open_result", id: "open-a", providerSessionId: "sid-agy-mode-a" });
    });
    expect(events).toEqual(["setMode:agy-mode-a:plan", "opened:open-a"]);

    // いまのモードと同じなら切り替えない。
    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open", id: "open-b", session: "agy-mode-b", cwd: "/tmp/agy-mode-b", mode: "default",
    }));
    await vi.waitFor(() => {
      expect(received).toContainEqual({ type: "agy_session_open_result", id: "open-b", providerSessionId: "sid-agy-mode-b" });
    });
    expect(setMode).not.toHaveBeenCalledWith("agy-mode-b", expect.anything());

    // 切り替えに失敗しても会話は開く。
    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open", id: "open-c", session: "agy-mode-c", cwd: "/tmp/agy-mode-c", mode: "auto",
    }));
    await vi.waitFor(() => {
      expect(received).toContainEqual({ type: "agy_session_open_result", id: "open-c", providerSessionId: "sid-agy-mode-c" });
    });
    expect(setMode).toHaveBeenCalledWith("agy-mode-c", "auto");
  });

  test("背景コマンド・子のエージェント（subagent_node）: 最新の状態だけを履歴に持ち、実行中の数は購読が切れても残し、中身は制御役から返す", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    const store = makeTempStore();
    store.put({ name: "agy-bg", cwd: "/tmp/agy-bg", createdAt: 1, agent: "agy", providerSessionId: "agy-sid-bg" });
    const subagentTranscript = vi.fn(() => ({ entries: [{ role: "assistant" as const, text: "report" }], omitted: 3 }));
    const settings = new Map<string, { modeId?: string; modelId?: string }>();
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-background"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agySessionSettingsStore: {
        get: (id) => settings.get(id) ?? null,
        remember: (id, patch) => { settings.set(id, { ...settings.get(id), ...patch }); },
      },
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        // 子のエージェントが動いている間は、購読が切れても会話を閉じない。
        return makeFakeAgyRuntime({ subagentTranscript, hasActiveWork: () => true });
      },
    });
    const node = (nodeId: string, status: "running" | "completed", extra: Record<string, unknown> = {}): ControlMessage => ({
      type: "subagent_node",
      v: 2,
      node: {
        nodeId, toolUseId: `tool-${nodeId}`, parentNodeId: "root", agentType: "research", label: nodeId,
        depth: 1, status, currentActivity: null, ts: 1, ...extra,
      },
    });
    const command = { kind: "command", agentType: "Bash", command: "make" };
    const subscribe = (client: object, received: any[]): void => {
      hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
      hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-bg", preview: true }));
    };
    const historyDone = (received: any[]) => () => {
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true);
    };
    const nodesOf = (received: any[]) => received
      .filter((m) => m.type === "conversation_event" && m.payload?.type === "subagent_node")
      .map((m) => [m.serverSeq > 0, m.payload.node.nodeId, m.payload.node.status]);

    const first = {};
    const firstReceived: any[] = [];
    subscribe(first, firstReceived);
    await vi.waitFor(historyDone(firstReceived));

    callbacks.onChatItem("agy-bg", node("child-a", "running"));
    callbacks.onChatItem("agy-bg", node("agy-cmd-1", "running", command));
    expect(nodesOf(firstReceived)).toEqual([[true, "child-a", "running"], [true, "agy-cmd-1", "running"]]);
    // 一覧の「エージェント N」はコマンドを数えない。
    expect(firstReceived.filter((m) => m.type === "session_agents")).toEqual([
      { type: "session_agents", items: [{ session: "agy-bg", running: 1 }] },
    ]);

    // 購読が切れても、hub の中の制御役が終わりまで見届けるので数から外さない。
    hub.handleClientMessage(first, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-bg" }));
    expect(firstReceived.filter((m) => m.type === "session_agents")).toHaveLength(1);
    callbacks.onChatItem("agy-bg", node("agy-cmd-1", "completed", { ...command, exitCode: 0 }));

    // 後から開いた端末には、ノードごとに最新の状態だけを履歴で送る。
    const second = {};
    const secondReceived: any[] = [];
    subscribe(second, secondReceived);
    await vi.waitFor(historyDone(secondReceived));
    expect(nodesOf(secondReceived)).toEqual([[false, "child-a", "running"], [false, "agy-cmd-1", "completed"]]);

    // 中身（子の会話・コマンドの出力）は制御役から返す。
    hub.handleClientMessage(second, JSON.stringify({
      type: "conversation_subagent_transcript_request", id: "tr-1", session: "agy-bg", nodeId: "child-a", before: 5,
    }));
    expect(subagentTranscript).toHaveBeenCalledWith("agy-bg", "child-a", 5);
    expect(secondReceived).toContainEqual(expect.objectContaining({
      type: "conversation_subagent_transcript_response",
      id: "tr-1",
      session: "agy-bg",
      payload: expect.objectContaining({ nodeId: "child-a", entries: [{ role: "assistant", text: "report" }], omitted: 3 }),
    }));

    callbacks.onChatItem("agy-bg", node("child-a", "completed"));
    expect(secondReceived.filter((m) => m.type === "session_agents").at(-1)).toEqual(
      { type: "session_agents", items: [{ session: "agy-bg", running: 0 }] },
    );

    // 会話ごとのモード・モデルの記録は、制御役から使える。
    expect(callbacks.recallSettings?.("agy-sid-bg")).toBeNull();
    callbacks.rememberSettings?.("agy-sid-bg", { modeId: "auto" });
    expect(callbacks.recallSettings?.("agy-sid-bg")).toEqual({ modeId: "auto" });
  });

  test("子のエージェントが動いている間は購読が切れても会話を閉じず、最後の 1 つが終わってから 30 分静かなら閉じる", async () => {
    let callbacks!: AgyTurnControllerCallbacks;
    let activeWork = true;
    const closed = vi.fn();
    const store = makeTempStore();
    store.put({ name: "agy-kids", cwd: "/tmp/agy-kids", createdAt: 1, agent: "agy", providerSessionId: "agy-sid-kids" });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-kids"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (cb) => {
        callbacks = cb;
        return makeFakeAgyRuntime({ closeSession: closed, hasActiveWork: () => activeWork });
      },
    });
    const node = (nodeId: string, status: "running" | "completed"): ControlMessage => ({
      type: "subagent_node",
      v: 2,
      node: {
        nodeId, toolUseId: `tool-${nodeId}`, parentNodeId: "root", agentType: "swarm", label: nodeId,
        depth: 1, status, currentActivity: null, ts: 1,
      },
    });
    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: "agy-kids", preview: true }));
    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE_STREAM_ID)).toBe(true);
    });

    // まとめ役のターンは終わっているが、ワーカーが 2 つ動いている。
    callbacks.onChatItem("agy-kids", node("worker-a", "running"));
    callbacks.onChatItem("agy-kids", node("worker-b", "running"));
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: "agy-kids" }));
    expect(closed).not.toHaveBeenCalled();
    expect(hub.openAgySessionCount).toBe(1);

    // 1 つ終わっても、まだ動いているものがあれば閉じない。
    callbacks.onChatItem("agy-kids", node("worker-a", "completed"));
    expect(closed).not.toHaveBeenCalled();

    // 最後の 1 つが終わっても、すぐには閉じない（直後にまとめ役が起きて続きを書くことがある）。
    // ほかのきっかけが来なくても、AGY_IDLE_CLOSE_MS（30 分）静かなら閉じる（閉じないと agy のプロセスが残り続ける）。
    vi.useFakeTimers();
    try {
      activeWork = false;
      callbacks.onChatItem("agy-kids", node("worker-b", "completed"));
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(closed).toHaveBeenCalledWith("agy-kids");
      expect(hub.openAgySessionCount).toBe(0);
    } finally {
      hub.close();
      vi.useRealTimers();
    }
  });

  test("agy_session_open でモデル切替後の工数同期と、Orchestrator 切替時の efforts: [] / lastEffort クリアが動く", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-eff-hub",
      cwd: "/tmp/agy-eff-hub",
      createdAt: 1,
      agent: "agy",
    });

    let currentModel = "gemini-4-neon";
    let currentEffort: string | undefined = "high";
    const setModel = vi.fn(async (_session: string, modelId: string) => {
      currentModel = modelId;
      // 切替先が Carbon なら既定の low になり、Orchestrator なら工数なしになるケースを模す。
      if (modelId === "gemini-4-carbon") {
        currentEffort = "low";
      } else if (modelId === "gemini-pro-orchestrator-neon") {
        currentEffort = undefined;
      }
    });
    const setThoughtLevel = vi.fn(async (_session: string, effort: string) => {
      currentEffort = effort;
    });

    const runtime = makeFakeAgyRuntime({
      openSession: vi.fn(async () => ({
        providerSessionId: "agy-sid-eff-hub",
        history: [],
        config: {
          model: {
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          thoughtLevel: {
            currentValue: "high",
            options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
          },
          mode: null,
          availableModels: [],
          currentModelId: "gemini-4-neon",
          hasConfigOptions: true,
        },
      })),
      listModels: vi.fn(() => [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "high"] },
        { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", supportedEfforts: ["low", "high"] },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ]),
      currentModelId: vi.fn(() => currentModel),
      setModel,
      listEfforts: vi.fn(() => (currentModel === "gemini-pro-orchestrator-neon" ? [] : ["low", "high"])),
      currentEffort: vi.fn(() => currentEffort),
      setThoughtLevel,
    } as any);

    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("hub-agy-eff"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => runtime,
    });

    const client = {};
    const received: any[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));

    // 1. 既定モデル(neon)の既定工数(high)と同じ "high" を指定しつつ carbon へ切替。
    //    setModel 後に carbon の工数が "low" に変わっているため、setThoughtLevel("high") がスキップされてはならない。
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_session_open",
        id: "open-eff-1",
        session: "agy-eff-hub",
        cwd: "/tmp/agy-eff-hub",
        model: "gemini-4-carbon",
        effort: "high",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_session_open_result",
        id: "open-eff-1",
        providerSessionId: "agy-sid-eff-hub",
      });
    });
    expect(setModel).toHaveBeenCalledWith("agy-eff-hub", "gemini-4-carbon");
    expect(setThoughtLevel).toHaveBeenCalledWith("agy-eff-hub", "high");

    // 2. ライブで Orchestrator へ切り替えると、lastEffort がクリアされ agy_model_list で efforts: [] / currentEffort なしになる。
    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_model_set",
        id: "mset-orch",
        session: "agy-eff-hub",
        modelId: "gemini-pro-orchestrator-neon",
      }),
    );
    await vi.waitFor(() => {
      expect(received).toContainEqual({
        type: "agy_model_set_result",
        id: "mset-orch",
        ok: true,
      });
    });

    hub.handleClientMessage(
      client,
      JSON.stringify({
        type: "agy_model_list",
        id: "list-orch",
        session: "agy-eff-hub",
      }),
    );
    await vi.waitFor(() => {
      const msg = received.find((m) => m.type === "agy_model_list_result" && m.id === "list-orch");
      expect(msg).toBeDefined();
      expect(msg.currentModelId).toBe("gemini-pro-orchestrator-neon");
      expect(msg.efforts).toEqual([]);
      expect(msg.currentEffort).toBeUndefined();
    });
  });
});
