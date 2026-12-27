import { describe, expect, it } from "vitest";
import { decodeControlMessage, encodeControlMessage, HISTORY_PAGE_MAX_BYTES_CAP, type ControlMessage } from "../src/protocol.js";
import { MAX_HISTORY_PAGE_BYTES, mergeCodexReasoningHistory, sliceHistoryPage, trimHistoryPageLinesToMaxBytes } from "../src/hub/historyPage.js";

const text = (streamId: string, role: "user" | "assistant" | "system" = "assistant"): ControlMessage =>
  ({ type: "chat_output", v: 1, streamId, role, text: streamId, eof: true });
const tool = (id: string): ControlMessage =>
  ({ type: "tool_activity", v: 1, activity: { id, name: "Bash", label: id, commandTruncated: false, descriptionTruncated: false } });
const alias = (streamId: string, aliasStreamIds: string[]): ControlMessage =>
  ({ type: "chat_stream_alias", v: 1, streamId, aliasStreamIds });
const image = (id: string): ControlMessage =>
  ({ type: "image_available", v: 1, id, path: `/tmp/${id}.png`, mime: "image/png", thumbnail: "", width: 1, height: 1 });
const ids = (events: ControlMessage[]): string[] => events.map((event) => {
  switch (event.type) {
    case "chat_output": return event.streamId;
    case "tool_activity": return `tool:${event.activity.id}`;
    case "chat_stream_alias": return `alias:${event.streamId}`;
    case "image_available": return `image:${event.id}`;
    case "codex_reasoning_summary": return event.id;
    default: return event.type;
  }
});

