import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { parseArgs } from "node:util";
import type { ReviewCardsWireError } from "../protocol/reviewCardsMessages.js";
import type { ReviewDeck, ReviewDeckSummary } from "../reviewCards/types.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { resolveHubSocketPath } from "../shared/socketPath.js";
import { ChatError, EXIT } from "./chat/chatErrors.js";
import { REVIEW_GUIDE, REVIEW_USAGE } from "./reviewGuide.js";

export type ReviewCardsRequest = { type: "review_cards_request"; v: 1; id: string } & (
  | { op: "put"; conversation?: string; environmentConversation?: string; codexThreadId?: string; cwd: string; add?: boolean; input: unknown }
  | { op: "list"; conversation?: string; environmentConversation?: string; codexThreadId?: string; cwd: string }
  | { op: "show"; deckId: string }
);

export type ReviewCardsResponse = { type: "review_cards_response"; v: 1; id: string } & (
  | { ok: true; deckId: string; cards: number; conversation: string; warnings: string[] }
  | { ok: true; deck: ReviewDeck }
  | { ok: true; decks: readonly ReviewDeckSummary[] }
  | { ok: false; error: ReviewCardsWireError }
);

const MAX_INPUT_BYTES = 1024 * 1024;
const HUB_TIMEOUT_MS = 30_000;

async function readDeck(stdin: ReviewCommandIO["stdin"]): Promise<unknown> {
  const invalidInput = (message: string) => new ChatError(EXIT.usage, "invalid_input", message, "tailii-host review guide");
  if (stdin.isTTY) throw invalidInput("カードの JSON を標準入力で渡してください。");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_INPUT_BYTES) throw invalidInput("標準入力が 1 MiB を超えています。");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length))) as unknown;
  } catch {
    throw invalidInput("標準入力の JSON を読めません。");
  }
}

function requestHub(path: string, request: ReviewCardsRequest): Promise<ReviewCardsResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const splitter = new NdjsonLineSplitter();
    let connected = false;
    const unavailable = () => new ChatError(
      EXIT.retryLater, "hub_unavailable",
      connected ? "確認カードのホストとの接続が途切れました。" : "確認カードのホストに接続できません。",
      connected && request.op === "put"
        ? "打ち直す前に list で登録結果を確認してください。"
        : "ホストの起動状態と、このコマンドから hub ソケットへ接続できるかを確認してください。",
    );
    const timer = setTimeout(() => {
      reject(new ChatError(EXIT.timeout, "hub_timeout", "確認カードのホストから応答がありません。", "put の場合は list で登録結果を確認してください。"));
      socket.destroy();
    }, HUB_TIMEOUT_MS);
    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (line) => {
        let response: Record<string, unknown> | null;
        try {
          response = JSON.parse(line.toString("utf8")) as Record<string, unknown> | null;
        } catch {
          return;
        }
        if (response?.type !== "review_cards_response" || response.id !== request.id) return;
        if (isReviewResponse(response, request.op)) resolve(response);
        else reject(new ChatError(EXIT.internal, "invalid_response", "確認カードのホストから不正な応答が届きました。"));
        socket.destroy();
      });
    });
    socket.once("error", () => reject(unavailable()));
    socket.once("close", () => {
      clearTimeout(timer);
      reject(unavailable());
    });
  });
}

function isReviewResponse(response: Record<string, unknown>, op: ReviewCardsRequest["op"]): response is ReviewCardsResponse {
  if (response.v !== 1) return false;
  if (response.ok === false) {
    const error = response.error as Partial<ReviewCardsWireError> | null;
    return typeof error?.code === "string" && typeof error.message === "string";
  }
  if (response.ok !== true) return false;
  switch (op) {
    case "put":
      return typeof response.deckId === "string" && Number.isInteger(response.cards) &&
        typeof response.conversation === "string" && Array.isArray(response.warnings);
    case "show":
      return typeof response.deck === "object" && response.deck !== null && !Array.isArray(response.deck);
    case "list":
      return Array.isArray(response.decks);
  }
}

