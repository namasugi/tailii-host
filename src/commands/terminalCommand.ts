// terminalCommand.ts — `tailii-host terminal`。Web クライアントのターミナル 1 接続分を、標準入出力でつなぐ。
// 契約は protocol/web-terminal-v1.md。人が手で打つコマンドではない（tailii-web が起こす）。
import { readStreamLfLines } from "../shared/lineSplitter.js";
import { ConversationHold } from "../terminal/conversationHold.js";
import { TerminalBackends } from "../terminal/terminalBackends.js";
import { TerminalConnection } from "../terminal/terminalConnection.js";
import { TerminalError, type TerminalHost } from "../terminal/terminalHost.js";
import { terminalSupported } from "../terminal/terminalSupport.js";

const refuse = (): Promise<never> => Promise.reject(new TerminalError("unsupported", "このホストの端末の設定では、まだ開けません。"));
const UNSUPPORTED: TerminalHost = { targets: refuse, createShell: refuse };

export async function runTerminalCommand(args: string[]): Promise<number> {
  if (args.length > 0) {
    process.stderr.write("tailii-host terminal: 引数はありません（Web クライアントが使うコマンドです）\n");
    return 2;
  }
  // 打った文字・画面の中身は書かない。
  const log = (message: string): void => { process.stderr.write(`[tailii-host terminal] ${message}\n`); };
  const connection = new TerminalConnection({
    host: terminalSupported() ? new TerminalBackends({ log }) : UNSUPPORTED,
    send: (message) => { if (process.stdout.writable) process.stdout.write(JSON.stringify(message) + "\n"); },
    holdConversation: (options) => new ConversationHold(options),
    log,
  });
  const stop = (): void => { void connection.close().finally(() => process.exit(0)); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.on("error", stop);
  for await (const line of readStreamLfLines(process.stdin)) connection.receive(line);
  await connection.close();
  return 0;
}
