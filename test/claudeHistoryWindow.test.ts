import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_HISTORY_BYTES, CLAUDE_HISTORY_LINES } from "../src/chat/claudeHistoryWindow.js";
import {
  type ClaudeHistoryCursor, HISTORY_BEGIN_STREAM_ID, HISTORY_DONE_STREAM_ID, TranscriptTailer,
} from "../src/chat/transcriptTailer.js";
import { makeTempDir } from "./helpers.js";

const session = "d8336bec-4204-46b2-a0ca-6c6a25cacaf5";
const user = (uuid: string, content = uuid, second = 0) => JSON.stringify({
  type: "user", uuid, timestamp: `2026-11-26T07:17:0${second}.000Z`,
  message: { role: "user", content },
});

function fixture(contents = "") {
  const dir = makeTempDir("claude-bounded-history");
  const file = path.join(dir, `${session}.jsonl`);
  fs.writeFileSync(file, contents);
  const tailer = new TranscriptTailer();
  return {
    dir, file,
    async page(before?: ClaudeHistoryCursor, signal = new AbortController().signal) {
      let cursor: ClaudeHistoryCursor | null | undefined;
      const output: string[] = [];
      for await (const message of tailer.streamHistory(dir, session, signal, {
        before, onWindow: (older) => { cursor = older; },
      })) {
        if (message.type === "chat_output" && message.role === "user") output.push(message.streamId);
      }
      return { output, cursor };
    },
  };
}

