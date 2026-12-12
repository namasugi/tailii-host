import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CODEX_SESSION_START_TIMEOUT_MS } from "../codex/threadStart.js";
import { ensureHubDaemonAsync } from "../hub/hubDaemonClient.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { defaultSocketBase } from "../shared/socketPath.js";
import { opsReads, opsWrites, validOpsRequestId, type OpsArgs, type OpsHandler, type OpsResult } from "./contract.js";
import { opsArgsDigest, type OpsLedger } from "./ledger.js";
import { ensureOpsDirectory, isOpsToken, opsOwner, readOpsToken, setupOpsToken } from "./privateFiles.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
// 端末なしの一覧には多数のタスクや会話が入る。操作入力と別の上限を使う。
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
// submitOpsChat は起動後に送信順を最大 100 秒待つ。注入が始まった後はその応答を待つ。
const CODEX_NEW_RESPONSE_TIMEOUT_MS = CODEX_SESSION_START_TIMEOUT_MS + 100_000 + 60_000;
const RECEIPT_TIMEOUT_MS = 10_000;

class OpsResponseLost extends Error {}

export interface OpsCall {
  operation: string;
  requestId?: string;
  args: OpsArgs;
}

function opsSocketPath(base = defaultSocketBase()): string {
  ensureOpsDirectory(base);
  return path.join(base, "ops.sock");
}

function isObject(value: unknown): value is OpsArgs {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function dispatch(ledger: OpsLedger, handler: OpsHandler, owner: number, request: OpsArgs): Promise<OpsResult> {
  const { operation, args, requestId } = request;
  if (typeof operation !== "string" || !isObject(args)) return { status: "invalid_arguments" };
  if (operation === "request.status") {
    if (!validOpsRequestId(requestId)) return { status: "invalid_arguments" };
    return ledger.status(owner, requestId);
  }
  if (operation === "request.receipt") {
    if (!validOpsRequestId(requestId) || typeof args.operation !== "string" ||
        typeof args.digest !== "string" || !/^[0-9a-f]{64}$/.test(args.digest)) {
      return { status: "invalid_arguments" };
    }
    return ledger.status(owner, requestId, { operation: args.operation, digest: args.digest });
  }
  if (opsWrites.has(operation)) {
    if (!validOpsRequestId(requestId)) return { status: "invalid_arguments" };
    return ledger.execute(owner, operation, args, requestId, handler);
  }
  if (opsReads.has(operation)) {
    const result = await handler(operation, args);
    if ("status" in result) return result;
  }
  return { status: "invalid_arguments" };
}

export async function openOpsSocket(
  ledger: OpsLedger, handler: OpsHandler, log: (message: string) => void,
  options: { base?: string; directory?: string; markSeen?: (result: OpsResult) => void } = {},
): Promise<{ readonly clientCount: number; close(): Promise<void> }> {
  const socketPath = opsSocketPath(options.base);
  const owner = opsOwner();
  const token = setupOpsToken(options.directory);
  // 起動排他を取得した hub だけが開く。
  fs.rmSync(socketPath, { force: true });
  const clients = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    clients.add(socket);
    const splitter = new NdjsonLineSplitter();
    let received = false;
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      if (received) return;
      splitter.push(chunk, (line) => {
        if (received) return;
        received = true;
        socket.setTimeout(0);
        if (line.length > MAX_REQUEST_BYTES) { socket.destroy(); return; }
        let request: unknown;
        try { request = JSON.parse(line.toString("utf8")); }
        catch { socket.destroy(); return; }
        if (!isObject(request) || !isOpsToken(request.token, token)) {
          socket.end(JSON.stringify({ status: "authentication_failed" }) + "\n");
          return;
        }
        void dispatch(ledger, handler, owner, request).then((result) => {
          if (socket.destroyed) return;
          socket.end(JSON.stringify(result) + "\n", () => {
            if (request.operation !== "request.status") return;
            try { options.markSeen?.(result); }
            catch { log("ops の既読を保存できなかった"); }
          });
        }).catch(() => {
          log("ops の依頼処理で結果を確認できなかった");
          socket.end(JSON.stringify({ status: "host_error" }) + "\n");
        });
      });
      if (splitter.pendingBytes > MAX_REQUEST_BYTES) socket.destroy();
    });
  });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    get clientCount() { return clients.size; },
    async close() {
      for (const socket of clients) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function exchange(call: OpsCall, socketPath: string, token: string, timeoutMs: number): Promise<OpsResult> {
  return new Promise((resolve, reject) => {
    const request = JSON.stringify({ ...call, token }) + "\n";
    const socket = net.createConnection(socketPath);
    const splitter = new NdjsonLineSplitter();
    let writeStarted = false;
    const rejectTransport = (error: Error): void => {
      reject(writeStarted ? new OpsResponseLost(error.message, { cause: error }) : error);
    };
    const timer = setTimeout(() => socket.destroy(new Error("ops response timed out")), timeoutMs);
    socket.once("connect", () => {
      writeStarted = true;
      socket.write(request);
    });
    socket.once("error", rejectTransport);
    socket.once("close", () => {
      clearTimeout(timer);
      rejectTransport(new Error("ops connection closed before a response"));
    });
    socket.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        try {
          if (line.length > MAX_RESPONSE_BYTES) throw new Error("ops response too large");
          const result: unknown = JSON.parse(line.toString("utf8"));
          if (!isObject(result) || typeof result.status !== "string") throw new Error("invalid ops response");
          resolve(result as OpsResult);
        } catch (error) { reject(error); }
        socket.destroy();
      });
      if (splitter.pendingBytes > MAX_RESPONSE_BYTES) {
        reject(new Error("ops response too large"));
        socket.destroy();
      }
    });
  });
}

