// terminalConnection.ts — ページ 1 つ分のターミナルの状態（タブ・今のタブ・送る順番・流す量）。
import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "../shared/paths.js";
import type { ConversationHold, ConversationHoldOptions } from "./conversationHold.js";
import {
  clampTerminalSize,
  CONVERSATION_TAB_ID,
  decodeTerminalMessage,
  type TerminalClientMessage,
  type TerminalErrorCode,
  type TerminalServerMessage,
  type TerminalSize,
} from "./terminalProtocol.js";
import { TerminalError, type TerminalAttachment, type TerminalHost, type TerminalTarget } from "./terminalHost.js";

/**
 * 返事（`ack`）の無い画面がこれを超えたら、途中の画面を飛ばす。遅い回線の途中に古い画面がたまらないので、
 * 流れ続ける出力を止めたとき、止まった画面がすぐ見える。スマホの 1 画面は色つきでも 5KB ほどで、
 * 往復 100ms の回線でも毎秒 30 枚は通る。
 */
const MAX_UNACKNOWLEDGED_BYTES = 16 * 1024;

interface CurrentTab {
  target: TerminalTarget;
  attachment: TerminalAttachment;
  /** 会話の端末だけ。 */
  hold: Pick<ConversationHold, "typed" | "close"> | null;
  /** hub が会話へ打ち込んでいる。 */
  paused: boolean;
}

/** タブを替えている間は待たせる、端末への入力。 */
type InputMessage = Extract<TerminalClientMessage, { t: "text" | "paste" | "key" | "mouse" | "wheel" | "resize" }>;

export class TerminalConnection {
  private cwd: string | null = null;
  private session: string | undefined;
  private agySessionId: string | undefined;
  private size: TerminalSize = { cols: 80, rows: 24 };
  private targets: TerminalTarget[] = [];
  private readonly titles = new Map<string, string>();
  private current: CurrentTab | null = null;
  private lastTabs = "";
  private closing: Promise<void> | null = null;
  /** 並んでいた操作が済み、端末から離れるところ。 */
  private closed = false;
  /** タブに関わる操作は 1 つずつ。その間に届いた入力も、この列の後ろに並ぶ。 */
  private work: Promise<void> = Promise.resolve();
  private working = 0;
  private sequence = 0;
  private unacknowledged: { i: number; bytes: number }[] = [];
  private unacknowledgedBytes = 0;

  constructor(private readonly options: {
    host: TerminalHost;
    send: (message: TerminalServerMessage) => void;
    /** 会話の端末を開いたことを hub へ伝える。 */
    holdConversation?: (options: ConversationHoldOptions) => Pick<ConversationHold, "typed" | "close">;
    log?: (message: string) => void;
  }) {}

  receive(line: string): void {
    if (this.closing !== null || line.trim().length === 0) return;
    const message = decodeTerminalMessage(line);
    if (message === null) return;
    if (message === "invalid") {
      this.fail("bad_request", "読めない操作です。");
      return;
    }
    if (message.t === "ping") {
      this.options.send({ t: "pong", i: message.i });
      return;
    }
    if (message.t === "ack") {
      this.acknowledge(message.i);
      return;
    }
    if (message.t !== "open" && this.cwd === null) {
      this.fail("bad_request", "まだ開いていません。");
      return;
    }
    switch (message.t) {
      case "open": {
        if (this.cwd !== null) {
          this.fail("bad_request", "もう開いています。");
          return;
        }
        this.cwd = path.resolve(expandTilde(message.cwd));
        this.session = message.session;
        this.agySessionId = message.agySessionId;
        this.run(() => this.open(message));
        return;
      }
      case "select":
        this.run(() => this.select(message.tab, message, message.take));
        return;
      case "new":
        this.run(() => this.create(message));
        return;
      case "end":
        this.run(() => this.endTab(message.tab));
        return;
      case "history":
        void this.history(message.from, message.count);
        return;
      default:
        if (this.working > 0) this.run(async () => { this.input(message); });
        else this.input(message);
    }
  }

  /** 並んでいる操作と、送り残した文字を届けてから離れる。何度呼んでも、同じ終わりを待つ。 */
  close(): Promise<void> {
    return this.closing ??= this.work.then(() => {
      this.closed = true;
      return this.detach();
    });
  }

  // ---- タブ ----

