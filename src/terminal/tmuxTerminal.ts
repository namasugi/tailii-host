// tmuxTerminal.ts — tmux の pane 1 つにつなぐ。
//
// tmux は画面の差分を配ってくれない。中のプログラムが書いたという知らせを合図に画面を読み、前に送った画面と違う行だけを
// 送る。書き手を 1 人にする仕組みも無いので、ターミナルの接続どうしで決める（`ignore-size` の付いていない接続が書き手）。
// iPhone アプリやホストの端末も同じ pane につなぐ。それらとは tmux のふつうの共有になり、最後に操作した側の大きさになる。
import type { TmuxCommandRunner } from "../backend/tmux.js";
import { sleep } from "../shared/sleep.js";
import { ForegroundWatch } from "./foregroundWatch.js";
import { describeForeground, orderForeground, pasteBody, type TerminalAttachment, type TerminalEvents, type TerminalState } from "./terminalHost.js";
import { TerminalInputQueue, type InputKind } from "./terminalInputQueue.js";
import { mouseSequence, tmuxKeySend, wheelSequence } from "./terminalKeys.js";
import type { KeyModifiers, TerminalMouseAction, TerminalMouseButton, TerminalSize } from "./terminalProtocol.js";
import {
  exactTmuxSession,
  TMUX_TERMINAL_CLIENT,
  tmuxQuote,
  tmuxQuoteBytes,
  type TmuxControl,
  type TmuxControlEvents,
} from "./tmuxControl.js";
import {
  drawTmuxScreen,
  glyphWidthFormat,
  parseTmuxStatus,
  TMUX_STATUS_FORMAT,
  tmuxRows,
  unknownGlyphs,
  type TmuxPicture,
  type TmuxStatus,
} from "./tmuxScreen.js";
import { listTty, ps } from "./ttyProcesses.js";

/** 一度に読める行数の上限（画面の行を含む）。tmux の設定で残す行数を大きくしていても、ページが持ちきれる量で止める。 */
export const TMUX_READ_LIMIT = 5_000;
/** 画面が変わり続けている間、読む間隔。 */
const READ_INTERVAL_MS = 16;
/** 描き替えの途中の画面を、終わるまで待つ上限と、見直す間隔。 */
const DRAWING_WAIT_MS = 100;
const DRAWING_POLL_MS = 4;
/** 次に読むまでにこれだけ届いたら、そこから先の出力は配らせない（読むのは画面だけなので、中身は要らない）。 */
const FLOOD_BYTES = 64 * 1024;
/** 1 つの命令で送る文字の量。 */
const TEXT_CHUNK_BYTES = 1_000;
/** 幅を 1 度に聞く字の数。 */
const WIDTH_CHUNK = 200;
/** 接続が理由を告げずに切れたときに、つなぎ直す回数。 */
const REATTACH_LIMIT = 5;

/** 字の幅。tmux の版で決まり、つなぎ直しても変わらない。 */
const widths = new Map<string, number>();

/** `ps` の一覧（pid・組・前面の組・名前）から、端末の前面にいるプログラムを `orderForeground` の順に取り出す。 */
export function parseTtyForeground(listed: string): { pid: number; program: string }[] {
  const front = [...listed.matchAll(/^ *(\d+) +(\d+) +\2 +(.*\S)/gm)];
  return orderForeground(front.map(([, pid, , program]) => ({ pid: Number(pid), program: program! })), Number(front[0]?.[2]));
}

/** 端末の前面で動いているプログラムの名前（`orderForeground` の順）。分からなければ空。 */
export async function readTtyForeground(tty: string): Promise<string[]> {
  return (await readTtyForegroundProcesses(tty)).map(({ program }) => program);
}

/** 名称とプロセス ID を同じ前面プロセスの一覧から確かめる。 */
export async function readTtyForegroundProcesses(tty: string): Promise<{ pid: number; program: string }[]> {
  return Promise.all(parseTtyForeground(await listTty(tty, "pid", "pgid", "tpgid", "ucomm")).map(async ({ pid, program }) => {
    // 実行ファイルの名前が版の番号のもの（Claude Code など）は、起動したときの名前で見せる。
    if (/^\d+(\.\d+)+/.test(program)) program = (await ps("-p", String(pid), "-o", "args=")).trim().split(/\s+/)[0] || program;
    return { pid, program };
  }));
}

