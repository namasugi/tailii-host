import { botCommandMaxInput, sendTailiiBotCommand } from "../tailiiBot/socket.js";
import { botCliTokenEnv } from "../tailiiBot/runtime.js";
import { botCommandActions, type BotCommandAction } from "../tailiiBot/service.js";

export async function runTailiiBotCommand(args: string[]): Promise<number> {
  const hasToken = args[0] === "--token";
  const token = (hasToken ? args[1] : process.env[botCliTokenEnv]) ?? "";
  const action = args[hasToken ? 2 : 0] as BotCommandAction;
  if (!botCommandActions.includes(action) || args.length !== (hasToken ? 3 : 1)) {
    process.stderr.write(`usage: tailii-host tailii-bot [--token VALUE] <${botCommandActions.join("|")}>\n`);
    return 64;
  }
  if (!/^[a-f0-9]{64}$/.test(token)) {
    process.stderr.write('{"ok":false,"error":"invalid_conversation_token","stale":[]}\n');
    return 77;
  }
  let data: unknown = {};
  if (action !== "now" && !process.stdin.isTTY) {
    let length = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += buffer.length;
      if (length > botCommandMaxInput) {
        process.stderr.write('{"ok":false,"error":"invalid_request","stale":[]}\n');
        return 64;
      }
      chunks.push(buffer);
    }
    try {
      const input = Buffer.concat(chunks).toString("utf8").trim();
      if (input) data = JSON.parse(input);
    } catch {
      process.stderr.write('{"ok":false,"error":"invalid_json","stale":[]}\n');
      return 64;
    }
  }
  const codexThreadId = hasToken ? process.env["CODEX_THREAD_ID"] : undefined;
  const expectedSession = codexThreadId && /^[a-f0-9-]{36}$/i.test(codexThreadId) ? codexThreadId : undefined;
  try {
    const reply = await sendTailiiBotCommand({ token, action, data, expectedSession });
    process.stdout.write(JSON.stringify(reply) + "\n");
    return reply.ok ? 0 : 65;
  } catch {
    process.stderr.write('{"ok":false,"error":"unavailable","stale":[]}\n');
    return 69;
  }
}