export async function callOps(call: OpsCall, options: {
  base?: string; directory?: string; timeoutMs?: number; ensure?: () => Promise<void>;
} = {}): Promise<OpsResult> {
  const socketPath = opsSocketPath(options.base);
  const newCodex = call.operation === "chat.new" && call.args["agent"] === "codex";
  const newCodexArgs = newCodex ? JSON.parse(JSON.stringify(call.args)) as OpsArgs : undefined;
  const wireCall = newCodexArgs === undefined ? call : { ...call, args: newCodexArgs };
  const timeoutMs = options.timeoutMs ?? (newCodex ? CODEX_NEW_RESPONSE_TIMEOUT_MS : 120_000);
  const startupDeadline = Date.now() + Math.min(timeoutMs, 10_000);
  let started = false;
  for (;;) {
    try {
      return await exchange(wireCall, socketPath, readOpsToken(options.directory), timeoutMs);
    } catch (error) {
      if (error instanceof OpsResponseLost && newCodexArgs !== undefined && validOpsRequestId(wireCall.requestId)) {
        // 送信済みの要求は再投入せず、同じ依頼の台帳だけを確認する。
        try {
          const receipt = await exchange({
            operation: "request.receipt", requestId: wireCall.requestId,
            args: { operation: wireCall.operation, digest: opsArgsDigest(newCodexArgs) },
          }, socketPath, readOpsToken(options.directory), RECEIPT_TIMEOUT_MS);
          if (!["not_found", "invalid_arguments", "authentication_failed", "host_error"].includes(receipt.status)) return receipt;
        } catch { /* 台帳への接続も確認できなかった */ }
        return { status: "outcome_unknown", reason: "会話の起動または初回送信の結果を確認できませんでした。同じ依頼 ID の状態を確認してください。" };
      }
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ECONNREFUSED") || Date.now() >= startupDeadline) throw error;
      if (!started) {
        started = true;
        await (options.ensure ?? ensureHubDaemonAsync)();
      }
      await delay(100);
    }
  }
}