  private async open(message: Extract<TerminalClientMessage, { t: "open" }>): Promise<void> {
    await this.refresh(message.resume ? message.tab : undefined, message.openAgy === true);
    if (this.agySessionId !== undefined && message.tab === CONVERSATION_TAB_ID && this.find(message.tab) === undefined) {
      this.sendTabs();
      throw new TerminalError("backend_failed", "Antigravity の会話端末を開けませんでした。");
    }
    if (message.resume && message.tab !== undefined && this.find(message.tab) === undefined) {
      this.sendTabs();
      this.options.send({ t: "closed", tab: message.tab, reason: "gone" });
      return;
    }
    const target = (message.tab === undefined ? undefined : this.find(message.tab)) ?? this.targets[0];
    if (target === undefined) await this.create(message);
    else await this.show(target, message, false);
    void this.readTitles();
  }

  private async select(id: string, size: TerminalSize, take: boolean): Promise<void> {
    if (this.current?.target.id === id && !take) {
      this.resize(size);
      return;
    }
    if (this.find(id) === undefined) await this.refresh(id);
    const target = this.find(id);
    if (target === undefined) {
      // Antigravity の会話端末が消えたとき、切替前のシェルに打鍵を流さない。
      if (this.agySessionId !== undefined) await this.detach();
      this.sendTabs();
      this.options.send({ t: "closed", tab: id, reason: "gone" });
      return;
    }
    await this.show(target, size, take);
  }

  private async create(size: TerminalSize): Promise<void> {
    const cwd = this.cwd!;
    if (!isFolder(cwd)) throw new TerminalError("cwd_missing", `フォルダがありません: ${cwd}`);
    const target = await this.options.host.createShell(cwd);
    this.targets.push(target);
    await this.show(target, size, false);
  }

  private async endTab(id: string): Promise<void> {
    const target = this.find(id);
    if (target === undefined || target.kind === "conversation") return;
    if (this.current?.target.id === id) await this.detach();
    try {
      await target.end();
    } catch (error) {
      // ページは、頼むと同時に一覧から外している。
      this.sendTabs(true);
      throw error;
    }
    this.targets = this.targets.filter((each) => each.id !== id);
    this.titles.delete(id);
    this.sendTabs();
  }

  private async show(target: TerminalTarget, size: TerminalSize, take: boolean): Promise<void> {
    await this.detach();
    // 閉じ始めていて、この後に届けるものも無ければ、つながない。
    if (this.closing !== null && this.working === 1) return;
    this.size = { cols: size.cols, rows: size.rows };
    const { id } = target;
    const mine = (): boolean => this.current?.target === target && !this.closed;
    const attachment = target.attach(clampTerminalSize(this.size, target.kind), {
      frame: (frame) => {
        if (!mine()) return;
        const i = ++this.sequence;
        this.options.send({
          t: "frame", i, tab: id, full: frame.full, w: frame.w, h: frame.h, d: frame.d, ...(frame.readOnly ? { ro: true } : {}),
        });
        this.unacknowledged.push({ i, bytes: frame.d.length });
        this.unacknowledgedBytes += frame.d.length;
        if (this.unacknowledgedBytes > MAX_UNACKNOWLEDGED_BYTES) this.current?.attachment.pause();
      },
      state: (state) => {
        if (!mine()) return;
        this.options.send({ t: "state", tab: id, ...state });
        this.titles.set(id, state.title);
        this.sendTabs();
      },
      closed: (reason) => {
        if (!mine()) return;
        this.current?.hold?.close();
        this.current = null;
        this.targets = this.targets.filter((each) => each !== target);
        this.titles.delete(id);
        this.options.send({ t: "closed", tab: id, reason });
        this.sendTabs();
      },
    }, take);
    const tab: CurrentTab = { target, attachment, hold: null, paused: false };
    this.current = tab;
    if (target.kind === "conversation" && this.session !== undefined) {
      tab.hold = this.options.holdConversation?.({ session: this.session, onPause: (paused) => this.pauseInput(tab, paused) }) ?? null;
    }
    this.sendTabs();
  }

  private async detach(): Promise<void> {
    const { current } = this;
    this.current = null;
    // 前のタブの分の返事を待って止まらないようにする。
    this.unacknowledged = [];
    this.unacknowledgedBytes = 0;
    if (current === null) return;
    // 待っている操作を届け終えるまでは、hub に打ち込ませない。
    await current.attachment.close();
    current.hold?.close();
  }

  private find(id: string): TerminalTarget | undefined {
    return this.targets.find((target) => target.id === id);
  }