describe("sliceHistoryPage（history-page）", () => {
  const history: ControlMessage[] = [
    text("pc:history-begin", "system"),
    text("u1", "user"), text("a1"),
    tool("t1"), tool("t2"), image("read-t2"),
    alias("u2", ["client-u2"]), text("u2", "user"),
    text("pc:model", "system"),
    text("a2"), tool("t3"),
  ];

  it("要約を 1 行として切り出し、履歴を読み直すときは安定 ID を優先する", () => {
    const summary = (id: string, paragraphs: string[], beforeStreamId?: string) =>
      ({ type: "codex_reasoning_summary", v: 1, id, turnId: "turn", state: "complete", paragraphs, beforeStreamId } as const);
    const rollout = [text("user", "user"), summary("stable", ["保存済み"]), alias("reply", ["live-reply"]), text("reply")];
    const legacy = mergeCodexReasoningHistory(rollout, {
      reasoningHistory: [summary("legacy", ["同じ項目"])], legacyReasoningTurnIds: new Set(["turn"]),
    });
    expect(ids(sliceHistoryPage(legacy, null, 2).events)).toEqual(["stable", "alias:reply", "reply"]);
    expect(ids(sliceHistoryPage(legacy, { streamId: "stable" }, 2).events)).toEqual(["user"]);
    const paginated = mergeCodexReasoningHistory(rollout, {
      reasoningHistory: [summary("stable", ["確定値"]), summary("page-only", ["追補"], "live-reply")],
      legacyReasoningTurnIds: new Set(),
    });
    expect(ids(paginated)).toEqual(["user", "stable", "page-only", "alias:reply", "reply"]);
    expect(paginated[1]).toMatchObject({ paragraphs: ["確定値"] });
  });

  it("最新のページは末尾から limit 行ぶん（連続ツールは 1 行・現在値のマーカーは最後の値だけ末尾に添える）", () => {
    const withOldModel = [text("pc:model", "system"), ...history];
    const page = sliceHistoryPage(withOldModel, null, 3);
    expect(ids(page.events)).toEqual(["alias:u2", "u2", "a2", "tool:t3", "pc:model"]);
    expect(page.events.filter((e) => e.type === "chat_output" && e.streamId === "pc:model")).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    expect(page.anchorFound).toBe(true);
  });

  it("遡るページは終端の行より前の limit 行ぶん（画像は直前の行に付く・マーカーは載せない）", () => {
    const page = sliceHistoryPage(history, { streamId: "u2" }, 2);
    expect(ids(page.events)).toEqual(["a1", "tool:t1", "tool:t2", "image:read-t2"]);
    expect(page.hasMore).toBe(true);
    const oldest = sliceHistoryPage(history, { streamId: "a1" }, 5);
    expect(ids(oldest.events)).toEqual(["u1"]);
    expect(oldest.hasMore).toBe(false);
  });

  it("stream 別名・ツール id でも終端を引ける", () => {
    expect(ids(sliceHistoryPage(history, { streamId: "client-u2" }, 1).events)).toEqual(["tool:t1", "tool:t2", "image:read-t2"]);
    expect(ids(sliceHistoryPage(history, { toolId: "t3" }, 1).events)).toEqual(["a2"]);
  });

  it("終端が見つからなければ空（anchorFound=false）", () => {
    expect(sliceHistoryPage(history, { streamId: "missing" }, 5)).toEqual({ events: [], hasMore: false, anchorFound: false });
  });

  it("ツールの更新は元のカードと同じページで渡す（前のページの更新は載せず、このページのツールは最終内容を添える）", () => {
    const updatedTool = (id: string, label: string): ControlMessage =>
      ({ type: "tool_activity", v: 1, activity: { id, name: "Skill", label, commandTruncated: false, descriptionTruncated: false } });
    const all = [text("a1"), updatedTool("s1", "初回"), text("a2"), text("a3"), updatedTool("s1", "本文付き"), text("a4")];
    const newest = sliceHistoryPage(all, null, 2);
    expect(ids(newest.events)).toEqual(["a3", "a4"]);
    const older = sliceHistoryPage(all, { streamId: "a3" }, 2);
    expect(ids(older.events)).toEqual(["tool:s1", "a2", "tool:s1"]);
    expect(older.events.at(-1)).toMatchObject({ activity: { label: "本文付き" } });
  });

  it("既出 id のツール（後着の内容更新）は新しい行に数えない", () => {
    const updated = [text("a1"), tool("t1"), text("a2"), tool("t1")];
    const page = sliceHistoryPage(updated, null, 1);
    // 元のカードは前のページ。更新はこのページに載せず、前のページに最終内容として添える。
    expect(ids(page.events)).toEqual(["a2"]);
    expect(ids(sliceHistoryPage(updated, { streamId: "a2" }, 1).events)).toEqual(["tool:t1", "tool:t1"]);
  });

  it("trimHistoryPageLinesToMaxBytes は末尾の pc:* マーカーを保護しつつ先頭側から削り、孤立 alias を除いて hasMore: true を返す", () => {
    const big = (streamId: string, size: number): ControlMessage =>
      ({ type: "chat_output", v: 1, streamId, role: "assistant", text: "x".repeat(size), eof: true });
    const events: ControlMessage[] = [
      alias("s1", ["live-1"]),
      big("s1", 600),
      alias("s2", ["live-2"]),
      big("s2", 600),
      tool("t1"),
      tool("t2"),
      alias("s3", ["live-3"]),
      big("s3", 300),
      text("pc:model", "system"),
    ];
    const lines = events.map((e) => JSON.stringify(e));
    // s1・s2 は上限に収まらず削られ、孤立した alias:s1 / alias:s2 も落ち、末尾の t1/t2/alias:s3/s3 + pc:model が残る
    const trimmed = trimHistoryPageLinesToMaxBytes(events, lines, false, 1_300);
    expect(trimmed.failed).toBe(false);
    expect(trimmed.hasMore).toBe(true);
    expect(ids(trimmed.events)).toEqual(["tool:t1", "tool:t2", "alias:s3", "s3", "pc:model"]);

    // 単一イベント自体が上限を超える場合は failed: true を返す
    const huge = [big("huge-1", 5_000), text("pc:model", "system")];
    const failed = trimHistoryPageLinesToMaxBytes(huge, huge.map((e) => JSON.stringify(e)), false, 1_000);
    expect(failed).toEqual({ events: [], lines: [], hasMore: false, failed: true });
  });

  it("実エンコーダ（encodeControlMessage）の 6 MiB 上限で、巨大 Edit 44 件＋後着更新 43 件が次ページまで欠落なく連続し、単一巨大ユニットでは画像だけ返さず failed: true になる", () => {
    const bigEdit = (id: string, bodySize: number, label: string): ControlMessage => ({
      type: "tool_activity",
      v: 2,
      activity: {
        id,
        name: "Edit",
        label,
        commandTruncated: false,
        descriptionTruncated: false,
        diff: { oldString: "a".repeat(bodySize), newString: "b".repeat(bodySize), oldStringTruncated: false, newStringTruncated: false },
      },
    });
    // 44 件の連続 Edit（1 行と数えられる）＋先頭 43 件の後着更新（末尾に付く）
    const all: ControlMessage[] = [
      ...Array.from({ length: 44 }, (_, i) => bigEdit(`edit-${i + 1}`, 120_000, `初回-${i + 1}`)),
      ...Array.from({ length: 43 }, (_, i) => bigEdit(`edit-${i + 1}`, 120_000, `更新-${i + 1}`)),
      text("pc:model", "system"),
    ];
    const firstSlice = sliceHistoryPage(all, null, 24);
    const firstLines = firstSlice.events.map((event) => encodeControlMessage(event));
    const page1 = trimHistoryPageLinesToMaxBytes(firstSlice.events, firstLines, firstSlice.hasMore, MAX_HISTORY_PAGE_BYTES);
    expect(page1.failed).toBe(false);
    expect(page1.hasMore).toBe(true);
    // ページ 1 の先頭アンカーから次ページを遡り、すべての 44 件が欠落なく回収できること
    const collected = new Map<string, string>();
    const collectTools = (events: readonly ControlMessage[]) => {
      for (const ev of events) {
        if (ev.type === "tool_activity") collected.set(ev.activity.id, ev.activity.label);
      }
    };
    collectTools(page1.events);
    let current = page1;
    let guard = 0;
    while (current.hasMore && guard < 20) {
      guard += 1;
      const firstTool = current.events.find((e) => e.type === "tool_activity");
      expect(firstTool?.type).toBe("tool_activity");
      const nextSlice = sliceHistoryPage(all, { toolId: firstTool!.type === "tool_activity" ? firstTool!.activity.id : "" }, 48);
      expect(nextSlice.anchorFound).toBe(true);
      const nextLines = nextSlice.events.map((e) => encodeControlMessage(e));
      current = trimHistoryPageLinesToMaxBytes(nextSlice.events, nextLines, nextSlice.hasMore, MAX_HISTORY_PAGE_BYTES);
      expect(current.failed).toBe(false);
      collectTools(current.events);
    }
    expect(collected.size).toBe(44);
    for (let i = 1; i <= 43; i += 1) {
      expect(collected.get(`edit-${i}`)).toBe(`更新-${i}`);
    }
    expect(collected.get("edit-44")).toBe("初回-44");

    // ユーザー発話 1 件＋大量サムネイルで単一ユニットが 6 MiB を超える場合、画像だけのアンカー無しページにせず failed: true
    const hugeThumb = "A".repeat(1_000_000);
    const singleUnitEvents: ControlMessage[] = [
      text("u-img", "user"),
      ...Array.from({ length: 7 }, (_, i): ControlMessage => ({
        type: "image_available", v: 2, id: `att-${i}`, path: `/tmp/i-${i}.png`, mime: "image/png", thumbnail: hugeThumb, width: 100, height: 100,
      })),
      text("pc:model", "system"),
    ];
    const singleUnitLines = singleUnitEvents.map((e) => encodeControlMessage(e));
    const singleUnitTrimmed = trimHistoryPageLinesToMaxBytes(singleUnitEvents, singleUnitLines, false, MAX_HISTORY_PAGE_BYTES);
    expect(singleUnitTrimmed).toEqual({ events: [], lines: [], hasMore: false, failed: true });
  });

  it("history_page_request の任意 maxBytes / allowOmitOversized をデコード・上限キャップし、未指定時は省略を維持する", () => {
    const withoutMax = decodeControlMessage(JSON.stringify({
      type: "history_page_request", v: 2, id: "r1", name: "work", limit: 24,
    }));
    expect(withoutMax).toEqual({ type: "history_page_request", v: 2, id: "r1", name: "work", limit: 24 });

    const withMax = decodeControlMessage(JSON.stringify({
      type: "history_page_request", v: 2, id: "r2", name: "work", limit: 24, maxBytes: 6 * 1024 * 1024, allowOmitOversized: true,
    }));
    expect(withMax).toEqual({
      type: "history_page_request", v: 2, id: "r2", name: "work", limit: 24, maxBytes: 6 * 1024 * 1024, allowOmitOversized: true,
    });

    const capped = decodeControlMessage(JSON.stringify({
      type: "history_page_request", v: 2, id: "r3", name: "work", limit: 24, maxBytes: 999_999_999,
    }));
    expect(capped).toEqual({
      type: "history_page_request", v: 2, id: "r3", name: "work", limit: 24, maxBytes: HISTORY_PAGE_MAX_BYTES_CAP,
    });

    expect(() => decodeControlMessage(JSON.stringify({
      type: "history_page_request", v: 2, id: "r4", name: "work", limit: 24, maxBytes: 0,
    }))).toThrow();
  });

  it("omitOversizedUnit: true 指定時のみ 16 MiB 超単一行を識別子・状態属性保持の省略表現へ変換して hasMore: true で継続する", () => {
    const older: ControlMessage = { type: "chat_output", v: 2, streamId: "m-old", role: "assistant", text: "過去", eof: true };
    const huge17m: ControlMessage = { type: "chat_output", v: 2, streamId: "m-17m", role: "assistant", text: "X".repeat(17 * 1024 * 1024), eof: true };
    const hugeTool: ControlMessage = {
      type: "tool_activity",
      v: 2,
      activity: {
        id: "t-17m",
        name: "Edit",
        label: "編集",
        commandTruncated: false,
        descriptionTruncated: false,
        denial: "auto-review",
        autoReview: { status: "timed_out", risk: "high" },
        outcome: "failed",
        diff: { oldString: "a", newString: "Y".repeat(17 * 1024 * 1024), oldStringTruncated: false, newStringTruncated: false },
      },
    };
    const retryLimit = 16 * 1024 * 1024 - 16 * 1024;

    // omitOversizedUnit なし（初回 6 MiB 要求）は failed: true を返して 16 MiB 再試行を促す
    const chatEvents = [older, huge17m];
    const chatLines = chatEvents.map(encodeControlMessage);
    expect(trimHistoryPageLinesToMaxBytes(chatEvents, chatLines, false, 6 * 1024 * 1024).failed).toBe(true);

    // omitOversizedUnit: true（16 MiB 再試行）は最新巨大本文を省略しつつ streamId / role / eof / hasMore:true を返す
    const omittedChat = trimHistoryPageLinesToMaxBytes(chatEvents, chatLines, false, retryLimit, undefined, { omitOversizedUnit: true });
    expect(omittedChat.failed).toBe(false);
    expect(omittedChat.hasMore).toBe(true);
    expect(omittedChat.events).toHaveLength(1);
    expect(omittedChat.events[0]).toMatchObject({
      type: "chat_output",
      streamId: "m-17m",
      role: "assistant",
      eof: true,
    });

    // 巨大ツールも id / denial / autoReview / outcome を保った省略ページとして返る
    const toolEvents = [older, hugeTool];
    const toolLines = toolEvents.map(encodeControlMessage);
    const omittedTool = trimHistoryPageLinesToMaxBytes(toolEvents, toolLines, false, retryLimit, undefined, { omitOversizedUnit: true });
    expect(omittedTool.failed).toBe(false);
    expect(omittedTool.hasMore).toBe(true);
    expect(omittedTool.events[0]).toMatchObject({
      type: "tool_activity",
      activity: {
        id: "t-17m",
        name: "Edit",
        denial: "auto-review",
        autoReview: { status: "timed_out", risk: "high" },
        outcome: "failed",
      },
    });

    // omitOversizedUnit: true で省略する場合も元の eof (false) を強制的に true へ変更しない
    const hugePartial: ControlMessage = {
      type: "chat_output",
      v: 2,
      streamId: "m-partial-9m",
      role: "assistant",
      text: "P".repeat(9 * 1024 * 1024),
      eof: false,
    };
    const partialEvents = [older, hugePartial];
    const partialLines = partialEvents.map(encodeControlMessage);
    const omittedPartial = trimHistoryPageLinesToMaxBytes(
      partialEvents,
      partialLines,
      false,
      8 * 1024 * 1024,
      undefined,
      { omitOversizedUnit: true },
    );
    expect(omittedPartial.failed).toBe(false);
    expect(omittedPartial.events[0]).toMatchObject({
      type: "chat_output",
      streamId: "m-partial-9m",
      eof: false,
    });
  });
});
