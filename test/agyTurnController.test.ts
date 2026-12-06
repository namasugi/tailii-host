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
});