  private async refresh(tab: string | undefined, openAgy = false): Promise<void> {
    const listed = await this.options.host.targets({
      cwd: this.cwd!, session: this.agySessionId === undefined ? this.session : undefined, tab,
    });
    if (this.agySessionId !== undefined && this.session !== undefined && this.closing === null) {
      try {
        const agy = await this.options.host.agyTarget?.(this.session, this.agySessionId, openAgy, () => this.closing === null);
        if (agy != null) listed.unshift(agy);
      } catch {
        // 会話の端末が開けないときも、作業フォルダのシェルは使える。
        this.log("Antigravity の会話端末の取得に失敗しました。");
      }
    }
    // つないでいるタブは、つないだときの相手のまま使う。
    this.targets = listed.map((target) => target.id === this.current?.target.id ? this.current.target : target);
  }

  /** 今のタブの名前は `state` で届く。ほかのタブの名前は、開いたときに 1 回だけ読む。 */
  private async readTitles(): Promise<void> {
    await Promise.all(this.targets.filter((target) => target.kind === "shell" && target !== this.current?.target).map(async (target) => {
      const title = await target.title().catch(() => "");
      if (this.find(target.id) === target && !this.titles.has(target.id)) this.titles.set(target.id, title);
    }));
    if (!this.closed) this.sendTabs();
  }

  private sendTabs(again = false): void {
    const message: TerminalServerMessage = {
      t: "tabs",
      list: this.targets.map(({ id, kind }) => ({ id, kind, title: this.titles.get(id) ?? "" })),
      current: this.current?.target.id ?? null,
    };
    const key = JSON.stringify(message);
    if (key === this.lastTabs && !again) return;
    this.lastTabs = key;
    this.options.send(message);
  }

  // ---- 入力と画面 ----

  private input(message: InputMessage): void {
    if (message.t === "resize") {
      this.resize(message);
      return;
    }
    if (this.current === null) return;
    const { attachment, hold } = this.current;
    if (message.t === "text" || message.t === "paste" || message.t === "key") hold?.typed();
    switch (message.t) {
      case "text": attachment.text(message.d); break;
      case "paste": attachment.paste(message.d); break;
      case "key": attachment.key(message.k, message.m, message.n); break;
      case "mouse": attachment.mouse(message.a, message.b, message.x, message.y, message.m); break;
      case "wheel": attachment.wheel(message.dir, message.n, message.x, message.y); break;
    }
  }

  /** hub が会話へ打ち込んでいる間は、入力を待たせておき、打ち終えてから順に渡す。 */
  private pauseInput(tab: CurrentTab, paused: boolean): Promise<void> {
    const settled = tab.attachment.holdInput(paused);
    if (paused !== tab.paused && !this.closed) this.options.send({ t: "hold", on: paused });
    tab.paused = paused;
    return settled;
  }

  private resize(size: TerminalSize): void {
    this.size = { cols: size.cols, rows: size.rows };
    if (this.current !== null) this.current.attachment.resize(clampTerminalSize(this.size, this.current.target.kind));
  }

  private async history(from: number, count: number): Promise<void> {
    const { current } = this;
    if (current === null) return;
    try {
      const got = await current.attachment.history(from, count);
      if (this.current === current && !this.closed) this.options.send({ t: "history", tab: current.target.id, ...got });
    } catch (error) {
      this.log(`履歴を読めませんでした: ${String(error)}`);
    }
  }

  private acknowledge(i: number): void {
    const before = this.unacknowledgedBytes;
    while (this.unacknowledged[0] !== undefined && this.unacknowledged[0].i <= i) {
      this.unacknowledgedBytes -= this.unacknowledged.shift()!.bytes;
    }
    if (before > MAX_UNACKNOWLEDGED_BYTES && this.unacknowledgedBytes <= MAX_UNACKNOWLEDGED_BYTES) this.current?.attachment.resume();
  }

  // ---- まわり ----

  private run(job: () => Promise<void>): void {
    this.working += 1;
    this.work = this.work.then(job).catch((error: unknown) => {
      if (error instanceof TerminalError) this.fail(error.code, error.message);
      else this.fail("backend_failed", String(error));
    }).finally(() => { this.working -= 1; });
  }

  private fail(code: TerminalErrorCode, message: string): void {
    this.log(message);
    if (!this.closed) this.options.send({ t: "error", code, message });
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

function isFolder(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
