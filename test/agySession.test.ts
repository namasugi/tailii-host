// agySession.test.ts — AgySession の会話制御テスト（recordings 再生・権限確認・load・steer・cancel）

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { AcpClient } from "../src/agy/acpClient.js";
import type { AgyQuestionEvent } from "../src/agy/agyEvents.js";
import {
  AgySession,
  type AgyPermissionCancelledEvent,
  type AgyPermissionRequestEvent,
  type AgySessionEvent,
} from "../src/agy/agySession.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

interface RecordedFrame {
  t: number;
  dir: ">>" | "<<";
  m: Record<string, unknown>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures", "agy");

function loadRecording(filename: string): RecordedFrame[] {
  const content = fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedFrame);
}

/**
 * recordings のフレーム列（initialize 以降）を再生する偽の ACP agent。
 * client から `>>` フレームに対応するメッセージが届くたびに、続く `<<` フレーム群を返す。
 */
function createRecordingAgent(frames: RecordedFrame[]) {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const splitter = new NdjsonLineSplitter();
  const receivedByAgent: Record<string, unknown>[] = [];

  // 先頭の initialize 往復（id=1）を除いたフレーム列を使う
  const sessionFrames = frames.filter(
    (f) => !(f.m["method"] === "initialize" || (f.dir === "<<" && f.m["id"] === 1)),
  );
  let cursor = 0;

  // client request の記録時の id と実行時の id の対応表
  const idMap = new Map<unknown, unknown>();

  const flushOutgoing = (): void => {
    while (cursor < sessionFrames.length && sessionFrames[cursor]?.dir === "<<") {
      const frame = sessionFrames[cursor]!;
      cursor += 1;
      const msg = structuredClone(frame.m);
      // client request への応答なら id を実行時の id に合わせる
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

  return {
    client,
    receivedByAgent,
    agentToClient,
    clientToAgent,
  };
}

describe("AgySession", () => {
  test("turn.ndjson 再生: create -> setModel -> prompt（権限確認の往復・ask_question・usage）", async () => {
    const frames = loadRecording("turn.ndjson");
    const { client, receivedByAgent } = createRecordingAgent(frames);

    const events: AgySessionEvent[] = [];
    const permissionRequests: AgyPermissionRequestEvent[] = [];

    const session = new AgySession(client, {
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: (req) => {
        permissionRequests.push(req);
        // 届いた権限確認に allow で応答する
        expect(session.respondPermission(req.requestId, "allow")).toBe(true);
      },
    });

    const created = await session.create("/work/project");
    expect(created.sessionId).toBe("b04a7cb9-7b25-4369-a1de-4d26b5b39bac");
    expect(session.sessionId).toBe("b04a7cb9-7b25-4369-a1de-4d26b5b39bac");
    expect(created.config.model?.currentValue).toBe("gemini-3.8-flash");
    expect(created.tier?.id).toBe("free-tier");

    await session.setModel("gemini-3.8-flash-low");

    const promptResult = await session.prompt([
      {
        type: "text",
        text: "Do these steps: 1) read a.txt. 2) Use your question tool to ask me whether the new file should be named b.txt or c.txt. 3) create that file containing the word world. 4) run the shell command ls. Then reply with one short sentence.",
      },
    ]);

    expect(promptResult).toEqual({
      stopReason: "end_turn",
      usage: {
        inputTokens: 37674,
        outputTokens: 304,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 37978,
      },
    });

    // 権限確認が 2 回（id="1", "2"）発生し、それぞれ allow で応答されたこと
    expect(permissionRequests).toHaveLength(2);
    expect(permissionRequests[0]?.requestId).toBe("1");
    expect(permissionRequests[0]?.toolCall?.name).toBe("run_command");
    expect(permissionRequests[0]?.options.map((o) => o.optionId)).toEqual(["allow", "deny"]);
    expect(permissionRequests[1]?.requestId).toBe("2");

    const permissionResponses = receivedByAgent.filter(
      (m) => m["id"] === "1" || m["id"] === "2",
    );
    expect(permissionResponses).toEqual([
      {
        jsonrpc: "2.0",
        id: "1",
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      },
      {
        jsonrpc: "2.0",
        id: "2",
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      },
    ]);

    // 設問イベントも購読側に届いていること
    const questionEvents = events.filter(
      (e): e is AgyQuestionEvent => e.type === "question",
    );
    expect(questionEvents).toHaveLength(1);
    expect(questionEvents[0]?.questions[0]?.options).toEqual([
      { label: "b.txt", recommended: true },
      { label: "c.txt", recommended: false },
    ]);

    // set_model 後の config_option_update で session.config.thoughtLevel も更新されていること
    expect(session.config?.thoughtLevel?.currentValue).toBe("low");

    session.close();
  });

  test("load.ndjson 再生: load 中の再送は history にだけ入り onEvent には流れず、load 完了後の update は onEvent に届く", async () => {
    const frames = loadRecording("load.ndjson");
    const { client } = createRecordingAgent(frames);

    const liveEvents: AgySessionEvent[] = [];
    const session = new AgySession(client, {
      onEvent: (ev) => liveEvents.push(ev),
      onPermissionRequest: (req) => {
        session.respondPermission(req.requestId, "allow");
      },
    });

    const loaded = await session.load(
      "b04a7cb9-7b25-4369-a1de-4d26b5b39bac",
      "/work/project",
    );
    expect(loaded.sessionId).toBe("b04a7cb9-7b25-4369-a1de-4d26b5b39bac");
    // load 中の再送 update は onEvent には流れない（二重表示防止）
    expect(liveEvents).toHaveLength(0);
    // load 応答までに届いた user_message_chunk (1) + tool_call (5) = 6 件（failed の ask_question は設問イベントを出さない）
    expect(loaded.history).toHaveLength(6);
    expect(loaded.history[0]).toMatchObject({
      type: "message",
      role: "user",
    });
    expect(loaded.history.filter((e) => e.type === "tool")).toHaveLength(5);
    expect(loaded.history.filter((e) => e.type === "question")).toHaveLength(0);

    // load 完了後に設問への回答 "b.txt" を送信すると、そのターンの update は onEvent に届く
    const turnResult = await session.prompt("b.txt");
    expect(turnResult.stopReason).toBe("end_turn");
    expect(turnResult.usage?.totalTokens).toBe(52827);
    expect(liveEvents.length).toBeGreaterThan(0);
    expect(liveEvents.some((e) => e.type === "message" && e.role === "assistant")).toBe(true);

    session.close();
  });

  test("ターン終了時および cancel 時に未回答の permission request を {outcome: {outcome: 'cancelled'}} で閉じる", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const sentToAgent: Record<string, unknown>[] = [];
    const waiters: ((msg: Record<string, unknown>) => void)[] = [];

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(msg);
        else sentToAgent.push(msg);
      });
    });

    const nextFromClient = (): Promise<Record<string, unknown>> => {
      const queued = sentToAgent.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    };

    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const receivedPermissions: AgyPermissionRequestEvent[] = [];
    const cancelledPermissions: AgyPermissionCancelledEvent[] = [];
    const session = new AgySession(client, {
      sessionId: "sess-perm",
      onPermissionRequest: (req) => receivedPermissions.push(req),
      onPermissionCancelled: (ev) => cancelledPermissions.push(ev),
    });

    // ケース 1: 権限確認が未回答のままターンが終了した場合
    const prompt1 = session.prompt("run command 1");
    const promptReq1 = await nextFromClient();
    expect(promptReq1["method"]).toBe("session/prompt");

    // agent が permission request ("perm-1") を送り、その後ターン終了応答を返す
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "sess-perm",
          toolCall: { toolCallId: "tc-1", kind: "execute", title: "rm", status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      }) + "\n",
    );
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: promptReq1["id"],
        result: { stopReason: "end_turn" },
      }) + "\n",
    );

    const res1 = await prompt1;
    expect(res1.stopReason).toBe("end_turn");

    const cancelPermRes1 = await nextFromClient();
    expect(cancelPermRes1).toEqual({
      jsonrpc: "2.0",
      id: "perm-1",
      result: { outcome: { outcome: "cancelled" } },
    });
    // 既に自動で閉じられた後は respondPermission が false を返す
    expect(session.respondPermission("perm-1", "allow")).toBe(false);

    // ケース 2: 権限確認の待機中に session.cancel() を呼んだ場合
    const prompt2 = session.prompt("run command 2");
    const promptReq2 = await nextFromClient();

    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-2",
        method: "session/request_permission",
        params: {
          sessionId: "sess-perm",
          toolCall: { toolCallId: "tc-2", kind: "execute", title: "sleep 10", status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      }) + "\n",
    );

    // permission イベントが届いたことを確認してから cancel()
    await new Promise((r) => setTimeout(r, 10));
    expect(receivedPermissions).toHaveLength(2);

    session.cancel();

    const msgA = await nextFromClient();
    const msgB = await nextFromClient();
    const pair = [msgA, msgB];
    expect(pair).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-2",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(pair).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "sess-perm" },
    });

    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: promptReq2["id"],
        result: { stopReason: "cancelled" },
      }) + "\n",
    );
    await expect(prompt2).resolves.toEqual({ stopReason: "cancelled", usage: null });

    expect(cancelledPermissions).toEqual([
      { type: "permission_cancelled", requestId: "perm-1", sessionId: "sess-perm" },
      { type: "permission_cancelled", requestId: "perm-2", sessionId: "sess-perm" },
    ]);

    session.close();
  });

  test("steer: 処理中にもう一度 prompt すると前のターンは end_turn で終わり、新しいターンとして扱われる", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const waiters: ((msg: Record<string, unknown>) => void)[] = [];
    const queue: Record<string, unknown>[] = [];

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

    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const session = new AgySession(client, { sessionId: "sess-steer" });

    // 1 つ目のターンを開始
    const turn1Promise = session.prompt("First long task");
    const req1 = await nextFromClient();
    expect(req1).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "sess-steer",
        prompt: [{ type: "text", text: "First long task" }],
      },
    });

    // 1 つ目のターンが終わる前に 2 つ目の prompt（steer）を送る
    const turn2Promise = session.prompt("Steer to new task");
    const req2 = await nextFromClient();
    expect(req2).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "sess-steer",
        prompt: [{ type: "text", text: "Steer to new task" }],
      },
    });

    // 実機の挙動どおり、前のターン（req1）が usage なしの end_turn で先に返る
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req1["id"],
        result: { stopReason: "end_turn" },
      }) + "\n",
    );
    await expect(turn1Promise).resolves.toEqual({
      stopReason: "end_turn",
      usage: null,
    });

    // 続いて新しいターン（req2）の応答が返る
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req2["id"],
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 120,
          },
        },
      }) + "\n",
    );
    await expect(turn2Promise).resolves.toEqual({
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 120,
      },
    });

    session.close();
  });

  test("steer-cancel.ndjson 再生: setMode を含む連係と 2 ターンの実行", async () => {
    const frames = loadRecording("steer-cancel.ndjson");
    const { client } = createRecordingAgent(frames);

    const session = new AgySession(client, {
      onPermissionRequest: (req) => {
        session.respondPermission(req.requestId, "allow");
      },
    });

    const created = await session.create("/work/other");
    expect(created.sessionId).toBe("2b4a4cb3-a6ce-4058-88c1-918db9eb78b4");

    await session.setModel("gemini-3.8-flash-low");
    await session.setMode("accept-edits");

    const res1 = await session.prompt(
      "Run the shell command pwd, then the shell command sleep 30, then tell me the pwd output.",
    );
    expect(res1.stopReason).toBe("end_turn");
    expect(session.config?.mode?.currentValue).toBe("accept-edits");

    session.cancel();

    const res2 = await session.prompt("Reply with just the word OK.");
    expect(res2.stopReason).toBe("end_turn");
    expect(res2.usage?.outputTokens).toBe(1);

    session.close();
  });

  test("同じ client 上で create 待ち（sessionId 未確定）のセッション B が、確定済みセッション A の update や権限確認を横取りしない", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const sentToAgent: Record<string, unknown>[] = [];
    const waiters: ((msg: Record<string, unknown>) => void)[] = [];

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(msg);
        else sentToAgent.push(msg);
      });
    });

    const nextFromClient = (): Promise<Record<string, unknown>> => {
      const queued = sentToAgent.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    };

    const client = new AcpClient({ input: agentToClient, output: clientToAgent });

    const eventsB: AgySessionEvent[] = [];
    const permsB: AgyPermissionRequestEvent[] = [];
    // セッション B を先に生成して session/new 応答待ち（currentSessionId === null）にする
    const sessionB = new AgySession(client, {
      onEvent: (ev) => eventsB.push(ev),
      onPermissionRequest: (req) => permsB.push(req),
    });
    const createBPromise = sessionB.create("/work/project");
    const createBReq = await nextFromClient();
    expect(createBReq["method"]).toBe("session/new");
    expect(sessionB.sessionId).toBeNull();

    // 同じ client に確定済みセッション A を載せる
    const eventsA: AgySessionEvent[] = [];
    const permsA: AgyPermissionRequestEvent[] = [];
    const sessionA = new AgySession(client, {
      sessionId: "sess-a",
      onEvent: (ev) => eventsA.push(ev),
      onPermissionRequest: (req) => {
        permsA.push(req);
        sessionA.respondPermission(req.requestId, "allow");
      },
    });

    // A 宛ての session/update と session/request_permission を送る
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-a",
          update: { sessionUpdate: "session_info_update", title: "Title for A" },
        },
      }) + "\n",
    );
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-a-1",
        method: "session/request_permission",
        params: {
          sessionId: "sess-a",
          toolCall: { toolCallId: "tc-a", kind: "execute", title: "ls", status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      }) + "\n",
    );

    const permResponse = await nextFromClient();
    expect(permResponse).toEqual({
      jsonrpc: "2.0",
      id: "perm-a-1",
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    });

    // B には一切届かず、A にだけ届いていること
    expect(eventsB).toHaveLength(0);
    expect(permsB).toHaveLength(0);
    expect(permsA).toHaveLength(1);
    expect(eventsA).toEqual([
      { type: "title", title: "Title for A" },
      expect.objectContaining({ type: "permission_request", requestId: "perm-a-1" }),
    ]);

    // B の session/new 応答を返して完了させる
    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: createBReq["id"],
        result: { sessionId: "sess-b" },
      }) + "\n",
    );
    await expect(createBPromise).resolves.toMatchObject({ sessionId: "sess-b" });

    sessionA.close();
    sessionB.close();
  });

  test("H8/H10: request_permission の diff 抽出と session/load の timeoutMs 指定", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const receivedPermissions: AgyPermissionRequestEvent[] = [];

    const session = new AgySession(client, {
      sessionId: "sess-diff",
      onPermissionRequest: (req) => {
        receivedPermissions.push(req);
        session.respondPermission(req.requestId, "allow");
      },
    });

    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-diff-1",
        method: "session/request_permission",
        params: {
          sessionId: "sess-diff",
          toolCall: {
            toolCallId: "tc-diff-1",
            name: "write_file",
            kind: "edit",
            title: "File a.txt",
            status: "pending",
            content: [{ type: "diff", path: "/work/a.txt", oldText: "a", newText: "b" }],
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(receivedPermissions).toHaveLength(1);
    expect(receivedPermissions[0]?.diffs).toEqual([
      { path: "/work/a.txt", oldText: "a", newText: "b" },
    ]);

    // session/load が timeoutMs 以内に返らない場合はタイムアウトで reject する
    await expect(
      session.load("missing-session", "/work/a", { timeoutMs: 25 }),
    ).rejects.toThrow(/timed out/);

    session.close();
  });

  test("H7: setMode の楽観更新と current_mode_update 時の mode.options 保持", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const session = new AgySession(client);

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg["method"] === "session/new") {
          agentToClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg["id"],
              result: {
                sessionId: "sess-mode-preserve",
                modes: {
                  currentModeId: "agent",
                  availableModes: [
                    { id: "agent", name: "Agent" },
                    { id: "plan", name: "Plan" },
                  ],
                },
              },
            }) + "\n",
          );
        } else if (msg["method"] === "session/set_mode") {
          agentToClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg["id"],
              result: {},
            }) + "\n",
          );
        }
      });
    });

    await session.create("/work/mode");
    expect(session.config?.mode).toEqual({
      currentValue: "agent",
      options: [
        { value: "agent", name: "Agent" },
        { value: "plan", name: "Plan" },
      ],
    });

    await session.setMode("plan");
    expect(session.config?.mode).toEqual({
      currentValue: "plan",
      options: [
        { value: "agent", name: "Agent" },
        { value: "plan", name: "Plan" },
      ],
    });

    agentToClient.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-mode-preserve",
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: "agent",
          },
        },
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(session.config?.mode).toEqual({
      currentValue: "agent",
      options: [
        { value: "agent", name: "Agent" },
        { value: "plan", name: "Plan" },
      ],
    });

    session.close();
  });

  test("setThoughtLevel は session/set_config_option を呼び config を更新し、thought_level 欠落の config_option_update で thoughtLevel を消す", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const session = new AgySession(client);
    const receivedMethods: Array<{ method: string; params: unknown }> = [];

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedMethods.push({ method: String(msg["method"]), params: msg["params"] });
        if (msg["method"] === "session/new") {
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {
              sessionId: "sess-effort",
              configOptions: [
                { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }] },
                { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }] },
              ],
            },
          }) + "\n");
        } else if (msg["method"] === "session/set_config_option") {
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {
              configOptions: [
                { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }] },
                { id: "thought_level", category: "thought_level", currentValue: "xhigh", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }] },
              ],
            },
          }) + "\n");
        }
      });
    });

    await session.create("/work/effort");
    expect(session.config?.thoughtLevel?.currentValue).toBe("high");

    await session.setThoughtLevel("xhigh");
    expect(receivedMethods.at(-1)).toEqual({
      method: "session/set_config_option",
      params: { sessionId: "sess-effort", configId: "thought_level", value: "xhigh" },
    });
    expect(session.config?.thoughtLevel?.currentValue).toBe("xhigh");

    // current_mode_update では thoughtLevel を消さない。
    agentToClient.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sess-effort", update: { sessionUpdate: "current_mode_update", currentModeId: "auto" } },
    }) + "\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(session.config?.thoughtLevel?.currentValue).toBe("xhigh");

    // config_option_update で thought_level が消えた（Orchestrator 等）場合は null にする。
    agentToClient.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-effort",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            { id: "model", category: "model", currentValue: "gemini-pro-orchestrator-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }] },
          ],
        },
      },
    }) + "\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(session.config?.thoughtLevel).toBeNull();

    session.close();
  });

  test("setModel の応答前に config_option_update が届いた場合、最新の thoughtLevel / hasConfigOptions を上書きしない", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const session = new AgySession(client);

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg["method"] === "session/new") {
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {
              sessionId: "sess-race",
              configOptions: [
                {
                  id: "model", category: "model", currentValue: "gemini-4-neon",
                  options: [
                    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                  ],
                },
                {
                  id: "thought_level", category: "thought_level", currentValue: "xhigh",
                  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }],
                },
              ],
            },
          }) + "\n");
        } else if (msg["method"] === "session/set_model") {
          // 1. 先に config_option_update（thought_level なし）が届き、直後に set_model の空応答が返る。
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-race",
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [
                  {
                    id: "model", category: "model", currentValue: "gemini-pro-orchestrator-neon",
                    options: [
                      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                    ],
                  },
                ],
              },
            },
          }) + "\n");
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {},
          }) + "\n");
        }
      });
    });

    await session.create("/work/race");
    expect(session.config?.thoughtLevel?.currentValue).toBe("xhigh");

    await session.setModel("gemini-pro-orchestrator-neon");
    expect(session.config?.model?.currentValue).toBe("gemini-pro-orchestrator-neon");
    expect(session.config?.thoughtLevel).toBeNull();
    expect(session.config?.hasConfigOptions).toBe(true);

    session.close();
  });

  test("setModel 中に無関係な current_mode_update が割り込んでもモデル更新をスキップしない", async () => {
    const agentToClient = new PassThrough();
    const clientToAgent = new PassThrough();
    const splitter = new NdjsonLineSplitter();
    const client = new AcpClient({ input: agentToClient, output: clientToAgent });
    const session = new AgySession(client);

    clientToAgent.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        const text = line.toString("utf8").trim();
        if (!text) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg["method"] === "session/new") {
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {
              sessionId: "sess-mode-mid-rpc",
              modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }] },
              configOptions: [
                {
                  id: "model", category: "model", currentValue: "gemini-4-neon",
                  options: [
                    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                  ],
                },
                {
                  id: "thought_level", category: "thought_level", currentValue: "xhigh",
                  options: [{ value: "low", name: "Low" }, { value: "xhigh", name: "Extra" }],
                },
              ],
            },
          }) + "\n");
        } else if (msg["method"] === "session/set_model") {
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-mode-mid-rpc",
              update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
            },
          }) + "\n");
          agentToClient.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: {},
          }) + "\n");
        }
      });
    });

    await session.create("/work/mode-mid-rpc");
    await session.setModel("gemini-4-carbon");
    expect(session.config?.model?.currentValue).toBe("gemini-4-carbon");
    expect(session.config?.mode?.currentValue).toBe("auto");
    expect(session.config?.thoughtLevel).toBeNull();
    session.close();
  });
});
