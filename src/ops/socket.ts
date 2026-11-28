import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureHubDaemonAsync } from "../hub/hubDaemonClient.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { defaultSocketBase } from "../shared/socketPath.js";
import { opsReads, opsWrites, validOpsRequestId, type OpsArgs, type OpsHandler, type OpsResult } from "./contract.js";
import type { OpsLedger } from "./ledger.js";
import { ensureOpsDirectory, isOpsToken, opsOwner, readOpsToken, setupOpsToken } from "./privateFiles.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
// 端末なしの一覧には多数のタスクや会話が入る。操作入力と別の上限を使う。
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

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
    const socket = net.createConnection(socketPath);
    const splitter = new NdjsonLineSplitter();
    const timer = setTimeout(() => socket.destroy(new Error("ops response timed out")), timeoutMs);
    socket.once("connect", () => socket.write(JSON.stringify({ ...call, token }) + "\n"));
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("ops connection closed before a response"));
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
      if (splitter.pendingBytes > MAX_RESPONSE_BYTES) socket.destroy(new Error("ops response too large"));
    });
  });
}

export async function callOps(call: OpsCall, options: {
  base?: string; directory?: string; timeoutMs?: number; ensure?: () => Promise<void>;
} = {}): Promise<OpsResult> {
  const socketPath = opsSocketPath(options.base);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const startupDeadline = Date.now() + Math.min(timeoutMs, 10_000);
  let started = false;
  for (;;) {
    try {
      return await exchange(call, socketPath, readOpsToken(options.directory), timeoutMs);
    } catch (error) {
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