export interface TmuxTerminalOptions {
  session: string;
  /** `%3` の形。 */
  paneId: string;
  size: TerminalSize;
  take: boolean;
  /** 会話の端末（Claude Code か Codex が動いている）。 */
  conversation: boolean;
  events: TerminalEvents;
  connect: (events: TmuxControlEvents) => Connection;
  /** tmux を 1 回動かす。 */
  run: TmuxCommandRunner;
  /** 前面のプログラムの読み取り。テストでは差し替える。 */
  readForeground?: (tty: string) => Promise<string[]>;
  /** 専用端末。別世代の pane や agy の前面が変わった先への操作を止める。 */
  guard?: { format: string; verifyForeground: () => Promise<boolean> };
  log?: (message: string) => void;
}

type Connection = Pick<TmuxControl, "run" | "close" | "pid" | "ended">;
/** 端末の今の状態から、送る命令を作る。 */
type Operation = (status: TmuxStatus) => string[];

export class TmuxTerminal implements TerminalAttachment {
  private control: Connection | null = null;
  private done = false;
  /** 操作する側（`writer`）か、ほかの画面が操作していて見るだけ（`watcher`）か。つないでから分かるまでは `joining`。 */
  private role: "joining" | "writer" | "watcher" = "joining";
  private size: TerminalSize;
  /** 大きさを合わせようとしたときの、窓の大きさ。 */
  private fittedFrom: string | null = null;
  private reattached = 0;
  /** つないで（切れたら、つなぎ直して）最初の画面を読むまでは待たせる。中のプログラムの状態が分からないうちは、正しい並びを作れない。 */
  private readonly input = new TerminalInputQueue({
    maybeCodex: () => ["", "codex"].includes(this.foreground?.title ?? ""),
    log: (message) => this.log(message),
  });
  private status: TmuxStatus | null = null;
  /** 最後に送った画面。 */
  private sent: (TmuxPicture & { cols: number }) | null = null;
  private paused = false;
  /** 最後に読んでから、画面が変わった。 */
  private changed = false;
  /** 読む予定があるか、読んでいる最中。 */
  private reading = false;
  private readAt = -Infinity;
  /** 最後に読んでから届いた出力の量と、出力を配らせていないか。 */
  private received = 0;
  private muted = false;
  private sessionId: string | null = null;
  /** 履歴が上限に達した後か（`historyLength`）。 */
  private historyFull = false;
  private counted: TmuxStatus | null = null;
  private foreground: { shell: boolean; title: string } | null = null;
  private lastState = "";
  private readonly foregroundWatch = new ForegroundWatch(() => { void this.readForeground(); });

  constructor(private readonly options: TmuxTerminalOptions) {
    this.size = options.size;
    void this.start(false, options.take);
  }

  // ---- 操作 ----

  resize(size: TerminalSize): void {
    if (size.cols === this.size.cols && size.rows === this.size.rows) return;
    this.size = size;
    this.fit();
  }

  text(text: string): void {
    this.foregroundWatch.typed();
    this.operate(() => this.typeText(text), "text");
  }

  /** 括弧を付けるかは tmux に任せる（中のプログラムが頼んでいるときだけ付ける）。 */
  paste(text: string): void {
    this.foregroundWatch.typed();
    const body = pasteBody(text), buffer = `tailii-paste-${process.pid}`;
    this.operate(() => body.length === 0 ? [] : [
      `set-buffer -b ${buffer} ${tmuxQuoteBytes(body)}`, this.command("paste-buffer", "-d", "-p", "-b", buffer),
    ]);
  }

  key(key: string, modifiers: KeyModifiers, count: number): void {
    this.foregroundWatch.typed();
    this.operate(({ extendedKeys }) => {
      const agent = this.options.conversation || /^(claude|codex)$/.test(this.foreground?.title ?? "");
      const encoded = tmuxKeySend(key, modifiers, count, { extendedKeys, agent });
      if (encoded === null) return [];
      return "text" in encoded ? this.typeText(encoded.text) : [this.sendKeys("--", ...encoded.names.map(tmuxQuote))];
    }, key === "enter" ? "enter" : "other");
  }

