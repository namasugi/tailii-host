// transcriptTailer.test.ts — 会話出力キャプチャ（TranscriptTailer）テスト
// Swift 版 TranscriptTailer の挙動（ターン抽出 / マーカー / tool_activity / 質問プロンプト /
// resolveJsonl 解決規則 / 追記 tail）の要点を移植する。

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { ControlMessage } from "../src/protocol.js";
import {
  AUTO_COMPACT_WINDOW_STREAM_ID,
  CLAUDE_CONTEXT_WINDOW_STREAM_ID,
  CONTEXT_STREAM_ID,
  EFFORT_STREAM_ID,
  HISTORY_BEGIN_STREAM_ID,
  HISTORY_DONE_STREAM_ID,
  MODEL_FALLBACK_STREAM_ID,
  MODEL_STREAM_ID,
  TranscriptTailer,
  findTrailingInterruptMarkerMs,
  findTrailingTurnEndMarkerMs,
  findTrailingUserPromptText,
  questionsFromToolInput,
} from "../src/chat/transcriptTailer.js";
import { makeTempDir } from "./helpers.js";

async function collect(
  gen: AsyncGenerator<ControlMessage, void, void>,
): Promise<ControlMessage[]> {
  const out: ControlMessage[] = [];
  for await (const message of gen) out.push(message);
  return out;
}

