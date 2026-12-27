import { describe, expect, it } from "vitest";
import { ClaudeCompactRecovery } from "../src/chat/claudeCompactRecovery.js";
import { PROTOCOL_V1 } from "../src/protocol.js";

function fixture() {
  const recovery = new ClaudeCompactRecovery("session");
  let history = false;
  const observe = (record: Record<string, unknown>) => recovery.observe({ sessionId: "session", ...record }, history);
  const beginHistory = () => { history = true; };
  const finishHistory = () => {
    history = false;
    return recovery.finishHistory();
  };
  const boundary = () => observe({ type: "system", subtype: "compact_boundary" });
  const summary = () => observe({ type: "user", isCompactSummary: true });
  const root = (id: string, tail: string[]) => observe({
    type: "api-request",
    id,
    keep: 0,
    tail,
    querySource: "repl_main_thread",
    thread: { type: "create" },
  });
  const step = (seq: number, tail: string[], fields: Record<string, unknown> = {}) => observe({
    type: "api-request",
    base: `request-${seq - 1}`,
    id: `request-${seq}`,
    timestamp: `2026-12-28T02:00:${String(seq).padStart(2, "0")}Z`,
    keep: 1,
    tail,
    querySource: "repl_main_thread",
    thread: { type: "continue", previous_message_id: `msg-${seq - 1}` },
    ...fields,
  });
  const blob = (hash: string, toolUseId: string, text: string, fields: Record<string, unknown> = {}) => observe({
    type: "api-request-blob",
    hash,
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "private chain" },
        { type: "text", text }, { type: "tool_use", id: toolUseId, input: { command: "private input" } }],
    },
    ...fields,
  });
  const call = (toolUseId: string, fields: Record<string, unknown> = {}) => observe({
    type: "call-started", toolUseId, name: "Bash", input: "private input", ...fields,
  });
  const start = () => {
    boundary();
    summary();
    root("request-1", ["old-hash"]);
  };

  return { observe, recovery, boundary, summary, root, step, blob, call, start, beginHistory, finishHistory };
}

const output = (hash: string, text: string) => ({
  type: "chat_output",
  v: PROTOCOL_V1,
  streamId: `claude-compact:${hash}`,
  role: "assistant",
  text,
  eof: true,
});

