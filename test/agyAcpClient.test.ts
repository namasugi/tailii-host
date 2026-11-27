// agyAcpClient.test.ts — ACP (JSON-RPC 2.0 over stdio NDJSON) クライアントの単体テスト

import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import {
  ACP_METHOD_NOT_FOUND,
  ACP_UNHANDLED,
  AcpClient,
  AcpJsonRpcError,
} from "../src/agy/acpClient.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

function createMemoryTransport() {
  const agentToClient = new PassThrough();
  const clientToAgent = new PassThrough();
  const sentMessages: Record<string, unknown>[] = [];
  const splitter = new NdjsonLineSplitter();
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];

  clientToAgent.on("data", (chunk: Buffer) => {
    splitter.push(chunk, (line) => {
      const text = line.toString("utf8").trim();
      if (!text) return;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        sentMessages.push(parsed);
      }
    });
  });

  const nextSentMessage = (): Promise<Record<string, unknown>> => {
    const queued = sentMessages.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  };

  const sendFromAgent = (msg: unknown): void => {
    agentToClient.write(JSON.stringify(msg) + "\n");
  };

  const sendRawFromAgent = (raw: string | Buffer): void => {
    agentToClient.write(raw);
  };

  return {
    agentToClient,
    clientToAgent,
    sentMessages,
    nextSentMessage,
    sendFromAgent,
    sendRawFromAgent,
  };
}

