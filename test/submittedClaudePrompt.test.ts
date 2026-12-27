import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { watchSubmittedClaudePrompt } from "../src/chat/transcriptTailer.js";

const conversationId = "12345678-1234-1234-1234-123456789abc";
const startedAt = Date.parse("2026-12-26T02:00:00.000Z");
const text = "今回の発言\n二行目";

function row(content: unknown = text, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "user", sessionId: conversationId, uuid: "real-user",
    timestamp: new Date(startedAt + 1).toISOString(),
    message: { role: "user", content }, ...overrides,
  });
}

describe("通常送信の transcript 照合", () => {
  let dir: string;
  let transcript: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "submitted-prompt-"));
    transcript = path.join(dir, "conversation.jsonl");
    fs.writeFileSync(transcript, "");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("大きな既存ログ・同文の過去行・開始時の書きかけを飛ばし、改行を待って今回の行を確かめる", () => {
    fs.writeFileSync(transcript, " ".repeat(512 * 1024) + "\n" + row() + "\n" + row());
    const confirm = watchSubmittedClaudePrompt(transcript, conversationId, text, startedAt)!;
    expect(confirm()).toBe(false);
    fs.appendFileSync(transcript, "\n" + row());
    expect(confirm()).toBe(false);
    fs.appendFileSync(transcript, "\n");
    expect(confirm()).toBe(true);
  });

  test("再読込の過去行・メタ・ツール応答・サブエージェントの記録は本文が同じでも使わない", () => {
    const confirm = watchSubmittedClaudePrompt(transcript, conversationId, text, startedAt)!;
    for (const staleRow of [
      row(text, { timestamp: new Date(startedAt - 1).toISOString() }),
      row(text, { isMeta: true }),
      row(text, { isSidechain: true }),
      row(text, { neutralizedByFork: true }),
      row(text, { type: "attachment" }),
      row([{ type: "text", text }, { type: "tool_result", tool_use_id: "tool" }]),
    ]) {
      fs.appendFileSync(transcript, staleRow + "\n");
      expect(confirm()).toBe(false);
    }
    fs.appendFileSync(transcript, row([{ type: "text", text }]) + "\n");
    expect(confirm()).toBe(true);
  });

  test.each([
    ["別会話", () => row(text, { sessionId: "different" })],
    ["別の本文", () => row(text + " ")],
    ["画像の入力", () => row([{ type: "image", source: {} }])],
  ] as const)("%s が先に追記された場合は照合を終了する", (_label, conflictingRow) => {
    const confirm = watchSubmittedClaudePrompt(transcript, conversationId, text, startedAt)!;
    fs.appendFileSync(transcript, conflictingRow() + "\n" + row() + "\n");
    expect(confirm()).toBe(false);
  });

  test.each(["replace", "rewrite"])("基準点のファイルが変わった場合は照合を終了する (%s)", (change) => {
    fs.writeFileSync(transcript, row("控えの行") + "\n");
    const confirm = watchSubmittedClaudePrompt(transcript, conversationId, text, startedAt)!;
    const destination = change === "replace" ? path.join(dir, "replacement.jsonl") : transcript;
    fs.writeFileSync(destination, row("別の履歴") + "\n" + row() + "\n");
    if (change === "replace") fs.renameSync(destination, transcript);
    expect(confirm()).toBe(false);
  });
});
