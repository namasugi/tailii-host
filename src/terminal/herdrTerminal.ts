// herdrTerminal.ts — herdr の pane 1 つにつなぐ。
//
// 画面と文字は `herdr terminal session control` の 1 本に流す。herdr が端末を解釈し終えた画面（最初は全画面、
// 以後は差分）を受け取り、同じ口へ文字・大きさ・マウスを送る。名前つきのキーだけは `pane send-keys` で送る
// （中のプログラムが選んだ端末のモードに合わせた並びへ、herdr が直してくれる）。
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import {
  envWithoutTmux,
  herdrErrorCode,
  parseHerdrPane,
  parseHerdrResult,
  type HerdrCommandResult,
  type HerdrCommandRunner,
  type HerdrPane,
} from "../backend/herdr.js";
import { herdrSessionSocketPath } from "../backend/herdrSocket.js";
import { execFileActiveAsync } from "../shared/execActive.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { sleep } from "../shared/sleep.js";
import { ForegroundWatch } from "./foregroundWatch.js";
import {
  describeForeground,
  orderForeground,
  pasteBody,
  type TerminalAttachment,
  type TerminalEvents,
  type TerminalState,
} from "./terminalHost.js";
import { TerminalInputQueue, type InputKind } from "./terminalInputQueue.js";
import { herdrKeySend } from "./terminalKeys.js";
import type { KeyModifiers, TerminalMouseAction, TerminalMouseButton, TerminalSize } from "./terminalProtocol.js";
import { ttyOf } from "./ttyProcesses.js";

/** `pane read` が 1 回に返す上限。これより前の行は、全員の表示位置を動かさないと読めないので出さない。 */
export const HERDR_READ_LIMIT = 1_000;
/** 送ったホイールで表示位置が動いたと見なす間。 */
const WHEEL_WINDOW_MS = 2_000;
/** 見るだけの間に、操作している側が大きさを変えていないかを見る間隔。 */
const OBSERVED_SIZE_MS = 2_000;
/** 全画面をもらい直す頼みに、返事を待つ時間。 */
const REDRAW_WAIT_MS = 500;
const SUBSCRIBE_ID = "tailii-terminal";
/** 端末が終わったのではなく切れたとき（herdr の入れ替えなど）に、つなぎ直しを試す回数。待つのは合わせて約 3 秒。 */
const REATTACH_LIMIT = 5;

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** herdr の子プロセスへ渡す環境。herdr の pane の中で動く `tailii web` から起こされても、その pane の分を持ち込まない。 */
export function herdrChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(envWithoutTmux(env)).filter(([name]) => !name.startsWith("HERDR_")));
}

/** `pane process-info` の前面のプログラム名（`orderForeground` の順）と、pane の最初のプロセスの pid。 */
export function parseHerdrForeground(stdout: string): { names: string[]; shellPid: number | null } {
  const info = parseHerdrResult(stdout)?.["process_info"];
  if (!object(info)) return { names: [], shellPid: null };
  const number = (value: unknown): number | null => typeof value === "number" ? value : null;
  const list = Array.isArray(info["foreground_processes"]) ? info["foreground_processes"].filter(object) : [];
  const programs = list.map((process) => {
    const name = typeof process["name"] === "string" ? process["name"] : "";
    const argv0 = typeof process["argv0"] === "string" ? process["argv0"] : "";
    // 実行ファイルの名前が版の番号のもの（Claude Code など）は、起動したときの名前で見せる。
    return { pid: number(process["pid"]) ?? 0, name: /^\d+(\.\d+)+/.test(name) && argv0.length > 0 ? argv0 : name };
  });
  return {
    names: orderForeground(programs, number(info["foreground_process_group_id"])).map(({ name }) => name),
    shellPid: number(info["shell_pid"]),
  };
}

/** `pane get` の、画面より上にある行数。分からなければ null。 */
function parseHistoryRows(stdout: string): number | null {
  const pane = parseHerdrResult(stdout)?.["pane"];
  const scroll = object(pane) ? pane["scroll"] : null;
  return object(scroll) && typeof scroll["max_offset_from_bottom"] === "number" ? scroll["max_offset_from_bottom"] : null;
}