  mouse(action: TerminalMouseAction, button: TerminalMouseButton, column: number, row: number, modifiers: number): void {
    this.operate(({ mouse }) => mouse === null || (action === "drag" && !mouse.drag)
      ? [] : this.typeText(mouseSequence(action, button, column, row, modifiers, mouse.sgr), "latin1"));
  }

  wheel(direction: "up" | "down", count: number, column: number, row: number): void {
    this.operate(({ mouse, alternate }) => {
      if (mouse !== null) return this.typeText(wheelSequence(direction, column, row, mouse.sgr).repeat(count), "latin1");
      // マウスを受け取らない全画面アプリ（less など）は、矢印で動かす。
      return alternate ? [this.sendKeys(...Array.from({ length: count }, () => direction === "up" ? "Up" : "Down"))] : [];
    });
  }

  async history(from: number, count: number): Promise<{ from: number; rows: string[] }> {
    const none = { from, rows: [] };
    // 行数を知ってから範囲を決めるので、流れている最中は、読んだときには番号がずれている。3 回まで読み直す。
    for (let attempt = 0; attempt < 3; attempt++) {
      const { control, status } = this;
      if (control === null || status === null || status.alternate) return none;
      const length = this.historyLength(status);
      const first = Math.max(from, length + status.rows - this.readable(status));
      const end = Math.min(from + count, length);
      if (first >= end) return none;
      const [counted, captured, guard] = await control.run(
        this.command("display-message", "-p", tmuxQuote(TMUX_STATUS_FORMAT)),
        this.command("capture-pane", "-p", "-e", "-N", "-S", String(first - length), "-E", String(end - length - 1)),
        ...this.guardCheck(),
      );
      const now = parseTmuxStatus(counted?.lines[0]);
      if (this.done || now === null || captured?.ok !== true || !this.guardPassed(guard)) return none;
      this.status = now;
      const slid = this.historyLength(now) - length;
      if (now.alternate || length - first > now.historySize || (slid !== 0 && attempt < 2)) continue;
      await this.learnWidths(control, captured.lines);
      return { from: first + slid, rows: tmuxRows(captured.lines, widths) };
    }
    return none;
  }

  holdInput(on: boolean): Promise<void> {
    return this.input.hold(on);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    if (this.changed) this.requestRead();
  }

  async close(): Promise<void> {
    // 画面を出すのを止めたままだと、最初の画面を読まず、待っている操作を渡せない。
    this.resume();
    if (!this.done) await this.input.flush();
    if (this.done) return;
    const { control } = this;
    this.finish();
    await control?.close();
  }

  // ---- つなぐ ----

  private async start(watch: boolean, take: boolean): Promise<void> {
    if (this.options.guard !== undefined && !await this.options.guard.verifyForeground().catch(() => false)) {
      this.lost();
      return;
    }
    if (this.done) return;
    this.role = "joining";
    this.sessionId = null;
    this.muted = false;
    const control = this.options.connect({
      output: (paneId, bytes) => { if (this.control === control && paneId === this.options.paneId) this.printed(bytes); },
      notice: (name, rest) => { if (this.control === control) this.noticed(name, rest); },
      ended: (detached, trouble) => { void this.connectionEnded(control, detached, trouble); },
    });
    this.control = control;
    if (this.options.guard !== undefined) {
      const [guard] = await control.run(...this.guardCheck());
      if (this.control !== control) return;
      if (!this.guardPassed(guard)) {
        this.lost();
        return;
      }
    }
    const writes = !watch && await this.claim(control, take);
    if (this.control !== control) return;
    this.role = writes ? "writer" : "watcher";
    if (writes) this.fit();
    else void control.run("refresh-client -f ignore-size");
    this.requestRead();
  }

  /**
   * この接続が書き手になれるか。先に書き手になっている画面があれば、引き取るとき（`take`）だけ、切り離して代わる。
   * つないだ時点では全員が書き手の印なので、同時につないだときは、先につないだほうが残る。
   */
  private async claim(control: Connection, take: boolean): Promise<boolean> {
    const [listed] = await control.run(
      `list-clients -t ${this.session} -F '#{client_created} #{client_pid} #{client_termname} #{client_flags} #{client_name}'`,
    );
    const clients = (listed?.lines ?? []).map((line) => {
      const [created, pid, terminal, flags, name] = line.split(" ");
      const writes = terminal === TMUX_TERMINAL_CLIENT && flags?.split(",").includes("ignore-size") !== true;
      return { created: Number(created), pid: Number(pid), name: name ?? "", writes };
    });
    const me = clients.find((client) => client.pid === control.pid);
    const writers = clients.filter((client) => client !== me && client.writes);
    if (take) {
      await Promise.all(writers.map((client) => control.run(`detach-client -t ${tmuxQuote(client.name)}`)));
      return true;
    }
    return !writers.some((client) => me === undefined || client.created < me.created
      || (client.created === me.created && client.pid < me.pid));
  }