function writeTranscript(lines: string[]): string {
  const dir = makeTempDir("tailer");
  const p = path.join(dir, "t.jsonl");
  fs.writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

const modelFallbackFixture = fs.readFileSync(new URL("./fixtures/claude-model-fallback.jsonl", import.meta.url), "utf8");
const fallbackPayload = '{"from":"claude-opus-5-5","to":"claude-sonnet-5-5"}';

function modelEvents(messages: ControlMessage[]): [string, string][] {
  return messages.flatMap((message) => message.type === "chat_output" &&
    (message.streamId === MODEL_STREAM_ID || message.streamId === MODEL_FALLBACK_STREAM_ID)
    ? [[message.streamId, message.text]] : []);
}

describe("TranscriptTailer", () => {
  test.each(["shorter", "same-length"])("一時切替の行が削除されても、本文を再送せず現在値だけ復元する (%s)", async (rewrite) => {
    const first = "claude-sonnet-5-5";
    const provisional = "claude-haiku-5-5";
    const replacement = "claude-opus-5-4";
    const at = (second: number) => `2026-11-26T07:17:0${second}.000Z`;
    const row = (uuid: string, fallbackModel: string, second: number) =>
      JSON.stringify({ type: "system", subtype: "model_refusal_fallback", scope: "session", direction: "retry",
        trigger: "refusal", originalModel: "claude-opus-5-5", fallbackModel, provisional: true, uuid, timestamp: at(second) });
    const earlier = row("first", first, 0);
    const removed = row("old", provisional, 1);
    const substitute = row("next", replacement, 2);
    const preserved = JSON.stringify({ type: "assistant", uuid: "visible", timestamp: at(1),
      message: { role: "assistant", model: provisional, content: "v".repeat(2048) } });
    const transcript = writeTranscript([earlier, removed, preserved]);
    const tail = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 5 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    const events: ControlMessage[] = [];
    const observed: string[] = [];
    const append = (records: string[]) => fs.appendFileSync(transcript, records.join("\n") + "\n");
    try {
      for await (const event of tail.streamTranscript(transcript, controller.signal)) {
        events.push(event);
        if (event.type !== "chat_output") continue;
        if (event.streamId === HISTORY_DONE_STREAM_ID) {
          // 同じ長さではカーソル周辺が変わらない。現在値の行を直接検証できることも確認する。
          expect(removed.length).toBe(substitute.length);
          fs.writeFileSync(transcript, (rewrite === "shorter" ? [earlier] : [earlier, substitute, preserved]).join("\n") + "\n");
        } else if (event.streamId === MODEL_FALLBACK_STREAM_ID) {
          observed.push(event.text === "null" ? "" : JSON.parse(event.text).to);
          if (rewrite === "same-length" && observed.length === 2) break;
          if (observed.length === 2) {
            append([
              JSON.stringify({ type: "user", uuid: "select", timestamp: at(3),
                message: { role: "user", content: "<command-name>/model</command-name><command-args>sonnet</command-args>" } }),
              JSON.stringify({ type: "user", uuid: "stdout", parentUuid: "select", timestamp: at(4),
                message: { role: "user", content: "<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>" } }),
            ]);
          } else if (observed.length === 3) {
            append([row("reply", replacement, 5)]);
          } else if (observed.length === 4) {
            expect(fs.statSync(transcript).size).toBeLessThan(preserved.length);
            break;
          }
        }
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
    expect(observed).toEqual(rewrite === "shorter" ? [provisional, first, "", replacement] : [provisional, replacement]);
    expect(events.filter((event) => event.type === "chat_output" && event.streamId === "visible")).toHaveLength(1);
  });


  test("別セッションの配送結果は注記にし、同じ本文を送った利用者の発話とターン開始は保つ", async () => {
    const held = "[Cross-session delivery notice] Your message to another session was held by that session " +
      "(recipient: test; msg_id: sample). NOT delivered: its Claude has not seen it.";
    const expired = "[Cross-session delivery notice] Your message to another session was not approved before expiry " +
      "(recipient: test; msg_id: sample). Not delivered to that session's Claude.";
    const at = (second: number) => `2026-11-26T07:17:0${second}.000Z`;
    const system = { isMeta: true, promptSource: "system", turnOrigin: "system" };
    const transcript = writeTranscript([
      JSON.stringify({ type: "user", uuid: "quote", timestamp: at(0), promptSource: "typed",
        message: { role: "user", content: held } }),
      JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: at(1), content: held }),
      JSON.stringify({ type: "user", uuid: "held", timestamp: at(2), ...system,
        message: { role: "user", content: held } }),
      JSON.stringify({ type: "user", uuid: "expired", timestamp: at(3), ...system,
        message: { role: "user", content: [{ type: "text", text: expired }] } }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events: unknown[] = [];
    tailer.setTurnLifecycleObserver((event) => events.push(event));
    expect(await collect(tailer.streamTranscript(transcript))).toEqual([
      { type: "chat_output", v: 1, streamId: "quote", role: "user", text: held, eof: true },
      { type: "chat_output", v: 1, streamId: "held", role: "system",
        text: "⇄ 別セッションへのメッセージは相手の会話で承認待ちです", eof: true },
      { type: "chat_output", v: 1, streamId: "expired", role: "system",
        text: "⇄ 別セッションへのメッセージは承認待ちの期限が切れたため、届きませんでした", eof: true },
    ]);
    expect(events).toEqual([0, 2, 3].map((second) => ({ kind: "turn_start", atMs: Date.parse(at(second)) })));
    expect(findTrailingUserPromptText(transcript)).toBe(held);
  });

  test("自動要約の打ち切りを、同じ理由でも発生ごとに system 注記で送る", async () => {
    // 2.1.336 の対話セッションの実測行から、通知に関係する項目だけを採る。
    const content = "Could not compact · API Error: 400 Synthetic summary rejection for local verification";
    const warning = { type: "system", subtype: "informational", level: "warning", content, isMeta: false };
    const transcript = writeTranscript([
      JSON.stringify({ type: "user", uuid: "prompt", message: { role: "user", content } }),
      JSON.stringify({ ...warning, uuid: "compact-first" }),
      JSON.stringify({ type: "user", uuid: "prompt-next", message: { role: "user", content: "続けて" } }),
      JSON.stringify({ ...warning, uuid: "compact-next" }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const notice = "⚠️ 自動要約を打ち切りました。 API エラー: 400 Synthetic summary rejection for local verification";
    expect(await collect(tailer.streamTranscript(transcript))).toEqual([
      { type: "chat_output", v: 1, streamId: "prompt", role: "user", text: content, eof: true },
      { type: "chat_output", v: 1, streamId: "compact-first", role: "system", text: notice, eof: true },
      { type: "chat_output", v: 1, streamId: "prompt-next", role: "user", text: "続けて", eof: true },
      { type: "chat_output", v: 1, streamId: "compact-next", role: "system", text: notice, eof: true },
    ]);
  });

  test("会話全体の一時切替を履歴と差分購読の完了前に現在値として送る", async () => {
    const p = writeTranscript(modelFallbackFixture.trimEnd().split("\n"));
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    const full = await collect(tailer.streamTranscript(p));
    expect(modelEvents(full)).toEqual([
      [MODEL_STREAM_ID, "claude-opus-5-5"],
      [MODEL_STREAM_ID, "claude-sonnet-5-5"],
      [MODEL_FALLBACK_STREAM_ID, fallbackPayload],
    ]);
    const diff = await collect(tailer.streamProjectDir(
      path.dirname(p), "t", Date.parse("2026-11-26T00:00:03.000Z"),
    ));
    expect(diff).toEqual([
      { type: "chat_output", v: 1, streamId: MODEL_FALLBACK_STREAM_ID, text: fallbackPayload, role: "system", eof: true },
      expect.objectContaining({ streamId: HISTORY_DONE_STREAM_ID }),
    ]);
  });

  test.each([
    ["claude-fable-5-2", "Fable 5.2", "claude-fable-5-1", "Fable 5.1", "rewrite"],
    ["claude-opus-5-5", "Opus 5.5", "claude-opus-5", "Opus 5", "append"],
  ])("2.1.345 の暗号解析によるモデル切替 (%s) をライブと履歴に反映する", async (from, fromName, to, toName, update) => {
    // 2.1.345 の切替先を既知の transcript 形式で再現した検証データ。
    const initial = JSON.stringify({ type: "assistant", uuid: "initial", timestamp: "2026-12-12T00:00:00.000Z",
      message: { role: "assistant", model: from, content: "はい。" } });
    const block = JSON.stringify({ type: "assistant", uuid: "early", timestamp: "2026-12-12T00:00:01.000Z",
      message: { role: "assistant", model: to, content: [{ type: "fallback", from: { model: from },
        to: { model: to }, trigger: { type: "refusal", category: "cryptanalysis" } }] } });
    const fallback = {
      type: "system", subtype: "model_refusal_fallback", uuid: "switch", version: "2.1.345",
      timestamp: "2026-12-12T00:00:02.000Z", scope: "session", direction: "retry", trigger: "refusal",
      originalModel: from, fallbackModel: to, apiRefusalCategory: "cryptanalysis",
    };
    const confirmed = JSON.stringify({
      type: "system", subtype: "local_command", uuid: "selected",
      timestamp: "2026-12-12T00:00:03.000Z", commandRun: { command: "model", args: from },
      content: `<local-command-stdout>Set model to \`${fromName}\`</local-command-stdout>`,
    });
    const payload = JSON.stringify({ from, to });
    const notice = `⚠️ セーフガードにより、モデルが ${toName} に切り替わりました（判定: 暗号解析）。`;
    const p = writeTranscript([initial]);
    const ac = new AbortController();
    const tailer = new TranscriptTailer({ pollIntervalMs: 10, tailIndefinitely: true, emitReplayDoneMarker: true });
    const seen: ControlMessage[] = [];
    const done = (async () => {
      for await (const message of tailer.streamTranscript(p, ac.signal)) seen.push(message);
    })();
    const append = (...rows: string[]) => fs.appendFileSync(p, rows.join("\n") + "\n");
    try {
      await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ streamId: HISTORY_DONE_STREAM_ID })));
      append(block, JSON.stringify(fallback));
      await vi.waitFor(() => expect(modelEvents(seen).at(-1)).toEqual([MODEL_FALLBACK_STREAM_ID, payload]));
      expect(seen).toContainEqual(expect.objectContaining({ streamId: "early", role: "system", text: notice }));
      expect(seen).not.toContainEqual(expect.objectContaining({ streamId: "switch" }));

      const history = new TranscriptTailer({ emitReplayDoneMarker: true });
      const full = await collect(history.streamTranscript(p));
      expect(full).toContainEqual(expect.objectContaining({ streamId: "early", role: "system", text: notice }));
      expect(full).not.toContainEqual(expect.objectContaining({ streamId: "switch" }));
      const diff = await collect(history.streamProjectDir(path.dirname(p), "t", Date.parse("2026-12-12T00:00:02.100Z")));
      expect(modelEvents(diff)).toEqual([[MODEL_FALLBACK_STREAM_ID, payload]]);

      if (update === "rewrite") {
        // 既読の切替行が書き換わると、確定行は再走査の経路で読む。
        const edited = JSON.stringify({ ...fallback, uuid: "edited" });
        fs.writeFileSync(p, [initial, block, edited, confirmed].join("\n") + "\n");
      } else {
        append(confirmed);
      }
      await vi.waitFor(() => expect(modelEvents(seen).slice(-2)).toEqual([
        [MODEL_STREAM_ID, from], [MODEL_FALLBACK_STREAM_ID, "null"],
      ]));
      append(JSON.stringify({ ...fallback, uuid: "switch-again", timestamp: "2026-12-12T00:00:04.000Z" }));
      await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({
        streamId: "switch-again", role: "system",
        text: notice + `以降この会話は ${toName} で応答します。/model で変更できます。`,
      })));
    } finally {
      ac.abort();
      await done;
    }
  });

  test("応答単位、fork 履歴、サブエージェント、不正な ID は会話の状態に使わない", async () => {
    const event = JSON.parse(modelFallbackFixture.split("\n")[1]!);
    const p = writeTranscript([
      ...[{ scope: "local" }, { scope: undefined }, { neutralizedByFork: true }, { isSidechain: true },
        { originalModel: "<synthetic>" }, { fallbackModel: "/tmp/private" }, { direction: "other" }]
        .map((override, index) => JSON.stringify({ ...event, ...override, uuid: `ignored-${index}` })),
    ]);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    expect(modelEvents(await collect(tailer.streamTranscript(p)))).toEqual([[MODEL_FALLBACK_STREAM_ID, "null"]]);
  });

  test("ライブの /model 確定で一時切替を解除する。選択画面を閉じただけなら維持する", async () => {
    const p = writeTranscript(modelFallbackFixture.trimEnd().split("\n"));
    const ac = new AbortController();
    const tailer = new TranscriptTailer({ pollIntervalMs: 10, tailIndefinitely: true, emitReplayDoneMarker: true });
    const seen: ControlMessage[] = [];
    const done = (async () => {
      for await (const event of tailer.streamTranscript(p, ac.signal)) seen.push(event);
    })();
    const command = (uuid: string, body: string, parentUuid?: string) => JSON.stringify({
      type: "user", timestamp: "2026-11-26T00:00:04.000Z", uuid, parentUuid, message: { role: "user", content: body },
    });
    const model = "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>";
    const append = (...rows: string[]) => fs.appendFileSync(p, rows.join("\n") + "\n");
    try {
      await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ streamId: HISTORY_DONE_STREAM_ID })));
      append(command("model-ui", model),
        command("cancelled", "<local-command-stdout>Kept model as `Sonnet 5.5`</local-command-stdout>", "model-ui"));
      await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ streamId: "cancelled" })));
      expect(modelEvents(seen).at(-1)).toEqual([MODEL_FALLBACK_STREAM_ID, fallbackPayload]);

      append(command("model-ui-2", model),
        command("confirmed", "<local-command-stdout>Set model to `Sonnet 5.5` and saved as your default for new sessions</local-command-stdout>", "model-ui-2"));
      await vi.waitFor(() => expect(modelEvents(seen).slice(-2)).toEqual([
        [MODEL_STREAM_ID, "claude-sonnet-5-5"], [MODEL_FALLBACK_STREAM_ID, "null"],
      ]));
    } finally {
      ac.abort();
      await done;
    }
  });

  test("時刻境界より古い成功行が接続後に追記されても一時切替を解除する", async () => {
    const p = writeTranscript(modelFallbackFixture.trimEnd().split("\n"));
    const boundary = Date.parse("2026-11-26T00:00:10.000Z");
    const ac = new AbortController();
    const tailer = new TranscriptTailer({ pollIntervalMs: 5, tailIndefinitely: true, emitReplayDoneMarker: true });
    const seen: ControlMessage[] = [];
    const timeout = setTimeout(() => ac.abort(), 2_000);
    try {
      for await (const event of tailer.streamProjectDir(path.dirname(p), "t", boundary, ac.signal)) {
        seen.push(event);
        if (event.type === "chat_output" && event.streamId === HISTORY_DONE_STREAM_ID) {
          const user = (uuid: string, content: string, parentUuid?: string) => JSON.stringify({
            type: "user", uuid, timestamp: "2026-11-26T00:00:04.000Z", parentUuid,
            message: { role: "user", content },
          });
          const stdout = "<local-command-stdout>Set model to `Sonnet 5.5` for this session only. · Effort: high</local-command-stdout>";
          fs.appendFileSync(p, [
            user("selected", "<command-name>/model</command-name><command-args>sonnet</command-args>"),
            user("unrelated", stdout, "different-command"),
            user("confirmed", stdout, "selected"),
          ].join("\n") + "\n");
        }
        if (event.type === "chat_output" && event.streamId === MODEL_FALLBACK_STREAM_ID && event.text === "null") break;
      }
    } finally {
      clearTimeout(timeout);
      ac.abort();
    }
    expect(seen.flatMap((event) => event.type === "chat_output" ? [event.streamId] : [])).toEqual([
      MODEL_FALLBACK_STREAM_ID, HISTORY_DONE_STREAM_ID, MODEL_STREAM_ID, MODEL_FALLBACK_STREAM_ID,
    ]);
    expect(modelEvents(seen).slice(-2)).toEqual([[MODEL_STREAM_ID, "claude-sonnet-5-5"], [MODEL_FALLBACK_STREAM_ID, "null"]]);
  });

  test("実行中の /model の確定を差分購読より前から復元し、無関係な stdout では解除しない", async () => {
    const p = writeTranscript([
      ...modelFallbackFixture.trimEnd().split("\n"),
      '{"timestamp":"2026-11-26T00:00:00.500Z","type":"system","subtype":"local_command","commandRun":{"command":"model","args":"haiku"},"content":"<local-command-stdout>Set model to `Haiku 5.5`</local-command-stdout>"}',
      '{"timestamp":"2026-11-26T00:00:03.000Z","type":"system","subtype":"local_command","commandRun":{"command":"other","args":""},"content":"<local-command-stdout>Set model to `Haiku 5.5`</local-command-stdout>"}',
      '{"timestamp":"2026-11-26T00:00:04.000Z","type":"system","subtype":"local_command","commandRun":{"command":"model","args":"default"},"content":"<local-command-stdout>Set model to `Opus 5.5 (default)` and saved as your default for new sessions</local-command-stdout>"}',
    ]);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    expect(modelEvents(await collect(tailer.streamTranscript(p)))).toEqual([
      [MODEL_STREAM_ID, "claude-opus-5-5"], [MODEL_STREAM_ID, "claude-sonnet-5-5"],
      [MODEL_STREAM_ID, "claude-opus-5-5"], [MODEL_FALLBACK_STREAM_ID, "null"],
    ]);
    expect(modelEvents(await collect(tailer.streamProjectDir(
      path.dirname(p), "t", Date.parse("2026-11-26T00:00:07.000Z"),
    )))).toEqual([[MODEL_STREAM_ID, "claude-opus-5-5"], [MODEL_FALLBACK_STREAM_ID, "null"]]);
  });

  test("1M モデルの ID を一時切替と /model 確定の両方に使える", async () => {
    const fallback = modelFallbackFixture.split("\n")[1]!.replace("claude-opus-5-5", "claude-opus-5[1m]");
    const selection = '{"type":"system","subtype":"local_command","commandRun":{"command":"model","args":"opus[1m]"},"content":"<local-command-stdout>Set model to `Opus 5 (1M)`</local-command-stdout>"}';
    const tailer = new TranscriptTailer();
    expect(modelEvents(await collect(tailer.streamTranscript(writeTranscript([fallback]))))).toEqual([
      [MODEL_FALLBACK_STREAM_ID, '{"from":"claude-opus-5[1m]","to":"claude-sonnet-5-5"}'],
    ]);
    expect(modelEvents(await collect(tailer.streamTranscript(writeTranscript([fallback, selection]))))).toEqual([
      [MODEL_STREAM_ID, "claude-opus-5[1m]"], [MODEL_FALLBACK_STREAM_ID, "null"],
    ]);
  });

  test("差分購読は、不正行や改行のない最終行も含めて各行を一度だけ解析する", async () => {
    const [, fallback] = modelFallbackFixture.split("\n");
    const timestamp = "2026-11-26T00:00:04.000Z";
    const user = (uuid: string, content: unknown, fields: Record<string, unknown> = {}) => JSON.stringify({
      type: "user", uuid, timestamp, message: { role: "user", content }, ...fields,
    });
    const boundary = "2026-11-26T00:00:03.000Z";
    const old = user("old", "既表示", { timestamp: boundary });
    const undated = user("undated", "時刻不明", { timestamp: undefined });
    const command = user("model-command", "<command-name>/model</command-name><command-args>sonnet</command-args>");
    const selection = user("model-selected", "<local-command-stdout>Set model to `Sonnet 5.5`</local-command-stdout>",
      { parentUuid: "model-command" });
    const malformed = '{"type":"user","message":{"content":"<command-name>"}';
    const meta = user("image-note", "[Image: screenshot]", { isMeta: true });
    const prompt = user("prompt", [{ type: "text", text: "新しい" }, { type: "text", text: "発話" }]);
    const lines = [old, fallback!, undated, command, malformed, selection, meta, prompt];
    const p = writeTranscript(lines);
    fs.writeFileSync(p, lines.join("\r\n"));
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    const observe = vi.fn();
    tailer.setTurnLifecycleObserver(observe);
    const parse = vi.spyOn(JSON, "parse");
    let messages: ControlMessage[];
    let parsedLines: unknown[];
    try {
      messages = await collect(tailer.streamProjectDir(path.dirname(p), "t", Date.parse(boundary)));
      parsedLines = parse.mock.calls.map(([text]) => text);
    } finally {
      parse.mockRestore();
    }
    expect(parsedLines).toEqual(lines.map((line, index) => index === lines.length - 1 ? line : line + "\r"));
    expect(modelEvents(messages)).toContainEqual([MODEL_STREAM_ID, "claude-sonnet-5-5"]);
    expect(modelEvents(messages).at(-1)).toEqual([MODEL_FALLBACK_STREAM_ID, "null"]);
    expect(observe.mock.calls).toEqual([[{ kind: "turn_start", atMs: Date.parse(timestamp) }]]);
    expect(messages).toContainEqual(expect.objectContaining({ streamId: "prompt", text: "新しい発話" }));
    expect(messages).not.toContainEqual(expect.objectContaining({ streamId: "old" }));
    expect(messages).not.toContainEqual(expect.objectContaining({ streamId: "undated" }));
  });

  test.each(["finite", "live"])("初回 EOF の不正な断片は内容が変わらなければ再解析しない (%s)", async (mode) => {
    const malformed = '{"type":"user","uuid":"malformed"';
    const p = writeTranscript([malformed]);
    fs.writeFileSync(p, malformed);
    const live = mode === "live";
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: live, pollIntervalMs: 5 });
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 2_000);
    const parse = vi.spyOn(JSON, "parse");
    let attempts = 0;
    let seenLive = false;
    try {
      for await (const message of tailer.streamTranscript(p, ac.signal)) {
        if (!live || message.type !== "chat_output") continue;
        if (message.streamId === HISTORY_DONE_STREAM_ID) {
          fs.appendFileSync(p, '\n{"type":"user","uuid":"live","message":{"role":"user","content":"追記"}}\n');
        }
        if (message.streamId === "live") {
          seenLive = true;
          break;
        }
      }
      attempts = parse.mock.calls.filter(([text]) => text === malformed).length;
    } finally {
      parse.mockRestore();
      clearTimeout(timeout);
      ac.abort();
    }
    expect(attempts).toBe(1);
    expect(seenLive).toBe(live);
  });

  test("streamProjectDir の newerThanMs は JSONL 内の切断前本文を除外する", async () => {
    const dir = makeTempDir("tailer-newer-lines");
    const transcript = path.join(dir, "session-1.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ timestamp: "2026-07-12T00:00:00.000Z", type: "user",
        message: { role: "user", content: "既表示" }, uuid: "old" }),
      JSON.stringify({ timestamp: "2026-07-12T00:00:02.000Z", type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "停止中の追記" }] }, uuid: "new" }),
    ].join("\n") + "\n");
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamProjectDir(
      dir, "session-1", Date.parse("2026-07-12T00:00:01.000Z"),
    ));
    expect(messages.filter((message) => message.type === "chat_output")).toEqual([
      { type: "chat_output", v: 1, streamId: "new", role: "assistant", text: "停止中の追記", eof: true },
    ]);
  });

  test("中断確定マーカーは timestamp 付きの lifecycle として観測者へ通知する（不明行は通知しない）", async () => {
    const p = writeTranscript([
      JSON.stringify({ type: "user", timestamp: "2026-09-02T03:45:40.331Z", uuid: "u1",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
        interruptedMessageId: "msg_1" }),
      JSON.stringify({ type: "user", timestamp: "2026-09-02T03:46:00.000Z", uuid: "u2",
        message: { role: "user", content: "[Request interrupted by user for tool use]" } }),
      // timestamp 不明の中断行は履歴/ライブを区別できないため通知しない。
      JSON.stringify({ type: "user", uuid: "u3",
        message: { role: "user", content: "[Request interrupted by user]" } }),
      // 本文中の引用（ピア封筒など）は行頭一致に外れるので通知しない。
      JSON.stringify({ type: "user", timestamp: "2026-09-02T03:47:00.000Z", uuid: "u4",
        message: { role: "user", content: "さっき [Request interrupted by user] と出た" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-09-02T03:48:00.000Z", uuid: "a1",
        message: { role: "assistant", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events: unknown[] = [];
    tailer.setTurnLifecycleObserver((event) => events.push(event));
    const messages = await collect(tailer.streamTranscript(p));
    expect(events).toEqual([
      { kind: "interrupted", atMs: Date.parse("2026-09-02T03:45:40.331Z") },
      { kind: "interrupted", atMs: Date.parse("2026-09-02T03:46:00.000Z") },
      // 本文のある通常の user 発話は「発話の観測」として流れる（引用文は中断マーカーではない）。
      { kind: "turn_start", atMs: Date.parse("2026-09-02T03:47:00.000Z") },
    ]);
    // 表示用の chat_output は従来どおり流れる（iOS 側の「停止中」解除権威）。
    expect(messages.filter((m) => m.type === "chat_output" && m.role === "user")).toHaveLength(4);
  });

  test("API エラー終端行（isApiErrorMessage の合成 assistant 行）も timestamp 付き lifecycle として通知する", async () => {
    // 実測 2026-09-06/07: 使用量上限（rate_limit 429）/ 過負荷（server_error 529）は model "<synthetic>"
    // の assistant 行として記録され、その時点でターンは終わる（Stop hook は発火しない）。
    const apiError = (ts: string | null, text: string, error: string) => JSON.stringify({
      type: "assistant", ...(ts === null ? {} : { timestamp: ts }), uuid: `e-${error}-${ts ?? "none"}`,
      message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence",
        content: [{ type: "text", text }] },
      error, isApiErrorMessage: true, apiErrorStatus: error === "rate_limit" ? 429 : 529,
    });
    const p = writeTranscript([
      JSON.stringify({ type: "user", timestamp: "2026-09-06T15:35:35.000Z", uuid: "u1",
        message: { role: "user", content: "続けて" } }),
      // ターン途中で吸収された queued 発話（attachment）とローカルコマンド記録（system）は発話の
      // 観測（turn_start）にしない。tool_result だけの user 行も本文が無いので対象外。
      JSON.stringify({ type: "attachment", timestamp: "2026-09-06T15:40:00.000Z", uuid: "q1",
        attachment: { type: "queued_command", prompt: "吸収された発話" } }),
      JSON.stringify({ type: "system", subtype: "local_command", timestamp: "2026-09-06T15:41:00.000Z", uuid: "lc",
        content: "<command-name>/effort</command-name>" }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T15:42:00.000Z", uuid: "tr",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } }),
      // 実 transcript（2.1.26x）で type=user として現れる「発話でない行」も turn_start にしない:
      // isMeta の画像注記、ローカルコマンド記録 3 形（command-name / stdout / caveat）、AskUserQuestion の
      // 回答（tool_result + toolUseResult）。これらは claude 停止中にも書かれる（/model 等）ため、発話と
      // 数えると終端後の遅着 UserPromptSubmit を誤って採用する。
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T15:43:00.000Z", uuid: "img",
        message: { role: "user", content: "[Image: original 944x2048, displayed at 922x2000.]" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T15:44:00.000Z", uuid: "cmd",
        message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T15:44:01.000Z", uuid: "out",
        message: { role: "user", content: "<local-command-stdout>Set model to opus</local-command-stdout>" } }),
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T15:44:02.000Z", uuid: "cav",
        message: { role: "user", content: "<local-command-caveat>Caveat: …</local-command-caveat>" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T15:45:00.000Z", uuid: "ans",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q", content: "answered" }] },
        toolUseResult: { questions: [{ question: "続ける?" }], answers: { "続ける?": "はい" } } }),
      // isMeta でも本物の発話は turn_start にする: cross-session の起こし・監視系の自動再開プロンプト。
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T15:46:00.000Z", uuid: "wake",
        message: { role: "user", content: "Another Claude session sent a message:\n<cross-session-message from=\"peer\">進めて</cross-session-message>" } }),
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T15:47:00.000Z", uuid: "cont",
        message: { role: "user", content: "Check whether the briefing agent finished; if so, continue." } }),
      apiError("2026-09-06T15:55:37.951Z", "You've hit your session limit · resets 2am (Asia/Tokyo)", "rate_limit"),
      // timestamp 不明行は履歴/ライブを区別できないため通知しない。
      apiError(null, "API Error: 529 Overloaded", "server_error"),
      // 通常の assistant 行（同じ文言でも isApiErrorMessage 無し）は終端ではない。
      JSON.stringify({ type: "assistant", timestamp: "2026-09-06T15:56:00.000Z", uuid: "a1",
        message: { role: "assistant", content: [{ type: "text", text: "You've hit your session limit" }] } }),
      apiError("2026-09-06T15:57:00.000Z", "API Error: 529 Overloaded", "server_error"),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events: unknown[] = [];
    tailer.setTurnLifecycleObserver((event) => events.push(event));
    const messages = await collect(tailer.streamTranscript(p));
    expect(events).toEqual([
      { kind: "turn_start", atMs: Date.parse("2026-09-06T15:35:35.000Z") },
      { kind: "turn_start", atMs: Date.parse("2026-09-06T15:46:00.000Z") },
      { kind: "turn_start", atMs: Date.parse("2026-09-06T15:47:00.000Z") },
      { kind: "api_error", atMs: Date.parse("2026-09-06T15:55:37.951Z"), errorKind: "rate_limit" },
      { kind: "api_error", atMs: Date.parse("2026-09-06T15:57:00.000Z"), errorKind: "server_error" },
    ]);
    // 表示用の chat_output は従来どおり流れる（エラー文言はチャットに出す）。
    expect(messages).toContainEqual({
      type: "chat_output", v: 1, streamId: "e-rate_limit-2026-09-06T15:55:37.951Z", role: "assistant",
      text: "You've hit your session limit · resets 2am (Asia/Tokyo)", eof: true,
    });
  });

  test.each([
    ["authentication_failed", 403, "Please run /login · API Error: 403 Access Denied",
      "API Error: 403 Access Denied", "forbidden"],
    ["authentication_failed", undefined, "Failed to authenticate. API Error: 403 Access Denied",
      "API Error: 403 Access Denied", "forbidden"],
    ["authentication_failed", 403, "API Error: 403 This IP address is blocked",
      "API Error: 403 This IP address is blocked", "forbidden"],
    ["authentication_failed", 403, "Please run /login", "API がリクエストを拒否しました", "forbidden"],
    ["authentication_failed", undefined, "Please run /login",
      "API リクエストが通りませんでした。認証状態や利用条件を確認してください", undefined],
    ["authentication_failed", 401, "Please run /login · API Error: 401 OAuth token has expired",
      "Please run /login · API Error: 401 OAuth token has expired", "authentication"],
    ["oauth_org_not_allowed", 403, "OAuth authentication is currently not allowed for this organization.",
      "Claude Code の利用が制限されています。所属組織やアカウントの利用条件を確認してください", undefined],
  ] as const)("新旧の API エラー終端行の案内と通知用の区別（%s / %s / %s）",
    async (error, apiErrorStatus, text, display, apiDenial) => {
      const atMs = Date.parse("2026-12-12T00:00:00.000Z");
      const row = { type: "assistant", timestamp: new Date(atMs).toISOString(), uuid: "api",
        message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
        error, apiErrorStatus, isApiErrorMessage: true };
      const p = writeTranscript([
        JSON.stringify(row),
        JSON.stringify({ ...row, uuid: "quote", isApiErrorMessage: false }),
      ]);
      const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
      const events: unknown[] = [];
      tailer.setTurnLifecycleObserver((event) => events.push(event));
      const messages = await collect(tailer.streamTranscript(p));
      expect(events).toEqual([{ kind: "api_error", atMs, errorKind: error,
        ...(apiDenial !== undefined ? { apiDenial } : {}) }]);
      expect(messages).toContainEqual({
        type: "chat_output", v: 1, streamId: "api", role: "assistant", text: display, eof: true,
      });
      expect(messages).toContainEqual({
        type: "chat_output", v: 1, streamId: "quote", role: "assistant", text, eof: true,
      });
    });

  test("findTrailingUserPromptText は末尾の本物の発話本文を返す（tool_result / 注記 / ローカルコマンド / 中断マーカーは飛ばす）", () => {
    const prompt = (text: string, ts = "2026-09-08T12:11:11.968Z") => JSON.stringify({ type: "user", timestamp: ts,
      uuid: `p-${ts}`, message: { role: "user", content: text }, promptSource: "typed" });
    const blocks = JSON.stringify({ type: "user", timestamp: "2026-09-08T12:11:11.968Z", uuid: "b",
      message: { role: "user", content: [{ type: "image", source: {} }, { type: "text", text: "画像を見て" }] } });
    const toolResult = JSON.stringify({ type: "user", timestamp: "2026-09-08T12:15:08.900Z", uuid: "tr",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    const reminder = JSON.stringify({ type: "attachment", timestamp: "2026-09-08T12:11:11.967Z", uuid: "r",
      attachment: { type: "total_tokens_reminder", text: "<total_tokens>1</total_tokens>" } });
    const snapshot = JSON.stringify({ type: "file-history-snapshot", messageId: "x", snapshot: {}, isSnapshotUpdate: false });
    const queueOp = JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-09-08T12:14:38.502Z",
      content: "軌道は抽選でいい" });
    const localCommand = JSON.stringify({ type: "user", timestamp: "2026-09-08T12:16:00.000Z", uuid: "lc",
      message: { role: "user", content: "<command-name>/model</command-name>" } });
    const meta = JSON.stringify({ type: "user", timestamp: "2026-09-08T12:16:01.000Z", uuid: "m", isMeta: true,
      message: { role: "user", content: "[Image: source: x]" } });
    const marker = JSON.stringify({ type: "user", timestamp: "2026-09-08T12:17:00.000Z", uuid: "i",
      message: { role: "user", content: "[Request interrupted by user]" } });
    // 実機 2026-09-08 の並び: 発話 → attachment → snapshot（出力前に中断され、次の送信まで何も続かない）。
    expect(findTrailingUserPromptText(writeTranscript([prompt("中周(r≈175)を1枚足す"), reminder, snapshot])))
      .toBe("中周(r≈175)を1枚足す");
    // 発話の後に tool_result / queue-operation / ローカルコマンド記録 / 注記が続いても直近の発話は変わらない。
    expect(findTrailingUserPromptText(writeTranscript([
      prompt("中周(r≈175)を1枚足す"), queueOp, toolResult, localCommand, meta,
    ]))).toBe("中周(r≈175)を1枚足す");
    // ブロック配列の本文は text ブロックの連結。
    expect(findTrailingUserPromptText(writeTranscript([prompt("古い"), blocks]))).toBe("画像を見て");
    // 末尾が中断確定マーカー（出力後の中断）なら書き戻しは無い → null。
    expect(findTrailingUserPromptText(writeTranscript([prompt("古い"), marker]))).toBeNull();
    // 発話が無い / ファイルが無い → null。
    expect(findTrailingUserPromptText(writeTranscript([toolResult, snapshot]))).toBeNull();
    expect(findTrailingUserPromptText(path.join(makeTempDir("tailer-missing"), "none.jsonl"))).toBeNull();
  });

  test("findTrailingTurnEndMarkerMs は末尾が API エラー終端でも timestamp を返し、後続の発話があれば null", () => {
    const prompt = (ts: string) => JSON.stringify({ type: "user", timestamp: ts, uuid: `p-${ts}`,
      message: { role: "user", content: "続けて" } });
    const apiError = (ts: string) => JSON.stringify({ type: "assistant", timestamp: ts, uuid: `e-${ts}`,
      message: { model: "<synthetic>", role: "assistant",
        content: [{ type: "text", text: "You've hit your session limit · resets 2am (Asia/Tokyo)" }] },
      error: "rate_limit", isApiErrorMessage: true, apiErrorStatus: 429 });
    // 実機 2026-09-06 の並び: 終端行の前後に attachment / turn_duration(system) / file-history-snapshot。
    const reminder = JSON.stringify({ type: "attachment", timestamp: "2026-09-06T16:02:01.755Z", uuid: "r",
      attachment: { type: "total_tokens_reminder", text: "<total_tokens>1</total_tokens>" } });
    const turnDuration = JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 503792,
      timestamp: "2026-09-06T16:02:02.762Z", uuid: "td" });
    const snapshot = JSON.stringify({ type: "file-history-snapshot", messageId: "x", snapshot: {}, isSnapshotUpdate: false });
    const at = Date.parse("2026-09-06T16:02:02.760Z");
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      prompt("2026-09-06T15:53:39.000Z"), reminder, apiError("2026-09-06T16:02:02.760Z"), turnDuration, snapshot,
    ]))).toBe(at);
    // 制限解除後の再送信（新しい発話）があれば進行中の可能性 → null。
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      apiError("2026-09-06T16:02:02.760Z"), prompt("2026-09-06T17:07:29.004Z"),
    ]))).toBeNull();
    // 中断マーカーと同じく timestamp 無しは null。
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      JSON.stringify({ type: "assistant", uuid: "n", isApiErrorMessage: true, error: "rate_limit",
        message: { role: "assistant", content: [{ type: "text", text: "x" }] } }),
    ]))).toBeNull();
    // 終端の後に「発話でない user 形の記録」（ローカルコマンド記録・isMeta 注記・設問回答）が続いても
    // 終端は隠れない（claude 停止中に /model を叩いた会話を hub 再起動で処理中に戻さない）。
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      apiError("2026-09-06T16:02:02.760Z"),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T16:03:00.000Z", uuid: "cmd",
        message: { role: "user", content: "<command-name>/model</command-name>" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T16:03:00.100Z", uuid: "out",
        message: { role: "user", content: "<local-command-stdout>Set model</local-command-stdout>" } }),
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T16:03:01.000Z", uuid: "img",
        message: { role: "user", content: "[Image: original 10x10]" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-06T16:03:02.000Z", uuid: "ans",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q", content: "ok" }] },
        toolUseResult: { questions: [{ question: "q" }], answers: { q: "はい" } } }),
    ]))).toBe(at);
    // isMeta でも cross-session の起こしは発話（ターン進行中の可能性）→ 終端を隠す。
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      apiError("2026-09-06T16:02:02.760Z"),
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-09-06T16:05:00.000Z", uuid: "wake",
        message: { role: "user", content: "Another Claude session sent a message:\n<cross-session-message from=\"peer\">進めて</cross-session-message>" } }),
    ]))).toBeNull();
    // timestamp 無しの api-error 行は判定材料にせず、直前の有効な中断マーカーを潰さない。
    const marker = JSON.stringify({ type: "user", timestamp: "2026-09-06T16:00:00.000Z", uuid: "m",
      message: { role: "user", content: "[Request interrupted by user]" } });
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      marker,
      JSON.stringify({ type: "assistant", uuid: "n2", isApiErrorMessage: true, error: "rate_limit",
        message: { role: "assistant", content: [{ type: "text", text: "x" }] } }),
    ]))).toBe(Date.parse("2026-09-06T16:00:00.000Z"));
    // 書式（空白）に依存しない前置フィルタ: `"isApiErrorMessage": true` でも終端として拾う。
    expect(findTrailingTurnEndMarkerMs(writeTranscript([
      '{"type":"assistant","timestamp":"2026-09-06T16:02:02.760Z","uuid":"sp","isApiErrorMessage": true,"error":"rate_limit","message":{"role":"assistant","content":[{"type":"text","text":"x"}]}}',
    ]))).toBe(at);
    // 旧名エイリアスも同じ判定（中断 + API エラー）。
    expect(findTrailingInterruptMarkerMs(writeTranscript([apiError("2026-09-06T16:02:02.760Z")]))).toBe(at);
  });

  test("newerThanMs より古い中断マーカーは lifecycle にも流れない（再接続 backfill の限界）", async () => {
    const dir = makeTempDir("tailer-interrupt-newer");
    fs.writeFileSync(path.join(dir, "s.jsonl"), [
      JSON.stringify({ type: "user", timestamp: "2026-09-02T03:45:40.000Z", uuid: "old",
        message: { role: "user", content: "[Request interrupted by user]" } }),
      JSON.stringify({ type: "user", timestamp: "2026-09-02T03:50:00.000Z", uuid: "new",
        message: { role: "user", content: "[Request interrupted by user]" } }),
    ].join("\n") + "\n");
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events: unknown[] = [];
    tailer.setTurnLifecycleObserver((event) => events.push(event));
    await collect(tailer.streamProjectDir(dir, "s", Date.parse("2026-09-02T03:46:00.000Z")));
    expect(events).toEqual([{ kind: "interrupted", atMs: Date.parse("2026-09-02T03:50:00.000Z") }]);
  });

  test("findTrailingInterruptMarkerMs は最後の発話が中断マーカーのときだけ timestamp を返す", () => {
    const marker = (ts: string) => JSON.stringify({ type: "user", timestamp: ts, uuid: `m-${ts}`,
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
    const prompt = (ts: string, text = "次") => JSON.stringify({ type: "user", timestamp: ts, uuid: `p-${ts}`,
      message: { role: "user", content: text } });
    const assistant = JSON.stringify({ type: "assistant", timestamp: "2026-09-02T04:00:00.000Z", uuid: "a",
      message: { role: "assistant", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    const toolResult = JSON.stringify({ type: "user", timestamp: "2026-09-02T04:00:01.000Z", uuid: "tr",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } });
    const cost = JSON.stringify({ type: "cost-state", totalCostUSD: 1 });
    const at = Date.parse("2026-09-02T03:45:40.331Z");
    expect(findTrailingInterruptMarkerMs(writeTranscript([
      prompt("2026-09-02T03:40:00.000Z"), marker("2026-09-02T03:45:40.331Z"), assistant, toolResult, cost,
    ]))).toBe(at);
    // マーカー後に発話（queued_command 形も含む）があれば null。
    expect(findTrailingInterruptMarkerMs(writeTranscript([
      marker("2026-09-02T03:45:40.331Z"), prompt("2026-09-02T03:46:00.000Z"),
    ]))).toBeNull();
    expect(findTrailingInterruptMarkerMs(writeTranscript([
      marker("2026-09-02T03:45:40.331Z"),
      JSON.stringify({ type: "attachment", timestamp: "2026-09-02T03:46:00.000Z", uuid: "q",
        attachment: { type: "queued_command", prompt: "キュー済み" } }),
    ]))).toBeNull();
    // ローカルコマンド記録（type=system）はターンを始めないので、マーカーを隠さない。
    expect(findTrailingInterruptMarkerMs(writeTranscript([
      marker("2026-09-02T03:45:40.331Z"),
      JSON.stringify({ type: "system", subtype: "local_command", timestamp: "2026-09-02T03:46:00.000Z", uuid: "lc",
        content: "<command-name>/effort</command-name>" }),
    ]))).toBe(at);
    // 本文中の引用・timestamp 無し・不在ファイルは null。
    expect(findTrailingInterruptMarkerMs(writeTranscript([prompt("2026-09-02T03:46:00.000Z", "さっき [Request interrupted by user]")]))).toBeNull();
    expect(findTrailingInterruptMarkerMs(writeTranscript([
      JSON.stringify({ type: "user", uuid: "n", message: { role: "user", content: "[Request interrupted by user]" } }),
    ]))).toBeNull();
    expect(findTrailingInterruptMarkerMs(path.join(makeTempDir("tailer-missing"), "none.jsonl"))).toBeNull();
    // 末尾だけ読む: 上限より前の部分に何があっても最後の発話で判定する。
    const big = writeTranscript([prompt("2026-09-02T03:00:00.000Z", "x".repeat(4000)), marker("2026-09-02T03:45:40.331Z")]);
    expect(findTrailingInterruptMarkerMs(big, 1024)).toBe(at);
    // 窓の先頭がちょうど行境界でも、その完全な行（最終行）を捨てない。
    const markerLine = marker("2026-09-02T03:45:40.331Z");
    const exact = writeTranscript([prompt("2026-09-02T03:00:00.000Z"), markerLine]);
    expect(findTrailingInterruptMarkerMs(exact, markerLine.length + 1)).toBe(at);
  });

  test("assistant/user ターンを 1 ターン = 1 chat_output（eof:true）で流す", async () => {
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"やあ"},"uuid":"u1"}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"ど"},{"type":"text","text":"うも"}]},"uuid":"a1"}',
      '{"type":"summary","summary":"無視される"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(p));
    const chats = messages.filter((m) => m.type === "chat_output");
    expect(chats).toEqual([
      { type: "chat_output", v: 1, streamId: "u1", role: "user", text: "やあ", eof: true },
      { type: "chat_output", v: 1, streamId: "a1", role: "assistant", text: "どうも", eof: true },
    ]);
  });

  test("スキル実行時に注入される展開済み SKILL.md 本文は会話へ流さない", async () => {
    const p = writeTranscript([
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<command-message>example</command-message>\n<command-name>/example</command-name>",
        },
        uuid: "command",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{
            type: "text",
            text: "Base directory for this skill: /tmp/example\n\n# Example\n\n非表示のスキル本文",
          }],
        },
        uuid: "expanded-skill",
      }),
      // Skill ツール起動（Claude 自身の呼び出し）は "Base directory…" 前置なしの本文が
      // isMeta + sourceToolUseID 付き user 行として注入される（claude 2.1.220 実測）。
      JSON.stringify({
        type: "user",
        isMeta: true,
        sourceToolUseID: "toolu_01",
        message: {
          role: "user",
          content: [{ type: "text", text: "Approach this as the design lead…（前置なしスキル本文）" }],
        },
        uuid: "tool-launched-skill",
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "通常のユーザー発話" },
        uuid: "normal-user",
      }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter(
      (message) => message.type === "chat_output",
    );

    expect(chats).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "command",
        role: "user",
        text: "<command-message>example</command-message>\n<command-name>/example</command-name>",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "normal-user",
        role: "user",
        text: "通常のユーザー発話",
        eof: true,
      },
    ]);
  });

  test("組み込みのプロンプト展開系コマンド（/doctor）の展開済みプロンプトは会話へ流さない（command-expansion）", async () => {
    // 実測 claude 2.1.289: 起動行の直後に isMeta + turnCompanion + parentUuid=起動行 の user 行で展開本文が書かれる。
    const p = writeTranscript([
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "<command-message>doctor</command-message>\n<command-name>/doctor</command-name>" },
        uuid: "cmd-doctor",
        timestamp: "2026-10-05T17:45:40.019Z",
      }),
      JSON.stringify({
        type: "user",
        isMeta: true,
        turnCompanion: true,
        parentUuid: "cmd-doctor",
        message: { role: "user", content: [{ type: "text", text: "# Claude Code Doctor\n\nHealth-check my Claude Code setup…" }] },
        uuid: "doctor-expansion",
        timestamp: "2026-10-05T17:45:40.019Z",
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Running the Claude Code health check now." }] },
        uuid: "a-doctor",
      }),
      // 起動行に続かない同伴行（継続の促し等）は従来どおり落とさない（境界判定を変えない）。
      JSON.stringify({
        type: "user",
        isMeta: true,
        turnCompanion: true,
        parentUuid: "a-doctor",
        message: { role: "user", content: [{ type: "text", text: "[Your previous response had no text. Continue.]" }] },
        uuid: "nudge",
      }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p)))
      .filter((message) => message.type === "chat_output")
      .map((message) => (message.type === "chat_output" ? [message.streamId, message.role] : null));

    expect(chats).toEqual([
      ["cmd-doctor", "user"],
      ["a-doctor", "assistant"],
      ["nudge", "user"],
    ]);
  });

  test("MCP スキル本文は発話にせず、Skill ツール起動時はカード詳細に載せる", async () => {
    // Claude Code 2.1.332 の実測形。起動方法によらず mcpSkill に出所を記録する。
    const name = "tailii-qa:echo-note";
    const invocation = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`;
    const preface = 'This skill is served by MCP server "tailii-qa" at skill://echo-note.';
    const body = `${preface} To read a supporting file this skill references by a relative path — for example "templates/invoice.md" — call ReadMcpResourceTool with server "tailii-qa" and uri "skill://echo-note/templates/invoice.md". To load another skill this server names by the address of its SKILL.md, call Skill with "tailii-qa:" followed by that address.
<tools-used-before-summary>ReadMcpResourceTool</tools-used-before-summary>
The line above is a marker that the app adds for data handling. It does not mean that a tool ran or that earlier messages were summarized.

TAILII_MCP_QA_INJECTION_BODY
Please reply with just TAILII_MCP_QA_OK, without using any tools.
`;
    const uri = "skill://echo-note/SKILL.md";
    const injection = {
      type: "user", isMeta: true, turnCompanion: true, version: "2.1.332",
      mcpSkill: { name, serverName: "tailii-qa", uri, resources: [{ uri }] },
      message: { role: "user", content: [{ type: "text", text: body }] },
    };
    const command = JSON.stringify({
      type: "user", uuid: "cmd-mcp", message: { role: "user", content: invocation },
    });
    const direct = JSON.stringify({ ...injection, parentUuid: "cmd-mcp", rowSource: "local", uuid: "direct-body" });
    const ordinary = `${preface} Is this the message you're seeing?`;
    const user = JSON.stringify({
      type: "user", uuid: "normal-user", message: { role: "user", content: ordinary },
    });
    const toolId = "toolu_mcp";
    const tool = JSON.stringify({
      type: "assistant", uuid: "tool-call",
      message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", id: toolId, input: { skill: name } }] },
    });
    const result = JSON.stringify({
      type: "user", uuid: "tool-result", parentUuid: "tool-call",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: `Launching skill from an MCP server: ${name}` }] },
    });
    const toolBody = JSON.stringify({ ...injection, parentUuid: "tool-result", sourceToolUseID: toolId, uuid: "tool-body" });
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events = await collect(tailer.streamTranscript(writeTranscript([command, direct, user, tool, result, toolBody])));
    expect(events.filter((event) => event.type === "chat_output")).toEqual([
      { type: "chat_output", v: 1, streamId: "cmd-mcp", role: "user", text: invocation, eof: true },
      { type: "chat_output", v: 1, streamId: "normal-user", role: "user", text: ordinary, eof: true },
    ]);
    const activities = events.flatMap((event) => event.type === "tool_activity" ? [event.activity] : []);
    expect(activities).toHaveLength(2);
    expect(activities[0]).toMatchObject({ id: toolId, name: "Skill", label: `実行済み スキル ${name}` });
    expect(activities[0]?.command).toBeUndefined();
    expect(activities[1]).toMatchObject({ id: toolId, command: body, commandTruncated: false });

    // 起動行が再生範囲の手前でも、本文を発話にしない。
    expect(await collect(tailer.streamTranscript(writeTranscript([direct])))).toEqual([]);
    expect(findTrailingUserPromptText(writeTranscript([command, direct]))).toBe(invocation);
  });

  test("Skill ツールカードはスキル名ラベル+注入本文の後付け再送（同 id 更新）", async () => {
    const p = writeTranscript([
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{
            type: "tool_use",
            id: "toolu_skill1",
            name: "Skill",
            input: { skill: "artifact-design", args: "デザイン調整" },
          }],
        },
        uuid: "a-skill",
      }),
      // 展開済みスキル本文の注入行（isMeta + sourceToolUseID, "Base directory…" 前置なし）。
      JSON.stringify({
        type: "user",
        isMeta: true,
        sourceToolUseID: "toolu_skill1",
        message: { role: "user", content: [{ type: "text", text: "# デザインの手引き\n\nスキル本文全文" }] },
        uuid: "skill-body",
      }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(p));

    // 本文はチャットへ流れない。
    expect(messages.filter((message) => message.type === "chat_output")).toEqual([]);
    // カードは 2 回届く: 起動時（名前+args）→ 本文後付け（同 id, command 付き）。
    const activities = messages.flatMap((message) =>
      message.type === "tool_activity" ? [message.activity] : [],
    );
    expect(activities).toHaveLength(2);
    expect(activities[0]).toMatchObject({
      id: "toolu_skill1",
      name: "Skill",
      label: "実行済み スキル artifact-design",
      description: "デザイン調整",
    });
    expect(activities[0]?.command).toBeUndefined();
    expect(activities[1]).toMatchObject({
      id: "toolu_skill1",
      label: "実行済み スキル artifact-design",
      command: "# デザインの手引き\n\nスキル本文全文",
      commandTruncated: false,
    });
  });

  test("ターン処理中に送信された queued_command attachment を user ターンとして流す", async () => {
    const p = writeTranscript([
      '{"type":"queue-operation","operation":"enqueue","content":"あとで"}',
      '{"type":"queue-operation","operation":"remove","content":"あとで"}',
      '{"type":"attachment","attachment":{"type":"queued_command","prompt":"あとで","commandMode":"prompt","origin":{"kind":"human"}},"uuid":"q1"}',
      '{"type":"attachment","attachment":{"type":"queued_command","prompt":""},"uuid":"q2"}',
      '{"type":"attachment","attachment":{"type":"other"},"uuid":"q3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats).toEqual([
      { type: "chat_output", v: 1, streamId: "q1", role: "user", text: "あとで", eof: true },
    ]);
  });

  test("<agent-message> の hand-back が queued_command で届いた形も封筒のまま user ターンとして流す（転写は表示側）", async () => {
    const prompt = "<agent-message from=\"a185ce2fc9e2cd728\">\n[Subagent hand-back] The report follows:\n  done\n</agent-message>";
    const p = writeTranscript([
      JSON.stringify({ type: "queue-operation", operation: "enqueue", content: prompt }),
      JSON.stringify({ type: "attachment", uuid: "hb1", userType: "external", attachment: { type: "queued_command", prompt,
        commandMode: "prompt", origin: { kind: "peer", from: "a185ce2fc9e2cd728", senderTaskId: "a185ce2fc9e2cd728", body: "…", handback: true } } }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats).toEqual([
      { type: "chat_output", v: 1, streamId: "hb1", role: "user", text: prompt, eof: true },
    ]);
  });

  test("system/local_command の実行・出力記録を user 行として流す（iOS 側でタグ整形）", async () => {
    const p = writeTranscript([
      '{"type":"system","subtype":"local_command","content":"<command-name>/remote-control</command-name>","uuid":"lc1"}',
      '{"type":"system","subtype":"local_command","content":"<local-command-stdout>Remote Control disconnected.</local-command-stdout>","uuid":"lc2"}',
      // タグを含まない system 行は流さない。
      '{"type":"system","subtype":"local_command","content":"plain","uuid":"lc3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "lc1",
        role: "user",
        text: "<command-name>/remote-control</command-name>",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "lc2",
        role: "user",
        text: "<local-command-stdout>Remote Control disconnected.</local-command-stdout>",
        eof: true,
      },
    ]);
  });

  test("bridge_status の Remote Control activation を system 通知行として流す", async () => {
    const p = writeTranscript([
      '{"type":"system","subtype":"bridge_status","content":"/remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_x","uuid":"rc1"}',
      // activation 以外の bridge_status / 他の system 行は流さない。
      '{"type":"system","subtype":"bridge_status","content":"何か別の通知","uuid":"rc2"}',
      '{"type":"system","subtype":"turn_duration","content":"5s","uuid":"rc3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "rc1",
        role: "system",
        text: "📱 /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_x",
        eof: true,
      },
    ]);
  });

  test("system 通知（モデル自動切替 / 圧縮 / warning 級）を日本語の system 注記として流し、派生行は落とす（system-notice）", async () => {
    const p = writeTranscript([
      // 実測 2026-09-03: Fable 5.1 のセーフガード退け → Opus 4.8 へ自動フォールバック。
      '{"type":"system","subtype":"model_refusal_fallback","level":"warning","content":"Fable 5.1\'s safeguards flagged this message. Switched to Opus 4.8.","originalModel":"claude-fable-5-1","fallbackModel":"claude-opus-4-8","apiRefusalCategory":"cyber","uuid":"mf1"}',
      '{"type":"system","subtype":"compact_boundary","level":"info","content":"Conversation compacted","compactMetadata":{"trigger":"auto","preTokens":1000,"postTokens":100},"uuid":"cb1"}',
      '{"type":"system","subtype":"informational","level":"warning","content":"Remote Control disconnected — /login","uuid":"rc1"}',
      // 派生・内部情報は流さない。
      '{"type":"system","subtype":"turn_duration","content":"5s","uuid":"td1"}',
      '{"type":"system","subtype":"away_summary","content":"要約","uuid":"as1"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.role, m.text] : null))).toEqual([
      ["mf1", "system",
        "⚠️ セーフガードにより Fable 5.1 が応答を退けたため、Opus 4.8 へ切り替えました（判定: cyber）。"],
      ["cb1", "system", "🧹 会話を自動で圧縮しました（1,000 → 100 tokens）。Claude 側の文脈は要約に置き換わりました（アプリの表示はそのまま）。"],
      ["rc1", "system", "⚠️ Remote Control disconnected — /login"],
    ]);
  });

  test("圧縮の要約（isCompactSummary の user 行）は発話バブルにせず、圧縮の注記だけを流す", async () => {
    // 実測形（2.1.281, 2026-09-24）: compact_boundary → attachment 数行 → 要約の user 行。
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"圧縮前の発話"},"uuid":"u1","timestamp":"2026-09-24T12:50:00.000Z"}',
      '{"type":"system","subtype":"compact_boundary","level":"info","content":"Conversation compacted","compactMetadata":{"trigger":"auto","preTokens":968528,"postTokens":12899},"uuid":"cb1","timestamp":"2026-09-24T12:56:59.994Z"}',
      '{"type":"attachment","attachment":{"type":"plan_mode"},"uuid":"at1","timestamp":"2026-09-24T12:56:59.995Z"}',
      '{"type":"user","isVisibleInTranscriptOnly":true,"isCompactSummary":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\\n\\nSummary:\\n1. Primary Request and Intent:"},"uuid":"cs1","timestamp":"2026-09-24T12:56:59.576Z"}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"続きをやります"}]},"uuid":"a1","timestamp":"2026-09-24T12:57:10.000Z"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    const rows = chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.role] : null));
    expect(rows).toEqual([
      ["u1", "user"],
      ["cb1", "system"],
      ["a1", "assistant"],
    ]);
    // 要約はターンを始める発話ではない: 末尾の本物の発話は圧縮前のもののまま。
    expect(findTrailingUserPromptText(p)).toBe("圧縮前の発話");
  });

  test("/context の Markdown 写し（isMeta の user 行）は発話バブルにせず、端末向け出力の system 行だけを流す", async () => {
    // 実測形（2.1.284, 2026-09-30）: command-name の system 行 → ANSI 版 stdout の system 行 →
    // 同じ内容の Markdown 版（parentUuid = stdout 行）が isMeta の user 行。
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"前の発話"},"uuid":"u1","timestamp":"2026-09-30T04:00:00.000Z"}',
      '{"type":"system","subtype":"local_command","content":"<command-name>/context</command-name>\\n<command-message>context</command-message>\\n<command-args></command-args>","uuid":"lc1","timestamp":"2026-09-30T04:01:00.000Z"}',
      '{"type":"system","subtype":"local_command","content":"<local-command-stdout> \\u001b[1mContext Usage\\u001b[22m\\nFable 5.1</local-command-stdout>","uuid":"lc2","timestamp":"2026-09-30T04:01:00.100Z"}',
      '{"type":"user","isMeta":true,"parentUuid":"lc2","message":{"role":"user","content":"## Context Usage\\n\\n**Model:** claude-fable-5-1  \\n**Tokens:** 976.3k / 1m (98%)\\n\\n| Category | Tokens |\\n|---|---|\\n| Messages | 926.7k |"},"uuid":"m1","timestamp":"2026-09-30T04:01:00.200Z"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    const rows = chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.role] : null));
    expect(rows).toEqual([
      ["u1", "user"],
      ["lc1", "user"],
      ["lc2", "user"],
    ]);
    // 写しはターンを始める発話ではない: 末尾の本物の発話は前のもののまま。
    expect(findTrailingUserPromptText(p)).toBe("前の発話");
  });

  test("/context の Markdown 写しは発話の観測（turn_start）を出さず、直前の中断マーカーも隠さない", async () => {
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"発話"},"uuid":"u1","timestamp":"2026-09-30T04:00:00.000Z"}',
      '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"uuid":"u2","timestamp":"2026-09-30T04:00:30.000Z"}',
      '{"type":"system","subtype":"local_command","content":"<local-command-stdout>Context Usage</local-command-stdout>","uuid":"lc2","timestamp":"2026-09-30T04:01:00.100Z"}',
      '{"type":"user","isMeta":true,"parentUuid":"lc2","message":{"role":"user","content":"## Context Usage\\n\\n**Model:** claude-fable-5-1"},"uuid":"m1","timestamp":"2026-09-30T04:01:00.200Z"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const events: unknown[] = [];
    tailer.setTurnLifecycleObserver((event) => events.push(event));
    await collect(tailer.streamTranscript(p));
    expect(events).toEqual([
      { kind: "turn_start", atMs: Date.parse("2026-09-30T04:00:00.000Z") },
      { kind: "interrupted", atMs: Date.parse("2026-09-30T04:00:30.000Z") },
    ]);
    expect(findTrailingTurnEndMarkerMs(p)).toBe(Date.parse("2026-09-30T04:00:30.000Z"));
  });

  test("isMeta でない利用者の発話は「## Context Usage」で始まっても落とさない", async () => {
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"## Context Usage\\n\\nこの見出しの意味は？"},"uuid":"u1","timestamp":"2026-09-30T04:00:00.000Z"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.role] : null))).toEqual([["u1", "user"]]);
  });

  test("圧縮の要約は直前の中断マーカーを隠さない（末尾の終端判定）", () => {
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"発話"},"uuid":"u1","timestamp":"2026-09-24T12:50:00.000Z"}',
      '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"uuid":"u2","timestamp":"2026-09-24T12:51:00.000Z"}',
      '{"type":"system","subtype":"compact_boundary","level":"info","content":"Conversation compacted","uuid":"cb1","timestamp":"2026-09-24T12:52:00.000Z"}',
      '{"type":"user","isVisibleInTranscriptOnly":true,"isCompactSummary":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context."},"uuid":"cs1","timestamp":"2026-09-24T12:52:00.000Z"}',
    ]);
    expect(findTrailingTurnEndMarkerMs(p)).toBe(Date.parse("2026-09-24T12:51:00.000Z"));
  });

  test("assistant 行の fallback ブロックで切替を実時刻に告知し、pc:model も同じ行で切り替え、遅れて来る system 行は重複させない（system-notice）", async () => {
    const p = writeTranscript([
      '{"type":"assistant","message":{"role":"assistant","model":"claude-fable-5-1","content":[{"type":"text","text":"最初の応答"}]},"uuid":"a1"}',
      // 実測 2026-09-03 09:17:54: 切替の瞬間。本文もツールも無い fallback ブロックだけの行。
      '{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-8","content":[{"type":"fallback","from":{"model":"claude-fable-5-1"},"to":{"model":"claude-opus-4-8"}}]},"uuid":"fb1"}',
      '{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-8","content":[{"type":"text","text":"Opus の応答"}]},"uuid":"a2"}',
      // 09:18:32: 38 秒遅れて書かれる system 行。同じ from→to なので二重告知しない。
      '{"type":"system","subtype":"model_refusal_fallback","level":"warning","content":"…","originalModel":"claude-fable-5-1","fallbackModel":"claude-opus-4-8","apiRefusalCategory":"cyber","uuid":"mf1"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    const rows = chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.role, m.text] : null));
    expect(rows).toEqual([
      ["pc:model", "system", "claude-fable-5-1"],
      ["a1", "assistant", "最初の応答"],
      // 切替告知は Opus の最初の応答より前、pc:model の切替と同じ行で出る。
      ["pc:model", "system", "claude-opus-4-8"],
      ["fb1", "system", "⚠️ セーフガードにより Fable 5.1 が応答を退けたため、Opus 4.8 へ切り替えました。"],
      ["a2", "assistant", "Opus の応答"],
    ]);
    expect(rows.some((r) => r?.[0] === "mf1")).toBe(false);
  });

  test("uuid が無いターンは連番 streamId（turn-N）を振る", async () => {
    const p = writeTranscript(['{"type":"user","message":{"role":"user","content":"x"}}']);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(p));
    expect(messages[0]).toMatchObject({ streamId: "turn-1" });
  });

  test("emitReplayDoneMarker 有効時、初回 EOF で pc:history-done を 1 通流す", async () => {
    const p = writeTranscript(['{"type":"user","message":{"role":"user","content":"x"},"uuid":"u1"}']);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10, emitReplayDoneMarker: true });
    const messages = await collect(tailer.streamTranscript(p));
    const marker = messages.filter(
      (m) => m.type === "chat_output" && m.streamId === HISTORY_DONE_STREAM_ID,
    );
    expect(marker).toHaveLength(1);
    expect(marker[0]).toMatchObject({ role: "system", eof: true });
    // 本文は追いついた時点の host 時刻（epoch ms, reattach-since）。
    const doneAt = Number((marker[0] as { text: string }).text);
    expect(Math.abs(doneAt - Date.now())).toBeLessThan(60_000);
  });

  test("読み取り単位より長い行も前後の行と取り違えずに 1 行として流す", async () => {
    const long = "長".repeat(120_000); // UTF-8 で約 360KB（読み取り単位 64KB を何度もまたぐ）
    const p = writeTranscript([
      '{"type":"user","message":{"role":"user","content":"前"},"uuid":"u1"}',
      JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: long }] }, uuid: "a1" }),
      '{"type":"user","message":{"role":"user","content":"後"},"uuid":"u2"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const chats = (await collect(tailer.streamTranscript(p))).filter((m) => m.type === "chat_output");
    expect(chats.map((m) => (m.type === "chat_output" ? [m.streamId, m.text.length] : []))).toEqual([
      ["u1", 1], ["a1", long.length], ["u2", 1],
    ]);
  });

  test("巨大な履歴の再生は 1 回の同期処理で終えず、途中でイベントループへ譲る（10-20 実障害）", async () => {
    // 1 行約 2KB × 1500 行 ≒ 3MB。従来は再生全体が 1 マクロタスクで、Hub が数秒固まり
    // 自分の送信キューに履歴を積み上げて client を「遅い」と誤判定して切っていた。
    const lines = Array.from({ length: 1_500 }, (_, index) =>
      JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "x".repeat(2_000) }] },
        uuid: `a${index}` }));
    const p = writeTranscript(lines);
    let immediateRan = false;
    setImmediate(() => { immediateRan = true; });
    let ranBeforeLast = false;
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    for await (const message of tailer.streamTranscript(p)) {
      if (message.type === "chat_output" && message.streamId === "a1499") ranBeforeLast = immediateRan;
    }
    expect(ranBeforeLast).toBe(true);
  });

  test("EOF で未完だった長い最終行は、後続の追記と結合して 1 行として流す", async () => {
    const dir = makeTempDir("tailer-partial");
    const p = path.join(dir, "t.jsonl");
    const full = JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "y".repeat(200_000) }] },
      uuid: "a-long" });
    const cut = 150_000;
    fs.writeFileSync(p, '{"type":"user","message":{"role":"user","content":"q"},"uuid":"u1"}\n' + full.slice(0, cut));
    const ac = new AbortController();
    const tailer = new TranscriptTailer({ pollIntervalMs: 10, tailIndefinitely: true, emitReplayDoneMarker: true });
    const seen: ControlMessage[] = [];
    const done = (async () => {
      for await (const message of tailer.streamTranscript(p, ac.signal)) {
        seen.push(message);
        if (message.type === "chat_output" && message.streamId === "a-long") ac.abort();
      }
    })();
    await vi.waitFor(() => expect(seen.some((m) => m.type === "chat_output" && m.streamId === HISTORY_DONE_STREAM_ID))
      .toBe(true));
    fs.appendFileSync(p, full.slice(cut) + "\n");
    await done;
    const longLine = seen.find((m) => m.type === "chat_output" && m.streamId === "a-long");
    expect(longLine).toMatchObject({ role: "assistant", text: "y".repeat(200_000) });
  });

  test("assistant の message.model が変わるたびにモデルマーカーを流す", async () => {
    const p = writeTranscript([
      '{"message":{"role":"assistant","model":"claude-fable-5","content":[{"type":"text","text":"a"}]},"uuid":"a1"}',
      '{"message":{"role":"assistant","model":"claude-fable-5","content":[{"type":"text","text":"b"}]},"uuid":"a2"}',
      '{"message":{"role":"assistant","model":"claude-haiku-4-5","content":[{"type":"text","text":"c"}]},"uuid":"a3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === MODEL_STREAM_ID,
    );
    expect(markers.map((m) => (m.type === "chat_output" ? m.text : ""))).toEqual([
      "claude-fable-5",
      "claude-haiku-4-5",
    ]);
  });

  test('プレースホルダ "<synthetic>" はモデルマーカーとして流さない', async () => {
    const p = writeTranscript([
      '{"message":{"role":"assistant","model":"claude-fable-5","content":[{"type":"text","text":"a"}]},"uuid":"a1"}',
      '{"message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]},"uuid":"a2"}',
      '{"message":{"role":"assistant","model":"claude-fable-5","content":[{"type":"text","text":"b"}]},"uuid":"a3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === MODEL_STREAM_ID,
    );
    // <synthetic> を無視し、lastModel も汚さない（実モデル復帰時に重複マーカーを流さない）。
    expect(markers.map((m) => (m.type === "chat_output" ? m.text : ""))).toEqual([
      "claude-fable-5",
    ]);
  });

  test("assistant 行のトップレベル effort が変わるたびに pc:effort マーカーを流す", async () => {
    const p = writeTranscript([
      '{"message":{"role":"assistant","content":[{"type":"text","text":"a"}]},"uuid":"a1","effort":"max"}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"b"}]},"uuid":"a2","effort":"max"}',
      // user 行の effort・未知値・非文字列は無視（lastEffort も汚さない）。
      '{"type":"user","message":{"role":"user","content":"u"},"uuid":"u1","effort":"low"}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"c"}]},"uuid":"a3","effort":"ultra"}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"d"}]},"uuid":"a4","effort":7}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"e"}]},"uuid":"a5","effort":"low"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === EFFORT_STREAM_ID,
    );
    expect(markers).toEqual([
      { type: "chat_output", v: 1, streamId: EFFORT_STREAM_ID, role: "system", text: "max", eof: true },
      { type: "chat_output", v: 1, streamId: EFFORT_STREAM_ID, role: "system", text: "low", eof: true },
    ]);
  });

  test("assistant の message.usage から pc:context マーカーを 1 通流す", async () => {
    const p = writeTranscript([
      JSON.stringify({
        message: {
          role: "assistant",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 3,
            ignored: 999,
          },
          content: [{ type: "text", text: "a" }],
        },
        uuid: "a1",
      }),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === CONTEXT_STREAM_ID,
    );
    expect(markers).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: CONTEXT_STREAM_ID,
        role: "system",
        text: "123",
        eof: true,
      },
    ]);
  });

  test("pc:context は合計値が変わったときだけ流す", async () => {
    const p = writeTranscript([
      '{"message":{"role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":20,"cache_creation_input_tokens":3},"content":[{"type":"text","text":"a"}]},"uuid":"a1"}',
      '{"message":{"role":"assistant","usage":{"input_tokens":123,"cache_read_input_tokens":"x","cache_creation_input_tokens":false},"content":[{"type":"text","text":"b"}]},"uuid":"a2"}',
      '{"message":{"role":"assistant","usage":{"input_tokens":124,"cache_read_input_tokens":1,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"c"}]},"uuid":"a3"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === CONTEXT_STREAM_ID,
    );
    expect(markers.map((m) => (m.type === "chat_output" ? m.text : ""))).toEqual(["123", "125"]);
  });

  test("usage が無い行と user ターンは pc:context マーカーを流さない", async () => {
    const p = writeTranscript([
      '{"message":{"role":"assistant","content":[{"type":"text","text":"a"}]},"uuid":"a1"}',
      '{"type":"user","message":{"role":"user","usage":{"input_tokens":100,"cache_read_input_tokens":20,"cache_creation_input_tokens":3},"content":"b"},"uuid":"u1"}',
      '{"message":{"role":"assistant","usage":null,"content":[{"type":"text","text":"c"}]},"uuid":"a2"}',
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const markers = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "chat_output" && m.streamId === CONTEXT_STREAM_ID,
    );
    expect(markers).toHaveLength(0);
  });

  test("Edit の tool_use は ±行数と diff 付きの tool_activity になる", async () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Edit",
            input: {
              file_path: "/tmp/app/main.swift",
              old_string: "a\nb\nc",
              new_string: "a\nX\nY\nc",
            },
          },
        ],
      },
      uuid: "a1",
    });
    const p = writeTranscript([line]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const activities = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "tool_activity",
    );
    expect(activities).toHaveLength(1);
    const activity = activities[0]!.type === "tool_activity" ? activities[0]!.activity : null;
    expect(activity).toMatchObject({
      id: "toolu_1",
      name: "Edit",
      label: "編集済み main.swift",
      file: "/tmp/app/main.swift",
      addedLines: 2,
      removedLines: 1,
    });
    expect(activity?.diff).toMatchObject({ oldString: "a\nb\nc", newString: "a\nX\nY\nc" });
  });

  test("確認カードを登録した Bash だけを tool_result の実 ID で更新する", async () => {
    const deckId = "rc-12345678-1234-1234-1234-123456789abc";
    const output = { v: 1, ok: true, deckId, cards: 2, conversation: "s-current", warnings: [] };
    const tap = (id: string, command: string) => ({ id, type: "tool_use", name: "Bash", input: { command } });
    const put = "tailii-host review put --conversation s-current --json";
    const use = JSON.stringify({ type: "assistant", uuid: "assistant", message: { role: "assistant", content: [
      tap("put", "cd /work && rtk proxy " + put + " <<'EOF'\n{}\nEOF"),
      tap("echo", "echo 'a | " + put + "'"),
      tap("failed", put),
      tap("invalid", put),
      tap("without-result", put),
    ] } });
    const result = (id: string, content: unknown, is_error = false) => ({ type: "tool_result", tool_use_id: id, is_error, content });
    const reply = JSON.stringify({ type: "user", uuid: "results", message: { role: "user", content: [
      result("put", [{ type: "text", text: JSON.stringify(output, null, 2) }]),
      result("echo", JSON.stringify(output)),
      result("failed", JSON.stringify(output), true),
      result("invalid", JSON.stringify({ ...output, ok: false })),
    ] } });
    const tailer = new TranscriptTailer({ pollIntervalMs: 1 });
    const activities = (await collect(tailer.streamTranscript(writeTranscript([use, reply]))))
      .flatMap((message) => message.type === "tool_activity" ? [message.activity] : []);
    expect(activities.map((activity) => activity.id)).toEqual(["put", "echo", "failed", "invalid", "without-result", "put"]);
    expect(activities.filter((activity) => activity.reviewDeckId).map(({ id, reviewDeckId }) => [id, reviewDeckId]))
      .toEqual([["put", deckId]]);
  });

  test("Bash の tool_use は description 優先の要約 + command を載せる", async () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_2",
            name: "Bash",
            input: { command: "swift test", description: "テスト実行" },
          },
        ],
      },
      uuid: "a1",
    });
    const p = writeTranscript([line]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const activities = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "tool_activity",
    );
    const activity = activities[0]!.type === "tool_activity" ? activities[0]!.activity : null;
    expect(activity).toMatchObject({
      name: "Bash",
      label: "実行済み テスト実行",
      command: "swift test",
      description: "テスト実行",
    });
  });

  test("TodoWrite は todos チェックリスト付き tool_activity になる", async () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_3",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "設計する", status: "completed", activeForm: "設計中" },
                { content: "実装する", status: "in_progress", activeForm: "実装中" },
              ],
            },
          },
        ],
      },
      uuid: "a1",
    });
    const p = writeTranscript([line]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const activities = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "tool_activity",
    );
    const activity = activities[0]!.type === "tool_activity" ? activities[0]!.activity : null;
    expect(activity?.label).toBe("Todoを更新しました");
    expect(activity?.todos).toEqual([
      { content: "設計する", status: "completed" },
      { content: "実装する", status: "in_progress" },
    ]);
  });

  test("SendUserFile は files/caption 付きの tool_activity になる（file-download）", async () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_send",
            name: "SendUserFile",
            input: {
              files: ["/Users/alice/tmp/報告書.pdf", "/Users/alice/tmp/data.csv"],
              caption: "A4 の報告書と元データ",
              status: "normal",
              display: "attach",
            },
          },
        ],
      },
      uuid: "s1",
    });
    const p = writeTranscript([line]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const activities = (await collect(tailer.streamTranscript(p))).filter(
      (m) => m.type === "tool_activity",
    );
    const activity = activities[0]!.type === "tool_activity" ? activities[0]!.activity : null;
    expect(activity?.label).toBe("ファイルを送信 報告書.pdf ほか1件");
    expect(activity?.file).toBe("/Users/alice/tmp/報告書.pdf");
    expect(activity?.files).toEqual(["/Users/alice/tmp/報告書.pdf", "/Users/alice/tmp/data.csv"]);
    expect(activity?.description).toBe("A4 の報告書と元データ");
  });

  test("AskUserQuestion は question_prompt を送出し、tool_result で question_dismiss する", async () => {
    const ask = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_q1",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "どちらにしますか?",
                  header: "選択",
                  multiSelect: false,
                  options: [
                    { label: "A", description: "前者" },
                    { label: "B", description: "後者" },
                  ],
                },
              ],
            },
          },
        ],
      },
      uuid: "a1",
    });
    const result = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_q1", content: "A" }],
      },
      toolUseResult: {
        questions: [
          {
            question: "どちらにしますか?",
            header: "選択",
            multiSelect: false,
            options: [
              { label: "A", description: "前者" },
              { label: "B", description: "後者" },
            ],
          },
        ],
        answers: { "どちらにしますか?": "A" },
      },
      uuid: "u1",
    });
    const p = writeTranscript([ask, result]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(p));

    const prompts = messages.filter((m) => m.type === "question_prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      id: "toolu_q1",
      questions: [
        {
          header: "選択",
          question: "どちらにしますか?",
          multiSelect: false,
          options: [
            { label: "A", description: "前者" },
            { label: "B", description: "後者" },
          ],
        },
      ],
    });
    const dismisses = messages.filter((m) => m.type === "question_dismiss");
    expect(dismisses).toEqual([{ type: "question_dismiss", v: 1, id: "toolu_q1" }]);
    const answerOutputs = messages.filter(
      (m) => m.type === "chat_output" && m.role === "user",
    );
    expect(answerOutputs).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "u1",
        role: "user",
        text: "回答:\n・どちらにしますか? → A",
        eof: true,
      },
    ]);
  });

  test("preview 付き設問の自由記述は (notes only) ではなくメモ本文を会話ログへ出す", async () => {
    // preview 付き単一選択には Other 行が無く、Notes 欄だけで確定すると回答値が
    // "(notes only)" になる（claude 2.1.267）。ログにはユーザーが書いた本文を出す。
    const ask = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{
          type: "tool_use", id: "toolu_q2", name: "AskUserQuestion",
          input: {
            questions: [{
              question: "どれにしますか?", header: "選択", multiSelect: false,
              options: [{ label: "A", description: "前者", preview: "表\n1 → 2" }],
            }],
          },
        }],
      },
      uuid: "a2",
    });
    const result = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_q2", content: "(notes only)" }],
      },
      toolUseResult: {
        questions: [{
          question: "どれにしますか?", header: "選択", multiSelect: false,
          options: [{ label: "A", description: "前者", preview: "表\n1 → 2" }],
        }],
        answers: { "どれにしますか?": "(notes only)" },
        annotations: { "どれにしますか?": { notes: "自分で書いた回答" } },
      },
      uuid: "u2",
    });
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(writeTranscript([ask, result])));

    // preview は question_prompt にもそのまま載せる（iOS の設問シートが比較表を出す）。
    const prompts = messages.filter((m) => m.type === "question_prompt");
    expect(prompts[0]).toMatchObject({
      questions: [{ options: [{ label: "A", preview: "表\n1 → 2" }] }],
    });
    const answerOutputs = messages.filter((m) => m.type === "chat_output" && m.role === "user");
    expect(answerOutputs).toEqual([{
      type: "chat_output", v: 1, streamId: "u2", role: "user",
      text: "回答:\n・どれにしますか? → 自分で書いた回答", eof: true,
    }]);
  });

  test("選択肢 + メモの両方があれば回答値にメモを添える", async () => {
    const ask = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{
          type: "tool_use", id: "toolu_q3", name: "AskUserQuestion",
          input: {
            questions: [{
              question: "どれ?", header: "選択", multiSelect: false,
              options: [{ label: "A", description: "" }],
            }],
          },
        }],
      },
      uuid: "a3",
    });
    const result = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_q3", content: "A" }] },
      toolUseResult: {
        questions: [{
          question: "どれ?", header: "選択", multiSelect: false,
          options: [{ label: "A", description: "" }],
        }],
        answers: { "どれ?": "A" },
        annotations: { "どれ?": { notes: "急ぎで" } },
      },
      uuid: "u3",
    });
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(writeTranscript([ask, result])));
    const answerOutputs = messages.filter((m) => m.type === "chat_output" && m.role === "user");
    expect(answerOutputs[0]).toMatchObject({ text: "回答:\n・どれ? → A（メモ: 急ぎで）" });
  });

  test("追記 tail: 上限 tail 中に追記された行も拾う", async () => {
    const p = writeTranscript(['{"type":"user","message":{"role":"user","content":"1"},"uuid":"u1"}']);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10, tailDeadlineMs: 1500 });
    const seen: string[] = [];
    const pump = (async () => {
      for await (const message of tailer.streamTranscript(p)) {
        if (message.type === "chat_output") seen.push(message.streamId);
        if (seen.length >= 2) break;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.appendFileSync(p, '{"type":"user","message":{"role":"user","content":"2"},"uuid":"u2"}\n');
    await pump;
    expect(seen).toEqual(["u1", "u2"]);
  });

  test("resolveJsonl: preferred 優先 / 最新 mtime / newerThan フィルタ", () => {
    const dir = makeTempDir("resolve");
    const a = path.join(dir, "aaa.jsonl");
    const b = path.join(dir, "bbb.jsonl");
    fs.writeFileSync(a, "x\n");
    fs.writeFileSync(b, "y\n");
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(a, past, past);

    // preferred 実在時はそれを優先。
    expect(TranscriptTailer.resolveJsonl(dir, "aaa")).toBe(a);
    // 無指定は最新 mtime。
    expect(TranscriptTailer.resolveJsonl(dir, null)).toBe(b);
    // newerThan より古いものは対象外。
    expect(TranscriptTailer.resolveJsonl(dir, null, Date.now() + 60_000)).toBeNull();
    // dir 不在は null。
    expect(TranscriptTailer.resolveJsonl(path.join(dir, "nope"), null)).toBeNull();
  });

  test("resolveJsonl: preferred が未出現なら mtime 最新へフォールバックせず null（別会話へ吸着しない）", () => {
    const dir = makeTempDir("resolve-strict");
    // 既存の稼働会話（mtime 最新）が居るディレクトリ。
    fs.writeFileSync(path.join(dir, "other.jsonl"), "y\n");

    // 新規セッションの自会話 jsonl はまだ出現していない。preferred を指定している以上、
    // mtime 最新の other.jsonl を掴まず null（＝呼び出し側で自会話の出現を待つ）。
    expect(TranscriptTailer.resolveJsonl(dir, "mine")).toBeNull();

    // 自会話 jsonl が出現したら、mtime に関わらずそれだけを返す。
    const mine = path.join(dir, "mine.jsonl");
    fs.writeFileSync(mine, "x\n");
    const older = new Date(Date.now() - 120_000);
    fs.utimesSync(mine, older, older); // other より古くても preferred を優先。
    expect(TranscriptTailer.resolveJsonl(dir, "mine")).toBe(mine);
  });
});

