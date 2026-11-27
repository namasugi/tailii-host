import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { resolveSocketPath } from "../shared/socketPath.js";
import { botCommandActions, botCommandError, handleTailiiBotCommand, type BotCommandAction, type BotServiceOptions } from "./service.js";

export const botCommandSocketPath = (): string => resolveSocketPath("tailii-bot");
export const botCommandMaxInput = 256_000;
const timeoutMs = 20_000;

type BotCommand = { token: string; action: BotCommandAction; data: unknown; expectedSession?: string };
type BotCommandReply = { ok: true; data: unknown } | ({ ok: false } & ReturnType<typeof botCommandError>);

export async function openTailiiBotCommandSocket(options: () => BotServiceOptions, path = botCommandSocketPath()) {
  const active = new Set<Socket>();
  const server = createServer((socket) => {
    active.add(socket);
    socket.once("close", () => active.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(timeoutMs, () => socket.destroy());
    let input = Buffer.alloc(0);
    const receive = (chunk: Buffer): void => {
      if (input.length + chunk.length > botCommandMaxInput + 1024) { socket.destroy(); return; }
      input = Buffer.concat([input, chunk]);
      const newline = input.indexOf(10);
      if (newline < 0) return;
      socket.off("data", receive);
      let request: BotCommand;
      try {
        request = JSON.parse(input.toString("utf8", 0, newline)) as BotCommand;
        if (typeof request?.token !== "string" || !botCommandActions.includes(request.action) ||
          (request.expectedSession !== undefined && typeof request.expectedSession !== "string")) throw new Error("invalid_request");
      } catch {
        socket.end('{"ok":false,"error":"invalid_request","stale":[]}\n');
        return;
      }
      void handleTailiiBotCommand(request.token, request.action, request.data, options(), request.expectedSession).then(
        (data) => socket.end(JSON.stringify({ ok: true, data }) + "\n"),
        (error) => socket.end(JSON.stringify({ ok: false, ...botCommandError(error) }) + "\n"),
      );
    };
    socket.on("data", receive);
  });
  server.maxConnections = 32;
  // Only the owner of the main Hub socket reaches this point. A previous crashed Hub may have left its command socket.
  rmSync(path, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return {
    close: () => new Promise<void>((resolve) => {
      for (const socket of active) socket.destroy();
      server.close(() => {
        rmSync(path, { force: true });
        resolve();
      });
    }),
  };
}

export async function sendTailiiBotCommand(request: BotCommand, path = botCommandSocketPath()): Promise<BotCommandReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let result = Buffer.alloc(0);
    const fail = () => { socket.destroy(); reject(new Error("unavailable")); };
    socket.setTimeout(timeoutMs, fail);
    socket.on("error", fail);
    socket.once("close", fail);
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      if (result.length + chunk.length > 8_000_000) { fail(); return; }
      result = Buffer.concat([result, chunk]);
      const newline = result.indexOf(10);
      if (newline < 0) return;
      try {
        resolve(JSON.parse(result.toString("utf8", 0, newline)) as BotCommandReply);
        socket.destroy();
      } catch { fail(); }
    });
  });
}
