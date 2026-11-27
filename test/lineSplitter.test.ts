// lineSplitter.test.ts — NDJSON 行の区切り

import { describe, expect, test } from "vitest";
import { PassThrough } from "node:stream";
import { NdjsonLineSplitter, readLfLines, readStreamLfLines } from "../src/shared/lineSplitter.js";

function collect(chunks: string[]): { lines: string[]; pending: number } {
  const splitter = new NdjsonLineSplitter();
  const lines: string[] = [];
  for (const chunk of chunks) splitter.push(Buffer.from(chunk, "utf8"), (line) => lines.push(line.toString("utf8")));
  return { lines, pending: splitter.pendingBytes };
}

describe("NdjsonLineSplitter", () => {
  test("1 chunk 内の複数行と、chunk をまたぐ行を順に区切る", () => {
    expect(collect(['{"a":1}\n{"b"', ':2}\n{"c":3}\n'])).toEqual({
      lines: ['{"a":1}', '{"b":2}', '{"c":3}'], pending: 0,
    });
  });

  test("改行の無い末尾は改行が届くまで保持する", () => {
    expect(collect(['{"a":1}\n{"b":'])).toEqual({ lines: ['{"a":1}'], pending: 5 });
  });

  test("多数の小さな chunk に分かれた長い行（マルチバイト含む）を 1 行に戻す", () => {
    const line = JSON.stringify({ text: "長".repeat(50_000) });
    const bytes = Buffer.from(line + "\n", "utf8");
    const splitter = new NdjsonLineSplitter();
    const lines: string[] = [];
    // macOS の Unix socket 相当の 8KB 単位（マルチバイト文字の途中でも切る）。
    for (let offset = 0; offset < bytes.length; offset += 8_192) {
      splitter.push(bytes.subarray(offset, offset + 8_192), (out) => lines.push(out.toString("utf8")));
    }
    expect(lines).toEqual([line]);
    expect(splitter.pendingBytes).toBe(0);
  });

  test("空行もそのまま渡す（呼び出し側の不正行破棄に任せる）", () => {
    expect(collect(["\n\n{}\n"]).lines).toEqual(["", "", "{}"]);
  });
});

describe("readLfLines", () => {
  async function* chunks(...values: (string | Buffer)[]) { yield* values; }
  const collect = async (input: AsyncIterable<string | Buffer>) => {
    const lines: string[] = [];
    for await (const line of readLfLines(input)) lines.push(line);
    return lines;
  };

  test("U+2028 / U+2029 では行を割らない（node:readline は割る）", async () => {
    const line = '{"prompt":"一行目\u2028二行目\u2029三行目"}';
    expect(await collect(chunks(Buffer.from(`${line}\n{"b":1}\n`, "utf8")))).toEqual([line, '{"b":1}']);
  });

  test("文字列の chunk と、改行の無い末尾の行も返す", async () => {
    expect(await collect(chunks('{"a":', '1}\n{"b"', ":2}"))).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe("readStreamLfLines", () => {
  test("書いた順に行を返し、U+2028 では割らず、末尾の改行の無い行は終わりで返す", async () => {
    const input = new PassThrough();
    const lines = readStreamLfLines(input);
    input.write('{"a":"x\u2028y"}\n{"b"');
    expect(await lines.next()).toEqual({ value: '{"a":"x\u2028y"}', done: false });
    input.end(":2}");
    expect(await lines.next()).toEqual({ value: '{"b":2}', done: false });
    expect(await lines.next()).toEqual({ value: undefined, done: true });
  });
});

