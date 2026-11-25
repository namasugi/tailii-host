// shared/execActive.ts
// tailii (TS host) — イベントループが動いていた時間だけを数えて時間切れにする execFile。
//
// execFile の `timeout` は起動からの実時間で発火する。engine が同期処理（接続直後の一覧の読み取りなど）で数秒止まると、
// 止まりが明けた最初のタイマーで、とっくに終わっている子を「時間切れ」として殺し、標準出力を捨てる:
// - 出力がパイプに収まらない子（`ps -A` の約 500KB）は、書き出しの途中で殺されて失敗になる
// - 出力が小さい子は終了済みなので、「成功・標準出力は空」になる（読む前に execFile が捨てる）
// どちらも子のせいではない（回線の切り替えで立ち上がった engine の peer 判定が「プロセスの一覧を読めませんでした」に
// なっていた）。ここでは、ループが止まっていた区間を時間切れに数えず、止まりが明けた直後の回では殺さない。
// 殺すときも標準出力は捨てない（終了済みの子なら、そのまま成功として全文を返す）。
//
// host の非同期の execFile はすべてここを通す（`test/execActive.test.ts` が node:child_process の execFile の
// 直接の利用を止める）。呼び出しの形は execFile と同じで、stdout / stderr は文字列。時間切れのエラーも execFile と
// 同じ形（`killed: true`・`signal: "SIGTERM"`・`code: null`）。

import { execFile, type ChildProcess, type ExecFileException, type ExecFileOptions } from "node:child_process";

export interface ExecActiveOptions extends Omit<ExecFileOptions, "timeout" | "encoding"> {
  /** ループが動いていた時間の合計がこれに達したら `killSignal`（既定 SIGTERM）で止める。0 / 省略は無期限。 */
  timeout?: number;
  encoding?: BufferEncoding;
  /** ループの止まりに関係なく止める実時間の上限（既定は timeout の 4 倍）。 */
  hardLimitMs?: number;
  /** 経過を数える間隔（既定は timeout の 1/10 を 10〜100ms に収めたもの。テスト用）。 */
  tickMs?: number;
}

export type ExecActiveCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;

/** `execFile(file, args, options, callback)` の置き換え。 */
export function execFileActive(
  file: string,
  args: readonly string[],
  options: ExecActiveOptions,
  callback: ExecActiveCallback,
): ChildProcess {
  const { timeout, hardLimitMs, tickMs, ...execOptions } = options;
  let finished = false;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const child = execFile(file, args, { encoding: "utf8", ...execOptions }, (error, stdout, stderr) => {
    finished = true;
    if (timer !== undefined) clearInterval(timer);
    // execFile と同じく、時間切れで止めた回の失敗は `killed: true`（子が先に終わっていて kill が届かなかったときも）。
    if (error !== null && timedOut) error.killed = true;
    callback(error, String(stdout ?? ""), String(stderr ?? ""));
  });
  if (!finished && timeout !== undefined && timeout > 0) {
    // 間隔は時間切れの 1/10（10〜100ms）。短い時間切れが 1 間隔分に丸められて延びないようにする。
    const tick = tickMs ?? Math.min(100, Math.max(10, Math.floor(timeout / 10)));
    timer = watchActiveTime(timeout, hardLimitMs ?? timeout * 4, tick, () => {
      timedOut = true;
      child?.kill?.(execOptions.killSignal ?? "SIGTERM");
      // 本当の時間切れでは execFile と同じく標準出力・標準エラーを閉じる。孫（`sh` が起こした `sleep` など）が
      // パイプを開けたまま残ると、閉じない限り終わりを待ち続ける。それまでに読んだ分は callback に渡る。
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    });
  }
  return child;
}

/** `promisify(execFile)` の置き換え。失敗は execFile と同じく `stdout` / `stderr` を付けたエラーで reject する。 */
export function execFileActiveAsync(
  file: string,
  args: readonly string[],
  options: ExecActiveOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileActive(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

/** ループが動いていた時間が `timeoutMs` に達したら（または実時間が `hardLimitMs` に達したら）`onTimeout` を 1 回呼ぶ。 */
function watchActiveTime(timeoutMs: number, hardLimitMs: number, tickMs: number, onTimeout: () => void): NodeJS.Timeout {
  // 単調な時計で数える（execFile の `timeout` と同じ）。壁時計は時刻合わせで前後に跳ぶ。
  const startedAt = performance.now();
  let last = startedAt;
  let active = 0;
  let stopNext = false;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    // 間隔の 2 倍を超えて遅れた回は、ループが止まっていた。その間に溜まった出力と終了はこの後に読むので、
    // この回では止めず、数えるのも 2 間隔分までにする。
    const stalled = gap > tickMs * 2;
    active += Math.min(gap, tickMs * 2);
    if (stopNext || (!stalled && active >= timeoutMs)) {
      clearInterval(timer);
      onTimeout();
      return;
    }
    // 止まり明けの回で時間切れに達したとき・実時間の上限に達したときは、次の回で止める（間に 1 回、溜まった出力と
    // 終了を読む機会を残す）。ループがずっと遅く毎回が止まり明けになっても、時間切れから 1 回遅れで止まる。
    if (active >= timeoutMs || now - startedAt >= hardLimitMs) stopNext = true;
  }, tickMs);
  return timer;
}