describe("questionsFromToolInput — hook 用の tool_input 抽出", () => {
  test("questions 配列から transcript 由来と同一形の設問を抽出する", () => {
    expect(
      questionsFromToolInput({
        questions: [
          {
            question: "Q",
            header: "H",
            multiSelect: true,
            options: [{ label: "A", description: "d" }, { label: "B" }],
          },
        ],
      }),
    ).toEqual([
      {
        header: "H",
        question: "Q",
        multiSelect: true,
        options: [
          { label: "A", description: "d" },
          { label: "B", description: "" },
        ],
      },
    ]);
  });

  test("questions 欠落・不正要素は空配列/スキップになる", () => {
    expect(questionsFromToolInput({})).toEqual([]);
    expect(questionsFromToolInput({ questions: "x" })).toEqual([]);
    expect(questionsFromToolInput({ questions: [{ header: "H" }] })).toEqual([]);
  });
});

describe("api-request-blob（Claude Code 2.1.300+ の API リクエスト複製行）", () => {
  // 実機 2026-10-17（claude 2.1.302）: 送信のたびに直前の user / assistant message が
  // `type: "api-request-blob"`（role 付き・timestamp / uuid 無し）として transcript に複製され、
  // message.role だけで判定すると発話・応答が二重に出て、ToolSearch の tool_result 行に同居する
  // text「Tool loaded.」が発話バブルになっていた。
  const blob = (role: string, content: unknown) => JSON.stringify({
    type: "api-request-blob", sessionId: "s", hash: `h-${role}-${JSON.stringify(content).length}`,
    message: { role, content },
  });

  test("複製行は user / assistant の表示行にしない（本物の行だけが流れる）", async () => {
    const p = writeTranscript([
      JSON.stringify({ type: "user", timestamp: "2026-10-17T05:34:00.000Z", uuid: "u1",
        message: { role: "user", content: "非公開にした カバーはAで" } }),
      blob("system", [{ type: "text", text: "You are Claude Code" }]),
      blob("user", [{ type: "text", text: "非公開にした カバーはAで" }]),
      blob("user", [
        { type: "tool_result", tool_use_id: "toolu_ts", content: [{ type: "tool_reference", tool_name: "x" }] },
        { type: "text", text: "Tool loaded." },
      ]),
      JSON.stringify({ type: "assistant", timestamp: "2026-10-17T05:34:51.000Z", uuid: "a1",
        message: { role: "assistant", content: [{ type: "text", text: "The first click didn't open the dialog." }] } }),
      blob("assistant", [{ type: "text", text: "The first click didn't open the dialog." }]),
    ]);
    const tailer = new TranscriptTailer({ pollIntervalMs: 10 });
    const messages = await collect(tailer.streamTranscript(p));
    const outputs = messages.filter((m) => m.type === "chat_output").map((m) => [m.role, m.text]);
    expect(outputs).toEqual([
      ["user", "非公開にした カバーはAで"],
      ["assistant", "The first click didn't open the dialog."],
    ]);
  });

  test("途中まで書かれた巨大な複製行を読み飛ばし、次の正規行をライブで受け取る", async () => {
    const transcript = writeTranscript([]);
    const ignored = blob("assistant", "複製".repeat(256 * 1024));
    fs.appendFileSync(transcript, ignored.slice(0, -1));
    const signal = AbortSignal.timeout(2_000);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 5 });
    const outputs: string[] = [];
    for await (const message of tailer.streamTranscript(transcript, signal)) {
      if (message.type !== "chat_output") continue;
      if (message.streamId === HISTORY_DONE_STREAM_ID) {
        fs.appendFileSync(transcript, ignored.slice(-1) + "\n" + JSON.stringify({
          type: "assistant", uuid: "visible", message: { role: "assistant", content: "追記した応答" },
        }) + "\n");
      }
      if (message.role === "assistant") outputs.push(message.text);
      if (message.streamId === "visible") break;
    }
    expect(outputs).toEqual(["追記した応答"]);
  });

  test("末尾走査（終端マーカー / 直近の発話本文）も複製行を発話に数えない", () => {
    const p = writeTranscript([
      JSON.stringify({ type: "user", timestamp: "2026-10-17T05:34:00.000Z", uuid: "u1",
        message: { role: "user", content: "[Request interrupted by user]" } }),
      blob("user", [{ type: "text", text: "中断前の発話" }]),
      blob("assistant", [{ type: "text", text: "応答の複製" }]),
    ]);
    expect(findTrailingTurnEndMarkerMs(p)).toBe(Date.parse("2026-10-17T05:34:00.000Z"));
    expect(findTrailingUserPromptText(p)).toBeNull();
  });
});

