// tmuxControl.ts — tmux の制御モード（`tmux -C`）の接続 1 本。命令を 1 行で送り、返事の塊と知らせを読み分ける。
import { spawn, type ChildProcess } from "node:child_process";
import { defaultTmuxPath } from "../backend/tmux.js";
import { envWithoutTmux } from "../backend/herdr.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { sleep } from "../shared/sleep.js";

/** この接続が名乗る端末の種類。`tmux list-clients` で、Web クライアントのターミナルだけを見分ける印になる。 */
export const TMUX_TERMINAL_CLIENT = "tailii-terminal";

/** 命令 1 つの返事。 */
export interface TmuxReply {
  ok: boolean;
  lines: string[];
}

export interface TmuxControlEvents {
  /** 中のプログラムが何か書いた。`bytes` は届いた量。 */
  output(paneId: string, bytes: number): void;
  /** そのほかの知らせ。`layout-change` のような名前と、その後ろ。 */
  notice(name: string, rest: string): void;
  /** 接続が終わった。`detached` は、tmux が切り離したとき（セッションの終わりか、ほかの人による切り離し）。 */
  ended(detached: boolean, trouble: string): void;
}

/** 命令の中の 1 語。tmux の書き方では、引用符の中に特別な字は無い。 */
export const tmuxQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/** 改行や制御文字を含む文。命令は 1 行で送るので、英数字と空白のほかは文字コードで書く。 */
export const tmuxQuoteBytes = (text: string): string => `"${Buffer.from(text, "utf8").toString("latin1")
  .replace(/[^A-Za-z0-9 ]/g, (byte) => `\\${byte.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;

/** 名前がちょうど同じセッション（tmux は、印が無いと前方一致でも選ぶ）。 */
export const exactTmuxSession = (name: string): string => `=${name}`;

export class TmuxControl {
  private readonly child: ChildProcess;
  private readonly waiting: { count: number; replies: TmuxReply[]; done: (replies: TmuxReply[]) => void }[] = [];
  private block: { mark: string; lines: string[] } | null = null;
  private attached = false;
  private detached = false;
  private trouble = "";
  ended = false;

  constructor(session: string, private readonly events: TmuxControlEvents, tmuxPath: string = defaultTmuxPath(),
    serverArgs?: readonly string[]) {
    // ふだんの呼び出しと同じサーバーにつなぐ（tmux の中で動いていれば、その tmux）。
    const socket = process.env["TMUX"]?.split(",")[0];
    const child = this.child = spawn(tmuxPath, [
      ...(serverArgs ?? (socket ? ["-S", socket] : [])), "-u", "-C", "attach-session", "-t", exactTmuxSession(session),
    ], { env: { ...envWithoutTmux(), TERM: TMUX_TERMINAL_CLIENT }, stdio: ["pipe", "pipe", "pipe"] });
    const splitter = new NdjsonLineSplitter();
    child.stdout!.on("data", (chunk: Buffer) => splitter.push(chunk, (line) => this.receive(line)));
    child.stderr!.on("data", (chunk: Buffer) => { this.trouble = (this.trouble + chunk.toString("utf8")).slice(-400); });
    child.stdin!.on("error", () => { /* 終わりは exit で受ける。 */ });
    child.once("error", (error) => this.finish(String(error)));
    child.once("close", () => this.finish(this.trouble.trim()));
  }

  /** この接続の tmux 側の呼び名は、子プロセスの番号で決まる。 */
  get pid(): number {
    return this.child.pid ?? -1;
  }

  /** 命令を続けて実行する（間に端末の出力は挟まらない）。失敗したらそこで止まり、返事は失敗した命令までになる。 */
  run(...commands: string[]): Promise<TmuxReply[]> {
    if (this.ended || this.child.stdin?.writable !== true) return Promise.resolve([]);
    return new Promise((done) => {
      this.waiting.push({ count: commands.length, replies: [], done });
      this.child.stdin!.write(commands.join(" ; ") + "\n");
    });
  }

  /** 離れる。先に送った命令は、tmux が実行し終えてから切れる。 */
  async close(): Promise<void> {
    if (this.ended) return;
    const closed = new Promise<void>((resolve) => { this.child.once("close", () => resolve()); });
    this.child.stdin!.end();
    if (await Promise.race([closed.then(() => true), sleep(1_000).then(() => false)])) return;
    this.child.kill("SIGKILL");
  }

  private receive(line: Buffer): void {
    const { block } = this;
    if (block !== null) {
      const text = line.toString("utf8");
      const end = /^%(end|error) (.*)$/.exec(text);
      if (end === null || end[2] !== block.mark) block.lines.push(text);
      else this.endBlock(block, end[1] === "end");
      return;
    }
    // 出力は多いので、中身は読まない。
    const head = line.toString("latin1", 0, 32);
    const output = /^%output (%\d+) /.exec(head);
    if (output !== null) {
      this.events.output(output[1]!, line.length);
      return;
    }
    const text = line.toString("utf8");
    const [, name, rest] = /^%(\S+) ?(.*)$/.exec(text) ?? [];
    if (name === undefined) return;
    if (name === "begin") this.block = { mark: rest!, lines: [] };
    else if (name === "exit") this.detached = this.attached;
    else this.events.notice(name, rest!);
  }

  private endBlock(block: { mark: string; lines: string[] }, ok: boolean): void {
    this.block = null;
    // 印の最後が 1 の塊だけが、ここから送った命令の返事（0 はつないだこと自体の返事）。
    if (!block.mark.endsWith(" 1")) {
      if (ok) this.attached = true;
      else this.trouble = block.lines.join(" ");
      return;
    }
    const waiting = this.waiting[0];
    if (waiting === undefined) return;
    waiting.replies.push({ ok, lines: block.lines });
    if (ok && waiting.replies.length < waiting.count) return;
    this.waiting.shift();
    waiting.done(waiting.replies);
  }

  private finish(trouble: string): void {
    if (this.ended) return;
    this.ended = true;
    for (const { done, replies } of this.waiting.splice(0)) done(replies);
    this.events.ended(this.detached, trouble);
  }
}
