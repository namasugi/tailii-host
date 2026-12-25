// foregroundWatch.ts — 前面のプログラムを、いつ読み直すか。
//
// 始まりと終わりは知らせてもらえないので、画面が変わった後に読む。変わり続けている間は間引き、終わりは必ず 1 回読む。

const BUSY_MS = 1_000;
/** 打った直後だけ細かく読む。 */
const TYPING_MS = 120;
const TYPING_WINDOW_MS = 2_000;

export class ForegroundWatch {
  private timer: NodeJS.Timeout | null = null;
  private readAt = -Infinity;
  private typedAt = -Infinity;

  constructor(private readonly read: () => void) {}

  typed(): void {
    this.typedAt = performance.now();
  }

  screenChanged(): void {
    if (this.timer !== null) return;
    const now = performance.now();
    const interval = now - this.typedAt < TYPING_WINDOW_MS ? TYPING_MS : BUSY_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.readAt = performance.now();
      this.read();
    }, Math.max(TYPING_MS, this.readAt + interval - now));
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