  /** この画面の大きさにする。`switch-client` は、最後に操作した接続になるため（同じセッションなので、ほかは何も変わらない）。 */
  private fit(): void {
    if (this.role !== "writer") return;
    void this.control?.run(`switch-client -t ${this.session}`, `refresh-client -C ${this.size.cols}x${this.size.rows}`);
  }

  private fits({ windowCols, windowRows }: TmuxStatus): boolean {
    return windowCols === this.size.cols && windowRows === this.size.rows;
  }

  private async connectionEnded(control: Connection, detached: boolean, trouble: string): Promise<void> {
    if (this.done || this.control !== control) return;
    this.control = null;
    this.input.disconnect();
    if (trouble.length > 0) this.log(trouble);
    const attempt = ++this.reattached;
    if (attempt > 1) await sleep(attempt * 200);
    if (this.done) return;
    // 端末は残っていて切り離されたのなら、ほかの画面が引き取った。
    if (attempt <= REATTACH_LIMIT && await this.paneExists()) {
      if (!this.done) await this.start(detached, false);
    } else {
      this.lost();
    }
  }

  /** 無い pane を聞くと、tmux は失敗せずに空で返す。番号は使い回されるので、セッションの名前も確かめる。 */
  private async paneExists(): Promise<boolean> {
    const { run, paneId, session, guard } = this.options;
    if (guard !== undefined) {
      const asked = await run(["display-message", "-p", "-t", paneId, guard.format]).catch(() => null);
      return asked !== null && asked.exitCode === 0 && asked.stdout.trim() === "1";
    }
    const asked = await run(["display-message", "-p", "-t", paneId, "#{pane_id} #{session_name}"]).catch(() => null);
    return asked !== null && asked.exitCode === 0 && asked.stdout.trim() === `${paneId} ${session}`;
  }

  // ---- 送る ----

  private get session(): string {
    return tmuxQuote(exactTmuxSession(this.options.session));
  }

  /** この pane への命令。 */
  private command(name: string, ...args: string[]): string {
    return [name, "-t", tmuxQuote(this.options.paneId), ...args].join(" ");
  }

  private guardCheck(): string[] {
    const { guard } = this.options;
    return guard === undefined ? [] : [this.command("display-message", "-p", tmuxQuote(guard.format))];
  }

  private guardPassed(reply: { ok: boolean; lines: string[] } | undefined): boolean {
    return this.options.guard === undefined || (reply?.ok === true && reply.lines[0] === "1");
  }

  private sendKeys(...args: string[]): string {
    return this.command("send-keys", ...args);
  }

  /** 文字は、キーの名前と取り違えないよう、文字コードで送る。 */
  private typeText(text: string, encoding: BufferEncoding = "utf8"): string[] {
    const bytes = Buffer.from(text, encoding);
    const commands: string[] = [];
    for (let at = 0; at < bytes.length; at += TEXT_CHUNK_BYTES) {
      commands.push(this.sendKeys("-H", bytes.toString("hex", at, at + TEXT_CHUNK_BYTES).replace(/..(?=.)/g, "$& ")));
    }
    return commands;
  }

  private operate(operation: Operation, kind?: InputKind): void {
    this.input.push(() => this.perform(operation), kind);
  }

