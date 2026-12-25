// codexRolloutTailer.test.ts — codex rollout の解決/tail/イベント変換のテスト

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  CodexRolloutTailer,
  COLLABORATION_MODE_STREAM_ID,
  CONTEXT_STREAM_ID,
  CONTEXT_WINDOW_STREAM_ID,
  HISTORY_BEGIN_STREAM_ID,
  HISTORY_DONE_STREAM_ID,
  MODEL_STREAM_ID,
  type CodexTurnLifecycleEvent,
} from "../src/codex/codexRolloutTailer.js";
import { codexItemToolActivities } from "../src/codex/codexToolActivity.js";
import type { ControlMessage, ToolActivity } from "../src/protocol.js";
import { makeTempDir } from "./helpers.js";
import limits from "./fixtures/codex-limit-notifications.json";

/** session_meta + 任意イベント行から rollout JSONL を作る。 */
function writeRollout(
  root: string,
  relDir: string,
  fileName: string,
  cwd: string,
  eventLines: string[],
  sessionId = "abc",
  metaFields: Record<string, unknown> = {},
): string {
  const dir = path.join(root, relDir);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, fileName);
  const meta = JSON.stringify({
    timestamp: "2026-07-06T00:00:00.000Z",
    type: "session_meta",
    payload: { id: sessionId, cwd, cli_version: "0.139.0", ...metaFields },
  });
  fs.writeFileSync(p, [meta, ...eventLines].join("\n") + "\n");
  return p;
}

function userMsg(text: string, clientId?: string): string {
  return JSON.stringify({ type: "event_msg",
    payload: { type: "user_message", message: text, ...(clientId ? { client_id: clientId } : {}) } });
}
function agentMsg(text: string, phase = "final_answer"): string {
  return JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: text, phase } });
}
function agentItem(id: string, text: string, phase = "final_answer"): string {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      id,
      role: "assistant",
      content: [{ type: "output_text", text }],
      phase,
    },
  });
}
function turnContext(model: string): string {
  return JSON.stringify({ type: "turn_context", payload: { model } });
}
function tokenCount(contextTokens: number, contextWindow?: number): string {
  return JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        // 累積値を現在値と意図的に変え、context 使用量へ誤採用しないことを固定する。
        total_token_usage: { total_tokens: contextTokens + 1_000_000 },
        last_token_usage: { total_tokens: contextTokens },
        ...(contextWindow !== undefined ? { model_context_window: contextWindow } : {}),
      },
    },
  });
}

function taskLifecycle(
  type: "task_started" | "task_complete" | "turn_aborted",
  turnId: string,
): string {
  return JSON.stringify({ type: "event_msg", payload: { type, turn_id: turnId } });
}

describe("CodexRolloutTailer.resolveRollout", () => {
  test("rollout は summary_text だけ読み、同じ項目 ID でもターンを区別する", async () => {
    const root = makeTempDir("codex-reasoning");
    const cwd = makeTempDir("codex-cwd");
    const reasoning = (text: string) => JSON.stringify({
      type: "response_item",
      payload: { type: "reasoning", id: "same", content: ["RAW"], encrypted_content: "SECRET",
        summary: [{ type: "reasoning_text", text: "IGNORE" }, { type: "summary_text", text }] },
    });
    writeRollout(root, "2026/07/06", "rollout-summary.jsonl", cwd, [
      taskLifecycle("task_started", "turn-a"), userMsg("質問"),
      reasoning(" "), reasoning("要約"), taskLifecycle("task_complete", "turn-a"),
      taskLifecycle("task_started", "turn-b"), reasoning("別ターン"),
    ]);
    const tail = new CodexRolloutTailer({ sessionsRoot: root });
    const rows = await Array.fromAsync(tail.streamHistory(cwd, null, new AbortController().signal));
    const summaries = rows.filter((row) => row.type === "codex_reasoning_summary");
    expect(summaries).toMatchObject([
      { state: "complete", turnId: "turn-a", paragraphs: ["要約"] },
      { state: "complete", turnId: "turn-b", paragraphs: ["別ターン"] },
    ]);
    expect(summaries[0]?.id).not.toBe(summaries[1]?.id);
    expect(JSON.stringify(rows)).not.toMatch(/RAW|SECRET|IGNORE/);
  });
  test("cwd 一致の rollout を解決し、非一致は無視する", () => {
    const root = makeTempDir("codex-resolve");
    const cwd = makeTempDir("codex-cwd");
    const other = makeTempDir("codex-other");
    writeRollout(root, "2026/07/06", "rollout-a.jsonl", other, [userMsg("x")]);
    const want = writeRollout(root, "2026/07/06", "rollout-b.jsonl", cwd, [userMsg("hello")]);
    expect(CodexRolloutTailer.resolveRollout(cwd, root)).toBe(want);
    expect(CodexRolloutTailer.resolveRollout(makeTempDir("codex-nomatch"), root)).toBeNull();
  });

  test("同一 cwd が複数あれば mtime 最新を選ぶ", () => {
    const root = makeTempDir("codex-newest");
    const cwd = makeTempDir("codex-cwd2");
    const older = writeRollout(root, "2026/07/05", "rollout-old.jsonl", cwd, [userMsg("old")]);
    const newer = writeRollout(root, "2026/07/06", "rollout-new.jsonl", cwd, [userMsg("new")]);
    // mtime を明示的にずらす。
    fs.utimesSync(older, new Date("2026-07-05"), new Date("2026-07-05"));
    fs.utimesSync(newer, new Date("2026-07-06"), new Date("2026-07-06"));
    expect(CodexRolloutTailer.resolveRollout(cwd, root)).toBe(newer);
  });

  test("newerThanMs より古い rollout は候補から除外する", () => {
    const root = makeTempDir("codex-newer-than");
    const cwd = makeTempDir("codex-cwd3");
    const f = writeRollout(root, "2026/07/06", "rollout.jsonl", cwd, [userMsg("x")]);
    const mtime = fs.statSync(f).mtimeMs;
    expect(CodexRolloutTailer.resolveRollout(cwd, root, mtime + 1000)).toBeNull();
    expect(CodexRolloutTailer.resolveRollout(cwd, root, mtime - 1000)).toBe(f);
  });

  test("provider session ID 指定時は同一 cwd の最新ではなく対象 rollout を選ぶ", () => {
    const root = makeTempDir("codex-preferred");
    const cwd = makeTempDir("codex-preferred-cwd");
    const wanted = writeRollout(
      root, "2026/07/05", "rollout-wanted.jsonl", cwd, [userMsg("wanted")], "thread-wanted",
    );
    const other = writeRollout(
      root, "2026/07/06", "rollout-other.jsonl", cwd, [userMsg("other")], "thread-other",
    );
    fs.utimesSync(wanted, new Date("2026-07-05"), new Date("2026-07-05"));
    fs.utimesSync(other, new Date("2026-07-06"), new Date("2026-07-06"));

    expect(CodexRolloutTailer.resolveRollout(cwd, root, null, "thread-wanted")).toBe(wanted);
    expect(CodexRolloutTailer.resolveRollout(cwd, root, null, "missing")).toBeNull();
  });
});

