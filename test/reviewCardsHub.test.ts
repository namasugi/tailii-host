import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import type { ReviewCardsRequest, ReviewCardsResponse } from "../src/commands/reviewCommand.js";
import { pendingReviewCardsCleanups } from "../src/hub/reviewCardsCleanup.js";
import { connectHubSocket } from "../src/hub/hubClient.js";
import { startHubSocket } from "../src/hub/hubDaemon.js";
import { ReviewCardsRelay } from "../src/hub/reviewCardsRelay.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { decodeControlMessage, encodeControlMessage, type ControlMessage, type SessionInfo } from "../src/protocol.js";
import { ReviewCardsStore } from "../src/reviewCards/store.js";
import { ClaudeSessionStore } from "../src/sessions/claudeSessionStore.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { MockTmuxRunner, ok, startEngine } from "./helpers.js";

const conversationId = "d3b0127a-9813-4362-9b1e-67de4b2b2094";

async function requestCli(socketPath: string, request: ReviewCardsRequest): Promise<ReviewCardsResponse> {
  const client = createConnection(socketPath);
  try {
    return await new Promise((resolve, reject) => {
      let received = "";
      client.setEncoding("utf8").setTimeout(3_000, () => reject(new Error("Review CLI socket timeout")));
      client.once("error", reject);
      client.once("connect", () => client.write(JSON.stringify(request) + "\n"));
      client.on("data", (chunk: string) => {
        received += chunk;
        if (received.includes("\n")) resolve(JSON.parse(received));
      });
    });
  } finally {
    client.destroy();
  }
}

