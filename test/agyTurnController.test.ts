// agyTurnController.test.ts — AgyTurnController の結合テスト（create/load・非同期 startTurn・steer・cancel・設問回答・権限確認・異常終了）

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { AcpClient } from "../src/agy/acpClient.js";
import {
  AgySessionNotFoundError,
  AgyTurnController,
  type AgyApprovalRequest,
  type AgyProcessLeaseLike,
  type AgyProcessPoolLike,
  type AgyTurnCompleteEvent,
  type AgyTurnControllerCallbacks,
} from "../src/agy/agyTurnController.js";
import type { ControlMessage, QuestionPromptQuestion } from "../src/protocol.js";
import type { AgyChildAgent, AgyChildAgentSource } from "../src/agy/agyChildAgents.js";
import { AgyTierRecorder, readObservedAgyTier, type AgyTierRecord } from "../src/shared/agyTierRecord.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

interface RecordedFrame {
  t: number;
  dir: ">>" | "<<";
  m: Record<string, unknown>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures", "agy");
const proTier = { id: "g1-pro-tier", name: "Google AI Pro" };
const proTierMeta = { antigravity: { tier: { ...proTier, upgradeUri: "https://example.com/upgrade" } } };

function loadRecording(filename: string): RecordedFrame[] {
  const content = fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedFrame);
}

/**
 * recordings のフレーム列（initialize 以降）を再生する偽の ACP agent + プール。
 */
function createRecordingPool(frames: RecordedFrame[]) {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const splitter = new NdjsonLineSplitter();
  const receivedByAgent: Record<string, unknown>[] = [];

  const sessionFrames = frames.filter(
    (f) => !(f.m["method"] === "initialize" || (f.dir === "<<" && f.m["id"] === 1)),
  );
  let cursor = 0;
  const idMap = new Map<unknown, unknown>();

  const flushOutgoing = (): void => {
    while (cursor < sessionFrames.length && sessionFrames[cursor]?.dir === "<<") {
      const frame = sessionFrames[cursor]!;
      cursor += 1;
      const msg = structuredClone(frame.m);
      if (!("method" in msg) && "id" in msg && idMap.has(msg["id"])) {
        msg["id"] = idMap.get(msg["id"]);
      }
      agentToClient.write(JSON.stringify(msg) + "\n");
    }
  };

  clientToAgent.on("data", (chunk: Buffer) => {
    splitter.push(chunk, (line) => {
      const text = line.toString("utf8").trim();
      if (!text) return;
      const incoming = JSON.parse(text) as Record<string, unknown>;
      receivedByAgent.push(incoming);

      const expected = sessionFrames[cursor];
      if (expected && expected.dir === ">>") {
        if ("method" in incoming && "id" in incoming && "id" in expected.m) {
          idMap.set(expected.m["id"], incoming["id"]);
        }
        cursor += 1;
        queueMicrotask(flushOutgoing);
      }
    });
  });

  const client = new AcpClient({
    input: agentToClient,
    output: clientToAgent,
  });

  let releaseCount = 0;
  const acquiredCwds: string[] = [];

  const pool: AgyProcessPoolLike = {
    async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
      acquiredCwds.push(cwd);
      return {
        cwd,
        client,
        release() {
          releaseCount += 1;
        },
      };
    },
  };

  return {
    pool,
    client,
    receivedByAgent,
    acquiredCwds,
    get releaseCount() {
      return releaseCount;
    },
  };
}

/**
 * テスト側で 1 メッセージずつ手動制御できる双方向 ACP ハーネス。
 */
function createInteractiveHarness() {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const splitter = new NdjsonLineSplitter();
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];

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

  const nextFromClient = (): Promise<Record<string, unknown>> => {
    const item = queue.shift();
    if (item) return Promise.resolve(item);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const sendToClient = (msg: Record<string, unknown>): void => {
    agentToClient.write(JSON.stringify(msg) + "\n");
  };

  const client = new AcpClient({
    input: agentToClient,
    output: clientToAgent,
  });

  let releaseCount = 0;
  const pool: AgyProcessPoolLike = {
    async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
      return {
        cwd,
        client,
        release() {
          releaseCount += 1;
        },
      };
    },
  };

  return {
    pool,
    client,
    agentToClient,
    clientToAgent,
    nextFromClient,
    sendToClient,
    get releaseCount() {
      return releaseCount;
    },
  };
}

function createCallbackRecorder(
  approvalHandler?: AgyTurnControllerCallbacks["requestApproval"],
) {
  const chatItems: { session: string; message: ControlMessage }[] = [];
  const processingStates: { session: string; state: "active" | "done" }[] = [];
  const questions: {
    session: string;
    id: string;
    questions: QuestionPromptQuestion[];
  }[] = [];
  const dismissedQuestions: { session: string; id: string }[] = [];
  const models: {
    session: string;
    model: { modelId: string; name?: string; thoughtLevel?: string };
  }[] = [];
  const titles: { session: string; title: string }[] = [];
  const approvals: {
    session: string;
    req: AgyApprovalRequest;
  }[] = [];
  const turnCompletes: {
    session: string;
    event: AgyTurnCompleteEvent;
  }[] = [];
  const logs: string[] = [];

  const callbacks: AgyTurnControllerCallbacks = {
    onChatItem: (session, message) => chatItems.push({ session, message }),
    onProcessing: (session, state) => processingStates.push({ session, state }),
    onTurnComplete: (session, event) => turnCompletes.push({ session, event }),
    onQuestion: (session, q) => questions.push({ session, ...q }),
    onQuestionDismiss: (session, id) => dismissedQuestions.push({ session, id }),
    onModel: (session, model) => models.push({ session, model }),
    onTitle: (session, title) => titles.push({ session, title }),
    requestApproval: async (session, req) => {
      approvals.push({ session, req });
      if (approvalHandler) {
        return approvalHandler(session, req);
      }
      return "allow";
    },
    onLog: (msg) => logs.push(msg),
  };

  return {
    callbacks,
    chatItems,
    processingStates,
    turnCompletes,
    questions,
    dismissedQuestions,
    models,
    titles,
    approvals,
    logs,
  };
}

