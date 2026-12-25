// terminalInputQueue.ts — 端末 1 つへ送る操作の列（docs/web-terminal.md 8.2・8.3・8.7）。
//
// 打った順に、送ってよい間だけ送る。待たせるのは、つなぐ途中と切れてつなぎ直している間・hub が会話へ打ち込んでいる間・
// Codex への Enter の手前。途中だけが落ちると欠けた命令が実行されるので、捨てるときは待っている分をまとめて捨てる。
import { sleep } from "../shared/sleep.js";

/**
 * Codex は、文字の直後に届いた Enter を、貼り付けた文の中の改行とみなす（0.180.0 で実測: 100ms 後でも改行、125ms 後なら送信）。
 * 打った文字と Enter がまとまって届いても送信になるように、間を空けて送る。
 */
const CODEX_ENTER_GAP_MS = 150;
/** 離れるとき、待っている分を送り終えるのを待つ上限。 */
const FLUSH_WAIT_MS = 2_000;

/** 打った文字と、送信になる Enter だけを見分ける。 */
export type InputKind = "text" | "enter" | "other";

interface Waiting {
  kind: InputKind;
  /** 時間のかかるものは、届くまでの約束を返す。その間、次は待たせる。つなぎ先がもう終わっていて渡せなかったら false。 */
  send: () => void | Promise<boolean | void>;
  /** 1 回で送る、名前つきのキー。 */
  names?: string[];
}

export class TerminalInputQueue {
  private waiting: Waiting[] = [];
  private open = false;
  private held = false;
  private sending: Promise<void> | null = null;
  /** 切れるたびに増える。 */
  private connection = 0;
  /** 最後に文字が届いた時刻。 */
  private textAt = -Infinity;
  private enterTimer: NodeJS.Timeout | null = null;

  /** `maybeCodex` は、前面が Codex か、まだ分からないか。 */
  constructor(private readonly options: { maybeCodex: () => boolean; log: (message: string) => void }) {}

  push(send: Waiting["send"], kind: InputKind = "other"): void {
    this.waiting.push({ kind, send });
    this.deliver();
  }

  /** 名前つきのキー。1 回ずつ時間がかかるので、続けて待っている分は 1 回にまとめる。 */
  pushKeys(names: readonly string[], send: (names: readonly string[]) => Promise<void>): void {
    const last = this.waiting.at(-1)?.names;
    if (last !== undefined) {
      last.push(...names);
      return;
    }
    const mine = [...names];
    this.waiting.push({ kind: "other", names: mine, send: () => send(mine) });
    this.deliver();
  }

  /** 端末が受け取れるか。始めは受け取れない。 */
  get connected(): boolean {
    return this.open;
  }

  connect(): void {
    this.open = true;
    this.deliver();
  }

  disconnect(): void {
    this.open = false;
    this.connection++;
  }

  /** hub が打ち込んでいる間は止める。返すのは、送り始めていた分が届くまで。 */
  hold(on: boolean): Promise<void> {
    this.held = on;
    this.deliver();
    return this.sending ?? Promise.resolve();
  }

  clear(): void {
    this.waiting = [];
    if (this.enterTimer !== null) clearTimeout(this.enterTimer);
    this.enterTimer = null;
  }

  /** 送り終えるまで待つ。待ちきれなければ、残りを捨てる（hub の打ち込みの途中に混ぜると、送る文が壊れる）。 */
  async flush(): Promise<void> {
    const until = performance.now() + FLUSH_WAIT_MS;
    while ((this.waiting.length > 0 || this.sending !== null) && performance.now() < until) await sleep(10);
    this.clear();
  }

  private deliver(): void {
    while (this.open && !this.held && this.sending === null && this.enterTimer === null) {
      const next = this.waiting[0];
      if (next === undefined) return;
      const wait = next.kind === "enter" ? this.textAt + CODEX_ENTER_GAP_MS - performance.now() : 0;
      if (wait > 0 && this.options.maybeCodex()) {
        this.enterTimer = setTimeout(() => {
          this.enterTimer = null;
          this.deliver();
        }, wait);
        return;
      }
      this.waiting.shift();
      const { connection } = this;
      const sent = next.send();
      if (next.kind === "text") this.textAt = performance.now();
      if (sent === undefined) continue;
      this.sending = sent
        .catch((error: unknown) => { this.options.log(`端末へ送れませんでした: ${String(error)}`); })
        .then((given) => {
          this.sending = null;
          if (next.kind === "text") this.textAt = performance.now();
          if (given === false) {
            this.waiting.unshift(next);
            // 前の接続のことが遅れて分かったのなら、いまの接続は止めない。
            if (connection === this.connection) this.open = false;
          }
          this.deliver();
        });
    }
  }
}