describe("確認カードの hub と engine", () => {
  it("CLI で出した HTML をプレビューし、同じ依頼を 1 回だけ会話へ届けて削除する", async () => {
    const root = mkdtempSync("/tmp/tailii-review-hub-");
    const cwd = join(root, "work");
    const snapshotRoot = join(root, ".tailii", "review-cards");
    mkdirSync(cwd);
    const html = "<html><body>確認カード</body></html>";
    const secret = join(root, "secret.txt");
    writeFileSync(join(cwd, "preview.html"), html);
    writeFileSync(join(cwd, "sibling.html"), "<html><p>別カード</p></html>");
    writeFileSync(secret, "秘密");
    const metadataStore = new SessionMetadataStore(join(root, "sessions"));
    metadataStore.put({ name: "review-room", cwd, createdAt: 1, providerSessionId: conversationId });
    const sessions: SessionInfo[] = [
      { name: "review-room", cwd, alive: true, providerSessionId: conversationId },
      { name: "codex-room", cwd, alive: true, agent: "codex", providerSessionId: "codex-thread" },
    ];
    let release!: () => void;
    const sending = new Promise<void>((resolve) => { release = resolve; });
    const chatInjector = vi.fn(async () => { await sending; });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: join(root, "heartbeats"), metadataStore, timeoutSeconds: 1800,
      chatReceiptsPath: join(root, "receipts.json"), chatInjector,
    });
    const store = new ReviewCardsStore(snapshotRoot);
    const reviewCards = new ReviewCardsRelay({ store, hub, listSessions: async () => sessions, titleFor: () => "会話の題" });
    const socketPath = join(root, "hub.sock");
    const server = await startHubSocket({ hub, reviewCards, socketPath, version: "test" });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const engine = startEngine({
      hub, hubLink: link, homeDir: root, claudeSessionStore: new ClaudeSessionStore(join(root, "claude-projects")),
      sessionManager: new TmuxSessionManager({ store: metadataStore, runner: new MockTmuxRunner(() => ok("")).runner }),
    });
    const write = (message: ControlMessage): void => engine.writeLine(encodeControlMessage(message).trimEnd());
    const read = async (type: string): Promise<ControlMessage> => decodeControlMessage(await engine.lines.nextOfType(type));
    const cli = { type: "review_cards_request", v: 1, id: "cli-request" } as const;
    try {
      expect(await read("channel_hello")).toMatchObject({ reviewCards: 1 });
      write({ type: "channel_hello", v: 1, maxVersion: 2 });
      expect(await link.waitUntilReady?.(2_000)).toBe(true);

      // 段階 1 の hub へは、未知の欄を落として従来の完了として扱わせない。
      write({ type: "task_action", v: 2, id: "unsupported-task-review", taskId: "task-id", action: "approve",
        reviewAttempt: 1, deckId: "deck-id", cardAnswers: [{ cardId: "card-id", verdict: "ok" }] });
      expect(await read("task_action_result")).toMatchObject({ ok: false, error: "task_review_cards_unsupported" });

      expect(await requestCli(socketPath, { ...cli, op: "list", cwd }))
        .toMatchObject({ ok: false, error: { code: "conversation_ambiguous", candidates: ["codex-room", "review-room"] } });
      expect(await requestCli(socketPath, { ...cli, op: "list", cwd, codexThreadId: "codex-thread" }))
        .toMatchObject({ ok: true, decks: [] });

      const put = await requestCli(socketPath, { ...cli, op: "put", cwd, environmentConversation: "review-room", input: {
        cards: [
          { id: "preview", kind: "look", title: "見た目", ask: "読みやすいですか。", show: [{ type: "html", path: "preview.html" }] },
          { id: "sibling", kind: "look", title: "別の画面", ask: "読みやすいですか。", show: [{ type: "html", path: "sibling.html" }] },
        ],
      } });
      expect(put).toMatchObject({ ok: true, cards: 2, conversation: "review-room", warnings: [] });
      if (!put.ok || !("deckId" in put)) throw new Error("review put failed");
      const { deckId } = put;
      expect(await read("review_cards_changed")).toMatchObject({ v: 2, conversationId, deck: { deckId, state: "open" } });

      write({ type: "review_cards_list_request", v: 2, id: "list", conversationIds: [conversationId] });
      expect(await read("review_cards_list_response"))
        .toMatchObject({ id: "list", decks: [{ deckId, cards: 2, title: "会話の題" }] });
      write({ type: "review_cards_get_request", v: 2, id: "get", deckId });
      const gotten = await read("review_cards_get_response");
      expect(gotten).toMatchObject({ id: "get", deck: { deckId } });
      if (gotten.type !== "review_cards_get_response" || !gotten.deck) throw new Error("review get failed");
      const snapshot = gotten.deck.cards[0]?.show[0];
      const sibling = gotten.deck.cards[1]?.show[0];
      if (snapshot?.type !== "html" || sibling?.type !== "html") throw new Error("review HTML missing");
      rmSync(join(cwd, "preview.html"));
      rmSync(join(cwd, "sibling.html"));

      write({ type: "preview_open", v: 2, id: "preview", target: snapshot.path });
      const preview = await read("preview_ready");
      if (preview.type !== "preview_ready") throw new Error("preview failed");
      const htmlResponse = await fetch(preview.url, { redirect: "manual" });
      expect(htmlResponse.status).toBe(200);
      expect(htmlResponse.headers.get("set-cookie")).toBeNull();
      expect(await htmlResponse.text()).toBe(html);
      for (const hostFile of [secret, sibling.path]) {
        expect((await fetch(new URL(hostFile, preview.url))).status).toBe(404);
      }
      write({ type: "preview_close", v: 2, id: "preview" });

      const answer = { type: "review_cards_answer", v: 2, requestId: "answer", deckId,
        answers: [{ cardId: "preview", verdict: "ok" }, { cardId: "sibling", verdict: "ok" }] } as const;
      sessions[0]!.alive = false;
      write({ ...answer, requestId: "closed", answers: [...answer.answers] });
      expect(await read("review_cards_answer_result")).toMatchObject({ requestId: "closed", ok: false, error: { code: "conversation_unavailable" } });
      sessions[0]!.alive = true;
      write({ ...answer, answers: [...answer.answers] });
      await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledOnce());
      write({ ...answer, answers: [...answer.answers] });
      expect(store.get(deckId)?.state).toBe("open");
      expect(chatInjector.mock.calls[0]).toEqual(expect.arrayContaining(["review-room", expect.stringContaining("全部 OK です。")]));
      release();
      expect(await read("review_cards_answer_result")).toMatchObject({ requestId: "answer", ok: true });
      expect(await read("review_cards_answer_result")).toMatchObject({ requestId: "answer", ok: true });
      write({ ...answer, answers: [...answer.answers] });
      expect(await read("review_cards_answer_result")).toMatchObject({ requestId: "answer", ok: true });
      expect(chatInjector).toHaveBeenCalledOnce();
      expect(await requestCli(socketPath, { ...cli, op: "show", deckId }))
        .toMatchObject({ ok: true, deck: { state: "answered", result: { requestId: "answer", answers: answer.answers } } });

      write({ type: "conversation_delete", v: 2, id: "delete", sessionId: conversationId, agent: "claude" });
      expect(await read("conversation_delete_result")).toMatchObject({ id: "delete", ok: true });
      expect(await requestCli(socketPath, { ...cli, op: "show", deckId }))
        .toMatchObject({ ok: false, error: { code: "deck_not_found" } });
    } finally {
      release();
      await engine.teardown();
      await server?.close();
      hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("確認カードを自動で出すスイッチを engine 経由で切り替え、変化の知らせがクライアントまで届く", async () => {
    const root = mkdtempSync("/tmp/tailii-review-auto-engine-");
    const metadataStore = new SessionMetadataStore(join(root, "sessions"));
    metadataStore.put({ name: "review-room", cwd: root, createdAt: 1, providerSessionId: conversationId, claudeHooks: true });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: join(root, "heartbeats"), metadataStore, timeoutSeconds: 1800,
      chatReceiptsPath: join(root, "receipts.json"),
    });
    const reviewCards = new ReviewCardsRelay({
      store: new ReviewCardsStore(join(root, "review-cards")), hub, titleFor: () => null,
      listSessions: async () => [{ name: "review-room", cwd: root, alive: true, providerSessionId: conversationId }],
    });
    const socketPath = join(root, "hub.sock");
    const server = await startHubSocket({ hub, reviewCards, socketPath, version: "test" });
    const link = connectHubSocket({ socketPath, ensureDaemon: () => {} });
    const engine = startEngine({
      hub, hubLink: link, homeDir: root, claudeSessionStore: new ClaudeSessionStore(join(root, "claude-projects")),
      sessionManager: new TmuxSessionManager({ store: metadataStore, runner: new MockTmuxRunner(() => ok("")).runner }),
    });
    const write = (message: ControlMessage): void => engine.writeLine(encodeControlMessage(message).trimEnd());
    const read = async (type: string): Promise<ControlMessage> => decodeControlMessage(await engine.lines.nextOfType(type));
    try {
      expect(await read("channel_hello")).toMatchObject({ reviewCards: 1, reviewCardsAuto: 1 });
      write({ type: "channel_hello", v: 1, maxVersion: 2 });
      expect(await link.waitUntilReady?.(2_000)).toBe(true);
      write({ type: "review_cards_auto_set", v: 2, requestId: "auto-on", conversationId, on: true });
      // 結果と変化の知らせは別の経路で届くので、順番を決めずに両方を待つ。
      const received = new Map<string, ControlMessage>();
      while (received.size < 2) {
        const message = decodeControlMessage(await engine.lines.next(5_000));
        if (message.type === "review_cards_auto_result" || message.type === "review_cards_auto_changed") received.set(message.type, message);
      }
      expect(received.get("review_cards_auto_result")).toMatchObject({
        requestId: "auto-on", conversationId, ok: true, auto: { on: true, available: true },
      });
      expect(received.get("review_cards_auto_changed")).toMatchObject({
        conversation: "review-room", conversationId, auto: { on: true, available: true },
      });
      write({ type: "review_cards_list_request", v: 2, id: "auto-list", conversationIds: [conversationId] });
      expect(await read("review_cards_list_response")).toMatchObject({ id: "auto-list", auto: { [conversationId]: { on: true } } });
    } finally {
      await engine.teardown();
      await server?.close();
      hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("配送不明の答えを同じ依頼 ID で打ち直しても再注入しない", async () => {
    const root = mkdtempSync("/tmp/tailii-review-retry-");
    const session = "review-room";
    const metadataStore = new SessionMetadataStore(join(root, "sessions"));
    metadataStore.put({ name: session, cwd: root, createdAt: 1, providerSessionId: conversationId });
    const chatInjector = vi.fn(async () => { throw new Error("Enter の結果を確認できない"); });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: join(root, "heartbeats"), metadataStore, timeoutSeconds: 1800,
      chatReceiptsPath: join(root, "receipts.json"), chatInjector,
    });
    const store = new ReviewCardsStore(join(root, "review-cards"));
    const relay = new ReviewCardsRelay({
      store, hub, titleFor: () => null,
      listSessions: async () => [{ name: session, cwd: root, alive: true, providerSessionId: conversationId }],
    });
    try {
      const { deck: { deckId } } = await store.put({ cwd: root, conversation: session, conversationId }, {
        cards: [{ kind: "text", title: "文言", ask: "分かりやすいですか。", show: [{ type: "text", text: "こんにちは。" }] }],
      });
      const request = { type: "review_cards_answer", v: 2, deckId, requestId: "uncertain",
        answers: [{ cardId: "c1", verdict: "ok" }] } as const;
      const answer = () => relay.handleApp({}, { ...request, answers: [...request.answers] });
      expect(await answer()).toMatchObject({ ok: false, error: { code: "delivery_unknown" } });
      expect(await answer()).toMatchObject({ ok: false, error: { code: "delivery_unknown" } });
      hub.opsRetireSession(session);
      expect(await answer()).toMatchObject({ ok: false, error: { code: "delivery_unknown" } });
      expect(chatInjector).toHaveBeenCalledOnce();
      expect(store.get(deckId)?.state).toBe("open");
    } finally {
      hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("hub が不通の間に削除した会話の写しを次の hub で消す", async () => {
    const root = mkdtempSync("/tmp/tailii-review-cleanup-");
    const snapRoot = join(root, ".tailii", "review-cards");
    const store = new ReviewCardsStore(snapRoot);
    const metadataStore = new SessionMetadataStore(join(root, "sessions"));
    const session = "review-room";
    const sessionManager = new TmuxSessionManager({ store: metadataStore, runner: new MockTmuxRunner(() => ok("")).runner });
    const engine = startEngine({
      sessionManager, homeDir: root, claudeSessionStore: new ClaudeSessionStore(join(root, "claude-projects")),
      hubLink: { onMessage: null, onReconnect: null, send: () => false, close: () => {},
        waitUntilReady: async () => false, reviewCardsAvailable: () => false },
    });
    try {
      const { deck: { deckId } } = await store.put({ cwd: root, conversation: session, conversationId }, {
        cards: [{ kind: "text", title: "文言", ask: "分かりやすいですか。", show: [{ type: "text", text: "こんにちは。" }] }],
      });
      engine.writeLine(encodeControlMessage({ type: "conversation_delete", v: 2, id: "delete", sessionId: conversationId, agent: "claude" }).trimEnd());
      expect(decodeControlMessage(await engine.lines.nextOfType("conversation_delete_result"))).toMatchObject({ id: "delete", ok: true });
      expect(await pendingReviewCardsCleanups(snapRoot)).toEqual([conversationId]);
      expect(store.get(deckId)).toBeDefined();

      const nextStore = new ReviewCardsStore(snapRoot);
      const nextRelay = new ReviewCardsRelay({ store: nextStore, hub: engine.hub, listSessions: async () => [], titleFor: () => null });
      await nextRelay.drainCleanups();
      expect(nextStore.get(deckId)).toBeUndefined();
      expect(await pendingReviewCardsCleanups(snapRoot)).toEqual([]);
    } finally {
      await engine.teardown();
      engine.hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