function write(stream: NodeJS.WritableStream, value: string): Promise<void> {
  // CLI エントリは直後に process.exit する。パイプへの大きな出力も書き切るまで待つ。
  return new Promise((resolve, reject) => stream.write(value, (error) => error ? reject(error) : resolve()));
}

function errorExit(code: string): number {
  switch (code) {
    case "invalid_request":
    case "invalid_input":
    case "invalid_card":
    case "conversation_ambiguous":
      return EXIT.usage;
    case "not_found":
    case "deck_not_found":
    case "deck_not_open":
    case "conversation_not_found":
      return EXIT.notFound;
    case "unavailable":
    case "stale_deck":
    case "deck_busy":
      return EXIT.retryLater;
    default:
      return EXIT.internal;
  }
}

interface ReviewCommandIO {
  stdin: Pick<NodeJS.ReadStream, typeof Symbol.asyncIterator | "isTTY">;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
  environmentConversation?: string;
  codexThreadId?: string;
  hubPath: () => string;
}

export async function runReviewCommand(args: string[], io: ReviewCommandIO = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: process.cwd(),
  environmentConversation: process.env.TAILII_CONVERSATION,
  codexThreadId: process.env.CODEX_THREAD_ID,
  hubPath: resolveHubSocketPath,
}): Promise<number> {
  const [op, ...options] = args;
  const json = args.includes("--json");
  const usage = (message: string) => new ChatError(EXIT.usage, "usage", message, REVIEW_USAGE.trim());
  try {
    if (op === undefined || op === "--help" || op === "-h") {
      await write(io.stdout, REVIEW_USAGE);
      return EXIT.ok;
    }
    if (op === "guide" && options.length === 0) {
      await write(io.stdout, REVIEW_GUIDE);
      return EXIT.ok;
    }
    if (op !== "put" && op !== "list" && op !== "show") throw usage("確認カードの動詞を指定してください。");

    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({ args: options, allowPositionals: true, options: {
        json: { type: "boolean" },
        ...(op !== "show" ? { conversation: { type: "string" } } : {}),
        ...(op === "put" ? { add: { type: "boolean" } } : {}),
      } });
    } catch (error) {
      throw usage(error instanceof Error ? error.message : String(error));
    }
    if (parsed.positionals.length !== (op === "show" ? 1 : 0)) throw usage("引数の数が違います。");
    if (op === "show" && parsed.positionals[0]?.trim() === "") throw usage("組の ID を指定してください。");
    const conversation = parsed.values["conversation"] as string | undefined;
    if (conversation !== undefined && conversation.trim() === "") throw usage("会話名か会話 ID を指定してください。");
    const base = { type: "review_cards_request", v: 1, id: randomUUID() } as const;
    const target = {
      conversation,
      environmentConversation: io.environmentConversation || undefined,
      codexThreadId: io.codexThreadId || undefined,
      cwd: io.cwd,
    };
    const request: ReviewCardsRequest = op === "show" ? { ...base, op, deckId: parsed.positionals[0]! }
      : op === "list" ? { ...base, op, ...target }
      : { ...base, op, ...target, ...(parsed.values["add"] === true ? { add: true } : {}), input: await readDeck(io.stdin) };
    const { type: _type, id: _id, ...output } = await requestHub(io.hubPath(), request);
    await write(output.ok || json ? io.stdout : io.stderr, `${JSON.stringify(output, null, json ? undefined : 2)}\n`);
    return output.ok ? EXIT.ok : errorExit(output.error.code);
  } catch (error) {
    const failure = error instanceof ChatError ? error : new ChatError(EXIT.internal, "internal", String(error));
    const result = { v: 1, ok: false, error: { code: failure.code, message: failure.message, hint: failure.hint } };
    await write(json ? io.stdout : io.stderr, `${JSON.stringify(result, null, json ? undefined : 2)}\n`);
    return failure.exitCode;
  }
}