  /** 実行されたか。返事が 1 つも無いまま切れたら、されていない。 */
  private async perform(operation: Operation): Promise<boolean> {
    const { control, status } = this;
    if (control === null || status === null || this.role !== "writer") return true;
    const commands = operation(status);
    if (commands.length === 0) return true;
    if (this.options.guard !== undefined) {
      const { guard, paneId, run } = this.options;
      if (!await guard.verifyForeground().catch(() => false)) {
        if (this.control === control) this.lost();
        return true;
      }
      if (this.control !== control || control.ended || this.role !== "writer") return true;
      // if-shell の内側の応答は制御モードの応答列をずらす。別の呼び出しにし、本文を含む命令は標準入力だけに渡す。
      const condition = tmuxQuote(`#{&&:#{session_attached},${guard.format}}`);
      const body = tmuxQuote([...commands, "display-message -p tailii-agy-web-input"].join(" ; "));
      const reply = await run(["source-file", "-"],
        `if-shell -F -t ${tmuxQuote(paneId)} ${condition} ${body}\n`).catch(() => null);
      if (this.control === control && (reply?.exitCode !== 0 || reply.stdout.trim() !== "tailii-agy-web-input")) this.lost();
      return true;
    }
    // ほかの端末の操作で大きさが変わっていたら、取り返す。合わせても変わらない設定（いちばん小さい端末に合わせるなど）も
    // あるので、同じ大きさからは 1 度だけ。
    const window = `${status.windowCols}x${status.windowRows}`;
    if (!this.fits(status) && window !== this.fittedFrom) {
      this.fittedFrom = window;
      this.fit();
    }
    // ホストの端末で履歴をさかのぼっている間は、打った文字がそのための操作になる。先に抜けさせる。
    if (status.inMode) void control.run(this.command("copy-mode", "-q"));
    const replies = await control.run(...commands);
    const failed = replies.find((reply) => !reply.ok);
    if (failed !== undefined) this.log(`端末へ送れませんでした: ${failed.lines.join(" ").slice(0, 200)}`);
    return replies.length > 0;
  }

  // ---- 画面 ----

  private printed(bytes: number): void {
    this.received += bytes;
    if (this.received > FLOOD_BYTES && !this.muted) {
      this.muted = true;
      void this.control?.run(`refresh-client -A ${tmuxQuote(`${this.options.paneId}:pause`)}`);
    }
    this.foregroundWatch.screenChanged();
    this.requestRead();
  }

  private noticed(name: string, rest: string): void {
    const id = name === "session-changed" ? rest.split(" ")[0]! : this.sessionId;
    this.sessionId ??= id;
    // 中のプログラムが終わると、設定によっては切り離されず、ほかのセッションへ移される。
    if (id !== this.sessionId) this.lost();
    // 大きさ・さかのぼりの始まりと終わり・pane の増減など。読み直しは軽いので、どれでも読む。
    else this.requestRead();
  }

  private requestRead(): void {
    this.changed = true;
    if (this.role === "joining" || this.paused || this.reading) return;
    this.reading = true;
    const read = (): void => {
      void this.read().finally(() => {
        this.reading = false;
        if (this.changed && this.control !== null) this.requestRead();
      });
    };
    // しばらく動きの無かった画面の、最初の変化はすぐに読む。時計を使うと、1 文字ごとに数 ms 遅れる。
    const wait = this.readAt + READ_INTERVAL_MS - performance.now();
    if (wait > 0) setTimeout(read, wait);
    else setImmediate(read);
  }

  private async read(): Promise<void> {
    const { control } = this;
    if (control === null || this.paused) return;
    this.changed = false;
    this.readAt = performance.now();
    let captured = await this.capture(control);
    while (captured?.status.drawing === true && performance.now() - this.readAt < DRAWING_WAIT_MS) {
      await sleep(DRAWING_POLL_MS);
      captured = await this.capture(control);
    }
    if (this.control !== control || control.ended) return;
    if (captured === null || captured.status.dead) {
      this.lost();
      return;
    }
    await this.learnWidths(control, captured.lines);
    if (this.control === control) this.show(captured.status, tmuxRows(captured.lines, widths));
  }

  /** いまの状態と画面。2 つの間に端末の出力は挟まらない。pane がもう無ければ null。 */
  private async capture(control: Connection): Promise<{ status: TmuxStatus; lines: string[] } | null> {
    // 出力を配らせていなければ、読む直前から戻す（間の変化は、いま読む画面に入っている）。
    const listen = this.muted ? [`refresh-client -A ${tmuxQuote(`${this.options.paneId}:continue`)}`] : [];
    this.muted = false;
    this.received = 0;
    const replies = await control.run(
      ...listen, this.command("display-message", "-p", tmuxQuote(TMUX_STATUS_FORMAT)),
      this.command("capture-pane", "-p", "-e", "-N"), ...this.guardCheck(),
    );
    const screen = replies[listen.length + 1], status = parseTmuxStatus(replies[listen.length]?.lines[0]);
    if (!this.guardPassed(replies[listen.length + 2])) return null;
    return screen?.ok === true && status !== null ? { status, lines: screen.lines } : null;
  }

