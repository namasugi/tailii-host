// agyHubBackground.test.ts — hub と本物の AgyTurnController をつないで、裏で動くもの（背景コマンド・子のエージェント）の
// 見せ方と、誰も見ていない会話を閉じる間合いを確かめる（偽物は ACP の相手と、子のエージェントの読み取り口だけ）。

import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AcpClient } from "../src/agy/acpClient.js";
import type { AgyChildAgent, AgyChildAgentSource } from "../src/agy/agyChildAgents.js";
import {
  AgyTurnController,
  type AgyProcessLeaseLike,
  type AgyProcessPoolLike,
} from "../src/agy/agyTurnController.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { AGY_IDLE_CLOSE_MS, SessionHub } from "../src/hub/sessionHub.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const SESSION = "agy-work";
const CONVERSATION = "agy-sid-work";
const HISTORY_DONE = "pc:history-done";

/** テスト側で 1 通ずつ動かす ACP の相手。 */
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
  let released = 0;
  // この「agy のプロセス」が起きた時刻。
  const processStartedAtMs = Date.now();
  const pool: AgyProcessPoolLike = {
    async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
      return { cwd, client, processStartedAtMs, release() { released += 1; } };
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
        jsonrpc: "2.0", method: "session/update", params: { sessionId: CONVERSATION, update },
      }) + "\n");
    },
    get released() { return released; },
    processStartedAtMs,
  };
}

function makeHub(peer: ReturnType<typeof makeAcpPeer>, childAgents: AgyChildAgentSource) {
  const store = makeTempStore();
  store.put({ name: SESSION, cwd: "/tmp/agy-work", createdAt: 1, agent: "agy", providerSessionId: CONVERSATION });
  const hub = new SessionHub({
    runner: async () => ok(""),
    heartbeatDir: makeTempDir("hub-agy-real-controller"),
    metadataStore: store,
    timeoutSeconds: 1800,
    agyTurnControllerFactory: (callbacks) => new AgyTurnController(peer.pool, callbacks, {
      childAgents,
      childPollActiveMs: 200,
      childPollIdleMs: 1_000,
      outOfTurnQuietMs: 500,
    }),
  });
  const client = {};
  const received: any[] = [];
  hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)));
  return { hub, client, received };
}

/** 子の記録。時刻は呼んだ時点（＝会話を開いた後に起こされた・動いた子）。 */
function child(conversationId: string, running: boolean): AgyChildAgent {
  return {
    conversationId, role: `Swarm Worker (${conversationId})`, typeName: "worker",
    killed: false, running, startedAtMs: Date.now(), updatedAtMs: Date.now(),
  };
}

const nodeStates = (received: any[]) => received
  .filter((m) => m.type === "conversation_event" && m.payload?.type === "subagent_node")
  .map((m) => `${m.payload.node.nodeId}:${m.payload.node.status}`);
const processingStates = (received: any[]) => received
  .filter((m) => m.type === "session_processing").map((m) => m.state);
const agentCounts = (received: any[]) => received
  .filter((m) => m.type === "session_agents").map((m) => m.items[0].running);

/** 購読して会話を開く（`session/load` に答える）ところまで。 */
async function openAndSubscribe(
  peer: ReturnType<typeof makeAcpPeer>,
  hub: SessionHub,
  client: object,
  received: any[],
): Promise<void> {
  hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
  const load = await peer.next();
  expect(load["method"]).toBe("session/load");
  peer.send({ jsonrpc: "2.0", id: load["id"], result: { sessionId: CONVERSATION } });
  await vi.waitFor(() => {
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE)).toBe(true);
  });
}

async function submitTurn(
  peer: ReturnType<typeof makeAcpPeer>, hub: SessionHub, client: object, text: string,
): Promise<Record<string, unknown>> {
  hub.handleClientMessage(client, JSON.stringify({ type: "agy_turn_submit", id: `turn-${text}`, session: SESSION, text }));
  const prompt = await peer.next();
  expect(prompt["method"]).toBe("session/prompt");
  return prompt;
}

