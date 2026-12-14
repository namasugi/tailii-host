// agyImages.test.ts — Agy 会話の添付・Read 画像サムネ配信（live / loaded history / dedupe）

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import { AcpClient } from "../src/agy/acpClient.js";
import {
  AgyTurnController,
  type AgyProcessLeaseLike,
  type AgyProcessPoolLike,
} from "../src/agy/agyTurnController.js";
import { ImageService } from "../src/chat/imageService.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const SESSION = "agy-img";
const CONVERSATION = "agy-sid-img";
const HISTORY_BEGIN = "pc:history-begin";
const HISTORY_DONE = "pc:history-done";

function makeAcpPeer() {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const splitter = new NdjsonLineSplitter();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  clientToAgent.on("data", (chunk: Buffer) => {
    splitter.push(chunk, (line) => {
      const text = line.toString("utf8").trim();
      if (!text) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    });
  });
  const client = new AcpClient({ input: agentToClient, output: clientToAgent });
  const processStartedAtMs = Date.now();
  const pool: AgyProcessPoolLike = {
    async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
      return { cwd, client, processStartedAtMs, release() {} };
    },
  };
  return {
    pool,
    next(): Promise<Record<string, unknown>> {
      const item = queue.shift();
      return item ? Promise.resolve(item) : new Promise((resolve) => waiters.push(resolve));
    },
    send(msg: Record<string, unknown>): void {
      agentToClient.write(JSON.stringify(msg) + "\n");
    },
    update(update: Record<string, unknown>): void {
      agentToClient.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: CONVERSATION, update },
      }) + "\n");
    },
  };
}

