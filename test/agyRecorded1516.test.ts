// agyRecorded1516.test.ts — agy 1.5.16 実測ログ（live / replay）による整合性テスト

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { AcpClient } from "../src/agy/acpClient.js";
import {
  AgyTurnController,
  type AgyApprovalRequest,
  type AgyProcessLeaseLike,
  type AgyProcessPoolLike,
  type AgyTurnControllerCallbacks,
} from "../src/agy/agyTurnController.js";
import type { ControlMessage, QuestionPromptQuestion, ToolActivity } from "../src/protocol.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

interface Recorded1516Frame {
  t: number;
  dir: "send" | "recv";
  msg: Record<string, unknown>;
}

interface SessionSummary {
  sessionId: string;
  liveLines: number;
  replayLines: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_1516_DIR = path.join(__dirname, "fixtures", "agy", "v1.5.16");

const SESSIONS = JSON.parse(
  fs.readFileSync(path.join(FIXTURES_1516_DIR, "sessions.json"), "utf8"),
) as Record<string, SessionSummary>;

function load1516Recording(filename: string): Recorded1516Frame[] {
  const content = fs.readFileSync(path.join(FIXTURES_1516_DIR, filename), "utf8");
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Recorded1516Frame);
}

/**
 * 記録の `send` と一致する request / response / notification が届くまで先へ進めない偽の ACP 相手。
 * `recv` の JSON-RPC response は実際に届いた request の `id` へ付け替えて返す。
 */
function createStrictRecordingPool(frames: Recorded1516Frame[]) {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const splitter = new NdjsonLineSplitter();
  const incomingQueue: Record<string, unknown>[] = [];
  const receivedByAgent: Record<string, unknown>[] = [];

  // AgyProcessPool 相当の初期 initialize 往復（id=1）を除いたセッション列を使う
  const sessionFrames = frames.filter(
    (f) => !(f.msg["method"] === "initialize" || (f.dir === "recv" && f.msg["id"] === 1)),
  );

  let cursor = 0;
  const idMap = new Map<unknown, unknown>();
  let advancing = false;
  let rerunRequested = false;

  const advance = async (): Promise<void> => {
    if (advancing) {
      rerunRequested = true;
      return;
    }
    advancing = true;
    try {
      do {
        rerunRequested = false;
        while (cursor < sessionFrames.length) {
          const frame = sessionFrames[cursor]!;
          if (frame.dir === "recv") {
            cursor += 1;
            const msg = structuredClone(frame.msg);
            const isResponse = !("method" in msg) && "id" in msg;
            if (isResponse && idMap.has(msg["id"])) {
              msg["id"] = idMap.get(msg["id"]);
            }
            agentToClient.write(JSON.stringify(msg) + "\n");
            // result 応答の直後は microtask / .finally() を先に走らせてターン境界を実機どおりにする
            if (isResponse) {
              await new Promise((r) => setTimeout(r, 0));
            }
            continue;
          }

          // dir === "send": 記録と同じ method（または permission response id）が届くまで進めない
          const incoming = incomingQueue[0];
          if (!incoming) break;

          const expected = frame.msg;
          if (typeof expected["method"] === "string") {
            if (incoming["method"] !== expected["method"]) {
              throw new Error(
                `Expected send method "${expected["method"]}", got "${String(incoming["method"])}" at cursor=${cursor}`,
              );
            }
            if ("id" in expected && "id" in incoming) {
              idMap.set(expected["id"], incoming["id"]);
            }
          } else if ("id" in expected) {
            if ("method" in incoming || incoming["id"] !== expected["id"]) {
              throw new Error(
                `Expected response id="${String(expected["id"])}", got ${JSON.stringify(incoming)} at cursor=${cursor}`,
              );
            }
          }

          incomingQueue.shift();
          cursor += 1;
        }
      } while (rerunRequested);
    } finally {
      advancing = false;
    }
  };

  clientToAgent.on("data", (chunk: Buffer) => {
    splitter.push(chunk, (line) => {
      const text = line.toString("utf8").trim();
      if (!text) return;
      const incoming = JSON.parse(text) as Record<string, unknown>;
      receivedByAgent.push(incoming);
      incomingQueue.push(incoming);
      void advance();
    });
  });

  const client = new AcpClient({
    input: agentToClient,
    output: clientToAgent,
  });

  const pool: AgyProcessPoolLike = {
    async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
      return {
        cwd,
        client,
        release() {},
      };
    },
  };

  return { pool, client, receivedByAgent };
}