  private show(status: TmuxStatus, rows: string[]): void {
    this.reattached = 0;
    this.status = status;
    if (this.fits(status)) this.fittedFrom = null;
    const { sent } = this;
    const { cols, cursor } = status;
    const full = !this.input.connected || sent === null || sent.cols !== cols || sent.rows.length !== rows.length;
    const drawn = drawTmuxScreen({ rows, cursor }, full ? null : sent);
    this.sent = { rows, cursor, cols };
    if (drawn !== "") this.options.events.frame({ full, w: cols, h: rows.length, d: drawn, readOnly: this.role === "watcher" });
    // 待っていた操作を流す（ほかの画面が操作していると分かっていれば、perform が捨てる）。
    this.input.connect();
    if (this.foreground === null) void this.readForeground();
    else this.emitState();
  }

  /** 知らない字があれば、幅を tmux に聞いておく。聞けなかった字は、絵文字だけを 2 桁とみなす。 */
  private async learnWidths(control: Connection, lines: readonly string[]): Promise<void> {
    const unknown = unknownGlyphs(lines, widths);
    for (let at = 0; at < unknown.length; at += WIDTH_CHUNK) {
      const glyphs = unknown.slice(at, at + WIDTH_CHUNK);
      const [reply] = await control.run(`display-message -p ${tmuxQuote(glyphWidthFormat(glyphs))}`);
      const answered = reply?.ok === true ? reply.lines[0]?.split(",") ?? [] : [];
      glyphs.forEach((glyph, index) => {
        widths.set(glyph, /^\d$/.test(answered[index] ?? "") ? Number(answered[index]) : /\p{Emoji_Presentation}/u.test(glyph) ? 2 : 1);
      });
    }
  }

  // ---- 状態 ----

  /**
   * 画面より上の行数。上限に達した tmux は、古い行を 1 割ずつまとめて捨てるので、行数が増えたり減ったりする。
   * そのまま伝えると、捨てるたびに読んでいる位置が大きくずれる。達した後は上限の数のままにし、番号は画面の側から数える。
   */
  private historyLength(status: TmuxStatus): number {
    const { historySize, historyLimit, alternate, rows } = status, { counted } = this;
    if (alternate) return 0;
    this.counted = status;
    if (historySize < historyLimit - Math.max(1, Math.trunc(historyLimit / 10))) this.historyFull = false;
    // 画面を縦に伸ばしたときも減る（履歴の行が画面へ戻る）。
    else if (counted !== null && historySize < counted.historySize && rows === counted.rows) this.historyFull = true;
    return this.historyFull ? historyLimit : historySize;
  }

  /** 一度に読める行数（画面の行を含む）。 */
  private readable({ historySize, rows }: TmuxStatus): number {
    return Math.min(TMUX_READ_LIMIT, historySize + rows);
  }

  private async readForeground(): Promise<void> {
    if (this.status === null || this.done) return;
    const names = await (this.options.readForeground ?? readTtyForeground)(this.status.tty);
    // プログラムが入れ替わる瞬間は、読めないことがある。前の値のままにする。
    if (names.length > 0 || this.foreground === null) this.foreground = describeForeground(names);
    this.emitState();
  }

  private emitState(): void {
    if (this.done || this.status === null || this.foreground === null) return;
    const state: TerminalState = { hist: this.historyLength(this.status), max: this.readable(this.status), ...this.foreground };
    const key = JSON.stringify(state);
    if (key === this.lastState) return;
    this.lastState = key;
    this.options.events.state(state);
  }

  // ---- 終わり ----

  /** 端末がもう無い。 */
  private lost(): void {
    if (this.done) return;
    const { control } = this;
    this.finish();
    void control?.close();
    this.options.events.closed(this.sent === null ? "gone" : "exited");
  }

  private finish(): void {
    this.done = true;
    this.control = null;
    this.input.disconnect();
    this.input.clear();
    this.foregroundWatch.stop();
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}