/** pane の端末の実際の大きさ。herdr は桁数を教えてくれないので、端末の装置に聞く。分からなければ null。 */
async function readTtySize(shellPid: number): Promise<TerminalSize | null> {
  const tty = await ttyOf(shellPid);
  if (tty === null) return null;
  try {
    const flag = process.platform === "linux" ? "-F" : "-f";
    const { stdout } = await execFileActiveAsync("stty", [flag, `/dev/${tty}`, "size"], { timeout: 3_000 });
    const [rows, cols] = stdout.trim().split(/\s+/).map(Number);
    return rows !== undefined && cols !== undefined && rows > 0 && cols > 0 ? { cols, rows } : null;
  } catch {
    return null;
  }
}

export interface HerdrTerminalOptions {
  herdrPath: string;
  herdrSession: string;
  paneId: string;
  /** その pane が、まだこの端末のものか。番号は、herdr を入れ替えると振り直されることがある。 */
  owns: (pane: HerdrPane) => boolean;
  size: TerminalSize;
  take: boolean;
  events: TerminalEvents;
  /** `--session` 付きで herdr を 1 回動かす。 */
  run: HerdrCommandRunner;
  /** `events.subscribe` の口。テストでは差し替える。 */
  socketPath?: string | null;
  /** 実際の大きさの読み取り。テストでは差し替える。 */
  readSize?: (shellPid: number) => Promise<TerminalSize | null>;
  log?: (message: string) => void;
}

export class HerdrTerminal implements TerminalAttachment {
  private child: ChildProcess | null = null;
  private observing = false;
  private done = false;
  /** 回線が詰まっていて、画面を出さない間。 */
  private paused = false;
  /** 捨てた画面があり、次に出せるのは全画面だけ。 */
  private stale = false;
  private redrawTimer: NodeJS.Timeout | null = null;
  private size: TerminalSize;
  /** 見るだけの間に合わせている、操作している側の大きさ。 */
  private observedSize: TerminalSize | null = null;
  private shellPid: number | null = null;
  private reattached = 0;
  private hist: number | null = null;
  private foreground = { shell: false, title: "" };
  private foregroundRead = false;
  private lastState = "";
  private readonly foregroundWatch = new ForegroundWatch(() => {
    void this.readForeground();
    // 知らせの口が使えないときは、行数もここで読む。
    if (this.subscription === null) void this.readHistoryRows();
  });
  private wheeledAt = -Infinity;
  private sizeTimer: NodeJS.Timeout | null = null;
  private subscription: Socket | null = null;
  /** 操作する側になれたか（最初の画面が届くか）が分かるまでと、つなぎ直している間は待たせる。なれなければ、まとめて捨てる。 */
  private readonly input = new TerminalInputQueue({
    maybeCodex: () => ["", "codex"].includes(this.foreground.title),
    log: (message) => this.log(message),
  });
  /** つなぎ直したら、中のプログラムが入れ替わっていた。新しい画面が届くまでに打ったものは、前のプログラムに宛てたもの。 */
  private replaced = false;

  constructor(private readonly options: HerdrTerminalOptions) {
    this.size = options.size;
    this.start("control", options.take);
    this.subscribe();
    void this.readHistoryRows();
    void this.readForeground();
  }

  // ---- 操作 ----

  resize(size: TerminalSize): void {
    if (size.cols === this.size.cols && size.rows === this.size.rows) return;
    this.size = size;
    void this.send({ type: "terminal.resize", cols: size.cols, rows: size.rows });
  }

  text(text: string, kind: InputKind = "text"): void {
    this.foregroundWatch.typed();
    this.input.push(() => this.send({ type: "terminal.input", text }), kind);
  }

  paste(text: string): void {
    this.text(`\x1b[200~${pasteBody(text)}\x1b[201~`, "other");
  }

  key(key: string, modifiers: KeyModifiers, count: number): void {
    const encoded = herdrKeySend(key, modifiers, count);
    if (encoded === null) return;
    if ("text" in encoded) {
      this.text(encoded.text, key === "enter" ? "enter" : "other");
      return;
    }
    this.foregroundWatch.typed();
    this.input.pushKeys(encoded.names, async (names) => {
      if (this.observing) return;
      const result = await this.options.run(["pane", "send-keys", this.options.paneId, ...names]);
      if (result.exitCode !== 0 && !this.done) this.log(`キーを送れませんでした: ${this.reason(result)}`);
    });
  }

  mouse(action: TerminalMouseAction, button: TerminalMouseButton, column: number, row: number, modifiers: number): void {
    this.input.push(() => this.send({ type: "terminal.mouse", action, button, column, row, modifiers }));
  }