function createRecorder(approvalDecision: "allow" | "deny" = "allow") {
  const chatItems: ControlMessage[] = [];
  const processingStates: ("active" | "done")[] = [];
  const questions: { id: string; questions: QuestionPromptQuestion[] }[] = [];
  const dismissedQuestions: string[] = [];
  const approvals: AgyApprovalRequest[] = [];
  const logs: string[] = [];

  const callbacks: AgyTurnControllerCallbacks = {
    onChatItem: (_session, message) => chatItems.push(message),
    onProcessing: (_session, state) => processingStates.push(state),
    onQuestion: (_session, q) => questions.push(q),
    onQuestionDismiss: (_session, id) => dismissedQuestions.push(id),
    requestApproval: async (_session, req) => {
      approvals.push(req);
      return approvalDecision;
    },
    onLog: (msg) => logs.push(msg),
  };

  return {
    callbacks,
    chatItems,
    processingStates,
    questions,
    dismissedQuestions,
    approvals,
    logs,
  };
}

interface AggregatedChatStream {
  role: "user" | "assistant" | "system";
  text: string;
  eof: boolean;
}

const CONTEXT_MARKER_IDS = ["pc:context-window", "pc:context"];

function isContextMarker(streamId: string): boolean {
  return CONTEXT_MARKER_IDS.includes(streamId);
}

function latestContextMarkers(messages: readonly ControlMessage[]) {
  return CONTEXT_MARKER_IDS.map((streamId) =>
    messages.findLast((msg) => msg.type === "chat_output" && msg.streamId === streamId),
  );
}

function aggregateChatOutputs(
  messages: readonly ControlMessage[],
): Map<string, AggregatedChatStream> {
  const result = new Map<string, AggregatedChatStream>();
  for (const msg of messages) {
    if (msg.type !== "chat_output" || isContextMarker(msg.streamId)) continue;
    const prev = result.get(msg.streamId);
    if (!prev) {
      result.set(msg.streamId, {
        role: msg.role,
        text: msg.text,
        eof: msg.eof,
      });
    } else {
      expect(prev.eof).toBe(false);
      expect(prev.role).toBe(msg.role);
      result.set(msg.streamId, {
        role: prev.role,
        text: prev.text + msg.text,
        eof: msg.eof,
      });
    }
  }
  return result;
}

