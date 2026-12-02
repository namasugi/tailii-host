// lineSplitter.ts
// tailii (TS host) — socket の chunk 列を NDJSON の行に区切る。

import type { Readable } from "node:stream";

/**
 * 受信 chunk を改行で区切り、完結した行を順に渡す。未完の行は断片のまま持ち、改行が届いた
 * ときに 1 回だけ連結する。chunk ごとに未完の行全体を連結し直すと、macOS の Unix socket
 * （受信バッファ 8KB）では数MBの行で二乗のコピーになる（8MiB の 1 行の受信に約 8 秒を実測）。
 */
export class NdjsonLineSplitter {
  private parts: Buffer[] = [];
  private bytes = 0;

  /** chunk を取り込み、完結した行（改行を含まない）ごとに `onLine` を呼ぶ。 */
  push(chunk: Buffer, onLine: (line: Buffer) => void): void {
    let offset = 0;
    let nl = chunk.indexOf(0x0a);
    while (nl >= 0) {
      const suffix = chunk.subarray(offset, nl);
      let line = suffix;
      if (this.bytes > 0) {
        this.parts.push(suffix);
        line = Buffer.concat(this.parts, this.bytes + suffix.length);
        this.parts = [];
        this.bytes = 0;
      }
      offset = nl + 1;
      onLine(line);
      nl = chunk.indexOf(0x0a, offset);
    }
    if (offset < chunk.length) {
      const rest = chunk.subarray(offset);
      this.parts.push(rest);
      this.bytes += rest.length;
    }
  }

  /** 改行の届かないまま終わった行を取り出す（無ければ undefined）。 */
  flush(): Buffer | undefined {
    if (this.bytes === 0) return undefined;
    const line = Buffer.concat(this.parts, this.bytes);
    this.parts = [];
    this.bytes = 0;
    return line;
  }

  /** 改行待ちの未完の行のバイト数。 */
  get pendingBytes(): number {
    return this.bytes;
  }
}

/**
 * 入力を LF だけで区切った行（UTF-8 の文字列）として順に返す。末尾の改行の無い行も返す。
 *
 * `node:readline` は LF・CR に加えて U+2028 / U+2029 でも行を割る（Node 24 で実測）。JSON の文字列の中には
 * この 2 文字が生のまま入りうる（Swift の JSONEncoder・JS の JSON.stringify はどちらもエスケープしない）ので、
 * readline で NDJSON を読むと 1 行が途中で割れ、両方の断片が壊れた JSON として捨てられていた
 * （内容に U+2028 を含むタスク登録が、エンジンに黙って捨てられて応答が返らなかった）。
 */
export async function* readLfLines(input: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  const splitter = new NdjsonLineSplitter();
  const ready: Buffer[] = [];
  for await (const chunk of input) {
    splitter.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk, (line) => { ready.push(line); });
    for (const line of ready.splice(0)) yield line.toString("utf8");
  }
  const rest = splitter.flush();
  if (rest !== undefined) yield rest.toString("utf8");
}

/**
 * ストリームを LF だけで区切った行として読む（`node:readline` の代わり。U+2028 / U+2029 では割らない）。
 * `data` が届いたその場で待っている読み手へ行を渡す（readline と同じ間合い）。`for await (const chunk of stream)` は
 * `readable` を待つので 1 拍遅れ、hub から届く通知との前後が変わる。
 */
export function readStreamLfLines(stream: Readable): AsyncIterableIterator<string> {
  const splitter = new NdjsonLineSplitter();
  const lines: string[] = [];
  let head = 0;
  let ended = false;
  let failure: unknown;
  let waiter: { resolve: (result: IteratorResult<string>) => void; reject: (error: unknown) => void } | undefined;
  const settle = (): void => {
    if (waiter === undefined) return;
    const { resolve, reject } = waiter;
    if (head < lines.length) {
      waiter = undefined;
      const value = lines[head++]!;
      if (head === lines.length) { lines.length = 0; head = 0; }
      resolve({ value, done: false });
    } else if (failure !== undefined) {
      waiter = undefined;
      reject(failure);
    } else if (ended) {
      waiter = undefined;
      resolve({ value: undefined, done: true });
    }
  };
  const onData = (chunk: Buffer | string): void => {
    splitter.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk, (line) => { lines.push(line.toString("utf8")); });
    settle();
  };
  const finish = (): void => {
    if (ended) return;
    ended = true;
    const rest = splitter.flush();
    if (rest !== undefined) lines.push(rest.toString("utf8"));
    detach();
    settle();
  };
  const onError = (error: unknown): void => { failure = error; finish(); };
  const detach = (): void => {
    stream.off("data", onData);
    stream.off("end", finish);
    stream.off("close", finish);
    stream.off("error", onError);
  };
  stream.on("data", onData);
  stream.on("end", finish);
  stream.on("close", finish);
  stream.on("error", onError);
  return {
    next: () => new Promise<IteratorResult<string>>((resolve, reject) => {
      waiter = { resolve, reject };
      settle();
    }),
    return: async () => {
      // 読み手が抜けたら購読だけを外す（readline の close と同じく入力のストリームは閉じない）。
      ended = true;
      detach();
      return { value: undefined, done: true };
    },
    [Symbol.asyncIterator]() { return this; },
  };
}