describe("圧縮後に本行が記録されない Claude Code の会話", () => {
  const sessionId = "t";
  const at = (second: number): number => Date.UTC(2026, 11, 27, 15, 0, second);
  const row = (second: number, record: Record<string, unknown>): string =>
    JSON.stringify({ ...record, sessionId, timestamp: new Date(at(second)).toISOString() });
  const before = [
    row(0, { type: "user", uuid: "user", message: { role: "user", content: "正規の発話" } }),
    row(1, { type: "system", subtype: "compact_boundary", uuid: "boundary" }),
    row(2, {
      type: "user", uuid: "summary", parentUuid: "boundary", isCompactSummary: true,
      message: { role: "user", content: "内部の圧縮要約" },
    }),
    row(2, {
      type: "api-request-blob", hash: "hash-1",
      message: { role: "user", content: [{ type: "text", text: "API の文脈" }] },
    }),
    row(2, {
      type: "api-request", querySource: "repl_main_thread", id: "req-1", keep: 0, tail: ["hash-1"],
      thread: { type: "create" },
    }),
  ];
  const request = (second: number, num: number, body: string): string[] => {
    const toolUseId = `tool-${num}`;
    const hash = `hash-${num}`;
    return [
      row(second, { type: "call-started", toolUseId }),
      row(second, {
        type: "api-request-blob", hash,
        message: { role: "assistant", content: [
          { type: "text", text: body }, { type: "tool_use", id: toolUseId, name: "Bash", input: {} },
        ] },
      }),
      row(second, {
        type: "api-request", querySource: "repl_main_thread", id: `req-${num}`, tail: [hash],
        keep: num - 1, base: `req-${num - 1}`,
        thread: { type: "continue", previous_message_id: `msg-${num - 1}` },
      }),
    ];
  };
  const recovered = (messages: ControlMessage[]) => messages.filter((m) =>
    m.type === "chat_output" && m.role === "assistant" && m.eof);

  test("差分購読は起点以降の復元だけを履歴ページと同じIDで流す", async () => {
    const p = writeTranscript([...before, ...request(3, 2, "最初の応答"), ...request(4, 3, "次の応答")]);
    const dir = path.dirname(p);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    const lifecycle = vi.fn();
    tailer.setTurnLifecycleObserver(lifecycle);
    const history = await collect(tailer.streamHistory(dir, sessionId, AbortSignal.timeout(2_000)));
    const diff = await collect(tailer.streamProjectDir(dir, sessionId, at(3), AbortSignal.timeout(2_000)));
    expect(history[0]).toMatchObject({ type: "chat_output", streamId: HISTORY_BEGIN_STREAM_ID });
    expect(history.at(-1)).toMatchObject({ type: "chat_output", streamId: HISTORY_DONE_STREAM_ID });
    expect(diff.at(-1)).toMatchObject({ type: "chat_output", streamId: HISTORY_DONE_STREAM_ID });
    expect(recovered(history)).toMatchObject([{ text: "最初の応答" }, { text: "次の応答" }]);
    expect(recovered(diff)).toEqual(recovered(history).slice(1));
    expect(diff.filter((m) => m.type !== "chat_output" || m.role === "user")).toEqual([]);
    expect(lifecycle).not.toHaveBeenCalled();
  });

  test("正規の応答が戻った履歴で API 複製の応答が重複しない", async () => {
    const canonical = (second: number, uuid: string, responseId: string, text: string) => row(second, {
      type: "assistant", uuid, message: { id: responseId, role: "assistant", content: [{ type: "text", text }] },
    });
    const p = writeTranscript([
      ...before, ...request(3, 2, "最初の応答"), ...request(4, 3, "次の応答"),
      canonical(5, "first", "msg-1", "最初の応答"), canonical(6, "second", "msg-2", "次の応答"),
    ]);
    const dir = path.dirname(p);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true });
    const history = await collect(tailer.streamHistory(dir, sessionId, AbortSignal.timeout(2_000)));
    const diff = await collect(tailer.streamProjectDir(dir, sessionId, at(4), AbortSignal.timeout(2_000)));
    expect(recovered(history)).toMatchObject([
      { streamId: "first", text: "最初の応答" }, { streamId: "second", text: "次の応答" },
    ]);
    expect(recovered(diff)).toEqual(recovered(history));
    expect(diff.filter((m) => m.type !== "chat_output" || m.role === "assistant")).toMatchObject([
      { type: "chat_stream_alias", streamId: "first", aliasStreamIds: ["claude-compact:hash-2"] },
      { type: "chat_output", streamId: "first" },
      { type: "chat_stream_alias", streamId: "second", aliasStreamIds: ["claude-compact:hash-3"] },
      { type: "chat_output", streamId: "second" },
    ]);
  });

  test("初回 EOF をまたぐリクエストで復元し、履歴ページでも同じ応答が出る", async () => {
    const p = writeTranscript([...before, ...request(3, 2, "最初の応答")]);
    const second = request(4, 3, "次の応答").join("\n") + "\n";
    fs.appendFileSync(p, second.slice(0, 12));
    const dir = path.dirname(p);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 5 });
    const live: ControlMessage[] = [];
    let afterReplay = false;
    for await (const message of tailer.streamProjectDir(dir, sessionId, at(2), AbortSignal.timeout(2_000))) {
      if (message.type === "chat_output" && message.streamId === HISTORY_DONE_STREAM_ID) {
        afterReplay = true;
        fs.appendFileSync(p, second.slice(12));
      }
      if (message.type === "chat_output" && message.role === "assistant") {
        expect(afterReplay).toBe(true);
        live.push(message);
        if (live.length === 2) break;
      }
    }
    const history = await collect(tailer.streamHistory(dir, sessionId, AbortSignal.timeout(2_000)));
    expect(live).toMatchObject([{ text: "最初の応答" }, { text: "次の応答" }]);
    expect(live).toEqual(recovered(history));
  });

  test("復元を配信した後に届いた正規の応答には、直前に同一行の印を送る", async () => {
    const p = writeTranscript([...before, ...request(3, 2, "最初の応答"), ...request(4, 3, "次の応答")]);
    const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 5 });
    const content: ControlMessage[] = [];
    for await (const message of tailer.streamTranscript(p, AbortSignal.timeout(2_000))) {
      if (message.type === "chat_output" && message.streamId === HISTORY_DONE_STREAM_ID) {
        fs.appendFileSync(p, row(5, {
          type: "assistant", uuid: "first", message: { id: "msg-1", role: "assistant", content: "最初の応答" },
        }) + "\n");
      }
      if (message.type === "chat_stream_alias" || (message.type === "chat_output" && message.role === "assistant")) {
        content.push(message);
      }
      if (message.type === "chat_output" && message.streamId === "first") break;
    }
    expect(content).toMatchObject([
      { type: "chat_output", streamId: "claude-compact:hash-2", text: "最初の応答" },
      { type: "chat_output", streamId: "claude-compact:hash-3", text: "次の応答" },
      { type: "chat_stream_alias", streamId: "first", aliasStreamIds: ["claude-compact:hash-2"] },
      { type: "chat_output", streamId: "first", text: "最初の応答" },
    ]);
  });
});