describe("AcpClient", () => {
  test("request と成功応答・error 応答・notify を往復できる", async () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    const reqPromise = client.request("initialize", { protocolVersion: 1 });
    const sent = await transport.nextSentMessage();
    expect(sent).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });

    transport.sendFromAgent({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: 1, ok: true },
    });
    await expect(reqPromise).resolves.toEqual({ protocolVersion: 1, ok: true });

    // error 応答は reject される
    const failPromise = client.request("session/load", { sessionId: "missing" });
    const sentFail = await transport.nextSentMessage();
    expect(sentFail["id"]).toBe(2);

    transport.sendFromAgent({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32001, message: "Session not found", data: { sessionId: "missing" } },
    });
    await expect(failPromise).rejects.toMatchObject({
      name: "AcpJsonRpcError",
      code: -32001,
      message: "Session not found",
      data: { sessionId: "missing" },
    });

    // notify は id を持たない
    client.notify("session/cancel", { sessionId: "s-1" });
    const notifySent = await transport.nextSentMessage();
    expect(notifySent).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "s-1" },
    });
  });

  test("timeoutMs を超えた request はタイムアウトで reject される", async () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    const promise = client.request("slow/method", {}, { timeoutMs: 25 });
    await expect(promise).rejects.toThrow(/timed out/i);
  });

  test("通知の購読と購読解除ができる", () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    const updates: unknown[] = [];
    const allNotifications: { method: string; params: unknown }[] = [];

    const offUpdate = client.onNotification("session/update", (params) => {
      updates.push(params);
    });
    const offAll = client.onNotification((n) => {
      allNotifications.push(n);
    });

    transport.sendFromAgent({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "session_info_update", title: "T1" } },
    });
    transport.sendFromAgent({
      jsonrpc: "2.0",
      method: "other/event",
      params: { hello: "world" },
    });

    expect(updates).toHaveLength(1);
    expect(allNotifications).toHaveLength(2);

    offUpdate();
    offAll();

    transport.sendFromAgent({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "session_info_update", title: "T2" } },
    });
    expect(updates).toHaveLength(1);
    expect(allNotifications).toHaveLength(2);
  });

  test("文字列 id の agent→client request に対して result / error / -32601 を返す", async () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    // 複数ハンドラの委譲確認: 1 つ目は s-other だけ担当し、それ以外は ACP_UNHANDLED を返す
    client.onRequest("session/request_permission", (params) => {
      const p = params as { sessionId?: string };
      if (p.sessionId !== "s-other") return ACP_UNHANDLED;
      return { outcome: { outcome: "selected", optionId: "other" } };
    });

    client.onRequest("session/request_permission", async (params, ctx) => {
      const p = params as { sessionId?: string; shouldThrow?: boolean };
      if (p.shouldThrow) {
        throw new AcpJsonRpcError(-32099, `Rejected on ${String(ctx.id)}`, { reason: "policy" });
      }
      return {
        outcome: {
          outcome: "selected",
          optionId: "allow",
        },
      };
    });

    // 1. 文字列 id ("1") の正常応答（実測と同じ形）
    transport.sendFromAgent({
      jsonrpc: "2.0",
      id: "1",
      method: "session/request_permission",
      params: { sessionId: "b04a7cb9-7b25-4369-a1de-4d26b5b39bac" },
    });
    const res1 = await transport.nextSentMessage();
    expect(res1).toEqual({
      jsonrpc: "2.0",
      id: "1",
      result: {
        outcome: {
          outcome: "selected",
          optionId: "allow",
        },
      },
    });

    // 2. ハンドラが throw した場合は error 応答
    transport.sendFromAgent({
      jsonrpc: "2.0",
      id: "2",
      method: "session/request_permission",
      params: { sessionId: "b04a7cb9-7b25-4369-a1de-4d26b5b39bac", shouldThrow: true },
    });
    const res2 = await transport.nextSentMessage();
    expect(res2).toEqual({
      jsonrpc: "2.0",
      id: "2",
      error: {
        code: -32099,
        message: "Rejected on 2",
        data: { reason: "policy" },
      },
    });

    // 3. 未登録メソッドは -32601 (Method not found)
    transport.sendFromAgent({
      jsonrpc: "2.0",
      id: "3",
      method: "fs/read_text_file",
      params: { path: "/work/a.txt" },
    });
    const res3 = await transport.nextSentMessage();
    expect(res3).toEqual({
      jsonrpc: "2.0",
      id: "3",
      error: {
        code: ACP_METHOD_NOT_FOUND,
        message: "Method not found: fs/read_text_file",
      },
    });
  });

  test("行の途中で chunk が切れる場合や非 JSON 行が混じる場合でも正しく処理する", async () => {
    const transport = createMemoryTransport();
    const logs: string[] = [];
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
      onLog: (msg) => logs.push(msg),
    });

    const received: unknown[] = [];
    client.onNotification("session/update", (params) => {
      received.push(params);
    });

    const reqPromise = client.request("session/new", { cwd: "/work/project" });
    const sent = await transport.nextSentMessage();
    expect(sent["id"]).toBe(1);

    // 非 JSON 行 + 分割された通知行 + 分割された応答行を送る
    const notificationJson = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { text: "こんにちは世界" },
    });
    const responseJson = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { sessionId: "sess-123" },
    });

    transport.sendRawFromAgent("WARNING: some stderr/stdout noise not in JSON\n");
    transport.sendRawFromAgent("12345\n"); // JSON だが非オブジェクト
    const buf = Buffer.from(notificationJson + "\n" + responseJson + "\n", "utf8");
    // マルチバイト文字の途中を含め細かく分割して流す
    for (let i = 0; i < buf.length; i += 7) {
      transport.sendRawFromAgent(buf.subarray(i, i + 7));
    }

    await expect(reqPromise).resolves.toEqual({ sessionId: "sess-123" });
    expect(received).toEqual([{ text: "こんにちは世界" }]);
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  test("ストリーム終了・プロセス終了時に保留中の request をすべて reject する", async () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    const p1 = client.request("session/prompt", { prompt: "1" });
    const p2 = client.request("session/prompt", { prompt: "2" });
    await transport.nextSentMessage();
    await transport.nextSentMessage();

    // agent の stdout が閉じた（プロセス終了相当）
    transport.agentToClient.end();

    await expect(p1).rejects.toThrow(/ended|closed/i);
    await expect(p2).rejects.toThrow(/ended|closed/i);
    expect(client.isClosed).toBe(true);

    // 閉じた後の request も即 reject
    await expect(client.request("initialize", {})).rejects.toThrow(/ended|closed/i);
  });

  test("ストリーム終了時に改行なしで残っていた最後の JSON 行も処理してから閉じる", async () => {
    const transport = createMemoryTransport();
    const client = new AcpClient({
      input: transport.agentToClient,
      output: transport.clientToAgent,
    });

    const reqPromise = client.request("initialize", {});
    await transport.nextSentMessage();

    // 末尾に改行を付けずに応答を書き込んでそのまま end() する
    transport.sendRawFromAgent(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { flushedOnEnd: true } }),
    );
    transport.agentToClient.end();

    await expect(reqPromise).resolves.toEqual({ flushedOnEnd: true });
    expect(client.isClosed).toBe(true);
  });
});