function collectFinalToolActivities(
  messages: readonly ControlMessage[],
): Map<string, ToolActivity> {
  const tools = new Map<string, ToolActivity>();
  for (const msg of messages) {
    if (msg.type !== "tool_activity") continue;
    tools.set(msg.activity.id, msg.activity);
  }
  return tools;
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${description}`);
    }
    await new Promise((r) => setTimeout(r, 2));
  }
}

function extractPromptTexts(frames: Recorded1516Frame[]): string[] {
  return frames
    .filter((f) => f.dir === "send" && f.msg["method"] === "session/prompt")
    .map((f) => {
      const params = f.msg["params"] as { prompt: { type: string; text?: string }[] };
      return params.prompt[0]?.text ?? "";
    });
}

function extractRequestedModel(frames: Recorded1516Frame[]): string {
  const req = frames.find((f) => f.dir === "send" && f.msg["method"] === "session/set_model");
  const params = req?.msg["params"] as { modelId?: string } | undefined;
  return params?.modelId ?? "gemini-3.8-flash-low";
}

async function runReplay(name: string) {
  const frames = load1516Recording(`${name}.replay.ndjson`);
  const fakePool = createStrictRecordingPool(frames);
  const rec = createRecorder();
  const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

  const opened = await controller.openSession({
    session: `replay-${name}`,
    cwd: "/work/a",
    providerSessionId: SESSIONS[name]!.sessionId,
  });

  // session/load 応答の直後に届く usage_update / session_info_update を流し切る
  await new Promise((r) => setTimeout(r, 15));

  expect(opened.providerSessionId).toBe(SESSIONS[name]!.sessionId);
  // 再送に chat_stream_alias は出ない
  expect(opened.history.filter((m) => m.type === "chat_stream_alias")).toHaveLength(0);
  // ロード応答の直後はコンテキスト通知だけが chat_output として流れる。
  expect(rec.chatItems.filter((m) => m.type === "chat_output" && !isContextMarker(m.streamId))).toHaveLength(0);
  const usage = frames.map((frame) =>
    (frame.msg["params"] as { update?: { sessionUpdate: string; used: number; size: number } } | undefined)?.update,
  ).findLast((update) => update?.sessionUpdate === "usage_update");
  expect(usage).toBeDefined();
  const context = latestContextMarkers([...opened.history, ...rec.chatItems]);
  expect(context).toEqual([
    { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: String(usage?.size), eof: true },
    { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: String(usage?.used), eof: true },
  ]);

  const chats = aggregateChatOutputs(opened.history);
  for (const [streamId, stream] of chats.entries()) {
    expect(stream.eof, `replay ${name} ${streamId} should end with eof=true`).toBe(true);
  }
  const tools = collectFinalToolActivities(opened.history);

  controller.closeSession(`replay-${name}`);
  return { chats, tools, context };
}

function assertLiveMatchesReplay(
  name: string,
  liveMessages: readonly ControlMessage[],
  replay: Awaited<ReturnType<typeof runReplay>>,
  expectedAliases: readonly { streamId: string; aliasStreamIds: string[] }[],
) {
  const liveChats = aggregateChatOutputs(liveMessages);
  for (const [streamId, stream] of liveChats.entries()) {
    expect(stream.eof, `live ${name} ${streamId} should end with eof=true`).toBe(true);
  }

  expect([...liveChats.entries()]).toEqual([...replay.chats.entries()]);
  expect(latestContextMarkers(liveMessages)).toEqual(replay.context);

  const liveAliases = liveMessages.filter(
    (m): m is Extract<ControlMessage, { type: "chat_stream_alias" }> =>
      m.type === "chat_stream_alias",
  );
  expect(
    liveAliases.map((a) => ({ streamId: a.streamId, aliasStreamIds: a.aliasStreamIds })),
  ).toEqual(expectedAliases);

  const liveTools = collectFinalToolActivities(liveMessages);
  expect([...liveTools.entries()]).toEqual([...replay.tools.entries()]);
}

describe("agy 1.5.16 recorded live vs replay parity", () => {
  test("background: 途中に完了ツール更新を挟んだ 2 発言が live と replay で一致する", async () => {
    const liveFrames = load1516Recording("background.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["background"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-bg", cwd: "/work/a" });
    await controller.setModel("s-bg", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-bg",
      text: prompts[0]!,
      clientUserMessageId: "cid-bg-0",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "background done",
    );

    const replay = await runReplay("background");
    assertLiveMatchesReplay("background", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-bg-0"] },
    ]);
    controller.closeSession("s-bg");
  });

  test("daemon: ターン外の背景完了・発話と続くタイマーターンが live と replay で一致する", async () => {
    const liveFrames = load1516Recording("daemon.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["daemon"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-daemon", cwd: "/work/a" });
    await controller.setModel("s-daemon", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-daemon",
      text: prompts[0]!,
      clientUserMessageId: "cid-daemon-0",
    });

    await waitFor(
      () =>
        rec.processingStates.filter((s) => s === "done").length === 1 &&
        rec.chatItems.some(
          (m) =>
            m.type === "chat_output" &&
            m.streamId === `agy-${sid}-t0-a1` &&
            m.eof === true,
        ),
      "daemon turn 0 outside-turn completion closed",
    );

    // ターン外の背景更新（daemon 完了後の続き）で onProcessing("active") が発火する（H4）
    expect(rec.processingStates).toEqual(["active", "done", "active"]);

    await controller.startTurn({
      session: "s-daemon",
      text: prompts[1]!,
      clientUserMessageId: "cid-daemon-1",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 2,
      "daemon turn 1 done",
    );
    expect(rec.processingStates).toEqual(["active", "done", "active", "done"]);

    const replay = await runReplay("daemon");
    assertLiveMatchesReplay("daemon", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-daemon-0"] },
      { streamId: `agy-${sid}-t1-u`, aliasStreamIds: ["agy-user-cid-daemon-1"] },
    ]);
    controller.closeSession("s-daemon");
  });

  test("question: ask_question 回答後の返事が抑止されず、同じターンの発言として live と replay が一致する", async () => {
    const liveFrames = load1516Recording("question.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["question"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-q", cwd: "/work/a" });
    await controller.setModel("s-q", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-q",
      text: prompts[0]!,
      clientUserMessageId: "cid-q-0",
    });

    await waitFor(
      () =>
        rec.processingStates.filter((s) => s === "done").length === 1 &&
        rec.questions.length === 1,
      "question prompted and first turn done",
    );

    const answered = await controller.answerQuestion("s-q", rec.questions[0]!.id, [
      { questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false },
    ]);
    expect(answered).toBe(true);

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 2,
      "question answer turn done",
    );

    const replay = await runReplay("question");
    assertLiveMatchesReplay("question", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-q-0"] },
    ]);
    controller.closeSession("s-q");
  });

  test("subagent: サブエージェントの pending 設問とターン外 update を経た回答が live と replay で一致する", async () => {
    const liveFrames = load1516Recording("subagent.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["subagent"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-sub", cwd: "/work/a" });
    await controller.setModel("s-sub", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-sub",
      text: prompts[0]!,
      clientUserMessageId: "cid-sub-0",
    });

    await waitFor(
      () =>
        rec.processingStates.filter((s) => s === "done").length === 1 &&
        rec.questions.length === 1 &&
        rec.chatItems.some(
          (m) =>
            m.type === "tool_activity" &&
            m.activity.id === "agy-tool-call_6647419236898863631",
        ),
      "subagent question and outside-turn update_steps",
    );

    expect(rec.questions[0]!.id).toBe(
      "agy-q-eefe5a0b-06c8-4a2a-9a91-d2c887f09948:call_6473648058178342045",
    );

    const answered = await controller.answerQuestion("s-sub", rec.questions[0]!.id, [
      { questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false },
    ]);
    expect(answered).toBe(true);

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 2,
      "subagent answer turn done",
    );

    const replay = await runReplay("subagent");
    assertLiveMatchesReplay("subagent", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-sub-0"] },
    ]);
    controller.closeSession("s-sub");
  });

  test("cancel: session/cancel でツールが failed 終了し live と replay が一致する", async () => {
    const liveFrames = load1516Recording("cancel.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["cancel"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-cancel", cwd: "/work/a" });
    await controller.setModel("s-cancel", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-cancel",
      text: prompts[0]!,
      clientUserMessageId: "cid-cancel-0",
    });

    await waitFor(
      () =>
        rec.chatItems.some(
          (m) =>
            m.type === "tool_activity" &&
            m.activity.id === "agy-tool-call_5129415843286069102",
        ),
      "cancel tool started",
    );

    controller.interruptTurn("s-cancel");

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "cancel done",
    );

    const replay = await runReplay("cancel");
    assertLiveMatchesReplay("cancel", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-cancel-0"] },
    ]);
    controller.closeSession("s-cancel");
  });

  test("permission: 権限確認を拒否してツールが failed 終了し live と replay が一致する", async () => {
    const liveFrames = load1516Recording("permission.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["permission"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder("deny");
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-perm", cwd: "/work/a" });
    await controller.setModel("s-perm", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-perm",
      text: prompts[0]!,
      clientUserMessageId: "cid-perm-0",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "permission turn done",
    );

    expect(rec.approvals).toHaveLength(1);
    expect(rec.approvals[0]?.diff).toEqual({
      kind: "create",
      path: "/work/probe-outside.txt",
      newText: "x\n",
    });
    const replay = await runReplay("permission");
    const liveMessagesWithoutDeniedFallback = rec.chatItems.filter(
      (m) => !(m.type === "chat_output" && m.streamId === `agy-${sid}-t0-denied`),
    );
    expect(
      rec.chatItems.filter(
        (m) => m.type === "chat_output" && m.streamId === `agy-${sid}-t0-denied`,
      ),
    ).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sid}-t0-denied`,
        role: "system",
        text: "権限の確認を拒否したため、処理を中断しました。",
        eof: true,
      },
    ]);
    assertLiveMatchesReplay("permission", liveMessagesWithoutDeniedFallback, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-perm-0"] },
    ]);
    controller.closeSession("s-perm");
  });

  test("steer: 処理中の追加発話と旧ツールの遅れた完了・続きの発言が live と replay で一致する", async () => {
    const liveFrames = load1516Recording("steer.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["steer"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-steer", cwd: "/work/a" });
    await controller.setModel("s-steer", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-steer",
      text: prompts[0]!,
      clientUserMessageId: "cid-steer-0",
    });

    await waitFor(
      () =>
        rec.chatItems.some(
          (m) =>
            m.type === "tool_activity" &&
            m.activity.id === "agy-tool-call_12174048910935139637",
        ),
      "steer initial tool started",
    );

    await controller.startTurn({
      session: "s-steer",
      text: prompts[1]!,
      clientUserMessageId: "cid-steer-1",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "steer done",
    );

    expect(rec.processingStates).toEqual(["active", "done"]);

    const replay = await runReplay("steer");
    assertLiveMatchesReplay("steer", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-steer-0"] },
      { streamId: `agy-${sid}-t1-u`, aliasStreamIds: ["agy-user-cid-steer-1"] },
    ]);
    controller.closeSession("s-steer");
  });

  test("clientUserMessageId を付けない startTurn では chat_stream_alias を出さず、replay と一致する", async () => {
    const liveFrames = load1516Recording("steer.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-no-cid", cwd: "/work/a" });
    await controller.setModel("s-no-cid", extractRequestedModel(liveFrames));
    await controller.startTurn({ session: "s-no-cid", text: prompts[0]! });

    await waitFor(
      () => rec.chatItems.some((m) => m.type === "tool_activity"),
      "tool started",
    );

    await controller.startTurn({ session: "s-no-cid", text: prompts[1]! });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "steer without cid done",
    );

    const replay = await runReplay("steer");
    assertLiveMatchesReplay("steer", rec.chatItems, replay, []);
    controller.closeSession("s-no-cid");
  });

  test("設問中に通常発話（startTurn）を送った場合もターン番号を進めず、clientUserMessageId があれば agy-user-<id> で確定表示を出す", async () => {
    const liveFrames = load1516Recording("question.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["question"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-q-text", cwd: "/work/a" });
    await controller.setModel("s-q-text", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-q-text",
      text: prompts[0]!,
      clientUserMessageId: "cid-qt-0",
    });

    await waitFor(
      () =>
        rec.processingStates.filter((s) => s === "done").length === 1 &&
        rec.questions.length === 1,
      "question pending",
    );

    // カードを使わず通常発話で答える
    await controller.startTurn({
      session: "s-q-text",
      text: "Blue",
      clientUserMessageId: "cid-qt-ans",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 2,
      "question text answer done",
    );

    expect(rec.dismissedQuestions).toEqual([rec.questions[0]!.id]);

    // agy-user-cid-qt-ans 以外の発言は replay と完全一致する
    const liveChats = aggregateChatOutputs(rec.chatItems);
    expect(liveChats.get("agy-user-cid-qt-ans")).toEqual({
      role: "user",
      text: "Blue",
      eof: true,
    });
    liveChats.delete("agy-user-cid-qt-ans");

    const replay = await runReplay("question");
    expect([...liveChats.entries()]).toEqual([...replay.chats.entries()]);
    expect(latestContextMarkers(rec.chatItems)).toEqual(replay.context);
    expect(
      rec.chatItems.filter((m) => m.type === "chat_stream_alias"),
    ).toEqual([
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: `agy-${sid}-t0-u`,
        aliasStreamIds: ["agy-user-cid-qt-0"],
      },
    ]);

    controller.closeSession("s-q-text");
  });

  test("question-cancel: 設問中に interruptTurn で cancel すると ask_question が failed になり、次の発話は新しいターン t1 になって live と replay が一致する", async () => {
    const liveFrames = load1516Recording("question-cancel.live.ndjson");
    const prompts = extractPromptTexts(liveFrames);
    const sid = SESSIONS["question-cancel"]!.sessionId;

    const fakePool = createStrictRecordingPool(liveFrames);
    const rec = createRecorder();
    const controller = new AgyTurnController(fakePool.pool, rec.callbacks);

    await controller.openSession({ session: "s-q-cancel", cwd: "/work/a" });
    await controller.setModel("s-q-cancel", extractRequestedModel(liveFrames));
    await controller.startTurn({
      session: "s-q-cancel",
      text: prompts[0]!,
      clientUserMessageId: "cid-qc-0",
    });

    await waitFor(
      () =>
        rec.processingStates.filter((s) => s === "done").length === 1 &&
        rec.questions.length === 1,
      "question-cancel question pending",
    );

    controller.interruptTurn("s-q-cancel");
    // session/cancel 直後に返る ask_question(failed) の tool_call_update を処理し切る
    await new Promise((r) => setTimeout(r, 15));

    expect(rec.dismissedQuestions).toEqual([rec.questions[0]!.id]);

    await controller.startTurn({
      session: "s-q-cancel",
      text: prompts[1]!,
      clientUserMessageId: "cid-qc-1",
    });

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 2,
      "question-cancel second turn done",
    );

    const replay = await runReplay("question-cancel");
    assertLiveMatchesReplay("question-cancel", rec.chatItems, replay, [
      { streamId: `agy-${sid}-t0-u`, aliasStreamIds: ["agy-user-cid-qc-0"] },
      { streamId: `agy-${sid}-t1-u`, aliasStreamIds: ["agy-user-cid-qc-1"] },
    ]);
    const liveChats = aggregateChatOutputs(rec.chatItems);
    expect([...liveChats.keys()]).toEqual([
      `agy-${sid}-t0-u`,
      `agy-${sid}-t1-u`,
      `agy-${sid}-t1-a0`,
    ]);

    controller.closeSession("s-q-cancel");
  });

  test("question.replay.ndjson の設問 pending までを再送で読み込んだ後、カード記録が空でも次の startTurn はターン番号を進めない", async () => {
    const fullReplayFrames = load1516Recording("question.replay.ndjson");
    const sid = SESSIONS["question"]!.sessionId;

    // lines: 1(init send), 2(init recv), 3(load send), 4(user_message_chunk), 5(ask_question), 7(load result)
    const pendingToolFrame = structuredClone(fullReplayFrames[4]!);
    (pendingToolFrame.msg["params"] as { update: Record<string, unknown> }).update["status"] =
      "pending";
    const loadResultFrame = structuredClone(fullReplayFrames[6]!);

    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const sentRequests: Record<string, unknown>[] = [];

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const incoming = JSON.parse(text) as Record<string, unknown>;
        sentRequests.push(incoming);

        if (incoming["method"] === "session/load") {
          for (const frame of [fullReplayFrames[3]!, pendingToolFrame]) {
            agentToClient.write(JSON.stringify(frame.msg) + "\n");
          }
          const resMsg = structuredClone(loadResultFrame.msg);
          resMsg["id"] = incoming["id"];
          agentToClient.write(JSON.stringify(resMsg) + "\n");
        } else if (incoming["method"] === "session/prompt") {
          agentToClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "You selected **Blue**." },
                },
              },
            }) + "\n",
          );
          agentToClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "usage_update", used: 10521, size: 1048576 },
              },
            }) + "\n",
          );
          agentToClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: incoming["id"],
              result: { stopReason: "end_turn" },
            }) + "\n",
          );
        }
      });
    });

    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const pool: AgyProcessPoolLike = {
      async acquire(cwd: string): Promise<AgyProcessLeaseLike> {
        return { cwd, client, release() {} };
      },
    };
    const rec = createRecorder();
    const controller = new AgyTurnController(pool, rec.callbacks);

    const opened = await controller.openSession({
      session: "s-reload-q",
      cwd: "/work/a",
      providerSessionId: sid,
    });

    // H10: session/load の再送末尾に pending の ask_question が残っているため設問が復元される
    const expectedQuestion = {
      id: "agy-q-call_3790515299274028010",
      questions: [
        {
          header: "質問",
          question: "Which color?",
          multiSelect: false,
          options: [
            { label: "Red", description: "おすすめ" },
            { label: "Blue", description: "" },
          ],
        },
      ],
    };
    expect(rec.questions).toEqual([expectedQuestion]);
    expect(opened.pendingQuestions).toEqual([expectedQuestion]);
    expect([...aggregateChatOutputs(opened.history).keys()]).toEqual([`agy-${sid}-t0-u`]);

    // mapper が未解決設問を把握しているため、次の startTurn はターン番号を t1 に進めず設問を dismiss する
    await controller.startTurn({
      session: "s-reload-q",
      text: "Blue",
      clientUserMessageId: "cid-reload-ans",
    });
    expect(rec.dismissedQuestions).toEqual(["agy-q-call_3790515299274028010"]);

    await waitFor(
      () => rec.processingStates.filter((s) => s === "done").length === 1,
      "reloaded pending question answer done",
    );

    const liveChats = aggregateChatOutputs(rec.chatItems);
    expect([...liveChats.entries()]).toEqual([
      [
        "agy-user-cid-reload-ans",
        { role: "user", text: "Blue", eof: true },
      ],
      [
        `agy-${sid}-t0-a0`,
        { role: "assistant", text: "You selected **Blue**.", eof: true },
      ],
    ]);
    expect(rec.chatItems.filter((m) => m.type === "chat_stream_alias")).toHaveLength(0);

    controller.closeSession("s-reload-q");
  });
});
