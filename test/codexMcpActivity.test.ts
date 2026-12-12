import { describe, expect, test } from "vitest";
import { codexMcpItemActivity, codexRolloutMcpActivity, paginatedMcpHistory } from "../src/codex/codexMcpActivity.js";
import { toolActivityContentKey } from "../src/codex/codexToolActivity.js";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";

const invocation = { server: "logic_pro", tool: "logic_transport", arguments: { command: "goto_position" } };

function live(result: unknown, extra: Record<string, unknown> = {}) {
  return codexMcpItemActivity({ type: "mcpToolCall", id: "call-1", ...invocation,
    status: "failed", error: null, result, ...extra });
}

describe("Codex MCP 操作カード", () => {
  test.each(["structured", "text", "snake"])("成功・検証未完了をエラーにせず、live / rollout を揃える（%s）", (format) => {
    // 実測: goto_position が success:true / verified:false でも上位 status は failed。
    const body = { success: true, verified: false, reason: "readback_unavailable", observed: "18.1" };
    const result = { content: [{ type: "text", text: JSON.stringify(body) }],
      ...(format === "structured" ? { structuredContent: body } : format === "snake" ? { structured_content: body } : {}) };
    const activity = live(result);
    const replay = codexRolloutMcpActivity({ type: "mcp_tool_call_end", call_id: "call-1", invocation,
      result: { Ok: { ...result, isError: true } } });
    expect(activity).toMatchObject({ name: "MCP", id: "mcp-call-1", outcome: "unverified",
      label: "logic_pro / logic_transport · goto_position", description: "readback_unavailable" });
    expect(replay).toEqual(activity);
    expect(toolActivityContentKey(activity!)).toBe(toolActivityContentKey(replay!));
  });

  test("操作の拒否は具体的な理由を表示する", () => {
    const body = { success: false, error: "index_binding_corroboration_required", hint: "supply expected_name or target_ref" };
    const activity = live({ structuredContent: body });
    expect(activity).toMatchObject({ outcome: "failed",
      description: "index_binding_corroboration_required — supply expected_name or target_ref" });
    expect(live({ content: [{ type: "text", text: JSON.stringify(body) }] })).toEqual(activity);
  });

  test("成功フラグで通信エラーや明示された操作失敗を隠さない", () => {
    const result = { structuredContent: { success: true, verified: false } };
    expect(live(result, { error: { message: "connection lost" } }))
      .toMatchObject({ outcome: "connection_failed", description: "connection lost" });
    expect(codexRolloutMcpActivity({ type: "mcp_tool_call_end", call_id: "call-1", invocation,
      result: { Err: "connection lost", Ok: result } })).toEqual(live(result, { error: { message: "connection lost" } }));
    expect(live({ structuredContent: { success: true, error: { message: "partial failure" } } }))
      .toMatchObject({ outcome: "failed", description: "partial failure" });
    expect(live({ structuredContent: { success: false, error: "bad request" } }))
      .toMatchObject({ outcome: "failed", description: "bad request" });
    expect(live(null)).toMatchObject({ outcome: "failed" });
    expect(live({ content: [{ type: "text", text: '{"previous":{"success":true},"message":"failed now"}' }] }))
      .toMatchObject({ outcome: "failed", description: "failed now" });
  });

  test("通常の成功は実行済みカード、未完了や未知の result は流さない", () => {
    expect(live({ content: [{ type: "text", text: "ok" }] }, { status: "completed" })).toMatchObject({ outcome: "completed" });
    expect(live({ structuredContent: { success: true, verified: true } }, { status: "completed" }))
      .toMatchObject({ outcome: "completed" });
    expect(live(null, { status: "inProgress" })).toBeNull();
    expect(codexRolloutMcpActivity({ type: "mcp_tool_call_end", call_id: "x", result: {} })).toBeNull();
  });

  test("結果を欠く成功通知だけを省き、空の content・テキスト以外の結果・失敗は操作カードにする", () => {
    for (const result of [undefined, null, {}]) {
      expect(live(result, { status: "completed" })).toBeNull();
    }
    for (const result of [{ content: [] }, { content: [{ type: "image", data: "YWJj", mimeType: "image/png" }] }]) {
      expect(live(result, { status: "completed" })).toMatchObject({ outcome: "completed" });
    }
    expect(live(null, { error: { message: "connection lost" } }))
      .toMatchObject({ outcome: "connection_failed", description: "connection lost" });
    expect(live(null)).toMatchObject({ outcome: "failed" });
  });

  test("成功した MCP 呼び出しの任意データを失敗フラグとして解釈しない", () => {
    for (const body of [{ error: 0, count: 12 }, { success: false, message: "検索対象の記録" }]) {
      expect(live({ structuredContent: body }, { status: "completed" })).toMatchObject({ outcome: "completed" });
      expect(codexRolloutMcpActivity({ type: "mcp_tool_call_end", call_id: "call-1", invocation,
        result: { Ok: { isError: false, structuredContent: body } } })).toMatchObject({ outcome: "completed" });
    }
  });

  test("本文の success だけでは MCP が明示した失敗を成功に変えない", () => {
    for (const body of [{ success: true }, { success: true, verified: true }]) {
      expect(live({ structuredContent: body })).toMatchObject({ outcome: "failed" });
      expect(codexRolloutMcpActivity({ type: "mcp_tool_call_end", call_id: "call-1", invocation,
        result: { Ok: { isError: true, structuredContent: body } } })).toMatchObject({ outcome: "failed" });
    }
    expect(live({ isError: true, content: [{ type: "text", text: "partial failure" }] }, { status: "completed" }))
      .toMatchObject({ outcome: "failed", description: "partial failure" });
  });

  test("状態値の配列・オブジェクト・未知値を文字列へ暗黙変換しない", () => {
    for (const outcome of [["failed"], {}, 0, false, "future-status"]) {
      const decoded = decodeControlMessage(JSON.stringify({ type: "tool_activity", v: 1,
        id: "mcp-1", name: "MCP", label: "server / tool", outcome }));
      expect(decoded).toMatchObject({ type: "tool_activity", activity: { name: "MCP" } });
      if (decoded.type !== "tool_activity") throw new Error("tool_activity expected");
      expect(decoded.activity.outcome).toBeUndefined();
    }
  });

  test("同じ呼び出しは引数のキー順で二重表示せず、別の呼び出しは区別する", () => {
    const first = live(null, { arguments: { command: "play", params: { a: 1, b: 2 } } })!;
    const reordered = live(null, { arguments: { params: { b: 2, a: 1 }, command: "play" } })!;
    expect(toolActivityContentKey(first)).toBe(toolActivityContentKey(reordered));
    expect(toolActivityContentKey(first)).not.toBe(toolActivityContentKey({ ...first, id: "mcp-other-call" }));
  });

  test("長い入力と応答を制限し、ワイヤー往復で状態を保持する", () => {
    const activity = live({ content: [{ type: "text", text: "x".repeat(9000) }] }, { arguments: { data: "y".repeat(9000) } })!;
    expect(activity.description).toHaveLength(8000);
    expect(activity.command).toHaveLength(8000);
    expect(activity.descriptionTruncated).toBe(true);
    expect(activity.commandTruncated).toBe(true);
    expect(activity.mcpErrorFingerprint).toBeUndefined();
    for (const message of [{ type: "tool_activity", v: 1, activity } as const,
      { type: "session_tool_activity", v: 1, session: "test", serverSeq: 3, activity } as const]) {
      expect(decodeControlMessage(encodeControlMessage(message))).toEqual(message);
    }
  });

  test("短い本文にある印は保存時の省略にせず、履歴に入力がないことをワイヤーに残す", () => {
    const description = "head\n... MCP error truncated for persistence ...\ntail";
    const item = { type: "mcpToolCall", id: "call-1", ...invocation,
      arguments: null, status: "failed", error: { message: " \n\t" + description + " \n\t" } };
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const activity = codexMcpItemActivity(item, history)!;
    expect(activity).toMatchObject({ description, descriptionTruncated: false, mcpArgumentsMissingFromHistory: true });
    expect(activity.mcpErrorMiddleTruncated).toBeUndefined();
    expect(activity.mcpErrorFingerprint).toBeUndefined();
    expect(activity.command).toBeUndefined();
    expect(codexMcpItemActivity(item)).toEqual({
      id: activity.id, name: "MCP", label: activity.label, outcome: "connection_failed", commandTruncated: false,
      description, descriptionTruncated: false,
    });
    for (const message of [{ type: "tool_activity", v: 1, activity } as const,
      { type: "session_tool_activity", v: 1, session: "test", serverSeq: 3, activity } as const]) {
      expect(decodeControlMessage(encodeControlMessage(message))).toEqual(message);
    }
  });

  test("本文中の同じ印と、保存時に UTF-8 のバイト中央へ入った印を区別する", () => {
    const marker = "\n... MCP error truncated for persistence ...\n";
    const budget = 65_536 - marker.length;
    const leftBudget = Math.floor(budget / 2);
    const text = "original" + marker;
    const head = text + "🐉".repeat(Math.floor((leftBudget - Buffer.byteLength(text)) / 4));
    const tail = "a".repeat(budget - leftBudget - 4) + "tail";
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const activity = codexMcpItemActivity({ type: "mcpToolCall", id: "marker", ...invocation,
      status: "failed", error: { message: head + marker + tail } }, history)!;
    const chars = [...activity.description!];
    expect(chars).toHaveLength(8_000);
    const headLength = Math.floor((8_000 - marker.length) / 2);
    expect(chars.slice(0, headLength).join("")).toMatch(/^original\n\.\.\. MCP error truncated for persistence \.\.\.\n🐉+$/u);
    expect(chars.slice(headLength).join("")).toMatch(/^\n\.\.\. MCP error truncated for persistence \.\.\.\na+tail$/u);
  });

  test("表示に残る先頭が同じでも、64 KiB 以下のエラーは原文全体を照合に使う", () => {
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const prefix = "a".repeat(4_000);
    const suffix = "b".repeat(5_000);
    const item = { type: "mcpToolCall", id: "call-1", ...invocation, status: "failed" };
    const saved = codexMcpItemActivity({ ...item, error: { message: prefix + "timeout" + suffix } }, history)!;
    const matchingLive = codexMcpItemActivity({ ...item, error: { message: prefix + "timeout" + suffix } })!;
    const changedLive = codexMcpItemActivity({ ...item, error: { message: prefix + "permission denied" + suffix } })!;
    expect(saved.description).not.toContain("timeout");
    expect(changedLive.description).toContain("permission denied");
    expect(saved.mcpErrorFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(matchingLive.mcpErrorFingerprint).toBe(saved.mcpErrorFingerprint);
    expect(changedLive.mcpErrorFingerprint).not.toBe(saved.mcpErrorFingerprint);
    for (const message of [{ type: "tool_activity", v: 1, activity: saved } as const,
      { type: "session_tool_activity", v: 1, session: "test", serverSeq: 3, activity: matchingLive } as const]) {
      expect(decodeControlMessage(encodeControlMessage(message))).toEqual(message);
    }
  });

  test("保存時の先頭が空白だけのエラーも、生の両端でライブと照合できる", () => {
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const marker = "\n... MCP error truncated for persistence ...\n";
    const message = " ".repeat(40_000) + "a".repeat(39_999) + "Z";
    const budget = 65_536 - marker.length;
    const leftBudget = Math.floor(budget / 2);
    const item = { type: "mcpToolCall", id: "call-1", ...invocation, status: "failed" };
    const saved = codexMcpItemActivity({
      ...item, error: { message: message.slice(0, leftBudget) + marker + message.slice(-(budget - leftBudget)) },
    }, history)!;
    const matchingLive = codexMcpItemActivity({ ...item, error: { message } })!;
    const changedLive = codexMcpItemActivity({ ...item, error: { message: message.slice(0, -1) + "Y" } })!;
    expect(saved.description?.startsWith(marker)).toBe(true);
    expect(saved.description?.endsWith("Z")).toBe(true);
    expect(matchingLive.description).toBe(changedLive.description);
    expect(saved.mcpErrorFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(matchingLive.mcpErrorFingerprint).toBe(saved.mcpErrorFingerprint);
    expect(changedLive.mcpErrorFingerprint).not.toBe(saved.mcpErrorFingerprint);
  });

  test("64 KiB の保存範囲にある末端寄りの理由の違いを照合に使う", () => {
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const marker = "\n... MCP error truncated for persistence ...\n";
    const budget = 65_536 - marker.length;
    const leftBudget = Math.floor(budget / 2);
    const prefix = " ".repeat(32_100);
    const suffix = "x".repeat(40_000) + "Z";
    const message = prefix + "timeout" + suffix;
    const item = { type: "mcpToolCall", id: "call-1", ...invocation, status: "failed" };
    const saved = codexMcpItemActivity({
      ...item, error: { message: message.slice(0, leftBudget) + marker + message.slice(-(budget - leftBudget)) },
    }, history)!;
    const matchingLive = codexMcpItemActivity({ ...item, error: { message } })!;
    const changedLive = codexMcpItemActivity({ ...item, error: { message: prefix + "denied!" + suffix } })!;
    expect(saved.description).toMatch(/^timeout/u);
    expect(changedLive.description).toMatch(/^denied!/u);
    expect(matchingLive.mcpErrorFingerprint).toBe(saved.mcpErrorFingerprint);
    expect(changedLive.mcpErrorFingerprint).not.toBe(saved.mcpErrorFingerprint);
  });

  test("保存される UTF-8 の先頭と末尾は、文字の途中にバイト上限が来てもライブと一致する", () => {
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const marker = "\n... MCP error truncated for persistence ...\n";
    const budget = 65_536 - marker.length;
    const leftBudget = Math.floor(budget / 2);
    const rightBudget = budget - leftBudget;
    const head = "🐉" + "a".repeat(leftBudget - 5);
    const tail = "b".repeat(rightBudget - 5) + "雪";
    const item = { type: "mcpToolCall", id: "call-1", ...invocation, status: "failed" };
    const saved = codexMcpItemActivity({ ...item, error: { message: head + marker + tail } }, history)!;
    // 先頭側は 🐱 の1バイト目の後、末尾側は 🐶 の2バイト目の後に上限が来る。
    const message = head + "🐱" + "n".repeat(10_000) + "🐶" + tail;
    const matchingLive = codexMcpItemActivity({ ...item, error: { message } })!;
    expect(saved.description?.startsWith("🐉")).toBe(true);
    expect(saved.description?.endsWith("雪")).toBe(true);
    expect(saved.mcpErrorFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(matchingLive.mcpErrorFingerprint).toBe(saved.mcpErrorFingerprint);
  });

  test("保存上限以内で本来の本文に保存マーカーと同じ行があってもライブと照合できる", () => {
    const history = paginatedMcpHistory("paginated", "0.177.0");
    const marker = "\n... MCP error truncated for persistence ...\n";
    const message = "a".repeat(4_500) + marker + "b".repeat(4_500) + "Z";
    const item = { type: "mcpToolCall", id: "call-1", ...invocation, status: "failed", error: { message } };
    const saved = codexMcpItemActivity(item, history)!;
    const matchingLive = codexMcpItemActivity(item)!;
    expect(saved.description).toContain("\n…\n");
    expect(saved.description).not.toContain(marker);
    expect(saved.description?.endsWith("Z")).toBe(true);
    expect(matchingLive.description?.endsWith("Z")).toBe(false);
    expect(saved.mcpErrorFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(matchingLive.mcpErrorFingerprint).toBe(saved.mcpErrorFingerprint);
  });
});