describe("AgyTurnController", () => {
  test("turn.ndjson 再生: openSession(create) -> listModels/setModel -> startTurn（権限確認・設問・タイトル・モデル通知）-> closeSession", async () => {
    const frames = loadRecording("turn.ndjson");
    const fakePool = createRecordingPool(frames);
    const rec = createCallbackRecorder(async () => "allow");
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    const opened = await controller.openSession({
      session: "tailii-s1",
      cwd: "/work/project",
    });

    expect(opened.providerSessionId).toBe("b04a7cb9-7b25-4369-a1de-4d26b5b39bac");
    expect(opened.history).toEqual([]);
    expect(opened.config.model?.currentValue).toBe("gemini-3.8-flash");

    // listModels で選択肢が取得できること
    const modelList = controller.listModels("tailii-s1");
    expect(modelList.map((m) => m.modelId)).toEqual([
      "gemini-3.8-flash",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ]);

    await controller.setModel("tailii-s1", "gemini-3.8-flash-low");

    const donePromise = new Promise<void>((resolve) => {
      const orig = rec.callbacks.onProcessing;
      rec.callbacks.onProcessing = (s, state) => {
        orig(s, state);
        if (state === "done") resolve();
      };
    });

    const startRes = await controller.startTurn({
      session: "tailii-s1",
      text: "Do these steps: 1) read a.txt. 2) Use your question tool to ask me whether the new file should be named b.txt or c.txt. 3) create that file containing the word world. 4) run the shell command ls. Then reply with one short sentence.",
      clientUserMessageId: "client-msg-1",
    });
    expect(startRes).toEqual({ status: "started" });

    await donePromise;

    // 処理中状態が active -> done の順に遷移したこと
    expect(rec.processingStates).toEqual([
      { session: "tailii-s1", state: "active" },
      { session: "tailii-s1", state: "done" },
    ]);

    // config イベントで onModel、title イベントで onTitle が呼ばれたこと
    expect(rec.models).toEqual([
      {
        session: "tailii-s1",
        model: {
          modelId: "gemini-3.8-flash",
          name: "Gemini 3.8 Flash",
          thoughtLevel: "low",
        },
      },
    ]);
    expect(rec.titles).toEqual([
      { session: "tailii-s1", title: "File Creation and Shell Commands" },
    ]);

    // 権限確認が 2 件届き、id / tool / summary / cwd / signal が正しく組み立てられたこと
    expect(rec.approvals).toEqual([
      {
        session: "tailii-s1",
        req: {
          id: "agy:b04a7cb9-7b25-4369-a1de-4d26b5b39bac:1",
          tool: "Bash",
          summary: "ls -la",
          cwd: "/work/project",
          signal: expect.any(AbortSignal),
        },
      },
      {
        session: "tailii-s1",
        req: {
          id: "agy:b04a7cb9-7b25-4369-a1de-4d26b5b39bac:2",
          tool: "Bash",
          summary: "ls -la work",
          cwd: "/work/project",
          signal: expect.any(AbortSignal),
        },
      },
    ]);

    // 設問イベントで onQuestion が呼ばれ、(Recommended) が description: "おすすめ" になっていること
    expect(rec.questions).toEqual([
      {
        session: "tailii-s1",
        id: "agy-q-call_16366498760361599828",
        questions: [
          {
            header: "質問",
            question: "Should the new file be named b.txt or c.txt?",
            multiSelect: false,
            options: [
              { label: "b.txt", description: "おすすめ" },
              { label: "c.txt", description: "" },
            ],
          },
        ],
      },
    ]);

    // 設問ターン自体は end_turn で終わるため、回答待ちの設問はまだ dismiss されていないこと
    expect(rec.dismissedQuestions).toHaveLength(0);

    // chat_stream_alias と chat_output が届き、設問ターンの assistant 本文は抑止されていること
    const chatMessages = rec.chatItems.map((c) => c.message);
    expect(chatMessages[0]).toEqual({
      type: "chat_stream_alias",
      v: 1,
      streamId: "agy-b04a7cb9-7b25-4369-a1de-4d26b5b39bac-t0-u",
      aliasStreamIds: ["agy-user-client-msg-1"],
    });
    expect(chatMessages[1]).toMatchObject({
      type: "chat_output",
      streamId: "agy-b04a7cb9-7b25-4369-a1de-4d26b5b39bac-t0-u",
      role: "user",
      eof: true,
    });
    const assistantOutputs = chatMessages.filter(
      (m) => m.type === "chat_output" && m.role === "assistant",
    );
    expect(assistantOutputs).toHaveLength(0);

    // closeSession で未回答設問が dismiss され、lease が release されること
    controller.closeSession("tailii-s1");
    expect(rec.dismissedQuestions).toEqual([
      { session: "tailii-s1", id: "agy-q-call_16366498760361599828" },
    ]);
    expect(fakePool.releaseCount).toBe(1);
  });

  test("load.ndjson 再生: openSession(load) で history が返り、続く live ターンが t1 から継続する", async () => {
    const frames = loadRecording("load.ndjson");
    const fakePool = createRecordingPool(frames);
    const rec = createCallbackRecorder(async () => "allow");
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    const sid = "b04a7cb9-7b25-4369-a1de-4d26b5b39bac";
    const opened = await controller.openSession({
      session: "tailii-load",
      cwd: "/work/project",
      providerSessionId: sid,
    });

    expect(opened.providerSessionId).toBe(sid);
    // load 中の再送は onChatItem には流れず、history として返る
    expect(rec.chatItems).toHaveLength(0);

    // history には t0-u と 4 つのツール（ask_question 以外）が含まれる
    expect(opened.history[0]).toMatchObject({
      type: "chat_output",
      streamId: `agy-${sid}-t0-u`,
      role: "user",
      eof: true,
    });
    const historyTools = opened.history.filter((m) => m.type === "tool_activity");
    expect(historyTools).toHaveLength(4);

    // 続けてターン 1 を開始すると、ターン番号が t1 に引き継がれる
    const donePromise = new Promise<void>((resolve) => {
      const orig = rec.callbacks.onProcessing;
      rec.callbacks.onProcessing = (s, state) => {
        orig(s, state);
        if (state === "done") resolve();
      };
    });

    await controller.startTurn({
      session: "tailii-load",
      text: "b.txt",
    });

    await donePromise;

    const liveOutputs = rec.chatItems
      .map((c) => c.message)
      .filter(
        (m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output",
      );

    expect(liveOutputs[0]).toEqual({
      type: "chat_output",
      v: 1,
      streamId: `agy-${sid}-t1-u`,
      role: "user",
      text: "b.txt",
      eof: true,
    });

    const assistantOutputs = liveOutputs.filter((m) => m.role === "assistant");
    expect(assistantOutputs.every((m) => m.streamId === `agy-${sid}-t1-a0`)).toBe(true);
    expect(assistantOutputs[assistantOutputs.length - 1]).toEqual({
      type: "chat_output",
      v: 1,
      streamId: `agy-${sid}-t1-a0`,
      role: "assistant",
      text: "",
      eof: true,
    });

    controller.closeSession("tailii-load");
  });

  test("startTurn は prompt の完了を待たずに { status: 'started' } で戻り、画像添付も送信できる", async () => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    // openSession (create)
    const openPromise = controller.openSession({
      session: "s-async",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    expect(newReq["method"]).toBe("session/new");
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-async" },
    });
    await openPromise;

    // startTurn は agent が session/prompt に応答する前に即座に解決する
    const startResult = await controller.startTurn({
      session: "s-async",
      text: "Describe this image",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    });
    expect(startResult).toEqual({ status: "started" });
    expect(rec.processingStates).toEqual([{ session: "s-async", state: "active" }]);

    const promptReq = await harness.nextFromClient();
    expect(promptReq).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "sid-async",
        prompt: [
          { type: "text", text: "Describe this image" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
    });

    // まだ prompt 応答前なので done は出ていない
    expect(rec.processingStates).toHaveLength(1);

    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq["id"],
      result: { stopReason: "end_turn" },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(rec.processingStates).toEqual([
      { session: "s-async", state: "active" },
      { session: "s-async", state: "done" },
    ]);

    controller.closeSession("s-async");
  });

  test("steer: 処理中に次の startTurn を呼んだとき、前の prompt が先に終わっても done を早出ししない", async () => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-steer",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-steer" },
    });
    await openPromise;

    // 1 つ目のターンを開始
    await controller.startTurn({
      session: "s-steer",
      text: "First task",
      clientUserMessageId: "c-0",
    });
    const promptReq1 = await harness.nextFromClient();

    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-steer",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First task" },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-steer",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial answer" },
        },
      },
    });

    // 1 つ目のターンが処理中のまま 2 つ目の startTurn（steer）を呼ぶ
    await controller.startTurn({
      session: "s-steer",
      text: "Steered task",
      clientUserMessageId: "c-1",
    });
    const promptReq2 = await harness.nextFromClient();

    // 前の prompt (promptReq1) が end_turn で先に終了する
    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq1["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    // 未完了の promptReq2 がまだ残っているため、done は出ておらず active も 1 回だけ
    expect(rec.processingStates).toEqual([
      { session: "s-steer", state: "active" },
    ]);

    // 2 つ目のターンのイベントと完了応答を返す
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-steer",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Steered task" },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-steer",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered final answer" },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq2["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    // 2 つ目の prompt も終わった時点で初めて done が 1 回出る
    expect(rec.processingStates).toEqual([
      { session: "s-steer", state: "active" },
      { session: "s-steer", state: "done" },
    ]);

    // ターン 0 とターン 1 の streamId が正しく割り当てられ、両方とも eof: true で閉じていること
    expect(rec.chatItems.map((c) => c.message)).toEqual([
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "agy-sid-steer-t0-u",
        aliasStreamIds: ["agy-user-c-0"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t0-u",
        role: "user",
        text: "First task",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t0-a0",
        role: "assistant",
        text: "Partial answer",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t0-a0",
        role: "assistant",
        text: "",
        eof: true,
      },
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "agy-sid-steer-t1-u",
        aliasStreamIds: ["agy-user-c-1"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t1-u",
        role: "user",
        text: "Steered task",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t1-a0",
        role: "assistant",
        text: "Steered final answer",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-steer-t1-a0",
        role: "assistant",
        text: "",
        eof: true,
      },
    ]);

    controller.closeSession("s-steer");
  });

  test("設問への回答 (answerQuestion: 単一選択・multiSelect・otherText) が次の prompt になり dismiss され、cancel や別発話でも未回答設問が dismiss される", async () => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-question",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-q" },
    });
    await openPromise;

    // 1. multiSelect 設問を出して answerQuestion で回答する
    await controller.startTurn({ session: "s-question", text: "Ask me" });
    const promptReq1 = await harness.nextFromClient();

    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-q1",
          name: "ask_question",
          status: "in_progress",
          kind: "other",
          title: "Run ask_question",
          rawInput: {
            questions: [
              {
                question: "Select targets",
                is_multi_select: true,
                options: ["(Recommended) ios", "android", "web"],
              },
            ],
          },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq1["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(rec.questions).toHaveLength(1);
    expect(rec.questions[0]?.id).toBe("agy-q-tc-q1");
    expect(rec.questions[0]?.questions[0]?.multiSelect).toBe(true);

    // 選択肢 0 ("ios") と 2 ("web") を選択して回答
    const answered = await controller.answerQuestion("s-question", "agy-q-tc-q1", [
      {
        questionIndex: 0,
        selectedOptionIndexes: [0, 2],
        multiSelect: true,
      },
    ]);
    expect(answered).toBe(true);
    expect(rec.dismissedQuestions).toEqual([
      { session: "s-question", id: "agy-q-tc-q1" },
    ]);

    // 回答文字列 "ios, web" が次の session/prompt として送られること
    const promptReq2 = await harness.nextFromClient();
    expect(promptReq2).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "sid-q",
        prompt: [{ type: "text", text: "ios, web" }],
      },
    });

    // 2. 続けて otherText のみの設問回答と、interruptTurn による未回答設問の dismiss を確認
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-q2",
          name: "ask_question",
          status: "pending",
          kind: "other",
          title: "Run ask_question",
          rawInput: {
            questions: [
              {
                question: "Enter filename",
                is_multi_select: false,
                options: ["a.txt", "b.txt"],
              },
            ],
          },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq2["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    await controller.answerQuestion("s-question", "agy-q-tc-q2", [
      {
        questionIndex: 0,
        selectedOptionIndexes: [],
        otherText: "custom.txt",
        multiSelect: false,
      },
    ]);
    const promptReq3 = await harness.nextFromClient();
    expect(promptReq3).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "sid-q",
        prompt: [{ type: "text", text: "custom.txt" }],
      },
    });

    // 3. 設問が出た状態で interruptTurn を呼ぶと session/cancel が送られ、未回答設問も dismiss される
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-q3",
          name: "ask_question",
          status: "in_progress",
          kind: "other",
          title: "Run ask_question",
          rawInput: {
            questions: [
              {
                question: "Continue?",
                is_multi_select: false,
                options: ["yes", "no"],
              },
            ],
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    controller.interruptTurn("s-question");

    const cancelNotify = await harness.nextFromClient();
    expect(cancelNotify).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "sid-q" },
    });
    expect(rec.dismissedQuestions).toContainEqual({
      session: "s-question",
      id: "agy-q-tc-q3",
    });

    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq3["id"],
      result: { stopReason: "cancelled" },
    });
    await new Promise((r) => setTimeout(r, 10));

    controller.closeSession("s-question");
  });

  test("権限確認 (requestApproval): allow_once / reject_once の optionId 選択と、該当 kind 不在時の先頭・末尾フォールバックとログ記録", async () => {
    const harness = createInteractiveHarness();
    const decisions: ("allow" | "deny")[] = ["allow", "deny", "allow", "deny"];
    const rec = createCallbackRecorder(async () => decisions.shift() ?? "deny");
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-perm",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-perm" },
    });
    await openPromise;

    await controller.startTurn({ session: "s-perm", text: "Run tools" });
    const promptReq = await harness.nextFromClient();

    // 1. allow -> kind: "allow_once" の optionId ("opt-allow-once") が選ばれる（先頭でなくても kind で選ぶ）
    harness.sendToClient({
      jsonrpc: "2.0",
      id: "req-1",
      method: "session/request_permission",
      params: {
        sessionId: "sid-perm",
        toolCall: {
          toolCallId: "tc-1",
          kind: "edit",
          name: "write_file",
          title: "File b.txt",
          status: "pending",
          locations: [{ path: "/work/project/b.txt" }],
        },
        options: [
          { optionId: "opt-reject-once", name: "Deny", kind: "reject_once" },
          { optionId: "opt-allow-once", name: "Allow", kind: "allow_once" },
        ],
      },
    });
    const res1 = await harness.nextFromClient();
    expect(res1).toEqual({
      jsonrpc: "2.0",
      id: "req-1",
      result: { outcome: { outcome: "selected", optionId: "opt-allow-once" } },
    });
    expect(rec.approvals[0]?.req).toEqual({
      id: "agy:sid-perm:req-1",
      tool: "Edit",
      summary: "/work/project/b.txt",
      cwd: "/work/project",
      signal: expect.any(AbortSignal),
    });

    // 2. deny -> kind: "reject_once" の optionId ("opt-reject-once") が選ばれる
    harness.sendToClient({
      jsonrpc: "2.0",
      id: "req-2",
      method: "session/request_permission",
      params: {
        sessionId: "sid-perm",
        toolCall: {
          toolCallId: "tc-2",
          kind: "read",
          name: "read_file",
          title: "File secret.txt",
          status: "pending",
          locations: [{ path: "/work/secret.txt" }],
        },
        options: [
          { optionId: "opt-allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "opt-reject-once", name: "Deny", kind: "reject_once" },
        ],
      },
    });
    const res2 = await harness.nextFromClient();
    expect(res2).toEqual({
      jsonrpc: "2.0",
      id: "req-2",
      result: { outcome: { outcome: "selected", optionId: "opt-reject-once" } },
    });
    expect(rec.approvals[1]?.req).toEqual({
      id: "agy:sid-perm:req-2",
      tool: "Read",
      summary: "/work/secret.txt",
      cwd: "/work/project",
      signal: expect.any(AbortSignal),
    });

    // 3. allow だが allow_once が無い場合 -> 先頭の optionId ("first-custom") で代用しログに残す
    harness.sendToClient({
      jsonrpc: "2.0",
      id: "req-3",
      method: "session/request_permission",
      params: {
        sessionId: "sid-perm",
        toolCall: {
          toolCallId: "tc-3",
          kind: "other",
          name: "custom_tool",
          title: "Custom Action",
          status: "pending",
        },
        options: [
          { optionId: "first-custom", name: "First", kind: "custom_a" },
          { optionId: "last-custom", name: "Last", kind: "custom_b" },
        ],
      },
    });
    const res3 = await harness.nextFromClient();
    expect(res3).toEqual({
      jsonrpc: "2.0",
      id: "req-3",
      result: { outcome: { outcome: "selected", optionId: "first-custom" } },
    });

    // 4. deny だが reject_once が無い場合 -> 最後の optionId ("last-custom") で代用しログに残す
    harness.sendToClient({
      jsonrpc: "2.0",
      id: "req-4",
      method: "session/request_permission",
      params: {
        sessionId: "sid-perm",
        toolCall: {
          toolCallId: "tc-4",
          kind: "other",
          name: "custom_tool",
          title: "Custom Action 2",
          status: "pending",
        },
        options: [
          { optionId: "first-custom", name: "First", kind: "custom_a" },
          { optionId: "last-custom", name: "Last", kind: "custom_b" },
        ],
      },
    });
    const res4 = await harness.nextFromClient();
    expect(res4).toEqual({
      jsonrpc: "2.0",
      id: "req-4",
      result: { outcome: { outcome: "selected", optionId: "last-custom" } },
    });
    expect(rec.logs.length).toBeGreaterThanOrEqual(2);

    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    controller.closeSession("s-perm");
  });

  test("prompt 失敗時（エラー応答やプロセス終了）の後始末: 開いている発言を閉じ、onProcessing('done') と onLog を出し、例外を外に漏らさない", async () => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-fail",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-fail" },
    });
    await openPromise;

    await controller.startTurn({
      session: "s-fail",
      text: "Will crash midway",
    });
    const promptReq = await harness.nextFromClient();

    // 途中まで assistant 本文が流れた後に JSON-RPC error で prompt が reject される
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-fail",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Will crash midway" },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-fail",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Halfway through..." },
        },
      },
    });
    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq["id"],
      error: {
        code: -32603,
        message: "Internal agent crash",
      },
    });

    await new Promise((r) => setTimeout(r, 15));

    // 例外が外に漏れず、onLog に記録され、onProcessing("done") が出ていること
    expect(rec.logs.some((l) => l.includes("Internal agent crash"))).toBe(true);
    expect(rec.processingStates).toEqual([
      { session: "s-fail", state: "active" },
      { session: "s-fail", state: "done" },
    ]);

    // 途中まで開いていた assistant 発言が eof: true で閉じられていること
    const lastMessage = rec.chatItems[rec.chatItems.length - 1]?.message;
    expect(lastMessage).toEqual({
      type: "chat_output",
      v: 1,
      streamId: "agy-sid-fail-t0-a0",
      role: "assistant",
      text: "",
      eof: true,
    });

    controller.closeSession("s-fail");
  });

  test("承認待ちのまま steer / cancel / ターン終了 / 切断したときに signal が abort され、abort 後の決定で respondPermission を呼ばない", async () => {
    const harness = createInteractiveHarness();
    const pendingResolvers = new Map<string, (decision: "allow" | "deny" | null) => void>();
    const rec = createCallbackRecorder(
      (_session, req) =>
        new Promise<"allow" | "deny" | null>((resolve) => {
          pendingResolvers.set(req.id, resolve);
        }),
    );
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-abort",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-abort" },
    });
    await openPromise;

    // --- 1) steer による abort ---
    await controller.startTurn({ session: "s-abort", text: "Turn 1" });
    const prompt1 = await harness.nextFromClient();

    harness.sendToClient({
      jsonrpc: "2.0",
      id: "perm-steer",
      method: "session/request_permission",
      params: {
        sessionId: "sid-abort",
        toolCall: {
          toolCallId: "tc-steer",
          kind: "execute",
          name: "run_command",
          title: "ls",
          status: "pending",
        },
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    const reqSteer = rec.approvals[0]?.req;
    expect(reqSteer?.id).toBe("agy:sid-abort:perm-steer");
    expect(reqSteer?.signal.aborted).toBe(false);

    // 処理中に次の startTurn (steer) を呼ぶと、未回答の perm-steer が cancelled で自動クローズされ signal が abort される
    await controller.startTurn({ session: "s-abort", text: "Turn 2 (steer)" });
    const msgAfterSteer1 = await harness.nextFromClient();
    const msgAfterSteer2 = await harness.nextFromClient();
    const steerMsgs = [msgAfterSteer1, msgAfterSteer2];
    expect(steerMsgs).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-steer",
      result: { outcome: { outcome: "cancelled" } },
    });
    const prompt2 = steerMsgs.find((m) => m["method"] === "session/prompt")!;
    expect(prompt2).toBeDefined();
    expect(reqSteer?.signal.aborted).toBe(true);

    // abort 後に遅れて "allow" 決定が返っても、追加のレスポンス（respondPermission）は送られない
    pendingResolvers.get("agy:sid-abort:perm-steer")?.("allow");
    await new Promise((r) => setTimeout(r, 10));

    // prompt1 の終了応答（steer で中断された前ターン）
    harness.sendToClient({
      jsonrpc: "2.0",
      id: prompt1["id"],
      result: { stopReason: "end_turn" },
    });

    // --- 2) cancel による abort ---
    harness.sendToClient({
      jsonrpc: "2.0",
      id: "perm-cancel",
      method: "session/request_permission",
      params: {
        sessionId: "sid-abort",
        toolCall: {
          toolCallId: "tc-cancel",
          kind: "execute",
          name: "run_command",
          title: "pwd",
          status: "pending",
        },
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    const reqCancel = rec.approvals[1]?.req;
    expect(reqCancel?.id).toBe("agy:sid-abort:perm-cancel");
    expect(reqCancel?.signal.aborted).toBe(false);

    await controller.interruptTurn("s-abort");
    const cancelMsg1 = await harness.nextFromClient();
    const cancelMsg2 = await harness.nextFromClient();
    expect([cancelMsg1, cancelMsg2]).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-cancel",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(reqCancel?.signal.aborted).toBe(true);

    // abort 後の決定は無視される
    pendingResolvers.get("agy:sid-abort:perm-cancel")?.("allow");
    await new Promise((r) => setTimeout(r, 10));

    harness.sendToClient({
      jsonrpc: "2.0",
      id: prompt2["id"],
      result: { stopReason: "cancelled" },
    });
    await new Promise((r) => setTimeout(r, 10));

    // --- 3) ターン終了による abort ---
    await controller.startTurn({ session: "s-abort", text: "Turn 3" });
    const prompt3 = await harness.nextFromClient();

    harness.sendToClient({
      jsonrpc: "2.0",
      id: "perm-turn-end",
      method: "session/request_permission",
      params: {
        sessionId: "sid-abort",
        toolCall: {
          toolCallId: "tc-turn-end",
          kind: "execute",
          name: "run_command",
          title: "whoami",
          status: "pending",
        },
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    const reqTurnEnd = rec.approvals[2]?.req;
    expect(reqTurnEnd?.id).toBe("agy:sid-abort:perm-turn-end");
    expect(reqTurnEnd?.signal.aborted).toBe(false);

    // 権限確認が未回答のままターンが終了
    harness.sendToClient({
      jsonrpc: "2.0",
      id: prompt3["id"],
      result: { stopReason: "end_turn" },
    });
    const turnEndPermRes = await harness.nextFromClient();
    expect(turnEndPermRes).toEqual({
      jsonrpc: "2.0",
      id: "perm-turn-end",
      result: { outcome: { outcome: "cancelled" } },
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(reqTurnEnd?.signal.aborted).toBe(true);

    // abort 後に取り下げ（null）が返っても respondPermission は呼ばれない
    pendingResolvers.get("agy:sid-abort:perm-turn-end")?.(null);
    await new Promise((r) => setTimeout(r, 10));

    // --- 4) プロセス切断 (client close) による abort ---
    await controller.startTurn({ session: "s-abort", text: "Turn 4" });
    await harness.nextFromClient(); // prompt4

    harness.sendToClient({
      jsonrpc: "2.0",
      id: "perm-disconnect",
      method: "session/request_permission",
      params: {
        sessionId: "sid-abort",
        toolCall: {
          toolCallId: "tc-disconnect",
          kind: "execute",
          name: "run_command",
          title: "date",
          status: "pending",
        },
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    const reqDisconnect = rec.approvals[3]?.req;
    expect(reqDisconnect?.id).toBe("agy:sid-abort:perm-disconnect");
    expect(reqDisconnect?.signal.aborted).toBe(false);

    let sentAfterClose = 0;
    harness.clientToAgent.on("data", () => {
      sentAfterClose += 1;
    });

    harness.client.close(new Error("agent process died"));
    expect(reqDisconnect?.signal.aborted).toBe(true);

    // 切断・abort 後に決定が返っても respondPermission は呼ばれない
    pendingResolvers.get("agy:sid-abort:perm-disconnect")?.("allow");
    await new Promise((r) => setTimeout(r, 15));
    expect(sentAfterClose).toBe(0);

    controller.closeSession("s-abort");
  });

  test("中断していないのに requestApproval が null を返したときは拒否（reject_once）として応答する", async () => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder(async () => null);
    const controller = new AgyTurnController(harness.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-null-decision",
      cwd: "/work/project",
    });
    const newReq = await harness.nextFromClient();
    harness.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-null" },
    });
    await openPromise;

    await controller.startTurn({ session: "s-null-decision", text: "Null test" });
    const promptReq = await harness.nextFromClient();

    harness.sendToClient({
      jsonrpc: "2.0",
      id: "perm-null",
      method: "session/request_permission",
      params: {
        sessionId: "sid-null",
        toolCall: {
          toolCallId: "tc-null",
          kind: "execute",
          name: "run_command",
          title: "rm -rf /tmp/foo",
          status: "pending",
        },
        options: [
          { optionId: "opt-allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "opt-reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    const res = await harness.nextFromClient();
    expect(res).toEqual({
      jsonrpc: "2.0",
      id: "perm-null",
      result: { outcome: { outcome: "selected", optionId: "opt-reject-once" } },
    });

    harness.sendToClient({
      jsonrpc: "2.0",
      id: promptReq["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));

    controller.closeSession("s-null-decision");
  });

  test.each([
    { method: "session/new", providerSessionId: undefined },
    { method: "session/load", providerSessionId: "sid-tier" },
  ])("$method の tier を記録し、tier が欠落した場合は記録を保持する", async ({ method, providerSessionId }) => {
    const harness = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-agy-tier-open-"));
    const file = path.join(root, "agy-tier.json");
    const recorder = new AgyTierRecorder(file);
    const onTier = vi.fn((tier: AgyTierRecord) => recorder.observe(tier));
    const controller = new AgyTurnController(harness.pool, { ...rec.callbacks, onTier });

    try {
      for (const meta of [proTierMeta, undefined]) {
        const opened = controller.openSession({ session: "s-tier", cwd: "/work", providerSessionId });
        const request = await harness.nextFromClient();
        expect(request["method"]).toBe(method);
        harness.sendToClient({
          jsonrpc: "2.0",
          id: request["id"],
          result: { sessionId: "sid-tier", _meta: meta },
        });
        await opened;
        expect(onTier).toHaveBeenCalledExactlyOnceWith(proTier);
        expect(readObservedAgyTier(file)).toEqual(proTier);
      }
    } finally {
      controller.closeAll();
      harness.client.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("agy プロセスが途中で落ちたとき: done と設問 dismiss・lease 解放を行い、次の startTurn で acquire + session/load で再開しターン番号が連続する", async () => {
    const h1 = createInteractiveHarness();
    const h2 = createInteractiveHarness();
    const h3 = createInteractiveHarness();
    const harnesses = [h1, h2, h3];
    const acquiredCwds: string[] = [];
    let acquireCount = 0;
    let releaseCount = 0;

    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        const idx = acquireCount;
        acquireCount += 1;
        acquiredCwds.push(cwd);
        const h = harnesses[idx]!;
        return {
          cwd,
          client: h.client,
          release() {
            releaseCount += 1;
          },
        };
      },
    };

    const rec = createCallbackRecorder();
    const onTier = vi.fn();
    const controller = new AgyTurnController(pool, { ...rec.callbacks, onTier });

    // 1. 初回 openSession (create)
    const openPromise = controller.openSession({
      session: "s-crash",
      cwd: "/work/crash-test",
    });
    const newReq = await h1.nextFromClient();
    expect(newReq["method"]).toBe("session/new");
    h1.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-crash-1" },
    });
    await openPromise;
    expect(onTier).not.toHaveBeenCalled();
    expect(acquireCount).toBe(1);
    expect(releaseCount).toBe(0);

    // 2. Turn 0 を開始し、発言途中＋設問待ちの状態でプロセスが落ちる
    await controller.startTurn({
      session: "s-crash",
      text: "First turn before crash",
    });
    await h1.nextFromClient(); // session/prompt

    h1.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First turn before crash" },
        },
      },
    });
    h1.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial answer..." },
        },
      },
    });
    h1.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_q_crash",
          name: "ask_question",
          kind: "other",
          title: "Run ask_question",
          status: "in_progress",
          rawInput: {
            questions: [
              {
                question: "Continue?",
                options: ["Yes", "No"],
                is_multi_select: false,
              },
            ],
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(rec.questions).toHaveLength(1);

    // 偽 agent を落とす
    h1.client.close(new Error("agy exited unexpectedly"));
    await new Promise((r) => setTimeout(r, 15));

    // 処理中だったので done が出ること（1 回だけ）、未回答の設問が dismiss され、lease が release されること
    expect(rec.processingStates).toEqual([
      { session: "s-crash", state: "active" },
      { session: "s-crash", state: "done" },
    ]);
    expect(rec.dismissedQuestions).toEqual([
      { session: "s-crash", id: "agy-q-call_q_crash" },
    ]);
    expect(releaseCount).toBe(1);

    // 途中だった t0-a0 の発言が eof: true で閉じられていること
    const itemsBeforeReconnect = rec.chatItems.length;
    expect(rec.chatItems[itemsBeforeReconnect - 1]?.message).toEqual({
      type: "chat_output",
      v: 1,
      streamId: "agy-sid-crash-1-t0-a0",
      role: "assistant",
      text: "",
      eof: true,
    });

    // 3. 次の startTurn でプールから同じ cwd で取り直し、session/load で開き直すこと
    const startTurn2Promise = controller.startTurn({
      session: "s-crash",
      text: "Second turn after crash",
    });

    const loadReq = await h2.nextFromClient();
    expect(loadReq["method"]).toBe("session/load");
    expect(loadReq["params"]).toEqual({
      sessionId: "sid-crash-1",
      cwd: "/work/crash-test",
      mcpServers: [],
    });
    expect(acquiredCwds).toEqual(["/work/crash-test", "/work/crash-test"]);

    // session/load の再送履歴を流すが、iOS には配信済みなので onChatItem に二重配信されないこと
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First turn before crash" },
        },
      },
    });
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial answer..." },
        },
      },
    });
    h2.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: {
        sessionId: "sid-crash-1",
        configOptions: [],
        _meta: proTierMeta,
      },
    });
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: { sessionUpdate: "usage_update", used: 120, size: 1000 },
      },
    });

    const startRes2 = await startTurn2Promise;
    expect(startRes2).toEqual({ status: "started" });
    expect(onTier).toHaveBeenCalledExactlyOnceWith(proTier);
    // 本文の再送はなく、コンテキスト通知と新ターンの利用者発言 (t1-u) が届く。
    expect(rec.chatItems.slice(itemsBeforeReconnect).map((x) => x.message)).toEqual([
      { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: "1000", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: "120", eof: true },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-crash-1-t1-u",
        role: "user",
        text: "Second turn after crash",
        eof: true,
      },
    ]);

    // 続けて session/prompt が飛んでくること
    const prompt2Req = await h2.nextFromClient();
    expect(prompt2Req["method"]).toBe("session/prompt");

    // 新しいターンの発言を流すと、mapper のターン番号が t1 として連続していること
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Second turn after crash" },
        },
      },
    });
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-crash-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Recovered response" },
        },
      },
    });
    h2.sendToClient({
      jsonrpc: "2.0",
      id: prompt2Req["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 15));

    const newChatItems = rec.chatItems
      .slice(itemsBeforeReconnect + 2)
      .map((x) => x.message);
    expect(newChatItems).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-crash-1-t1-u",
        role: "user",
        text: "Second turn after crash",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-crash-1-t1-a0",
        role: "assistant",
        text: "Recovered response",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sid-crash-1-t1-a0",
        role: "assistant",
        text: "",
        eof: true,
      },
    ]);

    // 4. 再度切断し、次の session/load が失敗した場合は startTurn が reject し lease も解放されること
    h2.client.close(new Error("second crash"));
    expect(releaseCount).toBe(2);

    const startTurn3Promise = controller.startTurn({
      session: "s-crash",
      text: "Third turn will fail to load",
    });
    const loadReq3 = await h3.nextFromClient();
    expect(loadReq3["method"]).toBe("session/load");
    h3.sendToClient({
      jsonrpc: "2.0",
      id: loadReq3["id"],
      error: { code: -32000, message: "Session file corrupted" },
    });

    await expect(startTurn3Promise).rejects.toThrow(/Session file corrupted/);
    expect(releaseCount).toBe(3);

    controller.closeSession("s-crash");
  });

  test("同じ session を同時に 2 回 openSession しても直列化され、AgySession の購読が 1 つだけ残り、lease の取得と解放の数が合う", async () => {
    const h1 = createInteractiveHarness();
    const h2 = createInteractiveHarness();
    const harnesses = [h1, h2];
    let acquireCount = 0;
    let releaseCount = 0;

    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        const h = harnesses[acquireCount]!;
        acquireCount += 1;
        return {
          cwd,
          client: h.client,
          release() {
            releaseCount += 1;
          },
        };
      },
    };

    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(pool, rec.callbacks);

    // 同じ session 名に対して同時に 2 回 openSession を呼ぶ
    const open1 = controller.openSession({
      session: "s-concurrent",
      cwd: "/work/one",
    });
    const open2 = controller.openSession({
      session: "s-concurrent",
      cwd: "/work/two",
    });

    // 直列化されているため、最初は 1 つ目の acquire だけが走る
    await new Promise((r) => setTimeout(r, 10));
    expect(acquireCount).toBe(1);
    expect(releaseCount).toBe(0);

    const newReq1 = await h1.nextFromClient();
    h1.sendToClient({
      jsonrpc: "2.0",
      id: newReq1["id"],
      result: { sessionId: "sid-shared" },
    });

    const res1 = await open1;
    expect(res1.providerSessionId).toBe("sid-shared");

    // 1 つ目が完了すると、2 つ目が既存のセッションを閉じて lease を解放してから 2 つ目の acquire に進む
    const newReq2 = await h2.nextFromClient();
    expect(acquireCount).toBe(2);
    expect(releaseCount).toBe(1);

    h2.sendToClient({
      jsonrpc: "2.0",
      id: newReq2["id"],
      result: { sessionId: "sid-shared" },
    });

    const res2 = await open2;
    expect(res2.providerSessionId).toBe("sid-shared");

    // 1 つ目の client (h1) から同じ sessionId のイベントが流れても、購読解除済みなので届かないこと
    h1.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-shared",
        update: {
          sessionUpdate: "session_info_update",
          title: "Stale title from h1",
        },
      },
    });
    // 2 つ目の client (h2) からのイベントは 1 回だけ届くこと
    h2.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-shared",
        update: {
          sessionUpdate: "session_info_update",
          title: "Active title from h2",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(rec.titles).toEqual([
      { session: "s-concurrent", title: "Active title from h2" },
    ]);

    // 最後に closeSession すると 2 つ目の lease も解放され、acquireCount === releaseCount === 2 になること
    controller.closeSession("s-concurrent");
    expect(acquireCount).toBe(2);
    expect(releaseCount).toBe(2);
  });

  test("hasSession は未オープン・切断中・close 後に false を返し、オープン中は true を返す", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    expect(controller.hasSession("s-has")).toBe(false);
    expect((controller as any).canReconnect("s-has")).toBe(false);

    const openPromise = controller.openSession({
      session: "s-has",
      cwd: "/work/has",
    });
    const newReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-has" },
    });
    await openPromise;
    expect(controller.hasSession("s-has")).toBe(true);
    expect((controller as any).canReconnect("s-has")).toBe(false);
    expect((controller as any).sessionEpochs.size).toBe(0);

    // 切断されると hasSession は false、canReconnect は true（state・mapper が保持されている）
    h.client.close();
    expect(controller.hasSession("s-has")).toBe(false);
    expect((controller as any).canReconnect("s-has")).toBe(true);

    controller.closeSession("s-has");
    expect(controller.hasSession("s-has")).toBe(false);
    expect((controller as any).canReconnect("s-has")).toBe(false);
  });

  test("ターン処理中に closeSession されると onProcessing('done') が 1 回だけ出て、管理外の会話への closeSession は sessionEpochs を増やさない", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    // 管理外の会話名で closeSession しても sessionEpochs にエントリが増えないこと
    controller.closeSession("claude-session-1");
    controller.closeSession("codex-session-1");
    expect((controller as any).sessionEpochs.size).toBe(0);

    const openPromise = controller.openSession({
      session: "s-active-close",
      cwd: "/work/close",
    });
    const newReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-close" },
    });
    await openPromise;

    await controller.startTurn({
      session: "s-active-close",
      text: "実行中に閉じるテスト",
    });
    const promptReq = await h.nextFromClient();
    expect(promptReq["method"]).toBe("session/prompt");
    expect(rec.processingStates).toEqual([{ session: "s-active-close", state: "active" }]);

    // ターン処理中に closeSession する → onProcessing("done") が直ちに 1 回出る
    controller.closeSession("s-active-close");
    expect(rec.processingStates).toEqual([
      { session: "s-active-close", state: "active" },
      { session: "s-active-close", state: "done" },
    ]);

    // 後から prompt の応答や切断が来ても done が二重に出ない
    h.sendToClient({
      jsonrpc: "2.0",
      id: promptReq["id"],
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(rec.processingStates).toEqual([
      { session: "s-active-close", state: "active" },
      { session: "s-active-close", state: "done" },
    ]);
    expect((controller as any).sessionEpochs.size).toBe(0);
  });

  test("H8: session/request_permission の diff（create / edit）を AgyApprovalRequest.diff へ写す", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder(async () => "allow");
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    const openPromise = controller.openSession({ session: "s-diff", cwd: "/work/diff" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-diff" } });
    await openPromise;

    await controller.startTurn({ session: "s-diff", text: "Create and edit" });
    const promptReq = await h.nextFromClient();

    // 1. oldText なし -> kind: "create"
    h.sendToClient({
      jsonrpc: "2.0",
      id: "p-create",
      method: "session/request_permission",
      params: {
        sessionId: "sid-diff",
        toolCall: {
          toolCallId: "tc-create",
          kind: "edit",
          name: "write_file",
          title: "File new.txt",
          status: "pending",
          content: [{ type: "diff", path: "/work/diff/new.txt", newText: "hello\n" }],
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await h.nextFromClient();

    // 2. oldText あり -> kind: "edit"
    h.sendToClient({
      jsonrpc: "2.0",
      id: "p-edit",
      method: "session/request_permission",
      params: {
        sessionId: "sid-diff",
        toolCall: {
          toolCallId: "tc-edit",
          kind: "edit",
          name: "edit_file",
          title: "Edit old.txt",
          status: "pending",
          content: [
            { type: "diff", path: "/work/diff/old.txt", oldText: "before", newText: "after" },
          ],
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await h.nextFromClient();

    expect(rec.approvals[0]?.req.diff).toEqual({
      kind: "create",
      path: "/work/diff/new.txt",
      newText: "hello\n",
    });
    expect(rec.approvals[1]?.req.diff).toEqual({
      kind: "edit",
      path: "/work/diff/old.txt",
      oldString: "before",
      newString: "after",
    });

    h.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));
    controller.closeSession("s-diff");
  });

  test("H4 + H9: onTurnComplete（完了/失敗/キャンセル/ターン外）と hasRunningTools / hasActiveWork の追跡", async () => {
    const h = createInteractiveHarness();
    let releaseApproval: ((d: "allow" | "deny" | null) => void) | null = null;
    const rec = createCallbackRecorder((_session, req) => {
      if (req.id.endsWith(":p-hold")) {
        return new Promise((resolve) => {
          releaseApproval = resolve;
        });
      }
      return Promise.resolve("allow");
    });
    const controller = new AgyTurnController(
      { pool: h.pool, ...rec.callbacks, outOfTurnQuietMs: 40 },
    );

    const openPromise = controller.openSession({ session: "s-h49", cwd: "/work/h49" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-h49" } });
    await openPromise;

    expect(controller.hasActiveWork("s-h49")).toBe(false);
    expect(controller.hasRunningTools("s-h49")).toBe(false);

    // 1. ターン開始中に daemon ツールが in_progress のまま end_turn で返る
    await controller.startTurn({ session: "s-h49", text: "Start daemon" });
    const prompt1 = await h.nextFromClient();
    expect(controller.hasActiveWork("s-h49")).toBe(true);

    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-daemon",
          name: "run_command",
          kind: "execute",
          title: "sleep 10",
          status: "in_progress",
        },
      },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "started" },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.hasRunningTools("s-h49")).toBe(true);

    h.sendToClient({ jsonrpc: "2.0", id: prompt1["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));

    // プロンプトは終わったが daemon ツールが未完了なので hasRunningTools / hasActiveWork は true のまま
    expect(controller.hasRunningTools("s-h49")).toBe(true);
    expect(controller.hasActiveWork("s-h49")).toBe(true);
    expect(rec.turnCompletes[0]).toEqual({
      session: "s-h49",
      event: { status: "completed", stopReason: "end_turn", lastAssistantText: "started" },
    });

    // 非実質イベント（usage_update）だけではターン外処理中は発火しない
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(rec.processingStates).toEqual([
      { session: "s-h49", state: "active" },
      { session: "s-h49", state: "done" },
    ]);

    // 2. ターン外で daemon ツール完了 + agent_message_chunk 到来 -> active, 静穏後に done + outOfTurn
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-daemon",
          name: "run_command",
          kind: "execute",
          title: "sleep 10",
          status: "completed",
        },
      },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "daemon finished" },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(controller.hasRunningTools("s-h49")).toBe(false);
    expect(controller.hasActiveWork("s-h49")).toBe(true); // ターン外タイマー動作中
    expect(rec.processingStates).toEqual([
      { session: "s-h49", state: "active" },
      { session: "s-h49", state: "done" },
      { session: "s-h49", state: "active" },
    ]);

    // quietMs (40ms) 経過を待つ
    await new Promise((r) => setTimeout(r, 60));
    expect(controller.hasActiveWork("s-h49")).toBe(false);
    expect(rec.processingStates).toEqual([
      { session: "s-h49", state: "active" },
      { session: "s-h49", state: "done" },
      { session: "s-h49", state: "active" },
      { session: "s-h49", state: "done" },
    ]);
    expect(rec.turnCompletes[1]).toEqual({
      session: "s-h49",
      event: {
        status: "completed",
        outOfTurn: true,
        lastAssistantText: "daemon finished",
      },
    });

    // 3. 未回答の権限確認が残っている間は hasActiveWork === true
    await controller.startTurn({ session: "s-h49", text: "Ask permission" });
    const prompt2 = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: "p-hold",
      method: "session/request_permission",
      params: {
        sessionId: "sid-h49",
        toolCall: { toolCallId: "tc-hold", kind: "execute", name: "run_command", title: "ls", status: "pending" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.hasActiveWork("s-h49")).toBe(true);
    releaseApproval?.("allow");
    await h.nextFromClient();

    // キャンセル応答で onTurnComplete({ status: "cancelled" })
    h.sendToClient({ jsonrpc: "2.0", id: prompt2["id"], result: { stopReason: "cancelled" } });
    await new Promise((r) => setTimeout(r, 10));
    expect(rec.turnCompletes[2]).toEqual({
      session: "s-h49",
      event: { status: "cancelled", stopReason: "cancelled" },
    });

    // 4. ターン外タイマー動作中に新しい startTurn を始めるとタイマーが掃除され active は二重にならない
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-h49",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "background ping" },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const statesBeforeNewTurn = rec.processingStates.length;
    await controller.startTurn({ session: "s-h49", text: "Interrupt quiet timer" });
    const prompt3 = await h.nextFromClient();
    expect(rec.processingStates.length).toBe(statesBeforeNewTurn);

    // 5. prompt エラーで onTurnComplete({ status: "failed" })
    h.sendToClient({
      jsonrpc: "2.0",
      id: prompt3["id"],
      error: { code: -32603, message: "boom" },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(rec.turnCompletes[3]).toEqual({
      session: "s-h49",
      event: { status: "failed", error: "boom" },
    });

    controller.closeSession("s-h49");
    expect(controller.hasActiveWork("s-h49")).toBe(false);
    expect(controller.hasRunningTools("s-h49")).toBe(false);
  });

  test("H10: 権限拒否フォールバック（本文なし end_turn のみ出し、本文あり・cancelled では出さない）", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder(async () => "deny");
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    const openPromise = controller.openSession({ session: "s-deny", cwd: "/work/deny" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-deny" } });
    await openPromise;

    // ケース 1: deny + 本文なし + end_turn -> system メッセージを 1 件出す
    await controller.startTurn({ session: "s-deny", text: "Try write" });
    const p1 = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: "perm-d1",
      method: "session/request_permission",
      params: {
        sessionId: "sid-deny",
        toolCall: { toolCallId: "tc-d1", kind: "edit", name: "write_file", title: "f.txt", status: "pending" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      },
    });
    await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: p1["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));

    const systemMsgs1 = rec.chatItems.filter(
      (c) => c.message.type === "chat_output" && c.message.role === "system",
    );
    expect(systemMsgs1).toHaveLength(1);
    expect(systemMsgs1[0]?.message).toMatchObject({
      type: "chat_output",
      role: "system",
      text: "権限の確認を拒否したため、処理を中断しました。",
      eof: true,
    });

    // ケース 2: deny でも assistant 本文が出た場合は system メッセージを出さない
    await controller.startTurn({ session: "s-deny", text: "Try write 2" });
    const p2 = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: "perm-d2",
      method: "session/request_permission",
      params: {
        sessionId: "sid-deny",
        toolCall: { toolCallId: "tc-d2", kind: "edit", name: "write_file", title: "g.txt", status: "pending" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      },
    });
    await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-deny",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Cancelled as asked." } },
      },
    });
    h.sendToClient({ jsonrpc: "2.0", id: p2["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));

    // ケース 3: deny + cancelled でも system メッセージを出さない
    await controller.startTurn({ session: "s-deny", text: "Try write 3" });
    const p3 = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: "perm-d3",
      method: "session/request_permission",
      params: {
        sessionId: "sid-deny",
        toolCall: { toolCallId: "tc-d3", kind: "edit", name: "write_file", title: "h.txt", status: "pending" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      },
    });
    await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: p3["id"], result: { stopReason: "cancelled" } });
    await new Promise((r) => setTimeout(r, 10));

    const systemMsgsTotal = rec.chatItems.filter(
      (c) => c.message.type === "chat_output" && c.message.role === "system",
    );
    expect(systemMsgsTotal).toHaveLength(1);
    controller.closeSession("s-deny");
  });

  test("H10: 存在しない会話の session/load（-32002 / タイムアウト）で AgySessionNotFoundError を返しリースを解放する", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    // 1. -32002 (Session not found)
    const errPromise = controller.openSession({
      session: "s-missing",
      cwd: "/work/missing",
      providerSessionId: "missing-id-1",
    });
    const loadReq = await h.nextFromClient();
    expect(loadReq["method"]).toBe("session/load");
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      error: { code: -32002, message: "Session not found" },
    });

    await expect(errPromise).rejects.toBeInstanceOf(AgySessionNotFoundError);
    await errPromise.catch((err) => {
      expect(err).toMatchObject({
        code: "AGY_SESSION_NOT_FOUND",
        reason: "not_found",
        sessionId: "missing-id-1",
      });
    });
    expect(controller.hasSession("s-missing")).toBe(false);
    expect(h.releaseCount).toBe(1);

    // 2. loadTimeoutMs 超過時も AgySessionNotFoundError(timeout) になりリースを解放する
    const timeoutPromise = controller.openSession({
      session: "s-timeout",
      cwd: "/work/timeout",
      providerSessionId: "missing-id-2",
      loadTimeoutMs: 25,
    });
    await h.nextFromClient(); // session/load（応答しない）

    await expect(timeoutPromise).rejects.toBeInstanceOf(AgySessionNotFoundError);
    await timeoutPromise.catch((err) => {
      expect(err).toMatchObject({
        code: "AGY_SESSION_NOT_FOUND",
        reason: "timeout",
        sessionId: "missing-id-2",
      });
    });
    expect(controller.hasSession("s-timeout")).toBe(false);
    expect(h.releaseCount).toBe(2);
  });

  test("H10: 終了済み ask_question の再送では設問を復元せず、未完了 ask_question のみ復元する", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-q-done",
      cwd: "/work/q",
      providerSessionId: "sid-q-done",
    });
    const loadReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q-done",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-done-q",
          name: "ask_question",
          status: "in_progress",
          kind: "other",
          title: "Run ask_question",
          rawInput: { questions: [{ question: "Q1?", options: ["A", "B"] }] },
        },
      },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q-done",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-done-q",
          name: "ask_question",
          status: "completed",
          kind: "other",
          title: "Run ask_question",
        },
      },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: { sessionId: "sid-q-done" },
    });

    const opened = await openPromise;
    expect(opened.pendingQuestions).toBeUndefined();
    expect(rec.questions).toHaveLength(0);
    controller.closeSession("s-q-done");
  });

  test("H7: listModes / currentModeId / setMode でモード一覧取得と切替ができる", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);

    const openPromise = controller.openSession({
      session: "s-mode",
      cwd: "/work/mode",
    });
    const newReq = await h.nextFromClient();
    expect(newReq["method"]).toBe("session/new");
    h.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: {
        sessionId: "sid-mode",
        modes: {
          currentModeId: "agent",
          availableModes: [
            { id: "agent", name: "Agent" },
            { id: "plan", name: "Plan" },
          ],
        },
      },
    });
    await openPromise;

    expect(controller.listModes("s-mode")).toEqual([
      { modeId: "agent", value: "agent", name: "Agent" },
      { modeId: "plan", value: "plan", name: "Plan" },
    ]);
    expect(controller.currentModeId("s-mode")).toBe("agent");

    const setPromise = controller.setMode("s-mode", "plan");
    const modeReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: modeReq["id"],
      result: {},
    });
    await setPromise;

    expect(controller.currentModeId("s-mode")).toBe("plan");
    // current_mode_update が options: [] で届いても modes 一覧は失われない
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-mode",
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: "agent",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.currentModeId("s-mode")).toBe("agent");
    expect(controller.listModes("s-mode")).toEqual([
      { modeId: "agent", value: "agent", name: "Agent" },
      { modeId: "plan", value: "plan", name: "Plan" },
    ]);

    controller.closeSession("s-mode");
  });

  test("H11: available_commands_update を session/load 履歴とライブ更新の両方で検出し onCommands / listCommands に反映する", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const commandUpdates: Array<{ session: string; commands: unknown[] }> = [];
    const controller = new AgyTurnController(h.pool, {
      ...rec.callbacks,
      onCommands: (session, commands) => {
        commandUpdates.push({ session, commands });
      },
    });

    // 1. session/load 再生中の available_commands_update を抽出する
    const openPromise = controller.openSession({
      session: "s-cmds",
      cwd: "/work/cmds",
      providerSessionId: "sid-cmds",
    });
    const loadReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-cmds",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "goal", description: "自律ゴールを開始" },
            { name: "/compact", description: "会話を要約" },
          ],
        },
      },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: { sessionId: "sid-cmds" },
    });
    await openPromise;

    expect(controller.listCommands("s-cmds")).toEqual([
      { name: "goal", description: "自律ゴールを開始" },
      { name: "/compact", description: "会話を要約" },
    ]);
    expect(commandUpdates).toEqual([
      {
        session: "s-cmds",
        commands: [
          { name: "goal", description: "自律ゴールを開始" },
          { name: "/compact", description: "会話を要約" },
        ],
      },
    ]);

    // 2. ライブの available_commands_update で更新され onCommands が呼ばれる
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-cmds",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "plan", description: "計画を立てる" }],
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.listCommands("s-cmds")).toEqual([
      { name: "plan", description: "計画を立てる" },
    ]);
    expect(commandUpdates).toHaveLength(2);
    expect(commandUpdates[1]?.commands).toEqual([
      { name: "plan", description: "計画を立てる" },
    ]);

    controller.closeSession("s-cmds");
  });

  // --- モード・モデルの保持（agy は会話に保存しない。別のプロセスで読み込み直すと既定へ戻る） ---

  const modeChoices = [
    { id: "default", name: "Default" },
    { id: "accept-edits", name: "Accept edits" },
    { id: "auto", name: "Auto" },
  ];
  const modelOption = (currentValue: string) => ({
    id: "model",
    category: "model",
    currentValue,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ],
  });

  test("読み込み直した会話のモード・モデルを、覚えている値へ戻してから開く", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const recalled: string[] = [];
    const controller = new AgyTurnController(h.pool, {
      ...rec.callbacks,
      recallSettings: (providerSessionId) => {
        recalled.push(providerSessionId);
        return { modeId: "auto", modelId: "gemini-4-carbon" };
      },
    });

    const openPromise = controller.openSession({
      session: "s-restore",
      cwd: "/work/restore",
      providerSessionId: "sid-restore",
    });
    const loadReq = await h.nextFromClient();
    expect(loadReq["method"]).toBe("session/load");
    // 新しいプロセスでは、モードもモデルも既定へ戻っている。
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: {
        sessionId: "sid-restore",
        modes: { currentModeId: "default", availableModes: modeChoices },
        configOptions: [modelOption("gemini-4-neon")],
      },
    });

    const modelReq = await h.nextFromClient();
    expect(modelReq["method"]).toBe("session/set_model");
    expect(modelReq["params"]).toEqual({ sessionId: "sid-restore", modelId: "gemini-4-carbon" });
    h.sendToClient({ jsonrpc: "2.0", id: modelReq["id"], result: {} });
    const modeReq = await h.nextFromClient();
    expect(modeReq["method"]).toBe("session/set_mode");
    expect(modeReq["params"]).toEqual({ sessionId: "sid-restore", modeId: "auto" });
    h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });

    const opened = await openPromise;
    expect(recalled).toEqual(["sid-restore"]);
    // 開いた応答の設定も、戻した後の値。
    expect(opened.config.mode?.currentValue).toBe("auto");
    expect(opened.config.model?.currentValue).toBe("gemini-4-carbon");
    expect(controller.currentModeId("s-restore")).toBe("auto");
    expect(controller.currentModelId("s-restore")).toBe("gemini-4-carbon");
    controller.closeSession("s-restore");
  });

  test("覚えている値が今の値と同じ・一覧に無い・戻せなかったときも、会話は開く", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    let saved: { modeId?: string; modelId?: string } | null = { modeId: "default", modelId: "gemini-4-neon" };
    const controller = new AgyTurnController(h.pool, { ...rec.callbacks, recallSettings: () => saved });
    const loadResult = (sessionId: string) => ({
      sessionId,
      modes: { currentModeId: "default", availableModes: modeChoices.slice(0, 2) },
      configOptions: [modelOption("gemini-4-neon")],
    });

    // 1. 同じ値なら何も送らない。
    let openPromise = controller.openSession({ session: "s-same", cwd: "/work", providerSessionId: "sid-same" });
    let loadReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: loadResult("sid-same") });
    await openPromise;
    expect(controller.currentModeId("s-same")).toBe("default");

    // 2. 一覧から消えたモード（アカウントで使えなくなった）・モデルは選ばない。
    saved = { modeId: "auto", modelId: "gemini-9-unknown" };
    openPromise = controller.openSession({ session: "s-gone", cwd: "/work", providerSessionId: "sid-gone" });
    loadReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: loadResult("sid-gone") });
    await openPromise;
    expect(controller.currentModeId("s-gone")).toBe("default");
    expect(controller.currentModelId("s-gone")).toBe("gemini-4-neon");

    // 3. agy が断っても開く（記録に残す）。
    saved = { modeId: "accept-edits" };
    openPromise = controller.openSession({ session: "s-fail", cwd: "/work", providerSessionId: "sid-fail" });
    loadReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: loadResult("sid-fail") });
    const modeReq = await h.nextFromClient();
    expect(modeReq["method"]).toBe("session/set_mode");
    h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], error: { code: -32000, message: "mode not available" } });
    await openPromise;
    expect(controller.currentModeId("s-fail")).toBe("default");
    expect(rec.logs.some((line) => line.includes("モードを戻せませんでした"))).toBe(true);

    // 4. 新しい会話（session/new）では戻さない。
    saved = { modeId: "accept-edits" };
    openPromise = controller.openSession({ session: "s-new", cwd: "/work" });
    const newReq = await h.nextFromClient();
    expect(newReq["method"]).toBe("session/new");
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: loadResult("sid-new") });
    await openPromise;
    expect(controller.currentModeId("s-new")).toBe("default");
    controller.closeAll();
  });

  test("モード・モデルの切り替えと、agy が知らせた変化を会話ごとに覚える", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const remembered: Array<{ id: string; settings: { modeId?: string; modelId?: string } }> = [];
    const controller = new AgyTurnController(h.pool, {
      ...rec.callbacks,
      rememberSettings: (id, settings) => remembered.push({ id, settings }),
    });
    const openPromise = controller.openSession({ session: "s-remember", cwd: "/work" });
    const newReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: {
        sessionId: "sid-remember",
        modes: { currentModeId: "default", availableModes: modeChoices },
        configOptions: [modelOption("gemini-4-neon")],
      },
    });
    await openPromise;
    // 開いただけでは覚えない（既定のまま）。
    expect(remembered).toEqual([]);

    const setMode = controller.setMode("s-remember", "auto");
    const modeReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
    await setMode;
    const setModel = controller.setModel("s-remember", "gemini-4-carbon");
    const modelReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: modelReq["id"], result: {} });
    await setModel;
    expect(remembered).toEqual([
      { id: "sid-remember", settings: { modeId: "auto" } },
      { id: "sid-remember", settings: { modelId: "gemini-4-carbon" } },
    ]);

    // agy 自身がモードを変えた（プランモードへ入った等）。
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sid-remember", update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" } },
    });
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-remember",
        update: { sessionUpdate: "config_option_update", configOptions: [modelOption("gemini-4-neon")] },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    // モードは覚える。知らせに入っているモデルは覚えない（利用者が選んでいない既定のモデルも入るため）。
    expect(remembered.slice(2)).toEqual([
      { id: "sid-remember", settings: { modeId: "accept-edits" } },
    ]);
    controller.closeSession("s-remember");
  });

  test("モード・モデルを戻している間に届いた知らせ（題名・使用量・コマンドの一覧）を捨てない", async () => {
    const usageUpdate = { sessionUpdate: "usage_update", used: 10_909, size: 1_048_576 };
    const titleUpdate = { sessionUpdate: "session_info_update", title: "Run Background Shell Command" };
    const commandsUpdate = { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal", description: "g" }] };
    const loadResult = { sessionId: "sid-kept", modes: { currentModeId: "default", availableModes: modeChoices } };
    const notify = (h: ReturnType<typeof createInteractiveHarness>, update: Record<string, unknown>): void => {
      h.sendToClient({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-kept", update } });
    };

    // 1. 開くとき: 読み込み直しの応答の直後に届く知らせが、モードを戻す返事より先に届く。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const commandUpdates: unknown[] = [];
      const controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        recallSettings: () => ({ modeId: "auto" }),
        onCommands: (_session, commands) => commandUpdates.push(commands),
      });
      const openPromise = controller.openSession({ session: "s-kept", cwd: "/work", providerSessionId: "sid-kept" });
      const loadReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: loadResult });
      const modeReq = await h.nextFromClient();
      expect(modeReq["method"]).toBe("session/set_mode");
      notify(h, usageUpdate);
      notify(h, titleUpdate);
      notify(h, commandsUpdate);
      await new Promise((r) => setTimeout(r, 10));
      h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
      await openPromise;

      expect(rec.titles).toEqual([{ session: "s-kept", title: "Run Background Shell Command" }]);
      expect(commandUpdates).toEqual([[{ name: "goal", description: "g" }]]);
      expect(rec.chatItems.map((item) => item.message).filter((m) => m.type === "chat_output").map((m) => [m.streamId, m.text]))
        .toEqual([["pc:context-window", "1048576"], ["pc:context", "10909"]]);
      expect(controller.currentModeId("s-kept")).toBe("auto");
      controller.closeSession("s-kept");
    }

    // 2. つなぎ直すとき（agy のプロセスが落ちた後）も同じ。
    {
      const h1 = createInteractiveHarness();
      const h2 = createInteractiveHarness();
      const harnesses = [h1, h2];
      let acquireCount = 0;
      const pool: AgyProcessPoolLike = {
        async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
          return { cwd, client: harnesses[acquireCount++]!.client, release() {} };
        },
      };
      const rec = createCallbackRecorder();
      const controller = new AgyTurnController(pool, { ...rec.callbacks, recallSettings: () => ({ modeId: "auto" }) });
      const openPromise = controller.openSession({ session: "s-kept", cwd: "/work" });
      const newReq = await h1.nextFromClient();
      h1.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: loadResult });
      await openPromise;
      h1.client.close(new Error("agy exited unexpectedly"));
      await new Promise((r) => setTimeout(r, 15));

      const startPromise = controller.startTurn({ session: "s-kept", text: "続き" });
      const loadReq = await h2.nextFromClient();
      h2.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: loadResult });
      const modeReq = await h2.nextFromClient();
      notify(h2, usageUpdate);
      notify(h2, titleUpdate);
      await new Promise((r) => setTimeout(r, 10));
      h2.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
      const promptReq = await h2.nextFromClient();
      await startPromise;
      expect(rec.titles).toEqual([{ session: "s-kept", title: "Run Background Shell Command" }]);
      expect(rec.chatItems.map((item) => item.message).some((m) => m.type === "chat_output" && m.streamId === "pc:context" && m.text === "10909"))
        .toBe(true);
      h2.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
      await new Promise((r) => setTimeout(r, 10));
      controller.closeSession("s-kept");
    }
  });

  test("agy のプロセスが落ちた後のつなぎ直しでも、切れる前のモードへ戻してから送る", async () => {
    const h1 = createInteractiveHarness();
    const h2 = createInteractiveHarness();
    const harnesses = [h1, h2];
    let acquireCount = 0;
    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        const h = harnesses[acquireCount]!;
        acquireCount += 1;
        return { cwd, client: h.client, release() {} };
      },
    };
    const rec = createCallbackRecorder();
    // 記録の口が無くても、切れる前に持っていた値へ戻す。
    const controller = new AgyTurnController(pool, rec.callbacks);
    const sessionResult = {
      sessionId: "sid-reconnect",
      modes: { currentModeId: "default", availableModes: modeChoices },
    };

    const openPromise = controller.openSession({ session: "s-reconnect", cwd: "/work" });
    const newReq = await h1.nextFromClient();
    h1.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: sessionResult });
    await openPromise;
    const setMode = controller.setMode("s-reconnect", "auto");
    const modeReq = await h1.nextFromClient();
    h1.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
    await setMode;

    h1.client.close(new Error("agy exited unexpectedly"));
    await new Promise((r) => setTimeout(r, 15));

    const startPromise = controller.startTurn({ session: "s-reconnect", text: "続き" });
    const loadReq = await h2.nextFromClient();
    expect(loadReq["method"]).toBe("session/load");
    h2.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: sessionResult });
    const restoreReq = await h2.nextFromClient();
    expect(restoreReq["method"]).toBe("session/set_mode");
    expect(restoreReq["params"]).toEqual({ sessionId: "sid-reconnect", modeId: "auto" });
    h2.sendToClient({ jsonrpc: "2.0", id: restoreReq["id"], result: {} });
    // モードを戻した後に発言が送られる。
    const promptReq = await h2.nextFromClient();
    expect(promptReq["method"]).toBe("session/prompt");
    await startPromise;
    expect(controller.currentModeId("s-reconnect")).toBe("auto");
    h2.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));
    controller.closeSession("s-reconnect");
  });

  // --- バックグラウンドタスク（背景コマンド・子のエージェント）を subagent_node で出す ---

  function subagentNodes(rec: ReturnType<typeof createCallbackRecorder>) {
    return rec.chatItems
      .map((item) => item.message)
      .filter((message): message is Extract<ControlMessage, { type: "subagent_node" }> => message.type === "subagent_node")
      .map((message) => message.node);
  }

  test("待ち時間を過ぎても終わらないコマンドを背景コマンドとして出し、終わったら終了コードと出力を返す", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    let now = 100_000;
    const controller = new AgyTurnController(h.pool, rec.callbacks, { now: () => now });
    const openPromise = controller.openSession({ session: "s-bg", cwd: "/work/bg" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-bg" } });
    await openPromise;

    await controller.startTurn({ session: "s-bg", text: "run in background" });
    const promptReq = await h.nextFromClient();
    const toolUpdate = (sessionUpdate: string, toolCallId: string, status: string, extra: Record<string, unknown> = {}) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-bg",
        update: {
          sessionUpdate, toolCallId, status,
          name: "run_command", kind: "execute", title: "sleep 25; echo bg-finished",
          rawInput: { CommandLine: "sleep 25; echo bg-finished", WaitMsBeforeAsync: 20, toolSummary: "Sleep background command" },
          ...extra,
        },
      },
    });

    // すぐ終わるコマンドは、ツールのカードだけ。
    h.sendToClient(toolUpdate("tool_call", "call_quick", "in_progress"));
    h.sendToClient(toolUpdate("tool_call_update", "call_quick", "completed", {
      rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nok\n" },
    }));
    await new Promise((r) => setTimeout(r, 10));
    expect(subagentNodes(rec)).toEqual([]);

    // 裏へ回ったコマンドは、待ち時間を過ぎたところで実行中として出る。
    h.sendToClient(toolUpdate("tool_call", "call_bg", "in_progress"));
    await new Promise((r) => setTimeout(r, 10));
    expect(subagentNodes(rec)).toEqual([]);
    now += 5_000;
    await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(1), { timeout: 3_000 });
    expect(subagentNodes(rec)[0]).toEqual({
      nodeId: "agy-cmd-call_bg",
      toolUseId: "agy-tool-call_bg",
      parentNodeId: "root",
      agentType: "Bash",
      label: "Sleep background command",
      depth: 1,
      status: "running",
      currentActivity: null,
      ts: 100_000,
      kind: "command",
      command: "sleep 25; echo bg-finished",
      startTs: 100_000,
    });
    expect(controller.subagentTranscript("s-bg", "agy-cmd-call_bg")).toEqual({ entries: [], omitted: 0 });

    now += 20_000;
    const output = "Duration: 25s\nCommand exited with code 0.\n\nCommand output:\nbg-finished\r\n";
    h.sendToClient(toolUpdate("tool_call_update", "call_bg", "completed", { rawOutput: { output } }));
    await new Promise((r) => setTimeout(r, 10));
    expect(subagentNodes(rec)).toHaveLength(2);
    expect(subagentNodes(rec)[1]).toMatchObject({ nodeId: "agy-cmd-call_bg", status: "completed", exitCode: 0, ts: 125_000 });
    expect(controller.subagentTranscript("s-bg", "agy-cmd-call_bg")).toEqual({
      entries: [{ role: "tool", kind: "tool_result", text: output }],
      omitted: 0,
    });
    // この会話が出していないノードの中身は返さない。
    expect(controller.subagentTranscript("s-bg", "someone-else")).toEqual({ entries: [], omitted: 0 });

    // 長い出力は末尾だけを返し、先頭を省いたことを知らせる。
    h.sendToClient(toolUpdate("tool_call", "call_long", "in_progress"));
    await new Promise((r) => setTimeout(r, 10));
    now += 5_000;
    const longOutput = `Command exited with code 0.\n${"x".repeat(9_000)}末尾`;
    h.sendToClient(toolUpdate("tool_call_update", "call_long", "completed", { rawOutput: { output: longOutput, exit_code: 0 } }));
    await vi.waitFor(() => expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "agy-cmd-call_long", status: "completed" }));
    const long = controller.subagentTranscript("s-bg", "agy-cmd-call_long");
    expect(long.omitted).toBe(1);
    expect(long.entries[0]!.text).toHaveLength(8_000);
    expect(long.entries[0]!.text.endsWith("末尾")).toBe(true);

    h.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));
    controller.closeSession("s-bg");
  });

  test("背景コマンドが動いたまま agy のプロセスが落ちたら失敗に、会話を閉じたら完了にして終わらせる", async () => {
    for (const ending of ["crash", "close"] as const) {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      let now = 1_000;
      const controller = new AgyTurnController(h.pool, rec.callbacks, { now: () => now });
      const openPromise = controller.openSession({ session: "s-end", cwd: "/work" });
      const newReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-end" } });
      await openPromise;
      await controller.startTurn({ session: "s-end", text: "go" });
      await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sid-end",
          update: {
            sessionUpdate: "tool_call", toolCallId: "call_long", status: "in_progress",
            name: "run_command", kind: "execute", title: "make",
            rawInput: { CommandLine: "make", IsDaemon: true },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      now += 5_000;
      await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(1), { timeout: 3_000 });

      now += 1_000;
      if (ending === "crash") {
        h.client.close(new Error("agy exited unexpectedly"));
        await new Promise((r) => setTimeout(r, 15));
      } else {
        controller.closeSession("s-end");
      }
      expect(subagentNodes(rec).at(-1)).toMatchObject({
        nodeId: "agy-cmd-call_long",
        status: ending === "crash" ? "error" : "completed",
        ts: 7_000,
      });
      controller.closeAll();
    }
  });

  test("子のエージェントを手元の記録から読んで出し、動いている間は会話を閉じさせない", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    let children: AgyChildAgent[] = [];
    const listed: string[] = [];
    const transcripts: Array<{ id: string; before: number | undefined }> = [];
    const childAgents: AgyChildAgentSource = {
      list: (parent) => {
        listed.push(parent);
        return children;
      },
      transcript: (id, before) => {
        transcripts.push({ id, before });
        return { entries: [{ role: "assistant", text: `report of ${id}` }], omitted: 0 };
      },
    };
    const controller = new AgyTurnController(h.pool, rec.callbacks, {
      childAgents,
      childPollActiveMs: 15,
      childPollIdleMs: 30,
      now: () => 50_000,
    });
    const openPromise = controller.openSession({ session: "s-kids", cwd: "/work" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-kids" } });
    await openPromise;
    // 新しい会話では、発言するまで読みに行かない。
    await new Promise((r) => setTimeout(r, 50));
    expect(listed).toEqual([]);
    expect(controller.hasActiveWork("s-kids")).toBe(false);

    await controller.startTurn({ session: "s-kids", text: "investigate" });
    const promptReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-kids",
        update: {
          sessionUpdate: "tool_call", toolCallId: "call_spawn", status: "completed",
          name: "invoke_subagent", kind: "other", title: "Run invoke_subagent",
          rawInput: { Role: "Researcher", Prompt: "look around", Model: "inherit" },
        },
      },
    });
    children = [
      { conversationId: "child-a", role: "iOS UI Researcher", typeName: "research", killed: false, running: true, startedAtMs: 40_000, updatedAtMs: 41_000 },
      { conversationId: "child-b", role: "Host Researcher", typeName: "research", killed: false, running: true, startedAtMs: 40_500, updatedAtMs: 41_000 },
    ];
    await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(2), { timeout: 3_000 });
    expect(listed.every((parent) => parent === "sid-kids")).toBe(true);
    expect(subagentNodes(rec).map((node) => [node.nodeId, node.agentType, node.label, node.status, node.kind])).toEqual([
      ["child-a", "research", "iOS UI Researcher", "running", undefined],
      ["child-b", "research", "Host Researcher", "running", undefined],
    ]);
    expect(controller.subagentTranscript("s-kids", "child-a", 7)).toEqual({
      entries: [{ role: "assistant", text: "report of child-a" }],
      omitted: 0,
    });
    expect(transcripts).toEqual([{ id: "child-a", before: 7 }]);
    // 知らない会話の中身は読みに行かない。
    expect(controller.subagentTranscript("s-kids", "not-a-child")).toEqual({ entries: [], omitted: 0 });
    expect(transcripts).toHaveLength(1);

    // 親のターンが終わっても、子が動いている間は「作業中」のまま（swarm のワーカー）。
    h.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.hasActiveWork("s-kids")).toBe(true);

    // 1 つ終わる。
    children = [children[0]!, { ...children[1]!, running: false, updatedAtMs: 45_000 }];
    await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(3), { timeout: 3_000 });
    expect(subagentNodes(rec)[2]).toMatchObject({ nodeId: "child-b", status: "completed", ts: 45_000 });
    expect(controller.hasActiveWork("s-kids")).toBe(true);

    // 全部終わったら、作業は残っていない。
    children = children.map((child) => ({ ...child, running: false, updatedAtMs: 46_000 }));
    await vi.waitFor(() => expect(controller.hasActiveWork("s-kids")).toBe(false), { timeout: 3_000 });
    expect(subagentNodes(rec)).toHaveLength(4);

    // 止まっている間もゆっくり見続け、また動き出したら実行中へ戻す。
    children = [{ ...children[0]!, running: true }, children[1]!];
    await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(5), { timeout: 3_000 });
    expect(subagentNodes(rec)[4]).toMatchObject({ nodeId: "child-a", status: "running" });
    expect(controller.hasActiveWork("s-kids")).toBe(true);

    // 閉じたら終わらせ、もう読みに行かない。
    controller.closeSession("s-kids");
    expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "completed" });
    const listedAtClose = listed.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(listed).toHaveLength(listedAtClose);
  });

  test("agy のプロセスが落ちて失敗にした子を、状態の記録に残った「動いている」の印で実行中へ戻さない", async () => {
    const h1 = createInteractiveHarness();
    const h2 = createInteractiveHarness();
    const harnesses = [h1, h2];
    let acquireCount = 0;
    // 1 つ目のプロセスは 500、落ちた後の 2 つ目は 25_000 に起きた。
    const processStarts = [500, 25_000];
    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        const index = acquireCount++;
        return { cwd, client: harnesses[index]!.client, processStartedAtMs: processStarts[index]!, release() {} };
      },
    };
    const rec = createCallbackRecorder();
    // プロセスが落ちたので、状態の記録は「動いている」のまま誰も書き換えない。
    let children: AgyChildAgent[] = [
      { conversationId: "child-a", role: "Researcher", typeName: "research", killed: false, running: true, startedAtMs: 1_000, updatedAtMs: 2_000 },
    ];
    const childAgents: AgyChildAgentSource = { list: () => children, transcript: () => ({ entries: [], omitted: 0 }) };
    let now = 10_000;
    const controller = new AgyTurnController(pool, rec.callbacks, {
      childAgents, childPollActiveMs: 10, childPollIdleMs: 40, now: () => now,
    });
    const openPromise = controller.openSession({ session: "s-dead", cwd: "/work" });
    const newReq = await h1.nextFromClient();
    h1.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-dead" } });
    await openPromise;
    await controller.startTurn({ session: "s-dead", text: "go" });
    const promptReq = await h1.nextFromClient();
    await vi.waitFor(() => expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "running" }));
    h1.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 20));

    now = 20_000;
    h1.client.close(new Error("agy exited unexpectedly"));
    await new Promise((r) => setTimeout(r, 20));
    expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "error", ts: 20_000 });
    expect(controller.hasActiveWork("s-dead")).toBe(false);

    now = 30_000;
    const startPromise = controller.startTurn({ session: "s-dead", text: "続き" });
    const loadReq = await h2.nextFromClient();
    h2.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: { sessionId: "sid-dead" } });
    const prompt2 = await h2.nextFromClient();
    await startPromise;
    await new Promise((r) => setTimeout(r, 60));
    // 何度読んでも、古い印の子は失敗のまま。会話を閉じる妨げにもならない。
    expect(subagentNodes(rec).map((node) => node.status)).toEqual(["running", "error"]);
    h2.sendToClient({ jsonrpc: "2.0", id: prompt2["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 30));
    expect(controller.hasActiveWork("s-dead")).toBe(false);

    // 起こし直されて、つなぎ直した後に動いた記録が付いたら、実行中へ戻す。
    children = [{ ...children[0]!, updatedAtMs: 31_000 }];
    await vi.waitFor(() => expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "running" }), { timeout: 3_000 });
    controller.closeSession("s-dead");
  });

  test("動いていた子が一覧から消えたら終わらせ、会話を閉じられるようにして、読みに行くのもやめる", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    let children: AgyChildAgent[] = [
      { conversationId: "child-a", role: "Researcher", typeName: "research", killed: false, running: true, startedAtMs: 1_000, updatedAtMs: 2_000 },
    ];
    let listed = 0;
    const childAgents: AgyChildAgentSource = {
      list: () => { listed += 1; return children; },
      transcript: () => ({ entries: [], omitted: 0 }),
    };
    const controller = new AgyTurnController(h.pool, rec.callbacks, { childAgents, childPollActiveMs: 10, childPollIdleMs: 60_000 });
    const openPromise = controller.openSession({ session: "s-gone", cwd: "/work" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-gone" } });
    await openPromise;
    await controller.startTurn({ session: "s-gone", text: "go" });
    const promptReq = await h.nextFromClient();
    await vi.waitFor(() => expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "running" }));
    h.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.hasActiveWork("s-gone")).toBe(true);

    // 登録のフォルダごと消えた（agy の側で会話を消した等）。
    children = [];
    await vi.waitFor(() => expect(controller.hasActiveWork("s-gone")).toBe(false), { timeout: 3_000 });
    expect(subagentNodes(rec).at(-1)).toMatchObject({ nodeId: "child-a", status: "completed" });
    // 動いている子が居なくなったら、速い間隔では読みに行かない。
    await new Promise((r) => setTimeout(r, 30));
    const settled = listed;
    await new Promise((r) => setTimeout(r, 100));
    expect(listed).toBe(settled);
    controller.closeSession("s-gone");
  });

  test("同じ agy のプロセスで動き続けている子は、会話を読み込み直しても実行中のまま。前のプロセスの印だけを信じない", async () => {
    const children: AgyChildAgent[] = [
      // 長い手順の途中の子。最後に記録が進んだのは 40_000（このプロセスが起きた後・読み込み直しより前）。
      { conversationId: "child-live", role: "Builder", typeName: "worker", killed: false, running: true, startedAtMs: 30_000, updatedAtMs: 40_000 },
      // 前のプロセスの子。止められているが、状態の記録は「動いている」のまま残った。
      { conversationId: "child-stale", role: "Old", typeName: "worker", killed: false, running: true, startedAtMs: 1_000, updatedAtMs: 2_000 },
    ];
    const childAgents: AgyChildAgentSource = { list: () => children, transcript: () => ({ entries: [], omitted: 0 }) };
    const h = createInteractiveHarness();
    // この agy のプロセスは 10_000 に起きた。読み込み直すのは 90_000。
    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        return { cwd, client: h.client, processStartedAtMs: 10_000, release() {} };
      },
    };
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(pool, rec.callbacks, { childAgents, childPollIdleMs: 60_000, now: () => 90_000 });
    const openPromise = controller.openSession({ session: "s-same", cwd: "/work", providerSessionId: "sid-same" });
    const loadReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: { sessionId: "sid-same" } });
    await openPromise;

    expect(subagentNodes(rec).map((node) => [node.nodeId, node.status])).toEqual([
      ["child-live", "running"],
      ["child-stale", "completed"],
    ]);
    // 動いている子が居るので、会話は閉じさせない（閉じると、10 分後にプロセスごと子が止まる）。
    expect(controller.hasActiveWork("s-same")).toBe(true);
    controller.closeSession("s-same");
  });

  test("モードを戻せなかった会話では、モデルを切り替えた返事の知らせに入っている既定のモードで、覚えていた値を上書きしない", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const remembered: Array<{ modeId?: string; modelId?: string }> = [];
    const controller = new AgyTurnController(h.pool, {
      ...rec.callbacks,
      recallSettings: () => ({ modeId: "auto", modelId: "gemini-4-carbon" }),
      rememberSettings: (_id, settings) => remembered.push(settings),
    });
    const configUpdate = (model: string, mode: string) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-keep",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            modelOption(model),
            { id: "mode", category: "mode", currentValue: mode, options: modeChoices.map((m) => ({ value: m.id, name: m.name })) },
          ],
        },
      },
    });

    const openPromise = controller.openSession({ session: "s-keep", cwd: "/work", providerSessionId: "sid-keep" });
    const loadReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: {
        sessionId: "sid-keep",
        modes: { currentModeId: "default", availableModes: modeChoices },
        configOptions: [modelOption("gemini-4-neon")],
      },
    });
    // モデルは戻せた。返事の後の知らせには、モードのいまの値（まだ default）も入っている。
    const modelReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: modelReq["id"], result: {} });
    h.sendToClient(configUpdate("gemini-4-carbon", "default"));
    // モードは断られた。
    const modeReq = await h.nextFromClient();
    expect(modeReq["method"]).toBe("session/set_mode");
    h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], error: { code: -32000, message: "temporarily unavailable" } });
    await openPromise;
    expect(controller.currentModeId("s-keep")).toBe("default");
    expect(remembered).toEqual([]);

    // その後に届く「いまのモード」（変わっていない）でも、覚え直さない。
    h.sendToClient(configUpdate("gemini-4-carbon", "default"));
    await new Promise((r) => setTimeout(r, 10));
    expect(remembered).toEqual([]);

    // agy がモードを変えたとき（変わったとき）だけ覚える。
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sid-keep", update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" } },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(remembered).toEqual([{ modeId: "accept-edits" }]);
    controller.closeSession("s-keep");

    // 戻せた場合も、戻す途中の知らせ（モデルの返事に入っている、まだ default のモード）を覚えない。
    // 覚えると、一瞬でも記録が default になり、その間に hub が落ちると戻らなくなる。
    remembered.length = 0;
    const reopen = controller.openSession({ session: "s-keep-2", cwd: "/work", providerSessionId: "sid-keep" });
    const loadReq2 = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq2["id"],
      result: {
        sessionId: "sid-keep",
        modes: { currentModeId: "default", availableModes: modeChoices },
        configOptions: [modelOption("gemini-4-neon")],
      },
    });
    const modelReq2 = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: modelReq2["id"], result: {} });
    h.sendToClient(configUpdate("gemini-4-carbon", "default"));
    const modeReq2 = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: modeReq2["id"], result: {} });
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sid-keep", update: { sessionUpdate: "current_mode_update", currentModeId: "auto" } },
    });
    h.sendToClient(configUpdate("gemini-4-carbon", "auto"));
    await reopen;
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.currentModeId("s-keep-2")).toBe("auto");
    expect(remembered).toEqual([]);
    controller.closeSession("s-keep-2");
  });

  test("モードだけ戻せなかった後のモデル切り替え・agy が行って戻したモードでも、覚える値を取り違えない", async () => {
    const modeOption = (currentValue: string) => ({
      id: "mode", category: "mode", currentValue, options: modeChoices.map((m) => ({ value: m.id, name: m.name })),
    });
    const make = (saved: { modeId?: string; modelId?: string } | null) => {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const store = new Map<string, { modeId?: string; modelId?: string }>();
      if (saved !== null) store.set("sid-known", { ...saved });
      const controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        recallSettings: (id) => store.get(id) ?? null,
        rememberSettings: (id, patch) => { store.set(id, { ...store.get(id), ...patch }); },
      });
      const update = (fields: Record<string, unknown>): void => {
        h.sendToClient({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-known", update: fields } });
      };
      const sessionResult = {
        sessionId: "sid-known",
        modes: { currentModeId: "default", availableModes: modeChoices },
        configOptions: [modelOption("gemini-4-neon")],
      };
      return { h, store, controller, update, sessionResult };
    };

    // 1. モードだけ戻せなかった。その後、利用者がモデルを切り替えた返事の知らせ（モードは default のまま）で、auto を消さない。
    {
      const { h, store, controller, update, sessionResult } = make({ modeId: "auto" });
      const open = controller.openSession({ session: "s-known", cwd: "/work", providerSessionId: "sid-known" });
      const loadReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: sessionResult });
      const modeReq = await h.nextFromClient();
      expect(modeReq["method"]).toBe("session/set_mode");
      h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], error: { code: -32000, message: "temporarily unavailable" } });
      await open;
      const setModel = controller.setModel("s-known", "gemini-4-carbon");
      const modelReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: modelReq["id"], result: {} });
      update({ sessionUpdate: "config_option_update", configOptions: [modelOption("gemini-4-carbon"), modeOption("default")] });
      await setModel;
      await new Promise((r) => setTimeout(r, 10));
      expect(store.get("sid-known")).toEqual({ modeId: "auto", modelId: "gemini-4-carbon" });
      controller.closeAll();
    }

    // 2. agy がモードを default → accept-edits → default と変えたら、最後の default を覚える。
    {
      const { h, store, controller, update, sessionResult } = make(null);
      const open = controller.openSession({ session: "s-known", cwd: "/work" });
      const newReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: sessionResult });
      await open;
      update({ sessionUpdate: "current_mode_update", currentModeId: "accept-edits" });
      update({ sessionUpdate: "config_option_update", configOptions: [modeOption("accept-edits")] });
      await new Promise((r) => setTimeout(r, 10));
      expect(store.get("sid-known")).toEqual({ modeId: "accept-edits" });
      update({ sessionUpdate: "current_mode_update", currentModeId: "default" });
      await new Promise((r) => setTimeout(r, 10));
      expect(store.get("sid-known")).toEqual({ modeId: "default" });
      controller.closeAll();
    }
  });

  test("戻している間に届いた設問は、履歴から戻した古い設問の後に出す", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, { ...rec.callbacks, recallSettings: () => ({ modeId: "auto" }) });
    const question = (toolCallId: string, text: string, sessionUpdate = "tool_call") => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-q",
        update: {
          sessionUpdate, toolCallId, status: "pending", name: "ask_question", kind: "other", title: "Run ask_question",
          rawInput: { questions: [{ question: text, options: ["A", "B"], is_multi_select: false }] },
        },
      },
    });
    const openPromise = controller.openSession({ session: "s-q", cwd: "/work", providerSessionId: "sid-q" });
    const loadReq = await h.nextFromClient();
    // 履歴の再送に、答えていない古い設問がある。
    h.sendToClient(question("call_old", "古い設問"));
    h.sendToClient({
      jsonrpc: "2.0", id: loadReq["id"],
      result: { sessionId: "sid-q", modes: { currentModeId: "default", availableModes: modeChoices } },
    });
    const modeReq = await h.nextFromClient();
    // モードを戻している間に、新しい設問が届く。
    h.sendToClient(question("call_new", "新しい設問"));
    await new Promise((r) => setTimeout(r, 10));
    h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
    const opened = await openPromise;
    // 最後に出た設問（＝受け手が答えを待つ設問）は、新しい方。
    expect(rec.questions.map((entry) => entry.questions[0]?.question)).toEqual(["古い設問", "新しい設問"]);
    expect(opened.pendingQuestions?.map(({ id }) => id)).toEqual(["agy-q-call_new"]);
    controller.closeSession("s-q");
  });

  test("設問の終了通知はそのカードだけを閉じ、遅れて届いた tool_call では復活しない", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const controller = new AgyTurnController(h.pool, rec.callbacks);
    const opening = controller.openSession({ session: "s-q", cwd: "/work" });
    const request = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: request["id"], result: { sessionId: "sid-q" } });
    await opening;
    const update = (fields: Record<string, unknown>) => h.sendToClient({
      jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-q", update: fields },
    });
    const question = (toolCallId: string) => update({
      sessionUpdate: "tool_call", toolCallId, status: "pending", name: "ask_question",
      rawInput: { questions: [{ question: "色は？", options: ["赤", "青"] }] },
    });
    question("old");
    question("new");
    update({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "failed" });
    question("old");
    await vi.waitFor(() => expect(rec.questions).toHaveLength(2));
    expect(rec.dismissedQuestions).toEqual([{ session: "s-q", id: "agy-q-old" }]);
    update({ sessionUpdate: "tool_call_update", toolCallId: "new", status: "completed" });
    question("new");
    await vi.waitFor(() => expect(rec.dismissedQuestions).toEqual([
      { session: "s-q", id: "agy-q-old" },
      { session: "s-q", id: "agy-q-new" },
    ]));
    expect(rec.questions).toHaveLength(2);
    controller.closeAll();
  });

  test("子を起こすツールを見たら、いつもの間隔を待たずに子の一覧を読みに行く", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    let children: AgyChildAgent[] = [];
    const childAgents: AgyChildAgentSource = { list: () => children, transcript: () => ({ entries: [], omitted: 0 }) };
    // いつもの間隔は長くしておく（これだけでは、このテストの間に読みに行かない）。
    const controller = new AgyTurnController(h.pool, rec.callbacks, { childAgents, childPollActiveMs: 60_000, childPollIdleMs: 60_000 });
    const openPromise = controller.openSession({ session: "s-spawn", cwd: "/work" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-spawn" } });
    await openPromise;
    await controller.startTurn({ session: "s-spawn", text: "swarm で" });
    await h.nextFromClient();

    children = [
      { conversationId: "worker-a", role: "Swarm Worker (parser)", typeName: "worker", killed: false, running: true, startedAtMs: Date.now(), updatedAtMs: Date.now() },
    ];
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-spawn",
        update: {
          sessionUpdate: "tool_call", toolCallId: "call_add", status: "completed",
          name: "swarm", kind: "other", title: "Run swarm", rawInput: { action: "add", name: "parser" },
        },
      },
    });
    await vi.waitFor(
      () => expect(subagentNodes(rec).map((node) => [node.label, node.status])).toEqual([["parser", "running"]]),
      { timeout: 3_000 },
    );
    controller.closeSession("s-spawn");
  });

  test("知らせを受けた側がその場で会話を閉じても、閉じた会話に「処理中」を残さず、残りの知らせも流さない", async () => {
    // 1. ターンの外で背景コマンドが終わった知らせを受けて、受け手がすぐ会話を閉じる。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      let now = 1_000;
      let controller!: AgyTurnController;
      controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        onChatItem: (session, message) => {
          rec.callbacks.onChatItem(session, message);
          if (message.type === "subagent_node" && message.node.status !== "running") controller.closeSession(session);
        },
      }, { now: () => now, outOfTurnQuietMs: 30 });
      const openPromise = controller.openSession({ session: "s-close", cwd: "/work" });
      const newReq = await h.nextFromClient();
      h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-close" } });
      await openPromise;
      await controller.startTurn({ session: "s-close", text: "daemon" });
      const promptReq = await h.nextFromClient();
      const command = {
        toolCallId: "call_daemon", name: "run_command", kind: "execute", title: "npm run dev",
        rawInput: { CommandLine: "npm run dev", IsDaemon: true },
      };
      const update = (fields: Record<string, unknown>) => h.sendToClient({
        jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-close", update: fields },
      });
      update({ sessionUpdate: "tool_call", status: "in_progress", ...command });
      h.sendToClient({ jsonrpc: "2.0", id: promptReq["id"], result: { stopReason: "end_turn" } });
      await new Promise((r) => setTimeout(r, 10));
      now += 5_000;
      await vi.waitFor(() => expect(subagentNodes(rec)).toHaveLength(1), { timeout: 3_000 });
      expect(rec.processingStates.map((entry) => entry.state)).toEqual(["active", "done"]);

      update({ sessionUpdate: "tool_call_update", status: "completed", ...command, rawOutput: { output: "Command exited with code 0.", exit_code: 0 } });
      await new Promise((r) => setTimeout(r, 80));
      expect(controller.hasSession("s-close")).toBe(false);
      // 「処理中」で終わっていない（閉じた会話に処理中だけが残らない）。
      expect(rec.processingStates.map((entry) => entry.state).at(-1)).toBe("done");
    }

    // 2. 戻している間に届いた知らせを流している途中で、受け手が会話を閉じる。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const commandUpdates: unknown[] = [];
      let controller!: AgyTurnController;
      controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        recallSettings: () => ({ modeId: "auto" }),
        onTitle: (session, title) => {
          rec.callbacks.onTitle?.(session, title);
          controller.closeSession(session);
        },
        onCommands: (_session, commands) => commandUpdates.push(commands),
      });
      const openPromise = controller.openSession({ session: "s-close", cwd: "/work", providerSessionId: "sid-close" });
      const loadReq = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", id: loadReq["id"],
        result: { sessionId: "sid-close", modes: { currentModeId: "default", availableModes: modeChoices } },
      });
      const modeReq = await h.nextFromClient();
      const update = (fields: Record<string, unknown>) => h.sendToClient({
        jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-close", update: fields },
      });
      update({ sessionUpdate: "session_info_update", title: "題名" });
      update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal", description: "g" }] });
      await new Promise((r) => setTimeout(r, 10));
      h.sendToClient({ jsonrpc: "2.0", id: modeReq["id"], result: {} });
      await openPromise;
      expect(rec.titles).toEqual([{ session: "s-close", title: "題名" }]);
      // 題名の知らせで閉じられた後の、コマンドの一覧は流さない。
      expect(commandUpdates).toEqual([]);
      expect(controller.hasSession("s-close")).toBe(false);
    }
  });

  test("読み込み直した会話では、前から居る子のエージェントを開いた時点の状態で出す", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const childAgents: AgyChildAgentSource = {
      list: () => [
        { conversationId: "child-old", role: "Swarm Worker (verifier)", typeName: "worker", killed: false, running: false, startedAtMs: 1_000, updatedAtMs: 9_000 },
      ],
      transcript: () => ({ entries: [], omitted: 0 }),
    };
    const controller = new AgyTurnController(h.pool, rec.callbacks, { childAgents, childPollIdleMs: 10_000 });
    const openPromise = controller.openSession({ session: "s-old", cwd: "/work", providerSessionId: "sid-old" });
    const loadReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: loadReq["id"], result: { sessionId: "sid-old" } });
    await openPromise;
    expect(subagentNodes(rec)).toEqual([
      expect.objectContaining({ nodeId: "child-old", agentType: "swarm", label: "verifier", status: "completed", ts: 9_000, startTs: 1_000 }),
    ]);
    expect(controller.hasActiveWork("s-old")).toBe(false);
    controller.closeSession("s-old");
  });

  test("発言の終わりにまとめて出る末尾（混ざった知らせの始まりに見えて持っていた分）も、完了通知の本文に入る", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder(() => Promise.resolve("allow"));
    const controller = new AgyTurnController({ pool: h.pool, ...rec.callbacks });
    const openPromise = controller.openSession({ session: "s-tail", cwd: "/work/tail" });
    const newReq = await h.nextFromClient();
    h.sendToClient({ jsonrpc: "2.0", id: newReq["id"], result: { sessionId: "sid-tail" } });
    await openPromise;

    await controller.startTurn({ session: "s-tail", text: "一覧を出して" });
    const prompt = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sid-tail", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "表は次の通りです。\nuser" } } },
    });
    await new Promise((r) => setTimeout(r, 10));
    h.sendToClient({ jsonrpc: "2.0", id: prompt["id"], result: { stopReason: "end_turn" } });
    await new Promise((r) => setTimeout(r, 10));

    expect(rec.turnCompletes[0]?.event).toMatchObject({ status: "completed", lastAssistantText: "表は次の通りです。\nuser" });
    controller.closeSession("s-tail");
  });

  test("工数（thought_level）の一覧・変更・記憶・読み込み直し時の復元（非対応モデルはスキップ）が動く", async () => {
    const h = createInteractiveHarness();
    const rec = createCallbackRecorder();
    const remembered: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const controller = new AgyTurnController(h.pool, {
      ...rec.callbacks,
      rememberSettings: (id, patch) => remembered.push({ id, patch: { ...patch } }),
      recallSettings: (id) => (id === "sid-effort-restore" ? { modelId: "gemini-4-carbon", thoughtLevel: "low" } : null),
    });

    const sampleModels = [
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    const sampleConfigOptions = [
      {
        id: "model", category: "model", currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      {
        id: "thought_level", category: "thought_level", currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ];

    const openP = controller.openSession({ session: "s-eff", cwd: "/work" });
    const newReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: newReq["id"],
      result: { sessionId: "sid-eff", models: { currentModelId: "gemini-4-neon-high", availableModels: sampleModels }, configOptions: sampleConfigOptions },
    });
    await openP;

    expect(controller.listModels("s-eff")).toEqual([
      { modelId: "gemini-4-neon", value: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
      { modelId: "gemini-4-carbon", value: "gemini-4-carbon", name: "Gemini 4 Carbon", supportedEfforts: ["low", "medium", "high"] },
      { modelId: "gemini-pro-orchestrator-neon", value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ]);
    expect(controller.listEfforts("s-eff")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(controller.currentEffort("s-eff")).toBe("high");

    const setP = controller.setThoughtLevel("s-eff", "xhigh");
    const setReq = await h.nextFromClient();
    expect(setReq["method"]).toBe("session/set_config_option");
    expect(setReq["params"]).toEqual({ sessionId: "sid-eff", configId: "thought_level", value: "xhigh" });
    h.sendToClient({
      jsonrpc: "2.0",
      id: setReq["id"],
      result: {
        configOptions: [
          sampleConfigOptions[0],
          { ...sampleConfigOptions[1], currentValue: "xhigh" },
        ],
      },
    });
    await setP;
    expect(controller.currentEffort("s-eff")).toBe("xhigh");
    expect(remembered).toContainEqual({ id: "sid-eff", patch: { thoughtLevel: "xhigh" } });
    controller.closeSession("s-eff");

    // 読み込み直しで model → thought_level の順に復元される。
    const loadP = controller.openSession({ session: "s-restore", cwd: "/work", providerSessionId: "sid-effort-restore" });
    const loadReq = await h.nextFromClient();
    h.sendToClient({
      jsonrpc: "2.0",
      id: loadReq["id"],
      result: { sessionId: "sid-effort-restore", models: { currentModelId: "gemini-4-neon-high", availableModels: sampleModels }, configOptions: sampleConfigOptions },
    });
    const setModelReq = await h.nextFromClient();
    expect(setModelReq["method"]).toBe("session/set_model");
    expect(setModelReq["params"]).toEqual({ sessionId: "sid-effort-restore", modelId: "gemini-4-carbon" });
    h.sendToClient({ jsonrpc: "2.0", id: setModelReq["id"], result: {} });

    const setEffortReq = await h.nextFromClient();
    expect(setEffortReq["method"]).toBe("session/set_config_option");
    expect(setEffortReq["params"]).toEqual({ sessionId: "sid-effort-restore", configId: "thought_level", value: "low" });
    h.sendToClient({
      jsonrpc: "2.0",
      id: setEffortReq["id"],
      result: {
        configOptions: [
          { ...sampleConfigOptions[0], currentValue: "gemini-4-carbon" },
          { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
        ],
      },
    });
    await loadP;
    expect(controller.currentModelId("s-restore")).toBe("gemini-4-carbon");
    expect(controller.currentEffort("s-restore")).toBe("low");
    controller.closeSession("s-restore");
  });

  test("工数の復元は非対応モデル・非対応値でスキップし、setModel は実効工数を記憶・消去し、復元中の途中 config 更新は最終値を壊さない", async () => {
    const sampleModels = [
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    const sampleConfigOptions = [
      {
        id: "model", category: "model", currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      {
        id: "thought_level", category: "thought_level", currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ];

    // 1. 非対応工数（Carbon に xhigh、Orchestrator に high）の読み込み直しでは set_config_option を送らない。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        recallSettings: (id) =>
          id === "sid-carbon-xhigh"
            ? { modelId: "gemini-4-carbon", thoughtLevel: "xhigh" }
            : { modelId: "gemini-pro-orchestrator-neon", thoughtLevel: "high" },
      });

      const sentMethods: string[] = [];
      const loadCarbon = controller.openSession({ session: "s-cx", cwd: "/work", providerSessionId: "sid-carbon-xhigh" });
      const req1 = await h.nextFromClient();
      sentMethods.push(String(req1["method"]));
      h.sendToClient({
        jsonrpc: "2.0", id: req1["id"],
        result: { sessionId: "sid-carbon-xhigh", models: { currentModelId: "gemini-4-neon-high", availableModels: sampleModels }, configOptions: sampleConfigOptions },
      });
      const req2 = await h.nextFromClient();
      sentMethods.push(String(req2["method"]));
      expect(req2["method"]).toBe("session/set_model");
      h.sendToClient({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId: "sid-carbon-xhigh",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { ...sampleConfigOptions[0], currentValue: "gemini-4-carbon" },
              { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            ],
          },
        },
      });
      h.sendToClient({ jsonrpc: "2.0", id: req2["id"], result: {} });
      await loadCarbon;
      expect(sentMethods).toEqual(["session/load", "session/set_model"]);
      expect(controller.currentEffort("s-cx")).toBe("high");
      controller.closeSession("s-cx");

      const orchMethods: string[] = [];
      const loadOrch = controller.openSession({ session: "s-orch", cwd: "/work", providerSessionId: "sid-orch" });
      const o1 = await h.nextFromClient();
      orchMethods.push(String(o1["method"]));
      h.sendToClient({
        jsonrpc: "2.0", id: o1["id"],
        result: { sessionId: "sid-orch", models: { currentModelId: "gemini-4-neon-high", availableModels: sampleModels }, configOptions: sampleConfigOptions },
      });
      const o2 = await h.nextFromClient();
      orchMethods.push(String(o2["method"]));
      expect(o2["method"]).toBe("session/set_model");
      h.sendToClient({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId: "sid-orch",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [{ ...sampleConfigOptions[0], currentValue: "gemini-pro-orchestrator-neon" }],
          },
        },
      });
      h.sendToClient({ jsonrpc: "2.0", id: o2["id"], result: {} });
      await loadOrch;
      expect(orchMethods).toEqual(["session/load", "session/set_model"]);
      expect(controller.currentEffort("s-orch")).toBeUndefined();
      expect(controller.listEfforts("s-orch")).toEqual([]);
      controller.closeSession("s-orch");
    }

    // 2. setModel で Orchestrator に切り替えると thoughtLevel: null が記憶され、クランプ時は実効値が記憶される。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const remembered: Array<{ id: string; patch: Record<string, unknown> }> = [];
      const controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        rememberSettings: (id, patch) => remembered.push({ id, patch: { ...patch } }),
      });

      const openP = controller.openSession({ session: "s-mem", cwd: "/work" });
      const newReq = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", id: newReq["id"],
        result: { sessionId: "sid-mem", models: { currentModelId: "gemini-4-neon-xhigh", availableModels: sampleModels }, configOptions: [sampleConfigOptions[0], { ...sampleConfigOptions[1], currentValue: "xhigh" }] },
      });
      await openP;

      const setCarbonP = controller.setModel("s-mem", "gemini-4-carbon");
      const mReq1 = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId: "sid-mem",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { ...sampleConfigOptions[0], currentValue: "gemini-4-carbon" },
              { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            ],
          },
        },
      });
      h.sendToClient({ jsonrpc: "2.0", id: mReq1["id"], result: {} });
      await setCarbonP;
      expect(remembered.at(-1)).toEqual({
        id: "sid-mem",
        patch: { modelId: "gemini-4-carbon", thoughtLevel: "high" },
      });

      const setOrchP = controller.setModel("s-mem", "gemini-pro-orchestrator-neon");
      const mReq2 = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId: "sid-mem",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [{ ...sampleConfigOptions[0], currentValue: "gemini-pro-orchestrator-neon" }],
          },
        },
      });
      h.sendToClient({ jsonrpc: "2.0", id: mReq2["id"], result: {} });
      await setOrchP;
      expect(remembered.at(-1)).toEqual({
        id: "sid-mem",
        patch: { modelId: "gemini-pro-orchestrator-neon", thoughtLevel: null },
      });
      controller.closeSession("s-mem");
    }

    // 3. 復元中に setModel の途中 config_option_update(high) が届いても、replayKeptEvents は最終復元値(low)で onModel を呼ぶ。
    {
      const h = createInteractiveHarness();
      const rec = createCallbackRecorder();
      const controller = new AgyTurnController(h.pool, {
        ...rec.callbacks,
        recallSettings: () => ({ modelId: "gemini-4-carbon", thoughtLevel: "low" }),
      });

      const loadP = controller.openSession({ session: "s-replay", cwd: "/work", providerSessionId: "sid-replay" });
      const lReq = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", id: lReq["id"],
        result: { sessionId: "sid-replay", models: { currentModelId: "gemini-4-neon-high", availableModels: sampleModels }, configOptions: sampleConfigOptions },
      });
      const smReq = await h.nextFromClient();
      h.sendToClient({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId: "sid-replay",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { ...sampleConfigOptions[0], currentValue: "gemini-4-carbon" },
              { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            ],
          },
        },
      });
      h.sendToClient({ jsonrpc: "2.0", id: smReq["id"], result: {} });

      const seReq = await h.nextFromClient();
      expect(seReq["method"]).toBe("session/set_config_option");
      h.sendToClient({
        jsonrpc: "2.0", id: seReq["id"],
        result: {
          configOptions: [
            { ...sampleConfigOptions[0], currentValue: "gemini-4-carbon" },
            { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ],
        },
      });
      await loadP;
      // 途中の config_option_update(high) を再送しても、最終状態の thoughtLevel="low" で通知される。
      expect(rec.models.length).toBeGreaterThan(0);
      expect(rec.models.every((m) => m.model.thoughtLevel === "low")).toBe(true);
      controller.closeSession("s-replay");
    }
  });
});