describe("CodexRolloutTailer.streamForCwd（有限 tail）", () => {
  test("確認カードの rollout は call_id の一致する正常結果だけを結ぶ", async () => {
    const root = makeTempDir("codex-review-root");
    const cwd = makeTempDir("codex-review-cwd");
    const deckId = "rc-12345678-1234-1234-1234-123456789abc";
    const json = JSON.stringify({ v: 1, ok: true, deckId, cards: 2, conversation: "s-current", warnings: [] });
    const row = (payload: object) => JSON.stringify({ type: "response_item", payload });
    const call = (id: string) => row({
      type: "function_call", name: "exec_command", call_id: id,
      arguments: JSON.stringify({ cmd: "tailii-host review put --json" }),
    });
    const result = (id: string, output: unknown) => row({ type: "function_call_output", call_id: id, output });
    writeRollout(root, "2026/07/06", "rollout-a.jsonl", cwd, [
      call("success"), call("failed"), call("invalid"),
      result("unmatched", json),
      result("success", [{ type: "input_text", text: "Wall time: 0.01 s\nOutput:\n" + json }]),
      result("failed", "Process exited with code -1\nOutput:\n" + json),
      result("invalid", '{"ok":true,"deckId":"fake"}'), call("pending"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const activities = (await collect(tailer, cwd))
      .flatMap((event) => event.type === "tool_activity" ? [event.activity] : []);
    // 結果の無い呼び出し（pending）は、まだ終わっていないので出さない。
    expect(activities.map(({ id, reviewDeckId }) => [id, reviewDeckId])).toEqual([
      ["success", deckId], ["failed", undefined], ["invalid", undefined],
    ]);
  });

  async function collect(tailer: CodexRolloutTailer, cwd: string): Promise<ControlMessage[]> {
    const out: ControlMessage[] = [];
    for await (const m of tailer.streamForCwd(cwd, null)) out.push(m);
    return out;
  }

  test("大きい画像行を跨いで全履歴を最後まで読み、前後の発言と境界・user alias を維持する", async () => {
    const root = makeTempDir("codex-large-history");
    const cwd = makeTempDir("codex-large-history-cwd");
    writeRollout(root, "2026/09/08", "r.jsonl", cwd, [
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: {
        type: "UserMessage", id: "old-user", client_id: "client-old",
        content: [{ type: "text", text: "過去の質問" }],
      } } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output",
        call_id: "image", output: "A".repeat(8 * 1024 * 1024) } }),
      agentItem("final", "履歴の最後"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0, emitReplayDoneMarker: true });
    const messages = await collect(tailer, cwd);
    expect(messages.filter((m) => m.type === "chat_output").map((m) => m.streamId)).toEqual([
      HISTORY_BEGIN_STREAM_ID, "codex-user-client-old", "codex-item-final", HISTORY_DONE_STREAM_ID,
    ]);
    expect(messages[1]).toMatchObject({ type: "chat_stream_alias", streamId: "codex-user-client-old",
      aliasStreamIds: ["codex-item-old-user"] });
  });

  test("本文を出さない大きい行の走査中も購読解除を受け、残りの履歴を配信しない", async () => {
    const root = makeTempDir("codex-large-history-abort");
    const cwd = makeTempDir("codex-large-history-abort-cwd");
    writeRollout(root, "2026/09/08", "r.jsonl", cwd, [
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output",
        call_id: "image", output: "A".repeat(8 * 1024 * 1024) } }),
      agentItem("after-abort", "離脱後には送らない"),
    ]);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 0);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0, emitReplayDoneMarker: true });
    const messages: ControlMessage[] = [];
    try {
      for await (const message of tailer.streamForCwd(cwd, null, abort.signal)) messages.push(message);
    } finally { clearTimeout(timer); }
    expect(abort.signal.aborted).toBe(true);
    expect(messages).toEqual([{ type: "chat_output", v: 1, streamId: HISTORY_BEGIN_STREAM_ID,
      role: "system", text: "", eof: true }]);
  });

  test("newerThanMs は rollout 内の切断前本文を除外し、連番は全履歴と同じに保つ（reattach-since）", async () => {
    const root = makeTempDir("codex-stream-newer-lines");
    const cwd = makeTempDir("codex-stream-newer-cwd");
    const line = (timestamp: string, text: string) => JSON.stringify({ timestamp, type: "event_msg",
      payload: { type: "agent_message", message: text, phase: "final_answer" } });
    writeRollout(root, "2026/07/12", "r.jsonl", cwd, [
      line("2020-01-01T00:00:00.000Z", "既表示"),
      line("2020-01-01T00:00:02.000Z", "停止中の追記"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const messages: ControlMessage[] = [];
    for await (const message of tailer.streamForCwd(
      cwd, Date.parse("2020-01-01T00:00:01.000Z"), undefined, "abc",
    )) messages.push(message);
    // 起点より前の行も数えるので、全履歴で読んだときと同じ codex-turn-2（1 から振り直すと既表示の
    // codex-turn-1 と衝突し、iOS が新しい応答を読み飛ばす）。
    expect(messages.filter((message) => message.type === "chat_output")).toEqual([
      { type: "chat_output", v: 1, streamId: "codex-turn-2", role: "assistant",
        text: "停止中の追記", eof: true },
    ]);
  });

  test("newerThanMs: 起点より後に書き込みの無い rollout も会話 id 指定なら開き、空の差分と履歴完了を返す", async () => {
    const root = makeTempDir("codex-stream-newer-stale");
    const cwd = makeTempDir("codex-stream-newer-stale-cwd");
    const file = writeRollout(root, "2026/07/12", "r.jsonl", cwd, [
      JSON.stringify({ timestamp: "2020-01-01T00:00:00.000Z", type: "event_msg",
        payload: { type: "agent_message", message: "既表示", phase: "final_answer" } }),
    ]);
    const past = new Date("2020-01-01T00:00:00.000Z");
    fs.utimesSync(file, past, past);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0, emitReplayDoneMarker: true });
    const messages: ControlMessage[] = [];
    for await (const message of tailer.streamForCwd(cwd, Date.parse("2020-01-01T00:55:00.000Z"), undefined, "abc")) {
      messages.push(message);
    }
    expect(messages.filter((message) => message.type === "chat_output").map((message) =>
      message.type === "chat_output" ? message.streamId : "")).toEqual(["pc:history-done"]);
  });

  test("newerThanMs: 起点より前の行が保留した本文は、次の行で確定しても出力しない", async () => {
    const root = makeTempDir("codex-stream-newer-pending");
    const cwd = makeTempDir("codex-stream-newer-pending-cwd");
    const line = (timestamp: string, text: string) => JSON.stringify({ timestamp, type: "event_msg",
      payload: { type: "agent_message", message: text, phase: "final_answer" } });
    writeRollout(root, "2026/07/12", "r.jsonl", cwd, [
      line("2020-01-01T00:00:00.000Z", "既表示（mirror 無しの旧形式で保留される）"),
      line("2020-01-01T00:00:02.000Z", "停止中の追記"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const messages: ControlMessage[] = [];
    for await (const message of tailer.streamForCwd(
      cwd, Date.parse("2020-01-01T00:00:01.000Z"), undefined, "abc",
    )) messages.push(message);
    const outputs = messages.filter((message) => message.type === "chat_output");
    expect(outputs.map((message) => message.type === "chat_output" ? message.text : "")).toEqual(["停止中の追記"]);
  });

  test("差分の既存行・改行なしの最終行・追記行は lifecycle と出力で同じパース結果を使う", async () => {
    const root = makeTempDir("codex-single-parse");
    const cwd = makeTempDir("codex-single-parse-cwd");
    const boundary = 1_600_000_000_000;
    const event = (timestamp: number | string, payload: object) =>
      JSON.stringify({ timestamp, type: "event_msg", payload });
    const old = event(boundary, { type: "user_message", message: "既表示" });
    const catchup = event(boundary / 1_000 + 1, { type: "user_message", message: "停止中の追記" });
    const malformed = '{"type":"event_msg","payload":';
    const started = event(boundary + 1, { type: "task_started", turn_id: "turn-current" });
    const completed = event(boundary + 2, { type: "task_complete", turn_id: "turn-current" });
    const live = event(new Date(boundary + 3).toISOString(), { type: "user_message", message: "購読後の追記" });
    const file = writeRollout(root, "2026/07/12", "r.jsonl", cwd, [old, catchup, malformed]);
    fs.appendFileSync(file, started);
    const lifecycle: CodexTurnLifecycleEvent[] = [];
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      pollIntervalMs: 5,
      tailDeadlineMs: 500,
      emitReplayDoneMarker: true,
      onTurnLifecycle: (event) => lifecycle.push(event),
    });
    const abort = new AbortController();
    const messages: ControlMessage[] = [];
    const parse = vi.spyOn(JSON, "parse");
    let parsedLines: string[];
    try {
      for await (const message of tailer.streamForCwd(cwd, boundary, abort.signal, "abc")) {
        messages.push(message);
        if (message.type === "chat_output" && message.streamId === HISTORY_DONE_STREAM_ID) {
          fs.appendFileSync(file, `\n${completed}\r\n${live}\n`);
        }
        if (message.type === "chat_output" && message.text === "購読後の追記") abort.abort();
      }
      parsedLines = parse.mock.calls.map(([input]) => input.trimEnd());
    } finally {
      parse.mockRestore();
    }
    const lines = [old, catchup, malformed, started, completed, live];
    expect(parsedLines.filter((line) => lines.includes(line))).toEqual(lines);
    expect(lifecycle).toEqual([
      { state: "active", turnId: "turn-current" },
      { state: "done", turnId: "turn-current", outcome: "completed" },
    ]);
    expect(messages.flatMap((message) =>
      message.type === "chat_output" && message.role === "user" ? [message.text] : []
    )).toEqual(["停止中の追記", "購読後の追記"]);
  });

  test("初回EOFでは履歴中の最新turn状態だけを通知する", async () => {
    const root = makeTempDir("codex-lifecycle-catchup");
    const cwd = makeTempDir("codex-lifecycle-catchup-cwd");
    writeRollout(root, "2026/07/31", "r.jsonl", cwd, [
      taskLifecycle("task_started", "turn-old"),
      taskLifecycle("task_complete", "turn-old"),
      taskLifecycle("task_started", "turn-current"),
      taskLifecycle("task_complete", "turn-current"),
    ]);
    const lifecycle: CodexTurnLifecycleEvent[] = [];
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      tailDeadlineMs: 0,
      onTurnLifecycle: (event) => lifecycle.push(event),
    });

    await collect(tailer, cwd);

    expect(lifecycle).toEqual([{ state: "done", turnId: "turn-current", outcome: "completed" }]);
  });

  test("初回EOF後に追記されたtask_completeをライブ通知する", async () => {
    const root = makeTempDir("codex-lifecycle-live");
    const cwd = makeTempDir("codex-lifecycle-live-cwd");
    const rollout = writeRollout(root, "2026/07/31", "r.jsonl", cwd, [
      taskLifecycle("task_started", "turn-live"),
    ]);
    const lifecycle: CodexTurnLifecycleEvent[] = [];
    const abort = new AbortController();
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      pollIntervalMs: 5,
      tailIndefinitely: true,
      onTurnLifecycle: (event) => lifecycle.push(event),
    });
    const pump = (async () => {
      for await (const _ of tailer.streamForCwd(cwd, null, abort.signal)) {
        // lifecycle だけを検証する。
      }
    })();
    await vi.waitFor(() =>
      expect(lifecycle).toEqual([{ state: "active", turnId: "turn-live" }]));

    fs.appendFileSync(rollout, taskLifecycle("task_complete", "turn-live") + "\n");
    await vi.waitFor(() => expect(lifecycle).toEqual([
      { state: "active", turnId: "turn-live" },
      { state: "done", turnId: "turn-live", outcome: "completed" },
    ]));
    abort.abort();
    await pump;
  });

  test("終端の終わり方: task_complete = 完了 / error 付き = 失敗（本文つき）/ turn_aborted = 中断（予算到達も中断）", async () => {
    const root = makeTempDir("codex-lifecycle-outcome");
    const cwd = makeTempDir("codex-lifecycle-outcome-cwd");
    const rollout = writeRollout(root, "2026/07/31", "r.jsonl", cwd, [taskLifecycle("task_started", "t-ok")]);
    const lifecycle: CodexTurnLifecycleEvent[] = [];
    const abort = new AbortController();
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root, pollIntervalMs: 5, tailIndefinitely: true, onTurnLifecycle: (event) => lifecycle.push(event),
    });
    const pump = (async () => {
      for await (const _ of tailer.streamForCwd(cwd, null, abort.signal)) {
        // lifecycle だけを検証する。
      }
    })();
    await vi.waitFor(() => expect(lifecycle).toHaveLength(1));
    fs.appendFileSync(rollout, [
      taskLifecycle("task_complete", "t-ok"),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t-fail",
        error: { message: "Selected model is at capacity" } } }),
      JSON.stringify(limits.usageRollout),
      JSON.stringify({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "t-budget", reason: "budget_limited" } }),
    ].join("\n") + "\n");
    await vi.waitFor(() => expect(lifecycle.filter((event) => event.state === "done")).toEqual([
      { state: "done", turnId: "t-ok", outcome: "completed" },
      { state: "done", turnId: "t-fail", outcome: "failed", errorKind: "other", errorMessage: "Selected model is at capacity" },
      { state: "done", turnId: "turn-usage", outcome: "failed", errorKind: "usage_limit", errorMessage: "You've hit your usage limit." },
      { state: "done", turnId: "t-budget", outcome: "interrupted" },
    ]));
    abort.abort();
    await pump;
  });

  test("turn_abortedを処理完了としてライブ通知する", async () => {
    const root = makeTempDir("codex-lifecycle-aborted");
    const cwd = makeTempDir("codex-lifecycle-aborted-cwd");
    const rollout = writeRollout(root, "2026/07/31", "r.jsonl", cwd, [
      taskLifecycle("task_started", "turn-aborted"),
    ]);
    const lifecycle: CodexTurnLifecycleEvent[] = [];
    const abort = new AbortController();
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      pollIntervalMs: 5,
      tailIndefinitely: true,
      onTurnLifecycle: (event) => lifecycle.push(event),
    });
    const pump = (async () => {
      for await (const _ of tailer.streamForCwd(cwd, null, abort.signal)) {
        // lifecycle だけを検証する。
      }
    })();
    await vi.waitFor(() =>
      expect(lifecycle).toEqual([{ state: "active", turnId: "turn-aborted" }]));

    fs.appendFileSync(rollout, taskLifecycle("turn_aborted", "turn-aborted") + "\n");
    await vi.waitFor(() => expect(lifecycle).toEqual([
      { state: "active", turnId: "turn-aborted" },
      { state: "done", turnId: "turn-aborted", outcome: "interrupted" },
    ]));
    abort.abort();
    await pump;
  });

  test("user_message / agent_message(commentary, partial_answer, final_answer) を chat_output に変換する", async () => {
    const root = makeTempDir("codex-stream");
    const cwd = makeTempDir("codex-stream-cwd");
    writeRollout(root, "2026/07/06", "r.jsonl", cwd, [
      userMsg("質問です", "client-user-1"),
      agentMsg("途中経過", "commentary"),
      agentMsg("未知の phase", "answer"),
      // Codex 0.162+: 後ろに出力やツールが続く回答の断片。本文として出す。
      agentMsg("回答の前半", "partial_answer"),
      agentMsg("最終回答"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const chats = msgs.filter((m) => m.type === "chat_output") as Extract<
      ControlMessage,
      { type: "chat_output" }
    >[];
    expect(chats.map((c) => [c.role, c.text])).toEqual([
      ["user", "質問です"],
      ["assistant", "途中経過"],
      ["assistant", "回答の前半"],
      ["assistant", "最終回答"],
    ]);
    expect(chats[0]?.streamId).toBe("codex-user-client-user-1");
    expect(chats.every((c) => c.eof)).toBe(true);
    // streamId はターンごとに一意。
    expect(new Set(chats.map((c) => c.streamId)).size).toBe(4);
  });

  test("assistant の rollout/live ID を alias で結び再接続時の二重表示を防ぐ", async () => {
    const root = makeTempDir("codex-stream-alias");
    const cwd = makeTempDir("codex-stream-alias-cwd");
    writeRollout(root, "2026/07/31", "r.jsonl", cwd, [
      agentMsg("途中経過", "commentary"),
      agentItem("msg-commentary", "途中経過", "commentary"),
      agentMsg("同じ本文", "final_answer"),
      agentItem("msg-final-1", "同じ本文", "final_answer"),
      // 同文の正当な再投稿は別 item ID / occurrence として残す。
      agentMsg("同じ本文", "final_answer"),
      agentItem("msg-final-2", "同じ本文", "final_answer"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);

    expect(msgs).toEqual([
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "codex-turn-1",
        aliasStreamIds: ["codex-item-msg-commentary"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "codex-turn-1",
        role: "assistant",
        text: "途中経過",
        eof: true,
      },
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "codex-turn-2",
        aliasStreamIds: ["codex-item-msg-final-1"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "codex-turn-2",
        role: "assistant",
        text: "同じ本文",
        eof: true,
      },
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "codex-turn-3",
        aliasStreamIds: ["codex-item-msg-final-2"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "codex-turn-3",
        role: "assistant",
        text: "同じ本文",
        eof: true,
      },
    ]);
  });

  test("EOF後に遅れて追記されたassistant mirrorをgrace内ならalias付きで待つ", async () => {
    const root = makeTempDir("codex-stream-alias-delayed");
    const cwd = makeTempDir("codex-stream-alias-delayed-cwd");
    const rollout = writeRollout(root, "2026/07/31", "r.jsonl", cwd, [
      agentMsg("遅延した本文", "final_answer"),
    ]);
    const abort = new AbortController();
    const msgs: ControlMessage[] = [];
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      pollIntervalMs: 5,
      assistantMirrorGraceMs: 250,
      tailIndefinitely: true,
    });
    const pump = (async () => {
      for await (const message of tailer.streamForCwd(cwd, null, abort.signal)) {
        msgs.push(message);
      }
    })();

    // 旧実装の1 poll待機を超えても、legacy IDを先に確定しない。
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(msgs).toEqual([]);

    fs.appendFileSync(
      rollout,
      agentItem("msg-delayed", "遅延した本文", "final_answer") + "\n",
    );
    await vi.waitFor(() => expect(msgs).toHaveLength(2));
    abort.abort();
    await pump;

    expect(msgs).toEqual([
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "codex-turn-1",
        aliasStreamIds: ["codex-item-msg-delayed"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "codex-turn-1",
        role: "assistant",
        text: "遅延した本文",
        eof: true,
      },
    ]);
  });

  test("response_item / patch_apply_end を tool_activity カードへ写像する（codex-tool-cards）", async () => {
    const root = makeTempDir("codex-stream-tools");
    const cwd = makeTempDir("codex-stream-tools-cwd");
    writeRollout(root, "2026/07/23", "r.jsonl", cwd, [
      JSON.stringify({ type: "response_item", payload: {
        type: "custom_tool_call", id: "ctc_1", status: "completed", call_id: "call_a", name: "exec",
        input: 'const r = await tools.exec_command({"cmd":"echo hi","workdir":"/w"});\ntext(r);\n',
      } }),
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_a", output: "hi" } }),
      // apply_patch の exec は patch_apply_end 側で表示するためカードを出さない。
      JSON.stringify({ type: "response_item", payload: {
        type: "custom_tool_call", id: "ctc_2", status: "completed", call_id: "call_b", name: "exec",
        input: 'const patch = "*** Begin Patch";\ntext(await tools.apply_patch(patch));\n',
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "patch_apply_end", call_id: "exec-p1", success: true, status: "completed",
        changes: { "/w/probe.txt": { type: "add", content: "alpha\n" } },
      } }),
      JSON.stringify({ type: "response_item", payload: {
        type: "function_call", name: "update_plan", call_id: "call_c",
        arguments: JSON.stringify({ plan: [{ step: "直す", status: "in_progress" }] }),
      } }),
      // 対象外の function_call はスキップ。
      JSON.stringify({ type: "response_item", payload: {
        type: "function_call", name: "wait", call_id: "call_d", arguments: "{}",
      } }),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const tools = msgs.flatMap((m) => (m.type === "tool_activity" ? [m.activity] : []));
    expect(tools.map((a) => [a.id, a.name, a.label])).toEqual([
      ["call_a", "Bash", "実行済み echo hi"],
      ["exec-p1", "Write", "作成済み probe.txt"],
      ["call_c", "TodoWrite", "プランを更新しました"],
    ]);
  });

  test("MCP の成否は操作カード、Codex の失敗と警告は system 注記へ写像する", async () => {
    const root = makeTempDir("codex-stream-notices");
    const cwd = makeTempDir("codex-stream-notices-cwd");
    writeRollout(root, "2026/09/06", "r.jsonl", cwd, [
      JSON.stringify({ type: "event_msg", payload: {
        type: "mcp_tool_call_end", call_id: "mcp-failed",
        invocation: { server: "drive", tool: "search", arguments: {} },
        result: { Err: "permission denied" },
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "mcp_tool_call_end", call_id: "mcp-tool-error",
        invocation: { server: "calendar", tool: "create", arguments: {} },
        result: { Ok: { isError: true, content: [{ type: "text", text: "invalid date" }] } },
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "mcp_tool_call_end", call_id: "mcp-ok",
        invocation: { server: "drive", tool: "list", arguments: {} },
        result: { Ok: { isError: false, content: [{ type: "text", text: "ok" }] } },
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "stream_error", turn_id: "turn-1", message: "connection lost",
        retry_attempt: 1, max_retries: 3,
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "warning", turn_id: "turn-1", message: "context is nearly full",
      } }),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const notices = msgs.flatMap((message) =>
      message.type === "chat_output" && message.role === "system" ? [message.text] : []);

    expect(notices).toEqual([
      "⚠️ Codex エラー（自動再試行中）: connection lost",
      "⚠️ Codex 警告: context is nearly full",
    ]);
    expect(msgs.flatMap((message) => message.type === "tool_activity" ? [message.activity] : []))
      .toMatchObject([
        { id: "mcp-mcp-failed", name: "MCP", outcome: "connection_failed", description: "permission denied" },
        { id: "mcp-mcp-tool-error", name: "MCP", outcome: "failed", description: "invalid date" },
        { id: "mcp-mcp-ok", name: "MCP", outcome: "completed" },
      ]);
  });

  test("ページ化された会話のファイル変更（item_completed/FileChange）を編集カードにする", async () => {
    const root = makeTempDir();
    writeRollout(root, "2026/12/25", "rollout-files.jsonl", "/work", [
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: {
        type: "FileChange", id: "exec-1", status: "completed", stdout: "", stderr: "",
        changes: { "/work/a.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n", move_path: null } },
      } } }),
      agentMsg("直しました"),
    ], "abc", { history_mode: "paginated" });
    const messages: ControlMessage[] = [];
    for await (const m of new CodexRolloutTailer({ sessionsRoot: root }).streamForCwd("/work")) messages.push(m);
    const shown = messages.flatMap((m) => m.type === "tool_activity" ? [m.activity.label]
      : m.type === "chat_output" && m.role === "assistant" ? [m.text] : []);
    expect(shown).toEqual(["編集済み a.ts", "直しました"]);
  });

  test("ページ化された会話のコマンドは、実行の記録から、ライブと同じ番号のカードにする", async () => {
    const deckId = "rc-12345678-1234-1234-1234-123456789abc";
    const reply = JSON.stringify({ v: 1, ok: true, deckId, cards: 1, conversation: "s-1", warnings: [] });
    const runs = [
      { id: "exec-1", command: "cat a.txt", status: "completed", exitCode: 0, output: "a" },
      { id: "exec-2", command: "npm test", status: "failed", exitCode: 1, output: "x" },
      { id: "call_9", command: "tailii-host review put --json", status: "completed", exitCode: 0, output: reply },
    ];
    const root = makeTempDir();
    writeRollout(root, "2026/12/25", "rollout-commands.jsonl", "/work", [
      // コマンドを組み立てて呼ぶスクリプト。文面からは、どのコマンドを動かしたか分からない。
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "call_1", name: "exec",
        input: 'for (const f of files) await tools.exec_command({ cmd: `cat ${f}` });\nawait tools.exec_command({"cmd":"npm test"});' } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "call_9", name: "exec_command",
        arguments: JSON.stringify({ cmd: "tailii-host review put --json" }) } }),
      ...runs.map(({ id, command, status, exitCode, output }) => JSON.stringify({ type: "event_msg", payload: {
        type: "item_completed", turn_id: "turn-1", item: { type: "CommandExecution", id, status, exit_code: exitCode,
          command: ["/bin/zsh", "-lc", command], aggregated_output: output } } })),
      JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_1", output: "ok" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call_9", output: reply } }),
    ], "abc", { history_mode: "paginated", cli_version: "0.153.4" });
    const cards: ToolActivity[] = [];
    for await (const m of new CodexRolloutTailer({ sessionsRoot: root }).streamForCwd("/work")) {
      if (m.type === "tool_activity") cards.push(m.activity);
    }
    expect(cards.map(({ id, label, reviewDeckId }) => [id, label, reviewDeckId])).toEqual([
      ["exec-1", "実行済み cat a.txt", undefined], ["exec-2", "実行済み npm test", undefined],
      ["call_9", "実行済み tailii-host review put --json", deckId],
    ]);
    expect(cards).toEqual(runs.flatMap(({ id, command, status, exitCode, output }) => codexItemToolActivities({
      type: "commandExecution", id, command: `/bin/zsh -lc '${command}'`, status, exitCode, aggregatedOutput: output,
    })));
  });

  test.each([
    ["書き換えられた会話", false], ["そこから枝分かれした会話", true],
  ])("旧形式からページ化へ書き換えられた部分のコマンドは、呼び出しの文面から出す（%s）", async (_name, forked) => {
    const migratedMeta = JSON.stringify({ type: "session_meta", payload: {
      id: forked ? "parent" : "abc", cwd: "/work", history_mode: "paginated", cli_version: "0.145.0" } });
    const call = (id: string, cmd: string) => JSON.stringify({ type: "response_item", payload: {
      type: "custom_tool_call", call_id: id, name: "exec", input: `await tools.exec_command(${JSON.stringify({ cmd })});` } });
    const executed = (id: string, cmd: string) => JSON.stringify({ type: "event_msg", payload: { type: "item_completed",
      turn_id: "turn-2", item: { type: "CommandExecution", id, status: "completed", exit_code: 0, command: ["/bin/zsh", "-lc", cmd] } } });
    const output = (id: string) => JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: id, output: "ok" } });
    const root = makeTempDir();
    writeRollout(root, "2026/12/25", "rollout-migrated.jsonl", "/work", [
      ...(forked ? [migratedMeta] : []), call("call_1", "ls"), output("call_1"),
      // 続きを新しい版で話した部分。
      call("call_2", "pwd"), executed("exec-2", "pwd"), output("call_2"),
      migratedMeta, // 会話の設定（記憶の使い方など）を変えると、同じ meta が途中に書き足される
      call("call_3", "npm test"), executed("exec-3", "npm test"), output("call_3"),
    ], "abc", { history_mode: "paginated", cli_version: forked ? "0.180.0" : "0.145.0" });
    const ids: string[] = [];
    for await (const m of new CodexRolloutTailer({ sessionsRoot: root }).streamForCwd("/work")) {
      if (m.type === "tool_activity") ids.push(m.activity.id);
    }
    expect(ids).toEqual(["call_1", "exec-2", "exec-3"]);
  });

  test("item_completed の McpToolCall は結果を復元し、同じ ID の結果欠落で詳細を消さない", async () => {
    const root = makeTempDir("codex-mcp-items");
    const cwd = makeTempDir("codex-mcp-items-cwd");
    const item = { id: "call-1", type: "McpToolCall", server: "drive", tool: "search",
      arguments: { query: "probe" }, status: "completed" };
    const completed = (item: Record<string, unknown>) => JSON.stringify({
      type: "event_msg", payload: { type: "item_completed", thread_id: "thread-1", turn_id: "turn-1", item },
    });
    writeRollout(root, "2026/12/04", "r.jsonl", cwd, [
      completed({ ...item, result: { content: [{ type: "text", text: "MCP probe detail value-1" }] } }),
      completed(item),
      completed({ ...item, id: "call-error", status: "failed", error: { message: "connection lost" } }),
    ]);
    const messages = await collect(new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 }), cwd);
    expect(messages.flatMap((message) => message.type === "tool_activity" ? [message.activity] : []))
      .toMatchObject([
        { id: "mcp-call-1", name: "MCP", label: "drive / search", command: JSON.stringify(item.arguments, null, 2),
          outcome: "completed", description: "MCP probe detail value-1" },
        { id: "mcp-call-error", name: "MCP", outcome: "connection_failed", description: "connection lost" },
      ]);
  });

  test.each([
    { mode: "paginated", version: "0.177.0", showMissing: true, showMarker: true },
    { mode: "paginated", version: "0.177.0+build.1", showMissing: true, showMarker: true },
    { mode: "paginated", version: "0.177.0-alpha.1+build.1", showMissing: false, showMarker: true },
    { mode: "paginated", version: "0.176.0", showMissing: false, showMarker: true },
    { mode: "paginated", version: undefined, showMissing: false, showMarker: true },
    { mode: "legacy", version: "0.177.0", showMissing: false, showMarker: false },
    { mode: undefined, version: "0.177.0", showMissing: false, showMarker: false },
  ])("MCP の保存形式と作成版に応じて欠落を表示する（$mode, $version）", async ({ mode, version, showMissing, showMarker }) => {
    const root = makeTempDir("codex-mcp-persistence");
    const cwd = makeTempDir("codex-mcp-persistence-cwd");
    const marker = "\n... MCP error truncated for persistence ...\n";
    const budget = 65_536 - marker.length;
    const leftBudget = Math.floor(budget / 2);
    const prefix = "原因: ";
    const suffix = " :末尾";
    const head = prefix + "🐉".repeat(Math.floor((leftBudget - Buffer.byteLength(prefix)) / 4));
    const tail = "雪".repeat(Math.floor((budget - leftBudget - Buffer.byteLength(suffix)) / 3)) + suffix;
    const item = (id: string, attributes: Record<string, unknown>) => JSON.stringify({
      type: "event_msg", payload: { type: "item_completed", item: {
        type: "McpToolCall", id, server: "drive", tool: "list", status: "completed",
        result: { content: [] }, ...attributes,
      } },
    });
    writeRollout(root, "2026/12/12", "r.jsonl", cwd, [
      JSON.stringify({ type: "session_meta", payload: { history_mode: "paginated",
        cli_version: showMissing ? "0.176.0" : "0.177.0" } }),
      item("null", { arguments: null }),
      item("empty", { arguments: {} }),
      item("absent", {}),
      item("marked", { status: "failed", error: { message: head + marker + tail } }),
      item("unmarked", { status: "failed", error: { message: head + tail } }),
      JSON.stringify({ type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "legacy",
        invocation: { arguments: null }, result: { Err: head + marker + tail } } }),
    ], "abc", { history_mode: mode, cli_version: version });
    const messages = await collect(new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 }), cwd);
    const activities = messages.flatMap((message) => message.type === "tool_activity" ? [message.activity] : []);
    expect(activities.map(({ mcpArgumentsMissingFromHistory }) => mcpArgumentsMissingFromHistory))
      .toEqual([showMissing ? true : undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(activities.slice(0, 3).map(({ command }) => command)).toEqual([undefined, "{}", undefined]);
    const expectedPrefix = [...head].slice(0, 8_000).join("");
    const marked = activities[3]!;
    expect(marked.descriptionTruncated).toBe(true);
    expect(marked.mcpErrorMiddleTruncated).toBe(showMarker ? true : undefined);
    if (showMarker) {
      const description = marked.description!;
      expect([...description]).toHaveLength(8_000);
      expect(description).toMatch(/^原因: 🐉+\n\.\.\. MCP error truncated for persistence \.\.\.\n雪+ :末尾$/u);
    } else {
      expect(marked.description).toBe(expectedPrefix);
    }
    const unmarked = activities[4]!;
    if (showMissing) {
      expect([...unmarked.description!]).toHaveLength(8_000);
      expect(unmarked.description).toMatch(/^原因: 🐉+\n…\n雪+ :末尾$/u);
      expect(unmarked.mcpErrorMiddleTruncated).toBe(true);
    } else {
      expect(unmarked.description).toBe(expectedPrefix);
      expect(unmarked.mcpErrorMiddleTruncated).toBeUndefined();
    }
    expect(activities[5]!.description).toBe(expectedPrefix);
    expect(activities[5]!.mcpErrorMiddleTruncated).toBeUndefined();
  });

  test("失敗・中断で終わった turn を終端行（task_complete.error / turn_aborted）から注記にする", async () => {
    // 実障害 2026-10-23: 現行 Codex は error を rollout に保存しない。自動圧縮の失敗で止まった会話は
    // task_complete.error にしか理由が残らず、開き直しても Tailii には何も出なかった。中断も同じ。
    const root = makeTempDir("codex-turn-end-notices");
    const cwd = makeTempDir("codex-turn-end-notices-cwd");
    const capacity = "Error running remote compact task: Selected model is at capacity. Please try a different model.";
    writeRollout(root, "2026/10/22", "r.jsonl", cwd, [
      taskLifecycle("task_started", "turn-1"),
      userMsg("歩行アニメを直して"),
      agentMsg("確認しています。", "commentary"),
      JSON.stringify({ timestamp: "2026-10-22T15:04:05.253Z", ordinal: 2590, type: "event_msg", payload: {
        type: "task_complete", root_turn_id: "turn-1", turn_id: "turn-1", last_agent_message: null,
        error: { message: capacity, codex_error_info: "server_overloaded" },
        started_at: 1792680032, completed_at: 1792681445, duration_ms: 1412963,
      } }),
      taskLifecycle("task_started", "turn-2"),
      userMsg("原因を調べて"),
      // モデル向けの中断記録（developer）は本文にしない。
      JSON.stringify({ type: "response_item", payload: {
        type: "message", role: "developer",
        content: [{ type: "input_text", text: "<turn_aborted>\nThe previous turn was interrupted on purpose.\n</turn_aborted>" }],
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "turn_aborted", root_turn_id: "turn-2", turn_id: "turn-2", reason: "interrupted",
        started_at: 1792685258, completed_at: 1792685337, duration_ms: 78313,
      } }),
      taskLifecycle("task_started", "turn-3"),
      userMsg("もう一度"),
      agentMsg("完了しました。"),
      taskLifecycle("task_complete", "turn-3"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const rows = msgs.flatMap((message) =>
      message.type === "chat_output" && !message.streamId.startsWith("pc:")
        ? [`${message.role}: ${message.text}`]
        : []);

    expect(rows).toEqual([
      "user: 歩行アニメを直して",
      "assistant: 確認しています。",
      `system: ❌ Codex エラー: ${capacity}`,
      "user: 原因を調べて",
      "system: ⏹️ 中断しました",
      "user: もう一度",
      "assistant: 完了しました。",
    ]);
  });

  test("turn_context は利用中モデルマーカーを変化時だけ流す", async () => {
    const root = makeTempDir("codex-model");
    const cwd = makeTempDir("codex-model-cwd");
    writeRollout(root, "2026/07/06", "r.jsonl", cwd, [
      turnContext("gpt-5.6-sol"),
      turnContext("gpt-5.6-sol"),
      turnContext("gpt-5.6-terra"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const models = (msgs.filter((m) => m.type === "chat_output") as Extract<
      ControlMessage,
      { type: "chat_output" }
    >[]).filter((c) => c.streamId === MODEL_STREAM_ID);
    expect(models.map((c) => c.text)).toEqual(["gpt-5.6-sol", "gpt-5.6-terra"]);
  });

  test("token_count はコンテキスト使用量と窓を変化時だけ流す", async () => {
    const root = makeTempDir("codex-ctx");
    const cwd = makeTempDir("codex-ctx-cwd");
    writeRollout(root, "2026/07/06", "r.jsonl", cwd, [
      tokenCount(100, 353_400),
      tokenCount(100, 353_400), // 変化なし → 出さない
      tokenCount(250, 258_400),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const chats = msgs.filter((m) => m.type === "chat_output") as Extract<
      ControlMessage,
      { type: "chat_output" }
    >[];
    const ctx = chats.filter((c) => c.streamId === CONTEXT_STREAM_ID);
    const windows = chats.filter((c) => c.streamId === CONTEXT_WINDOW_STREAM_ID);
    expect(ctx.map((c) => c.text)).toEqual(["100", "250"]);
    expect(windows.map((c) => c.text)).toEqual(["353400", "258400"]);
  });

  test("履歴再生完了マーカーを有効化すると EOF で 1 通流す", async () => {
    const root = makeTempDir("codex-replay");
    const cwd = makeTempDir("codex-replay-cwd");
    writeRollout(root, "2026/07/06", "r.jsonl", cwd, [userMsg("hi")]);
    const tailer = new CodexRolloutTailer({
      sessionsRoot: root,
      tailDeadlineMs: 0,
      emitReplayDoneMarker: true,
    });
    const msgs = await collect(tailer, cwd);
    const done = msgs.filter(
      (m) => m.type === "chat_output" && m.streamId === "pc:history-done",
    );
    expect(done.length).toBe(1);
  });
});

describe("CodexRolloutTailer plan mode / goal（codex-plan-mode / codex-goal）", () => {
  async function collect(tailer: CodexRolloutTailer, cwd: string): Promise<ControlMessage[]> {
    const out: ControlMessage[] = [];
    for await (const m of tailer.streamForCwd(cwd, null)) out.push(m);
    return out;
  }

  test("item_completed/Plan を codex-plan- の assistant chat_output にし、<proposed_plan> の mirror は本文にしない", async () => {
    const root = makeTempDir("codex-plan");
    const cwd = makeTempDir("codex-plan-cwd");
    const planText = "- README を作る\n- 1 文だけにする\n";
    writeRollout(root, "2026/09/24", "r.jsonl", cwd, [
      JSON.stringify({ type: "event_msg", payload: {
        type: "task_started", turn_id: "turn-1", collaboration_mode_kind: "plan",
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "item_completed", turn_id: "turn-1", item: { type: "Plan", id: "turn-1-plan", text: planText },
      } }),
      agentItem("msg-final", `<proposed_plan>\n${planText}</proposed_plan>`, "final_answer"),
      JSON.stringify({ type: "event_msg", payload: {
        type: "task_started", turn_id: "turn-2", collaboration_mode_kind: "plan",
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "task_started", turn_id: "turn-3", collaboration_mode_kind: "default",
      } }),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const chats = msgs.filter((m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output");
    expect(chats.filter((c) => c.role === "assistant")).toEqual([
      {
        type: "chat_output", v: 1, streamId: "codex-plan-turn-1-plan", role: "assistant",
        text: "- README を作る\n- 1 文だけにする", eof: true,
      },
    ]);
    // 過去の turn の mode（task_started）は配らない（iOS のトグルを実績で上書きしない）。
    expect(chats.filter((c) => c.streamId === COLLABORATION_MODE_STREAM_ID)).toEqual([]);
  });

  test("非同期質問（item_completed/AgentMessage delivery:async）を live と同じ streamId で出し、回答の封筒は `> 質問` で出す", async () => {
    const root = makeTempDir("codex-async-q");
    const cwd = makeTempDir("codex-async-q-cwd");
    const envelope = '<send_user_message_question_reply>\n[{"answer":"A","question":"どちら？","questionItemId":"[\\"request_user_input_async\\",\\"call_q\\",0]"}]\n</send_user_message_question_reply>';
    writeRollout(root, "2026/10/04", "r.jsonl", cwd, [
      // 実機 rollout（2026-09-27）の形。event_msg/agent_message には出ない。
      JSON.stringify({ type: "response_item", payload: {
        type: "function_call", name: "request_user_input_async", call_id: "call_q",
        arguments: '{"questions":[{"title":"どちら？","options":["A","B"]}]}',
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "item_completed", turn_id: "turn-1", item: {
          type: "AgentMessage", id: "call_q", content: [{ type: "Text", text: "どちら？\n- A\n- B" }],
          phase: "final_answer", delivery: "async", questions: [{ title: "どちら？", options: ["A", "B"] }],
        },
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "item_completed", turn_id: "turn-1", item: {
          type: "UserMessage", id: "u-1", content: [{ type: "text", text: envelope }],
        },
      } }),
      // 非同期でない AgentMessage は従来どおり（agent_message / response_item 側で出す）。
      JSON.stringify({ type: "event_msg", payload: {
        type: "item_completed", turn_id: "turn-1", item: {
          type: "AgentMessage", id: "msg-x", content: [{ type: "Text", text: "普通" }], phase: "final_answer",
        },
      } }),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const chats = (await collect(tailer, cwd))
      .filter((m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output")
      .filter((c) => c.role === "assistant" || c.role === "user");
    expect(chats).toEqual([
      { type: "chat_output", v: 1, streamId: "codex-item-call_q", role: "assistant", text: "どちら？\n- A\n- B", eof: true },
      { type: "chat_output", v: 1, streamId: "codex-item-u-1", role: "user", text: "> どちら？\n\nA", eof: true },
    ]);
  });

  test("thread_goal_updated は状態 / 内容が変わったときだけ 🎯 注記にし、解除も 1 回だけ出す", async () => {
    const root = makeTempDir("codex-goal");
    const cwd = makeTempDir("codex-goal-cwd");
    const goal = {
      threadId: "abc", objective: "ベンチ整備", status: "active", tokenBudget: 1000,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const goalEvent = (value: Record<string, unknown>): string =>
      JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_updated", threadId: "abc", goal: value } });
    writeRollout(root, "2026/09/24", "r.jsonl", cwd, [
      goalEvent(goal),
      goalEvent({ ...goal, tokensUsed: 900, timeUsedSeconds: 120, updatedAt: 2 }),
      goalEvent({ ...goal, status: "budgetLimited", updatedAt: 3 }),
      JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_cleared", threadId: "abc" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_cleared", threadId: "abc" } }),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const msgs = await collect(tailer, cwd);
    const notices = msgs.filter((m): m is Extract<ControlMessage, { type: "chat_output" }> =>
      m.type === "chat_output" && m.role === "system" && m.streamId.startsWith("codex-notice-"));
    expect(notices.map((n) => n.text)).toEqual([
      "🎯 目標（追求中）: ベンチ整備",
      "🎯 目標（トークン予算に到達）: ベンチ整備",
      "🎯 目標を解除しました",
    ]);
  });
});

describe("CodexRolloutTailer plan mode / goal（2 周目の欠陥固定）", () => {
  async function collect(tailer: CodexRolloutTailer, cwd: string): Promise<ControlMessage[]> {
    const out: ControlMessage[] = [];
    for await (const m of tailer.streamForCwd(cwd, null)) out.push(m);
    return out;
  }

  test("一時停止 → 再開、解除 → 再設定 → 解除の 2 回目も別 streamId で注記する（iOS の既出照合で消えない）", async () => {
    const root = makeTempDir("codex-goal-repeat");
    const cwd = makeTempDir("codex-goal-repeat-cwd");
    const goal = {
      threadId: "abc", objective: "ベンチ整備", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const goalEvent = (value: Record<string, unknown>): string =>
      JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_updated", threadId: "abc", goal: value } });
    const cleared = JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_cleared", threadId: "abc" } });
    writeRollout(root, "2026/09/24", "r.jsonl", cwd, [
      goalEvent(goal),
      goalEvent({ ...goal, status: "paused", updatedAt: 2 }),
      goalEvent({ ...goal, status: "active", updatedAt: 3 }),
      cleared,
      goalEvent({ ...goal, createdAt: 10, updatedAt: 10 }),
      cleared,
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const notices = (await collect(tailer, cwd)).filter((m): m is Extract<ControlMessage, { type: "chat_output" }> =>
      m.type === "chat_output" && m.role === "system" && m.streamId.startsWith("codex-notice-"));
    expect(notices.map((n) => n.text)).toEqual([
      "🎯 目標（追求中）: ベンチ整備",
      "🎯 目標（一時停止）: ベンチ整備",
      "🎯 目標（追求中）: ベンチ整備",
      "🎯 目標を解除しました",
      "🎯 目標（追求中）: ベンチ整備",
      "🎯 目標を解除しました",
    ]);
    expect(new Set(notices.map((n) => n.streamId)).size).toBe(6);
  });

  test("前置き文付きの最終応答は <proposed_plan> ブロックだけ外して残りを本文にする", async () => {
    const root = makeTempDir("codex-plan-preamble");
    const cwd = makeTempDir("codex-plan-preamble-cwd");
    writeRollout(root, "2026/09/24", "r.jsonl", cwd, [
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1",
        item: { type: "Plan", id: "turn-1-plan", text: "- README を作る\n" } } }),
      agentItem("msg-final", "調査の結果、次の計画にします。\n\n<proposed_plan>\n- README を作る\n</proposed_plan>", "final_answer"),
    ]);
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    const chats = (await collect(tailer, cwd)).filter((m): m is Extract<ControlMessage, { type: "chat_output" }> =>
      m.type === "chat_output" && m.role === "assistant");
    expect(chats.map((c) => [c.streamId, c.text])).toEqual([
      ["codex-plan-turn-1-plan", "- README を作る"],
      ["codex-item-msg-final", "調査の結果、次の計画にします。"],
    ]);
  });
});