test("フックのモデル名と上限を全履歴・差分購読・ライブで補い、後発の /model 選択を尊重する", async () => {
  const sessionId = "t";
  const at = (second: number) => Date.UTC(2026, 11, 12, 1, 0, second);
  const row = (second: number, data: Record<string, unknown>) => JSON.stringify({ timestamp: at(second), ...data });
  const transcript = writeTranscript([row(2, {
    type: "assistant", message: { model: "claude-sonnet-4-6", role: "assistant", content: "hi" },
  })]);
  let observation: { sessionId: string; atMs: number; model: string; contextWindow: number } | undefined =
    { sessionId, atMs: at(1), model: "claude-sonnet-4-6[1m]", contextWindow: 1_000_000 };
  const options = {
    emitReplayDoneMarker: true,
    resolveModelObservation: (key: string) => key === sessionId ? observation : undefined,
    resolveAutoCompactWindow: () => 100_000,
  };
  const markers = (messages: ControlMessage[]) => messages.flatMap((message) =>
    message.type === "chat_output" &&
    [MODEL_STREAM_ID, CLAUDE_CONTEXT_WINDOW_STREAM_ID, AUTO_COMPACT_WINDOW_STREAM_ID].includes(message.streamId)
      ? [[message.streamId, message.text]] : []);
  const tailer = new TranscriptTailer(options);
  for (const boundary of [null, at(3)]) {
    expect(markers(await collect(tailer.streamProjectDir(path.dirname(transcript), sessionId, boundary))).slice(-3)).toEqual([
      [MODEL_STREAM_ID, "claude-sonnet-4-6[1m]"],
      [CLAUDE_CONTEXT_WINDOW_STREAM_ID, "1000000"],
      [AUTO_COMPACT_WINDOW_STREAM_ID, "100000"],
    ]);
  }
  observation = { sessionId, atMs: at(3), model: "claude-opus-5-5", contextWindow: 1_000_000 };
  const repeat = row(4, { type: "assistant", message: { model: "claude-sonnet-4-6", role: "assistant", content: "hi" } });
  fs.appendFileSync(transcript, repeat + "\n");
  expect(markers(await collect(tailer.streamTranscript(transcript)))).not.toContainEqual([MODEL_STREAM_ID, "claude-opus-5-5"]);
  observation = { sessionId, atMs: at(3), model: "claude-sonnet-4-6[1m]", contextWindow: 1_000_000 };
  fs.appendFileSync(transcript, row(5, { type: "user", version: "2.1.341", message: { role: "user", content: "resume" } }) + "\n");
  expect(markers(await collect(tailer.streamTranscript(transcript)))).not.toContainEqual([CLAUDE_CONTEXT_WINDOW_STREAM_ID, "1000000"]);
  fs.writeFileSync(transcript, repeat + "\n");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  const stream = new TranscriptTailer({ ...options, tailIndefinitely: true, pollIntervalMs: 5 });
  const observed: [string, string][] = [];
  try {
    observation = undefined;
    for await (const event of stream.streamTranscript(transcript, controller.signal)) {
      if (event.type !== "chat_output") continue;
      if (event.streamId === HISTORY_DONE_STREAM_ID) {
        // 次の assistant 行が無くても live 購読へ配る。
        observation = { sessionId, atMs: at(5), model: "claude-opus-5-5", contextWindow: 1_000_000 };
      } else if (event.streamId === CLAUDE_CONTEXT_WINDOW_STREAM_ID) {
        observed.push([event.streamId, event.text]);
        if (event.text === "1000000") {
          fs.appendFileSync(transcript, [
            row(6, { type: "user", uuid: "select",
              message: { role: "user", content: "<command-name>/model</command-name><command-args>sonnet</command-args>" } }),
            row(7, { type: "user", parentUuid: "select",
              message: { role: "user", content: "<local-command-stdout>Set model to `Sonnet 4.6` for this session only</local-command-stdout>" } }),
          ].join("\n") + "\n");
        } else if (observed.some(([id, text]) => id === CLAUDE_CONTEXT_WINDOW_STREAM_ID && text === "1000000")) break;
      } else if (event.streamId === MODEL_STREAM_ID) {
        observed.push([event.streamId, event.text]);
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  expect(observed).toEqual([
    [MODEL_STREAM_ID, "claude-sonnet-4-6"], [CLAUDE_CONTEXT_WINDOW_STREAM_ID, "0"],
    [MODEL_STREAM_ID, "claude-opus-5-5"], [CLAUDE_CONTEXT_WINDOW_STREAM_ID, "1000000"],
    [MODEL_STREAM_ID, "claude-sonnet-4-6"], [CLAUDE_CONTEXT_WINDOW_STREAM_ID, "0"],
  ]);
});

test("自動圧縮の現在値はモデルの後に全履歴と差分購読で送信し、古いページへは含めない", async () => {
  const cwd = makeTempDir("auto-compact");
  const version = "2.1.334";
  const timestamp = "2026-11-30T10:10:10Z";
  const transcript = writeTranscript([JSON.stringify({
    type: "assistant", version, cwd, timestamp,
    message: { model: "claude-opus-4-8", role: "assistant", content: "hello" },
  })]);
  const dir = path.dirname(transcript);
  const resolveAutoCompactWindow = vi.fn(() => 400_000);
  const tailer = new TranscriptTailer({ emitReplayDoneMarker: true, resolveAutoCompactWindow });
  const stateEvents = (messages: ControlMessage[]) => messages.flatMap((message) =>
    message.type === "chat_output" &&
    [MODEL_STREAM_ID, AUTO_COMPACT_WINDOW_STREAM_ID, HISTORY_DONE_STREAM_ID].includes(message.streamId)
      ? [[message.streamId, message.text]] : []);
  for (const boundary of [null, Date.parse(timestamp) + 1]) {
    const states = stateEvents(await collect(tailer.streamProjectDir(dir, "t", boundary)));
    expect(states.slice(0, 2)).toEqual([
      [MODEL_STREAM_ID, "claude-opus-4-8"],
      [AUTO_COMPACT_WINDOW_STREAM_ID, "400000"],
    ]);
    expect(states[2]?.[0]).toBe(HISTORY_DONE_STREAM_ID);
  }
  expect(resolveAutoCompactWindow).toHaveBeenCalledTimes(2);
  expect(resolveAutoCompactWindow).toHaveBeenLastCalledWith({ model: "claude-opus-4-8", version, cwd, api: false });
  expect(stateEvents(await collect(tailer.streamHistory(dir, "t", new AbortController().signal))))
    .not.toContainEqual([AUTO_COMPACT_WINDOW_STREAM_ID, "400000"]);
});

test.each(["assistant", "/model"])("モデル変更と停止設定をライブで配信する (%s)", async (source) => {
  const cwd = makeTempDir("auto-compact-live");
  const version = "2.1.334";
  const row = (model: string) => JSON.stringify({
    type: "assistant", version, cwd, message: { model, role: "assistant", content: "hi" },
  });
  const transcript = writeTranscript([row("claude-opus-4-8")]);
  let stopped = false;
  let refreshAt = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => refreshAt);
  const tailer = new TranscriptTailer({
    emitReplayDoneMarker: true, tailIndefinitely: true, pollIntervalMs: 5,
    resolveAutoCompactWindow: ({ model }) => stopped ? 0 : model === "claude-opus-4-8" ? 400_000 : 200_000,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1_000);
  const events: [string, string][] = [];
  try {
    for await (const event of tailer.streamTranscript(transcript, controller.signal)) {
      if (event.type !== "chat_output") continue;
      if (event.streamId === HISTORY_DONE_STREAM_ID) {
        const changed = source === "assistant" ? [row("claude-sonnet-4-6")] : [
          JSON.stringify({ type: "user", uuid: "select", cwd, version,
            message: { role: "user", content: "<command-name>/model</command-name><command-args>sonnet</command-args>" } }),
          JSON.stringify({ type: "user", uuid: "stdout", parentUuid: "select", cwd, version,
            message: { role: "user", content: "<local-command-stdout>Set model to `Sonnet 4.6` for this session only</local-command-stdout>" } }),
        ];
        fs.appendFileSync(transcript, changed.join("\n") + "\n");
      } else if (event.streamId === MODEL_STREAM_ID || event.streamId === AUTO_COMPACT_WINDOW_STREAM_ID) {
        events.push([event.streamId, event.text]);
        if (event.text === "200000") {
          stopped = true;
          refreshAt += 2_001;
        } else if (event.text === "0") break;
      }
    }
  } finally {
    clearTimeout(timeout);
    now.mockRestore();
  }
  expect(events).toEqual([
    [MODEL_STREAM_ID, "claude-opus-4-8"],
    [AUTO_COMPACT_WINDOW_STREAM_ID, "400000"],
    [MODEL_STREAM_ID, "claude-sonnet-4-6"],
    [AUTO_COMPACT_WINDOW_STREAM_ID, "200000"],
    [AUTO_COMPACT_WINDOW_STREAM_ID, "0"],
  ]);
});
