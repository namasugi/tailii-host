import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { readClaudeCompactHistory } from "../src/chat/claudeCompactHistory.js";
import { TranscriptTailer } from "../src/chat/transcriptTailer.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { makeTempDir } from "./helpers.js";

const sessionId = "9a1901e8-6c40-429b-ab8d-2b1c894d66a1";
const boundaryId = "1950bbcd-4be6-4af0-8c7d-63b83db54b2e";
const boundary = {
  type: "system", subtype: "compact_boundary", uuid: boundaryId,
  compactMetadata: { trigger: "auto", preTokens: 20_000, postTokens: 400 },
};
const summary = {
  type: "user", isCompactSummary: true,
  message: { role: "user", content: "内部の要約" },
};
const root = {
  type: "api-request", querySource: "repl_main_thread", id: "req-1", keep: 0, tail: ["old"],
  thread: { type: "create" },
};
function step(num: number): Record<string, unknown>[] {
  return [
    { type: "call-started", toolUseId: `tool-${num}` },
    {
      type: "api-request-blob", hash: `hash-${num}`, message: { role: "assistant", content: [
        { type: "thinking", thinking: "非公開の思考" },
        { type: "text", text: `応答 ${num}` },
        { type: "tool_use", id: `tool-${num}`, input: { command: "非公開の入力" } },
      ] },
    },
    {
      type: "api-request", querySource: "repl_main_thread", base: `req-${num - 1}`, id: `req-${num}`,
      keep: 1, tail: [`hash-${num}`], timestamp: "2026-12-27T13:00:00.000Z",
      thread: { type: "continue", previous_message_id: `msg-${num - 1}` },
    },
  ];
}

const candidate = [boundary, summary, root, ...step(2), ...step(3)];

function fixture(records: Record<string, unknown>[], sparse = true) {
  const projectsDir = makeTempDir("compact-history");
  const cwd = makeTempDir("compact-history-cwd");
  const dir = path.join(projectsDir, claudeProjectSlug(cwd));
  fs.mkdirSync(dir);
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, "");
  if (sparse) fs.truncateSync(file, 257 * 1024 * 1024);
  fs.appendFileSync(file, "\n" + records.map((record) => JSON.stringify({ ...record, sessionId })).join("\n") + "\n");
  return {
    file, dir,
    read: (signal = new AbortController().signal) => readClaudeCompactHistory(cwd, sessionId, signal, projectsDir),
  };
}

describe("readClaudeCompactHistory", () => {
  it("巨大なログの末尾から区切りを探し、通常の履歴と同じ注記・公開応答だけを返す", async () => {
    const attachments = ["auto_mode_rules", "compact_file_reference", "date", "instructions",
      "remote_session_change", "session_context"].map((type) => ({ type: "attachment", attachment: { type } }));
    const records = [boundary, ...attachments, ...candidate.slice(1, -1),
      { type: "data-flow-records", value: "内部の記録".repeat(180_000) },
      candidate.at(-1)!];
    const large = fixture(records);
    const small = fixture(candidate, false);
    const history = [];
    for await (const event of new TranscriptTailer().streamHistory(small.dir, sessionId, new AbortController().signal)) {
      if (event.type === "chat_output" && (event.streamId === boundaryId || event.role === "assistant")) history.push(event);
    }
    expect(history).toMatchObject([
      { streamId: boundaryId, role: "system", text: expect.stringContaining("20,000 → 400 tokens") },
      { streamId: "claude-compact:hash-2", role: "assistant", text: "応答 2" },
      { streamId: "claude-compact:hash-3", role: "assistant", text: "応答 3" },
    ]);
    expect(await large.read()).toEqual(history);
    expect(await small.read()).toBeNull();
  });

  it.each([
    { type: "assistant", message: { role: "assistant", content: "正規の応答" } },
    { type: "user", message: { role: "user", content: "新しい利用者発話" } },
    { type: "system", subtype: "unknown-warning", level: "warning", content: "通常の注記" },
    { type: "unknown-record" },
    { type: "attachment", attachment: { type: "queued_command", prompt: "キューから届いた発話" } },
    { type: "attachment", attachment: { type: "unknown-record" } },
    { type: "last-prompt", connectorFileLines: [{ path: "/x/projects/work/connector-downloads/file" }] },
    { type: "api-request", querySource: "repl_main_thread", base: "wrong", id: "req-4" },
    boundary,
  ])("完全な区間を返せない場合は全履歴へ戻す ($type)", async (record) => {
    expect(await fixture([...candidate, record]).read()).toBeNull();
  });

  it("先頭の圧縮境界を付けられない部分履歴や記録途中の末尾は返さない", async () => {
    const oversized = fixture([boundary, summary, root, ...Array.from({ length: 257 }, (_, index) => step(index + 2)).flat()]);
    expect(await oversized.read()).toBeNull();
    const incomplete = fixture(candidate);
    fs.appendFileSync(incomplete.file, '{"type":"api-request"');
    expect(await incomplete.read()).toBeNull();
    expect(await fixture(candidate.slice(1)).read()).toBeNull();
  });

  it("キャンセル済みなら読み取りを開始しない", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(fixture(candidate).read(controller.signal)).rejects.toThrow("cancelled");
  });
});