describe("ClaudeCompactRecovery", () => {
  it("回収対象の API 行は圧縮の境界と要約が揃った後に読む", () => {
    const { recovery, summary, boundary, observe } = fixture();
    expect(recovery.wantsApiRecord("api-request-blob")).toBe(false);
    summary();
    expect(recovery.wantsApiRecord("api-request")).toBe(false);
    boundary();
    expect(recovery.wantsApiRecord("api-request")).toBe(false);
    observe({ type: "user", isCompactSummary: true, sessionId: "other" });
    expect(recovery.wantsApiRecord("call-started")).toBe(false);
    summary();
    expect(recovery.wantsApiRecord("api-request")).toBe(true);
    expect(recovery.wantsApiRecord("call-started")).toBe(false);
    observe({ type: "assistant", sessionId: "other" });
    expect(recovery.wantsApiRecord("api-request")).toBe(true);
    observe({ type: "assistant" });
    expect(recovery.wantsApiRecord("api-request")).toBe(false);
  });

  it("一件の差分に複数の発話があっても一件分の裏付けとして数える", () => {
    const { start, call, blob, step } = fixture();
    start();
    call("tool-a");
    call("tool-b");
    blob("fresh-a", "tool-a", "a");
    blob("fresh-b", "tool-b", "b");
    expect(step(2, ["fresh-a", "fresh-b"])).toEqual([]);
    call("tool-c");
    blob("fresh-c", "tool-c", "c");
    expect(step(3, ["fresh-c"])).toEqual([output("fresh-a", "a"), output("fresh-b", "b"), output("fresh-c", "c")]);
  });

  it("異なる差分二件で裏付けが取れた公開テキストを安定 ID で返す", () => {
    const run = () => {
      const { start, call, blob, step, observe } = fixture();
      start();
      expect(call("tool-a")).toEqual([]);
      expect(blob("fresh-a", "tool-a", "確認します。\n")).toEqual([]);
      expect(step(2, ["fresh-a", "fresh-a", "old-hash"])).toEqual([]);
      expect(step(3, ["result"])).toEqual([]);
      observe({ type: "user", isMeta: true, message: { role: "user", content: "private user injection" } });
      observe({ type: "assistant", isSidechain: true, message: { role: "assistant", content: "private sidechain" } });
      call("tool-b");
      blob("fresh-b", "tool-b", "終わりました。");
      return step(4, ["fresh-b", "fresh-a"]);
    };
    const actual = run();
    expect(actual).toEqual([output("fresh-a", "確認します。\n"), output("fresh-b", "終わりました。")]);
    expect(run()).toEqual(actual);
  });

  it("正規の発話が戻る通常パターンでは保留中の複製を出さない", () => {
    const { start, observe, call, blob, step } = fixture();
    start();
    call("tool-a");
    blob("fresh-a", "tool-a", "正規の本文");
    expect(step(2, ["fresh-a"])).toEqual([]);
    expect(observe({ type: "assistant", message: { role: "assistant", content: "正規の本文" } })).toEqual([]);
    call("tool-b");
    blob("fresh-b", "tool-b", "次の正規の本文");
    expect(step(3, ["fresh-b"])).toEqual([]);
  });

  it("履歴の途中で復帰した区間は保留分を破棄し、同じメッセージ ID と本文でだけ別名を返す", () => {
    const { beginHistory, finishHistory, start, step, call, blob, observe } = fixture();
    beginHistory();
    start();
    call("tool-a");
    blob("fresh-a", "tool-a", "a");
    expect(step(2, ["fresh-a"])).toEqual([]);
    call("tool-b");
    blob("fresh-b", "tool-b", "b");
    expect(step(3, ["fresh-b"])).toEqual([]);
    const canonical = (id: string, text: string, sessionId = "session") => observe({
      type: "assistant",
      uuid: "canonical",
      sessionId,
      message: { id, role: "assistant", content: [{ type: "text", text }] },
    });
    expect(canonical("msg-1", "different")).toEqual([]);
    expect(canonical("wrong-id", "a")).toEqual([]);
    expect(canonical("msg-1", "a", "other")).toEqual([]);
    expect(canonical("msg-1", "a")).toEqual([{
      type: "chat_stream_alias",
      v: PROTOCOL_V1,
      streamId: "canonical",
      aliasStreamIds: ["claude-compact:fresh-a"],
    }]);
    expect(canonical("msg-1", "a")).toEqual([]);
    expect(finishHistory()).toEqual([]);
  });

  it("最初の EOF で現在の未解決区間だけを出し、時刻を差分リクエスト単位で保持する", () => {
    const { beginHistory, finishHistory, recovery, start, step, call, blob, observe } = fixture();
    beginHistory();
    start();
    call("tool-a");
    blob("discard-a", "tool-a", "discard a");
    step(2, ["discard-a"]);
    call("tool-b");
    blob("discard-b", "tool-b", "discard b");
    step(3, ["discard-b"]);
    observe({ type: "user", uuid: "canonical-user" });
    start();
    call("tool-c");
    blob("fresh-c", "tool-c", "c");
    expect(step(2, ["fresh-c"])).toEqual([]);
    call("tool-d");
    blob("fresh-d", "tool-d", "d");
    expect(step(3, ["fresh-d"])).toEqual([]);

    const result = finishHistory();
    expect(result).toEqual([output("fresh-c", "c"), output("fresh-d", "d")]);
    expect(result.map((message) => recovery.timestampOf(message)))
      .toEqual(["2026-12-28T02:00:02Z", "2026-12-28T02:00:03Z"]);
    expect(finishHistory()).toEqual([]);
    call("tool-e");
    blob("fresh-e", "tool-e", "e");
    expect(step(4, ["fresh-e"])).toEqual([output("fresh-e", "e")]);
  });

  it("再圧縮のスナップショットや既出のハッシュから発話を再生しない", () => {
    const { start, call, blob, step, root } = fixture();
    start();
    call("tool-a");
    blob("fresh-a", "tool-a", "a");
    expect(step(2, ["fresh-a"])).toEqual([]);
    call("tool-b");
    blob("fresh-b", "tool-b", "b");
    expect(step(3, ["fresh-b"])).toEqual([output("fresh-a", "a"), output("fresh-b", "b")]);
    call("tool-c");
    blob("root-copy", "tool-c", "copied");
    expect(root("request-4", ["fresh-a", "root-copy"])).toEqual([]);
    call("tool-d");
    blob("fresh-d", "tool-d", "d");
    expect(step(5, ["root-copy", "fresh-a", "fresh-d"])).toEqual([output("fresh-d", "d")]);
  });

  it("同じセッションの実行を確認できるメインスレッドの差分だけを使う", () => {
    const { start, call, blob, step, observe } = fixture();
    start();
    call("tool-a", { sessionId: "other" });
    blob("unconfirmed-call", "tool-a", "未確認");
    call("tool-b");
    blob("cross-session", "tool-b", "別セッション", { sessionId: "other" });
    blob("sidechain", "tool-b", "別スレッド", { isSidechain: true });
    observe({
      type: "api-request-blob",
      hash: "user-injection",
      message: { role: "user", content: [{ type: "text", text: "内部指示" }, { type: "tool_use", id: "tool-b" }] },
    });
    observe({
      type: "api-request-blob",
      hash: "text-only",
      message: { role: "assistant", content: [{ type: "text", text: "実行と対応しない本文" }] },
    });
    call("tool-c");
    blob("subagent", "tool-c", "サブエージェント");
    expect(step(2, ["subagent"], { querySource: "subagent" })).toEqual([]);
    expect(step(2, ["unconfirmed-call", "cross-session", "sidechain", "user-injection", "text-only"])).toEqual([]);
    call("tool-d");
    blob("fresh-d", "tool-d", "d");
    expect(step(3, ["fresh-d"])).toEqual([]);
    call("tool-e");
    blob("fresh-e", "tool-e", "e");
    expect(step(4, ["fresh-e"])).toEqual([output("fresh-d", "d"), output("fresh-e", "e")]);
  });

  it("差分チェーンに欠落があれば新しいスナップショットを待つ", () => {
    const { start, call, blob, step, root, recovery } = fixture();
    start();
    call("tool-a");
    blob("fresh-a", "tool-a", "a");
    expect(step(2, ["fresh-a"])).toEqual([]);
    call("tool-b");
    blob("fresh-b", "tool-b", "b");
    expect(step(3, ["fresh-b"], { base: "missing-request" })).toEqual([]);
    expect(recovery.wasHistoryTruncated()).toBe(true);
    expect(step(3, ["fresh-b"])).toEqual([]);
    root("request-4", ["fresh-a", "fresh-b"]);
    call("tool-c");
    blob("fresh-c", "tool-c", "c");
    expect(step(5, ["fresh-c"])).toEqual([]);
    call("tool-d");
    blob("fresh-d", "tool-d", "d");
    expect(step(6, ["fresh-d"])).toEqual([output("fresh-c", "c"), output("fresh-d", "d")]);
    expect(recovery.wasHistoryTruncated()).toBe(true);
    start();
    expect(recovery.wasHistoryTruncated()).toBe(false);
  });

  it("履歴の件数上限で先頭を捨てた場合は圧縮境界へ接続できない", () => {
    const { beginHistory, finishHistory, start, recovery, call, blob, step } = fixture();
    beginHistory();
    start();
    for (let i = 2; i <= 259; i += 1) {
      call(`tool-${i}`);
      blob(`fresh-${i}`, `tool-${i}`, `本文${i}`);
      expect(step(i, [`fresh-${i}`], { timestamp: "2026-12-28T02:00:00Z" })).toEqual([]);
    }
    expect(finishHistory()).toHaveLength(256);
    expect(recovery.wasHistoryTruncated()).toBe(true);
  });

  it("参照上限からの再開は正規行が復帰した後の新しい境界に限る", () => {
    const { start, call, blob, step, root, recovery, observe } = fixture();
    start();
    for (let i = 0; i < 16; i += 1) {
      root("request-1", Array.from({ length: 2048 }, (_, j) => `past-${i}-${j}`));
    }
    expect(recovery.wasHistoryTruncated()).toBe(true);
    start();
    call("tool-a");
    blob("fresh-a", "tool-a", "a");
    expect(step(2, ["fresh-a"])).toEqual([]);
    expect(recovery.wasHistoryTruncated()).toBe(true);
    observe({ type: "assistant", uuid: "canonical" });
    start();
    call("tool-b");
    blob("fresh-b", "tool-b", "b");
    expect(step(2, ["fresh-b"])).toEqual([]);
    call("tool-c");
    blob("fresh-c", "tool-c", "c");
    expect(step(3, ["fresh-c"])).toEqual([output("fresh-b", "b"), output("fresh-c", "c")]);
  });

  it("内部ブロックは本文にもツール実行との照合にも使わない", () => {
    const { start, call, blob, observe, step } = fixture();
    start();
    call("tool-a");
    observe({ type: "api-request-blob", hash: "internal-tool", message: { role: "assistant", content: [
      { type: "text", text: "未確認" },
      { type: "tool_use", id: "tool-a", neutralizedByFork: true },
    ] } });
    expect(step(2, ["internal-tool"])).toEqual([]);
    call("tool-b");
    observe({ type: "api-request-blob", hash: "fresh-b", message: { role: "assistant", content: [
      { type: "text", text: "内部", isMeta: true },
      { type: "text", text: "別経路", isSidechain: true },
      { type: "text", text: "b" },
      { type: "tool_use", id: "tool-b" },
    ] } });
    expect(step(3, ["fresh-b"])).toEqual([]);
    call("tool-c");
    blob("fresh-c", "tool-c", "c");
    expect(step(4, ["fresh-c"])).toEqual([output("fresh-b", "b"), output("fresh-c", "c")]);
  });
});