  wheel(direction: "up" | "down", count: number, column: number, row: number): void {
    this.input.push(() => {
      // さかのぼれる行がある画面で回すと、見ている全員の表示位置が動く。全画面アプリが終わったのを、ページがまだ知らないとき。
      if ((this.hist ?? 0) > 0) return;
      this.wheeledAt = performance.now();
      for (let i = 0; i < count; i++) void this.send({ type: "terminal.scroll", direction, lines: 1, source: "wheel", column, row });
    });
  }

  /**
   * `recent` は「さかのぼれる行 + いまの画面」を、末尾の空行を省いて返す。同じ形式で読んだ `visible` の行数を引くと、
   * 画面より上だけになる（形式をそろえること。`text` は末尾に改行がつき、`ansi` はつかない）。
   */
  async history(from: number, count: number): Promise<{ from: number; rows: string[] }> {
    const { run, paneId } = this.options;
    const total = async (): Promise<number> => parseHistoryRows((await run(["pane", "get", paneId])).stdout) ?? 0;
    // 行数と中身は別の命令で読むので、流れている最中は番号がずれる。前後の行数が同じになるまで 3 回まで読み直す。
    // それでもそろわなければ最後に読んだものを返す（画面の側でも、中身を照らし合わせてずれを直す）。
    let hist = await total();
    let above: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (from >= hist) return { from, rows: [] };
      const lines = Math.min(HERDR_READ_LIMIT, hist - from + (this.observedSize ?? this.size).rows + 50);
      const read = (source: string, ...extra: string[]): Promise<HerdrCommandResult> =>
        run(["pane", "read", paneId, "--source", source, ...extra, "--format", "ansi"]);
      const [recent, visible] = await Promise.all([read("recent", "--lines", String(lines)), read("visible")]);
      if (recent.exitCode !== 0 || visible.exitCode !== 0) return { from, rows: [] };
      const all = recent.stdout.split("\n");
      above = all.slice(0, Math.max(0, all.length - visible.stdout.split("\n").length));
      const after = await total();
      const still = after === hist;
      hist = after;
      if (still) break;
    }
    // 読めた範囲と、頼まれた範囲の重なりだけを返す。
    const first = hist - above.length;
    const start = Math.max(first, from, 0);
    const rows = above.slice(start - first, Math.max(start, from + count) - first).map((row) => row.replace(/\r$/, ""));
    return { from: rows.length > 0 ? start : from, rows };
  }

  holdInput(on: boolean): Promise<void> {
    return this.input.hold(on);
  }

  /** 読むのは止めない（止めると、古い画面がパイプに 100KB 以上たまり、空いてから順に出てくる）。届いた画面を捨てる。 */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    if (this.stale) this.redraw();
  }

  async close(): Promise<void> {
    if (!this.done) await this.input.flush();
    if (this.done) return;
    this.finish();
    await this.release(this.child);
  }

  // ---- 画面 ----

  private start(mode: "control" | "observe", take = false): void {
    const { herdrPath, herdrSession, paneId } = this.options;
    const size = mode === "observe" ? this.observedSize ?? this.size : this.size;
    this.observing = mode === "observe";
    const child = spawn(herdrPath, [
      "--session", herdrSession, "terminal", "session", mode, paneId,
      "--cols", String(size.cols), "--rows", String(size.rows), ...(take ? ["--takeover"] : []),
    ], { env: herdrChildEnv(), stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    const splitter = new NdjsonLineSplitter();
    child.stdout.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => { if (this.child === child && !this.done) this.receive(line.toString("utf8")); });
    });
    let trouble = "";
    child.stderr.on("data", (chunk: Buffer) => { trouble = (trouble + chunk.toString("utf8")).slice(-400); });
    child.stdin.on("error", () => { /* 終わりは exit で受ける。 */ });
    child.once("error", (error) => { trouble = String(error); void this.childEnded(child, trouble); });
    child.once("exit", () => { void this.childEnded(child, trouble.trim()); });
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!object(message)) return;
    if (message["type"] === "terminal.frame" && typeof message["bytes"] === "string") {
      this.reattached = 0;
      if (this.replaced) {
        this.replaced = false;
        this.input.clear();
      }
      this.input.connect();
      this.foregroundWatch.screenChanged();
      const full = message["full"] === true;
      // 差分は前の画面の上に描くもの。1 枚でも捨てたら、次の全画面までは出せない。
      if (this.paused || (this.stale && !full)) {
        this.stale = true;
        return;
      }
      this.stale = false;
      this.options.events.frame({
        full,
        w: typeof message["width"] === "number" ? message["width"] : this.size.cols,
        h: typeof message["height"] === "number" ? message["height"] : this.size.rows,
        d: Buffer.from(message["bytes"], "base64").toString("utf8"),
        readOnly: this.observing,
      });
      return;
    }
    if (message["type"] !== "terminal.closed") return;
    const reason = typeof message["reason"] === "string" ? message["reason"] : "";
    if (/\bexited$/.test(reason)) {
      this.end("exited");
    } else if (!this.observing && /already has an attached client|taken over/.test(reason)) {
      void this.observe();
    } else if (/not found/.test(reason)) {
      this.end("gone");
    }
    // ほかの理由は、子の終了（childEnded）で確かめる。
  }

  /** 全画面をもらい直す。同じ大きさをもう 1 度伝えると送ってくる（見るだけの接続と、返事が無いときは、つなぎ直す）。 */
  private redraw(): void {
    void this.send({ type: "terminal.resize", cols: this.size.cols, rows: this.size.rows });
    if (this.redrawTimer !== null) clearTimeout(this.redrawTimer);
    this.redrawTimer = setTimeout(() => {
      this.redrawTimer = null;
      if (this.done || this.paused || !this.stale || this.child === null) return;
      this.restart();
    }, this.observing ? 0 : REDRAW_WAIT_MS);
  }

  private restart(): void {
    const previous = this.child;
    this.input.disconnect();
    this.start(this.observing ? "observe" : "control", !this.observing);
    void this.release(previous);
  }

  /** 操作はほかの画面のもの。見るだけで続ける。大きさは、操作している側の実際の大きさに合わせる。 */
  private async observe(): Promise<void> {
    const previous = this.child;
    this.child = null;
    this.observing = true;
    this.input.clear();
    this.input.connect();
    void this.release(previous);
    this.observedSize = await this.readPaneSize();
    if (this.done) return;
    this.start("observe");
    this.sizeTimer ??= setInterval(() => { void this.followSize(); }, OBSERVED_SIZE_MS);
  }

  /** 操作している側が大きさを変えていたら、合わせて見直す（見る側には知らせが来ない）。 */
  private async followSize(): Promise<void> {
    const size = await this.readPaneSize();
    const before = this.observedSize;
    if (this.done || !this.observing || size === null || (size.cols === before?.cols && size.rows === before.rows)) return;
    this.observedSize = size;
    this.restart();
  }

  private async readPaneSize(): Promise<TerminalSize | null> {
    if (this.shellPid === null) await this.readForeground();
    return this.shellPid === null ? null : (this.options.readSize ?? readTtySize)(this.shellPid);
  }

  /** 子が終わった。pane がまだあれば（herdr の入れ替え・取りこぼし）つなぎ直し、無くなっていれば終わりを知らせる。 */
  private async childEnded(child: ChildProcess, trouble: string): Promise<void> {
    if (this.done || this.child !== child) return;
    this.child = null;
    this.input.disconnect();
    const { shellPid } = this;
    if (trouble.length > 0) this.log(trouble);
    while (++this.reattached <= REATTACH_LIMIT) {
      await sleep(this.reattached === 1 ? 50 : this.reattached * 200);
      if (this.done) return;
      const asked = await this.options.run(["pane", "get", this.options.paneId]).catch(() => null);
      if (this.done) return;
      const pane = parseHerdrPane(asked?.stdout ?? "");
      if (pane !== null && this.options.owns(pane)) {
        const now = await this.readForeground();
        if (this.done) return;
        // herdr を入れ替えると、中のプログラムは終わり、同じフォルダの新しいシェルになっている。同じだと言い切れなければ、
        // 入れ替わったとみなす。
        this.replaced ||= now === null || now !== shellPid;
        if (this.subscription === null) this.subscribe();
        this.start(this.observing ? "observe" : "control");
        return;
      }
      if (pane !== null || herdrErrorCode(asked?.stderr ?? "") === "pane_not_found") break;
      // herdr が答えない（入れ替えの途中など）。戻るのを待つ。
    }
    this.end("gone");
  }

  /** 書けたか。子が終わっていれば、その知らせより先に、書けないことで分かる。 */
  private send(message: Json): Promise<boolean> {
    const stdin = this.child?.stdin;
    if (this.observing) return Promise.resolve(true);
    if (stdin?.writable !== true) return Promise.resolve(false);
    return new Promise((resolve) => { stdin.write(JSON.stringify(message) + "\n", (error) => resolve(!error)); });
  }

  // ---- 状態 ----

  /** 履歴の行数は、変わるたびに herdr が知らせてくれる。 */
  private subscribe(): void {
    const socketPath = this.options.socketPath !== undefined
      ? this.options.socketPath : herdrSessionSocketPath(this.options.herdrSession);
    if (socketPath === null) return;
    const socket = createConnection(socketPath);
    this.subscription = socket;
    const splitter = new NdjsonLineSplitter();
    socket.on("connect", () => {
      socket.write(JSON.stringify({
        id: SUBSCRIBE_ID, method: "events.subscribe",
        params: { subscriptions: [{ type: "pane.scroll_changed", pane_id: this.options.paneId }] },
      }) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        try {
          const event = JSON.parse(line.toString("utf8")) as unknown;
          if (!object(event)) return;
          // 知らせが来るのは、この返事より後の変化だけ。つないだ直後に大きさが変わって動いた分を、ここで読み直す。
          if (event["id"] === SUBSCRIBE_ID) { void this.readHistoryRows(); return; }
          const data = event["event"] === "pane.scroll_changed" ? event["data"] : null;
          const scroll = object(data) ? data["scroll"] : null;
          if (!object(scroll) || typeof scroll["max_offset_from_bottom"] !== "number") return;
          this.updateHist(scroll["max_offset_from_bottom"]);
          const up = scroll["offset_from_bottom"];
          if (typeof up === "number" && up > 0 && performance.now() - this.wheeledAt < WHEEL_WINDOW_MS) {
            // 行き違いで動かしてしまった表示位置を戻す。
            void this.send({ type: "terminal.scroll", direction: "down", lines: up, source: "wheel", column: 0, row: 0 });
          }
        } catch {
          // 読めない知らせは飛ばす。行数は次の知らせか、画面が変わった後の読み取りで追いつく。
        }
      });
    });
    const lost = (): void => { if (this.subscription === socket) this.subscription = null; socket.destroy(); };
    socket.on("error", lost);
    socket.on("close", lost);
  }

  private async readHistoryRows(): Promise<void> {
    const result = await this.options.run(["pane", "get", this.options.paneId]).catch(() => null);
    this.updateHist((result === null ? null : parseHistoryRows(result.stdout)) ?? this.hist ?? 0);
  }

  private updateHist(hist: number): void {
    this.hist = hist;
    this.emitState();
  }

  /** 返り値は、pane の最初のプロセスの pid（読めなければ null）。 */
  private async readForeground(): Promise<number | null> {
    const result = await this.options.run(["pane", "process-info", "--pane", this.options.paneId]).catch(() => null);
    const { names, shellPid } = parseHerdrForeground(result?.stdout ?? "");
    this.shellPid = shellPid ?? this.shellPid;
    // プログラムが入れ替わる瞬間は空で返ることがある。前の値のままにする。
    if (names.length > 0) this.foreground = describeForeground(names);
    this.foregroundRead = true;
    this.emitState();
    return shellPid;
  }

  /** 行数と前面のプログラムの両方を読んでから、変わったときだけ知らせる。 */
  private emitState(): void {
    if (this.done || this.hist === null || !this.foregroundRead) return;
    const state: TerminalState = { hist: this.hist, max: HERDR_READ_LIMIT, ...this.foreground };
    const key = JSON.stringify(state);
    if (key === this.lastState) return;
    this.lastState = key;
    this.options.events.state(state);
  }

  // ---- 終わり ----

  private end(reason: "exited" | "gone"): void {
    if (this.done) return;
    this.finish();
    void this.release(this.child);
    this.options.events.closed(reason);
  }

  private finish(): void {
    this.done = true;
    this.input.disconnect();
    this.input.clear();
    this.foregroundWatch.stop();
    if (this.sizeTimer !== null) clearInterval(this.sizeTimer);
    if (this.redrawTimer !== null) clearTimeout(this.redrawTimer);
    this.subscription?.destroy();
    this.subscription = null;
  }

  /** 操作の接続は標準入力を閉じれば離れる。見るだけの接続は、閉じても終わらないので止める。 */
  private async release(child: ChildProcess | null): Promise<void> {
    if (child === null || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    child.stdin?.end();
    if (this.observing) child.kill();
    if (await Promise.race([exited.then(() => true), sleep(1_000).then(() => false)])) return;
    child.kill("SIGKILL");
  }

  private reason(result: HerdrCommandResult): string {
    return (result.stderr || result.stdout).trim().slice(0, 200) || String(result.exitCode);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}