function makeHub(peer: ReturnType<typeof makeAcpPeer>, imageService: ImageService) {
  const store = makeTempStore();
  store.put({ name: SESSION, cwd: "/tmp/agy-img", createdAt: 1, agent: "agy", providerSessionId: CONVERSATION });
  const hub = new SessionHub({
    runner: async () => ok(""),
    heartbeatDir: makeTempDir("hub-agy-img-hb"),
    metadataStore: store,
    timeoutSeconds: 1800,
    imageService,
    agyTurnControllerFactory: (callbacks) => new AgyTurnController(peer.pool, callbacks, {
      childAgents: { list: () => [], transcript: () => ({ entries: [], omitted: 0 }) },
    }),
  });
  const client = {};
  const received: any[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  return { hub, client, received };
}

function makeImageFile(root: string, rel: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return full;
}

describe("Agy セッションの画像サムネ配信", () => {
  test("live のユーザー添付で image_available を配信し、同一パスの Read を重複抑止・別パス Read は配信する", async () => {
    const root = makeTempDir("agy-live-images");
    const uploadPath = makeImageFile(root, ".tailii/uploads/shot.jpg");
    const otherPath = makeImageFile(root, "diagram.png");
    const thumbnailer = vi.fn(async () => ({ thumbnailBase64: "QUFB", width: 320, height: 240 }));
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });

    const peer = makeAcpPeer();
    const { hub, client, received } = makeHub(peer, imageService);

    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
    const load = await peer.next();
    expect(load["method"]).toBe("session/load");
    peer.send({ jsonrpc: "2.0", id: load["id"], result: { sessionId: CONVERSATION } });
    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE)).toBe(true);
    });

    // ユーザーが添付画像パス付きでターン送信。
    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_turn_submit",
      id: "turn-1",
      session: SESSION,
      text: `${uploadPath} この画像を確認して`,
      clientUserMessageId: "c1",
    }));
    const prompt = await peer.next();
    expect(prompt["method"]).toBe("session/prompt");

    // 同一パスの Read（添付と重複するので抑止される）と、別パスの Read（配信される）。
    peer.update({
      sessionUpdate: "tool_call",
      toolCallId: "read_dup",
      status: "completed",
      name: "read_file",
      kind: "read",
      title: "Read shot.jpg",
      rawInput: { Path: uploadPath },
    });
    peer.update({
      sessionUpdate: "tool_call",
      toolCallId: "read_other",
      status: "in_progress",
      name: "read_file",
      kind: "read",
      title: "Read diagram.png",
      rawInput: { Path: otherPath },
    });
    peer.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "read_other",
      status: "completed",
      name: "read_file",
      kind: "read",
      title: "Read diagram.png",
      rawInput: { Path: otherPath },
    });
    peer.send({ jsonrpc: "2.0", id: prompt["id"], result: { stopReason: "end_turn" } });

    const images = () => received
      .filter((m) => m.type === "conversation_event" && m.payload?.type === "image_available")
      .map((m) => m.payload);

    await vi.waitFor(() => {
      expect(images()).toHaveLength(2);
    });

    expect(images()).toMatchObject([
      { type: "image_available", id: `att-agy-${CONVERSATION}-t0-u-0`, path: uploadPath },
      { type: "image_available", id: "read-agy-tool-read_other", path: otherPath },
    ]);
    // 同一パスの Read は重複発行されない。
    expect(images().some((img) => img.id === "read-agy-tool-read_dup")).toBe(false);

    // 後から購読したクライアントにも履歴内に両方の image_available が届く（重複なし）。
    const late = {};
    const lateReceived: any[] = [];
    hub.registerClient(late, (line) => lateReceived.push(decodeHubServerLine(line)));
    hub.handleClientMessage(late, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));

    const lateImages = lateReceived
      .filter((m) => m.type === "conversation_event" && m.payload?.type === "image_available")
      .map((m) => m.payload);
    expect(lateImages).toMatchObject([
      { id: `att-agy-${CONVERSATION}-t0-u-0`, path: uploadPath },
      { id: "read-agy-tool-read_other", path: otherPath },
    ]);

    hub.close();
  });

  test("session/load の履歴に含まれるユーザー添付と別パス Read を image_available で補完して配信する", async () => {
    const root = makeTempDir("agy-loaded-history-images");
    const uploadPath = makeImageFile(root, ".tailii/uploads/history.jpg");
    const otherPath = makeImageFile(root, "chart.png");
    const thumbnailer = vi.fn(async () => ({ thumbnailBase64: "QUFB", width: 200, height: 150 }));
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });

    const peer = makeAcpPeer();
    const { hub, client, received } = makeHub(peer, imageService);

    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
    const load = await peer.next();
    expect(load["method"]).toBe("session/load");

    // session/load の応答前に履歴チャンクが流れる。
    peer.update({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: `${uploadPath} 履歴の添付` },
    });
    peer.update({
      sessionUpdate: "tool_call",
      toolCallId: "hist_read_dup",
      status: "completed",
      name: "read_file",
      kind: "read",
      title: "Read history.jpg",
      rawInput: { Path: uploadPath },
    });
    peer.update({
      sessionUpdate: "tool_call",
      toolCallId: "hist_read_other",
      status: "completed",
      name: "read_file",
      kind: "read",
      title: "Read chart.png",
      rawInput: { Path: otherPath },
    });
    peer.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "確認しました" },
    });
    peer.send({ jsonrpc: "2.0", id: load["id"], result: { sessionId: CONVERSATION } });

    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE)).toBe(true);
    });

    const payloads = received
      .filter((m) => m.type === "conversation_event")
      .map((m) => m.payload);
    const beginIdx = payloads.findIndex((p) => p.type === "chat_output" && p.streamId === HISTORY_BEGIN);
    const doneIdx = payloads.findIndex((p) => p.type === "chat_output" && p.streamId === HISTORY_DONE);
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(beginIdx);

    const historySlice = payloads.slice(beginIdx + 1, doneIdx);
    const historyImages = historySlice.filter((p) => p.type === "image_available");
    expect(historyImages).toMatchObject([
      { id: `att-agy-${CONVERSATION}-t0-u-0`, path: uploadPath },
      { id: "read-agy-tool-hist_read_other", path: otherPath },
    ]);
    // 添付直後に att- 画像、別パス Read 直後に read- 画像が並ぶ。
    const userIdx = historySlice.findIndex((p) => p.type === "chat_output" && p.role === "user");
    const attImgIdx = historySlice.findIndex((p) => p.type === "image_available" && p.id === `att-agy-${CONVERSATION}-t0-u-0`);
    expect(attImgIdx).toBe(userIdx + 1);
    const otherToolIdx = historySlice.findIndex((p) => p.type === "tool_activity" && p.activity.id === "agy-tool-hist_read_other");
    const otherImgIdx = historySlice.findIndex((p) => p.type === "image_available" && p.id === "read-agy-tool-hist_read_other");
    expect(otherImgIdx).toBe(otherToolIdx + 1);

    hub.close();
  });

  test("agy_session_open で未購読のまま読み込んだ履歴の添付も、後から購読した端末へ image_available で届く", async () => {
    const root = makeTempDir("agy-open-unsub-images");
    const uploadPath = makeImageFile(root, ".tailii/uploads/preopen.jpg");
    const thumbnailer = vi.fn(async () => ({ thumbnailBase64: "QUFB", width: 160, height: 120 }));
    const imageService = new ImageService({ indexBase: path.join(root, "index"), thumbnailer });

    const peer = makeAcpPeer();
    const { hub, client, received } = makeHub(peer, imageService);

    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open",
      id: "open-1",
      session: SESSION,
      cwd: "/tmp/agy-img",
      providerSessionId: CONVERSATION,
    }));
    const load = await peer.next();
    expect(load["method"]).toBe("session/load");
    peer.update({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: `${uploadPath} 先開き添付` },
    });
    peer.send({ jsonrpc: "2.0", id: load["id"], result: { sessionId: CONVERSATION } });

    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "agy_session_open_result" && m.id === "open-1")).toBe(true);
    });

    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
    const subImages = received
      .filter((m) => m.type === "conversation_event" && m.payload?.type === "image_available")
      .map((m) => m.payload);
    expect(subImages).toMatchObject([
      { id: `att-agy-${CONVERSATION}-t0-u-0`, path: uploadPath },
    ]);

    hub.close();
  });
});