describe("hub と本物の agy 制御役: 裏で動くもの", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("swarm: まとめ役のターンが終わってもワーカーが動く間は閉じず、終わった後の続きを受けてから、静かになって 30 分で閉じる", async () => {
    vi.useFakeTimers();
    const peer = makeAcpPeer();
    let children: AgyChildAgent[] = [];
    const { hub, client, received } = makeHub(peer, {
      list: () => children,
      transcript: () => ({ entries: [], omitted: 0 }),
    });
    await openAndSubscribe(peer, hub, client, received);

    // まとめ役がワーカーを 2 つ起こして、ターンを終える。
    const prompt = await submitTurn(peer, hub, client, "swarm で進めて");
    peer.update({
      sessionUpdate: "tool_call", toolCallId: "call_swarm_add", status: "completed",
      name: "swarm", kind: "other", title: "Run swarm", rawInput: { action: "add", name: "parser", brief: "…" },
    });
    children = [child("worker-a", true), child("worker-b", true)];
    await vi.advanceTimersByTimeAsync(700);
    expect(nodeStates(received)).toEqual(["worker-a:running", "worker-b:running"]);
    expect(agentCounts(received).at(-1)).toBe(2);
    peer.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ワーカーを 2 つ起こしました。" } });
    peer.send({ jsonrpc: "2.0", id: prompt["id"], result: { stopReason: "end_turn" } });
    await vi.advanceTimersByTimeAsync(50);
    expect(processingStates(received)).toEqual(["active", "done"]);

    // 誰も見ていなくても、ワーカーが動いている間は閉じない（閉じると、10 分後に agy のプロセスごと止まる）。
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: SESSION }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hub.openAgySessionCount).toBe(1);
    expect(peer.released).toBe(0);
    // 購読が切れても、一覧の「エージェント N」は残す。
    expect(agentCounts(received).at(-1)).toBe(2);

    // ワーカーが 2 つとも終わる（購読していないので、終わりは一覧の数で分かる）。すぐには閉じない。
    children = [child("worker-a", false), child("worker-b", false)];
    await vi.advanceTimersByTimeAsync(1_500);
    expect(agentCounts(received).slice(-2)).toEqual([1, 0]);
    expect(hub.openAgySessionCount).toBe(1);

    // 報告を受けたまとめ役が起きて、続きを書く（ターンの外の動き）。取り逃さず、処理中 → 完了になる。
    await vi.advanceTimersByTimeAsync(20_000);
    peer.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "2 つとも終わりました。" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(processingStates(received)).toEqual(["active", "done", "active"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(processingStates(received)).toEqual(["active", "done", "active", "done"]);

    // 静かになってから AGY_IDLE_CLOSE_MS（30 分）で閉じ、agy のプロセスを手放す。
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 5_000);
    expect(hub.openAgySessionCount).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.openAgySessionCount).toBe(0);
    expect(peer.released).toBe(1);
    // 閉じた後に「処理中」が残っていない。
    expect(processingStates(received).at(-1)).toBe("done");
    expect(hub.hasAgyTurnsInFlight).toBe(false);
  });

  test("購読より先に開いた会話: 開いたときに読んだ子の状態を、その後に届いた新しい状態の後から配らない", async () => {
    vi.useFakeTimers();
    const peer = makeAcpPeer();
    // この agy のプロセスが起きた後に動いた記録がある子（＝いま動いている）。
    const activeAt = Date.now();
    let children: AgyChildAgent[] = [{ ...child("worker-a", true), startedAtMs: activeAt, updatedAtMs: activeAt }];
    const { hub, client, received } = makeHub(peer, {
      list: () => children,
      transcript: () => ({ entries: [], omitted: 0 }),
    });

    // engine が先に会話を開く（アプリはまだ購読していない）。
    hub.handleClientMessage(client, JSON.stringify({
      type: "agy_session_open", id: "open-1", session: SESSION, cwd: "/tmp/agy-work", providerSessionId: CONVERSATION,
    }));
    const load = await peer.next();
    peer.send({ jsonrpc: "2.0", id: load["id"], result: { sessionId: CONVERSATION } });
    await vi.advanceTimersByTimeAsync(10);
    expect(received.some((m) => m.type === "agy_session_open_result" && m.error === undefined)).toBe(true);
    // 開いた時点で動いている子は、まだ誰も読んでいなくても数に入る。
    expect(agentCounts(received)).toEqual([1]);

    // 購読が来る前に、子が終わる。
    children = [{ ...children[0]!, running: false, updatedAtMs: activeAt + 1_000 }];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agentCounts(received)).toEqual([1, 0]);

    // 後から購読した端末には、最新の状態（完了）だけが届く。開いたときの「実行中」で上書きしない。
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
    await vi.advanceTimersByTimeAsync(10);
    expect(received.some((m) => m.type === "conversation_event" && m.payload?.streamId === HISTORY_DONE)).toBe(true);
    expect(nodeStates(received)).toEqual(["worker-a:completed"]);
    expect(agentCounts(received)).toEqual([1, 0]);
    expect(hub.runningAgentCounts).toEqual([]);
  });

  test("host を入れ替えた後に開き直した会話: 前のプロセスの子に残った「動いている」の印で、実行中と出さない・会話を開いたままにしない", async () => {
    vi.useFakeTimers();
    const peer = makeAcpPeer();
    // 前の agy のプロセスで動いていた子。止められているが、状態の記録は「動いている」のまま。
    const before = peer.processStartedAtMs - 60_000;
    const { hub, client, received } = makeHub(peer, {
      list: () => [{ ...child("worker-old", true), startedAtMs: before - 1_000, updatedAtMs: before }],
      transcript: () => ({ entries: [], omitted: 0 }),
    });
    await openAndSubscribe(peer, hub, client, received);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(nodeStates(received)).toEqual(["worker-old:completed"]);
    expect(agentCounts(received)).toEqual([]);

    // 見終わって離れた直後は 30 分 TTL で保持され、期限満了で閉じられる（古い子に邪魔されて永久に残らない）。
    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: SESSION }));
    await vi.advanceTimersByTimeAsync(100);
    expect(hub.openAgySessionCount).toBe(1);
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS);
    expect(hub.openAgySessionCount).toBe(0);
    expect(peer.released).toBe(1);
  });

  test("daemon の背景コマンド: 誰も見ていない間に終わっても、終了の表示と続きの返事を届けてから閉じる", async () => {
    vi.useFakeTimers();
    const peer = makeAcpPeer();
    const { hub, client, received } = makeHub(peer, { list: () => [], transcript: () => ({ entries: [], omitted: 0 }) });
    await openAndSubscribe(peer, hub, client, received);

    const prompt = await submitTurn(peer, hub, client, "開発サーバーを立てて");
    const command = {
      toolCallId: "call_daemon", name: "run_command", kind: "execute", title: "npm run dev",
      rawInput: { CommandLine: "npm run dev", IsDaemon: true, toolSummary: "Start dev server" },
    };
    peer.update({ sessionUpdate: "tool_call", status: "in_progress", ...command });
    peer.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } });
    peer.send({ jsonrpc: "2.0", id: prompt["id"], result: { stopReason: "end_turn" } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(nodeStates(received)).toEqual(["agy-cmd-call_daemon:running"]);
    // 背景コマンドは「エージェント N」に数えない。
    expect(agentCounts(received)).toEqual([]);

    hub.handleClientMessage(client, JSON.stringify({ type: "conversation_unsubscribe", session: SESSION }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hub.openAgySessionCount).toBe(1);

    // 見ていない間にコマンドが終わり、agy が続きの返事を書く。
    peer.update({
      sessionUpdate: "tool_call_update", status: "completed", ...command,
      rawOutput: { output: "Command exited with code 0.\n\nCommand output:\ndone\n", exit_code: 0 },
    });
    await vi.advanceTimersByTimeAsync(10);
    // 終わった知らせだけでは閉じない（続きを取り逃さない）。
    expect(hub.openAgySessionCount).toBe(1);
    peer.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(processingStates(received)).toEqual(["active", "done", "active", "done"]);

    // 後から開いた端末には、コマンドの最新の状態（完了・終了コード 0）と続きの返事が履歴で届く。
    const late = {};
    const lateReceived: any[] = [];
    hub.registerClient(late, (line) => lateReceived.push(decodeHubServerLine(line)));
    hub.handleClientMessage(late, JSON.stringify({ type: "conversation_subscribe", session: SESSION, preview: true }));
    await vi.advanceTimersByTimeAsync(10);
    const lateNodes = lateReceived.filter((m) => m.type === "conversation_event" && m.payload?.type === "subagent_node");
    expect(lateNodes.map((m) => m.payload.node)).toEqual([
      expect.objectContaining({ nodeId: "agy-cmd-call_daemon", status: "completed", exitCode: 0, kind: "command" }),
    ]);
    expect(lateReceived.some((m) => m.type === "conversation_event" && m.payload?.text === "finished")).toBe(true);

    // 中身（出力）は、終わったコマンドのものを返す。
    hub.handleClientMessage(late, JSON.stringify({
      type: "conversation_subagent_transcript_request", id: "out-1", session: SESSION, nodeId: "agy-cmd-call_daemon",
    }));
    expect(lateReceived.find((m) => m.type === "conversation_subagent_transcript_response")?.payload).toMatchObject({
      nodeId: "agy-cmd-call_daemon",
      entries: [{ role: "tool", kind: "tool_result", text: "Command exited with code 0.\n\nCommand output:\ndone\n" }],
      omitted: 0,
    });

    // 見終わって離れた後、作業は残っていないので AGY_IDLE_CLOSE_MS（30 分）静かなら閉じる。
    hub.handleClientMessage(late, JSON.stringify({ type: "conversation_unsubscribe", session: SESSION }));
    await vi.advanceTimersByTimeAsync(AGY_IDLE_CLOSE_MS - 1_000);
    expect(hub.openAgySessionCount).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hub.openAgySessionCount).toBe(0);
    expect(peer.released).toBe(1);
  });
});
