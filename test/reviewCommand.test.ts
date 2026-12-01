import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runReviewCommand, type ReviewCardsRequest } from "../src/commands/reviewCommand.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

function ioFor(path: string, input?: string) {
  let out = "";
  let err = "";
  return {
    stdin: Object.assign(Readable.from(input === undefined ? [] : [input]), { isTTY: false }),
    stdout: new Writable({ write(chunk: Buffer, _, callback) { out += chunk.toString(); callback(); } }),
    stderr: new Writable({ write(chunk: Buffer, _, callback) { err += chunk.toString(); callback(); } }),
    cwd: "/workspace/example",
    environmentConversation: "s-env",
    codexThreadId: "thread-id",
    hubPath: () => path,
    output: () => out,
    errors: () => err,
  };
}

let directory: string | undefined;
let server: Server | undefined;
afterEach(async () => {
  if (server !== undefined) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  server = undefined;
  directory = undefined;
});

async function hub(respond: (request: ReviewCardsRequest) => object): Promise<string> {
  // macOS の Unix ソケットのパス長制限に収める。
  directory = await mkdtemp("/tmp/tailii-review-test-");
  const path = join(directory, "hub.sock");
  server = createServer((socket) => {
    const splitter = new NdjsonLineSplitter();
    socket.on("data", (chunk: Buffer) => splitter.push(chunk, (line) => {
      const request = JSON.parse(line.toString("utf8")) as ReviewCardsRequest;
      const unrelated = { type: "review_cards_response", v: 1, id: "other", ok: true };
      const reply = { type: "review_cards_response", v: 1, id: request.id, ...respond(request) };
      const bytes = Buffer.from(`${JSON.stringify(unrelated)}\n${JSON.stringify(reply)}\n`);
      // 文字が境界で割れても、LF が届くまで UTF-8 を解釈しない。
      const boundary = bytes.indexOf(0xe6) + 1 || 3;
      socket.write(bytes.subarray(0, boundary));
      socket.end(bytes.subarray(boundary));
    }));
  });
  const listening = server;
  await new Promise<void>((resolve, reject) => listening.once("error", reject).listen(path, resolve));
  return path;
}

describe("review CLI", () => {
  it("forwards put JSON and conversation hints, and writes a single correlated JSON response", async () => {
    const input = { cards: [{ kind: "text", title: "保存", ask: "確認してください。", show: [{ type: "text", text: "保存" }] }] };
    let received: ReviewCardsRequest | undefined;
    const path = await hub((request) => {
      received = request;
      return { ok: true, deckId: "rc-123", cards: 1, conversation: "s-explicit", warnings: ["相対参照"] };
    });
    const io = ioFor(path, JSON.stringify(input));
    expect(await runReviewCommand(["put", "--conversation", "s-explicit", "--add", "--json"], io)).toBe(0);
    expect(received).toMatchObject({ type: "review_cards_request", v: 1, op: "put", conversation: "s-explicit", environmentConversation: "s-env", codexThreadId: "thread-id", cwd: "/workspace/example", add: true, input });
    expect(JSON.parse(io.output())).toEqual({ v: 1, ok: true, deckId: "rc-123", cards: 1, conversation: "s-explicit", warnings: ["相対参照"] });
    expect(io.errors()).toBe("");
  });

  it("returns ambiguity and candidates as a usage error", async () => {
    const error = { code: "conversation_ambiguous", message: "会話を決められません", candidates: ["s-first", "s-second"] };
    const path = await hub(() => ({ ok: false, error }));
    const io = ioFor(path);
    expect(await runReviewCommand(["list", "--json"], io)).toBe(2);
    expect(JSON.parse(io.output())).toEqual({ v: 1, ok: false, error });
  });

  it("shows a deck by ID without conversation hints and preserves responses larger than a pipe buffer", async () => {
    let received: ReviewCardsRequest | undefined;
    const deck = { deckId: "rc-123", cards: [{ show: [{ type: "diff", patch: "変".repeat(70_000) }] }] };
    const path = await hub((request) => { received = request; return { ok: true, deck }; });
    const io = ioFor(path);
    expect(await runReviewCommand(["show", "rc-123", "--json"], io)).toBe(0);
    expect(received).toEqual({ type: "review_cards_request", v: 1, op: "show", id: expect.any(String), deckId: "rc-123" });
    expect(JSON.parse(io.output())).toEqual({ v: 1, ok: true, deck });
  });

  it("validates arguments and parses stdin before making an RPC", async () => {
    const io = ioFor("", "{");
    io.hubPath = () => { throw new Error("must not connect"); };
    expect(await runReviewCommand(["put", "--json"], io)).toBe(2);
    expect(JSON.parse(io.output()).error.code).toBe("invalid_input");
    const invalid = ioFor("");
    expect(await runReviewCommand(["show", "rc-123", "--add", "--json"], invalid)).toBe(2);
    expect(JSON.parse(invalid.output()).error.code).toBe("usage");
    const guide = ioFor("");
    expect(await runReviewCommand(["guide"], guide)).toBe(0);
    expect(guide.output()).toContain("tailii-host review put");
  });

  it("returns one error when a correlated response is malformed", async () => {
    const path = await hub(() => ({ ok: false }));
    const io = ioFor(path);
    expect(await runReviewCommand(["list", "--json"], io)).toBe(1);
    expect(JSON.parse(io.output()).error.code).toBe("invalid_response");
  });

  it("reports an unavailable socket promptly", async () => {
    directory = await mkdtemp("/tmp/tailii-review-test-");
    const io = ioFor(join(directory, "absent.sock"));
    expect(await runReviewCommand(["list", "--json"], io)).toBe(6);
    expect(JSON.parse(io.output()).error.code).toBe("hub_unavailable");
  });
});