describe("Claude bounded transcript history", () => {
  it("8 GiB の sparse ファイルは末尾の上限範囲しか読まない", async () => {
    const log = fixture(user("old") + "\n");
    const size = 8 * 1024 * 1024 * 1024;
    fs.truncateSync(log.file, size);
    fs.appendFileSync(log.file, "\n" + user("recent") + "\n");
    const read = vi.spyOn(fs, "readSync");
    try {
      const page = await log.page();
      expect(page.output).toEqual(["recent"]);
      expect(page.cursor?.offset).toBe(size + 1);
      expect(read.mock.calls.every((call) => Number(call[4]) >= size - CLAUDE_HISTORY_BYTES)).toBe(true);
      expect(read.mock.calls.reduce((total, call) => total + Number(call[3]), 0)).toBeLessThanOrEqual(CLAUDE_HISTORY_BYTES);
    } finally {
      read.mockRestore();
    }
  });

  it("行数上限で切り、追記があっても前ページの直前だけを返す", async () => {
    const entries = Array.from({ length: CLAUDE_HISTORY_LINES * 2 + 13 }, (_, i) => `user-${i}`);
    const log = fixture(entries.map((id) => user(id, "こんにちは 🙂")).join("\n") + "\n");
    const newest = await log.page();
    expect(newest.output).toEqual(entries.slice(-CLAUDE_HISTORY_LINES));
    expect(newest.cursor).toBeTruthy();
    fs.appendFileSync(log.file, user("later") + "\n");
    const previous = await log.page(newest.cursor!);
    expect(previous.output).toEqual(entries.slice(13, 13 + CLAUDE_HISTORY_LINES));
    const oldest = await log.page(previous.cursor!);
    expect(oldest).toEqual({ output: entries.slice(0, 13), cursor: null });
  });

  it("複数ページにまたがる過大な1行の断片を除き、その前の履歴を取得できる", async () => {
    const log = fixture(user("old") + "\n");
    const oldEnd = fs.statSync(log.file).size;
    fs.truncateSync(log.file, oldEnd + 9 * 1024 * 1024);
    fs.appendFileSync(log.file, "\n" + user("new") + "\n");
    const newest = await log.page();
    expect(newest.output).toEqual(["new"]);
    const empty = await log.page(newest.cursor!);
    expect(empty.output).toEqual([]);
    const oldest = await log.page(empty.cursor!);
    expect(oldest).toEqual({ output: ["old"], cursor: null });
  });

  it("差し替えたファイルでは古いページカーソルを使わない", async () => {
    const log = fixture((user("row") + "\n").repeat(CLAUDE_HISTORY_LINES + 10));
    const latest = await log.page();
    fs.renameSync(log.file, `${log.file}.old`);
    fs.writeFileSync(log.file, user("replacement") + "\n");
    await expect(log.page(latest.cursor!)).rejects.toThrow("cursor expired");
  });

  it("開始前と逆順読み取り中にキャンセルできる", async () => {
    const log = fixture();
    fs.truncateSync(log.file, 9 * 1024 * 1024);
    const controller = new AbortController();
    setImmediate(() => controller.abort(new Error("cancelled")));
    await expect(log.page(undefined, controller.signal)).rejects.toThrow("cancelled");
    await expect(log.page(undefined, controller.signal)).rejects.toThrow("cancelled");
  });

  it.each([false, true])("先頭を含まない再生の開始マーカーにだけ partial が入る (%s)", async (partial) => {
    const log = fixture((user("row") + "\n").repeat(partial ? CLAUDE_HISTORY_LINES + 1 : 2));
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    const stream = tailer.streamTranscript(log.file);
    try {
      const first = await stream.next();
      expect(first.value).toMatchObject({ streamId: HISTORY_BEGIN_STREAM_ID, text: partial ? "partial" : "" });
    } finally {
      await stream.return();
    }
  });

  it.each([false, true])("圧縮後の API 差分のページを遡る時、後に正規行があれば復元しない (%s)", async (canonical) => {
    const row = (record: Record<string, unknown>) => JSON.stringify({
      ...record, sessionId: session, timestamp: "2026-11-26T07:17:01.000Z",
    });
    const step = (n: number) => [
      row({ type: "call-started", toolUseId: `tool-${n}` }),
      row({ type: "api-request-blob", hash: `hash-${n}`, message: { role: "assistant", content: [
        { type: "text", text: `reply ${n}` }, { type: "tool_use", id: `tool-${n}`, name: "Bash" },
      ] } }),
      row({ type: "api-request", querySource: "repl_main_thread", id: `req-${n}`, base: `req-${n - 1}`,
        keep: 1, tail: [`hash-${n}`], thread: { type: "continue", previous_message_id: `msg-${n - 1}` } }),
    ];
    const olderRows = [
      row({ type: "system", subtype: "compact_boundary", uuid: "boundary" }),
      row({ type: "user", isCompactSummary: true, message: { content: "summary" } }),
      row({ type: "api-request", querySource: "repl_main_thread", id: "req-1", keep: 0,
        tail: ["root"], thread: { type: "create" } }),
      ...step(2),
    ];
    const recentRows = [...step(3), ...step(4), ...step(5),
      ...Array.from({ length: CLAUDE_HISTORY_LINES - 10 }, () => "{}"),
      canonical ? user("real") : "{}"];
    const log = fixture([...olderRows, ...recentRows].join("\n") + "\n");
    const tailer = new TranscriptTailer();
    const controller = new AbortController();
    let older: ClaudeHistoryCursor | null = null;
    const assistantIds = async (before?: ClaudeHistoryCursor) => {
      const ids: string[] = [];
      for await (const message of tailer.streamHistory(log.dir, session, controller.signal, {
        before, onWindow: (previous) => { older = previous; },
      })) {
        if (message.type === "chat_output" && message.role === "assistant") ids.push(message.streamId);
      }
      return ids;
    };
    expect(await assistantIds()).toEqual(canonical ? [] : ["claude-compact:hash-4", "claude-compact:hash-5"]);
    expect(older).toBeTruthy();
    expect(await assistantIds(older!)).toEqual(canonical ? [] : ["claude-compact:hash-2", "claude-compact:hash-3"]);
  });

  it("表示行のない最新窓だけに、位置を再取得できるページ用アンカーを置く", async () => {
    const log = fixture(user("old") + "\n" + "{}\n".repeat(CLAUDE_HISTORY_LINES * 2));
    const tailer = new TranscriptTailer();
    const signal = new AbortController().signal;
    const read = async (before?: ClaudeHistoryCursor) => {
      const ids: string[] = [];
      let older: ClaudeHistoryCursor | null = null;
      let end: ClaudeHistoryCursor | null = null;
      for await (const event of tailer.streamHistory(log.dir, session, signal, {
        before, onWindow: (prior, savedEnd) => { older = prior; end = savedEnd; },
      })) {
        if (event.type === "chat_output" && !event.streamId.startsWith("pc:")) ids.push(event.streamId);
      }
      return { ids, older, end };
    };
    const latest = await read();
    expect(latest.ids).toEqual(["claude-history:earlier"]);
    fs.appendFileSync(log.file, user("new") + "\n");
    expect((await read(latest.end!)).ids).toEqual(latest.ids);
    const previous = await read(latest.older!);
    expect(previous.ids).toEqual([]);
    expect((await read(previous.older!)).ids).toEqual(["old"]);
    expect((await read()).ids).toEqual(["new"]);
  });

  it("再接続とライブ遅着を上限内に絞り、その後の分割 UTF-8 行を復元する", async () => {
    const old = user("out-of-window", "old", 2);
    const newMessage = user("in-window", "new", 2);
    const filler = "{}\n".repeat(CLAUDE_HISTORY_LINES);
    const log = fixture(old + "\n" + filler + newMessage + "\n");
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 2 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    const output: string[] = [];
    const warnings: string[] = [];
    try {
      for await (const message of tailer.streamProjectDir(log.dir, session,
        Date.parse("2026-11-26T07:17:01.000Z"), controller.signal)) {
        if (message.type !== "chat_output") continue;
        if (message.streamId === "claude-history:gap") warnings.push(message.text);
        if (message.role === "user") output.push(message.streamId);
        if (message.streamId === HISTORY_DONE_STREAM_ID) {
          fs.appendFileSync(log.file, user("old-burst", "old", 3) + "\n" + filler + user("new-burst", "new", 3) + "\n");
        }
        if (message.streamId === "new-burst") {
          fs.appendFileSync(log.file, user("second-old", "old", 3) + "\n" + filler + user("second-new", "new", 3) + "\n");
        }
        if (message.streamId === "second-new") {
          const pending = Buffer.from(user("split", "🙂", 4) + "\n");
          const split = pending.indexOf(Buffer.from("🙂")) + 2;
          fs.appendFileSync(log.file, pending.subarray(0, split));
          setTimeout(() => fs.appendFileSync(log.file, pending.subarray(split)), 20);
        }
        if (message.streamId === "split") {
          expect(message.text).toBe("🙂");
          break;
        }
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
    expect(output).toEqual(["in-window", "new-burst", "second-new", "split"]);
    expect(warnings).toEqual(["更新が多いため、途中の履歴を一部省略しました。"]);
  });

  it.each([
    ["古い起点", Date.parse("2026-11-26T07:00:00.000Z"), true, false, 1],
    ["短い重複", Date.parse("2026-11-26T07:16:56.000Z"), true, false, 0],
    ["時刻が逆転する遅着", Date.parse("2026-11-26T07:00:00.000Z"), true, true, 0],
    ["先頭まで含む", Date.parse("2026-11-26T07:00:00.000Z"), false, false, 0],
    ["全再生", 0, true, false, 0],
  ] as const)("差分の通知を表示する条件を絞る (%s)", async (_name, since, clipped, delayed, count) => {
    const rows = user("recent", "recent", 2) + "\n" +
      (delayed ? user("delayed").replace("07:17:00", "06:59:59") + "\n" : "");
    const log = fixture((clipped ? "{}\n".repeat(CLAUDE_HISTORY_LINES) : "") + rows);
    const tailer = new TranscriptTailer();
    const messages: string[] = [];
    for await (const event of tailer.streamProjectDir(log.dir, session, since)) {
      if (event.type === "chat_output" && event.streamId === "claude-history:gap") messages.push(event.text);
    }
    expect(messages).toHaveLength(count);
  });
});
