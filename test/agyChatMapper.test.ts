// agyChatMapper.test.ts — AgyChatMapper の状態遷移・streamId 規則・live/load 一致・ツール写像テスト

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  AgyChatMapper,
  MAX_AGY_COMMAND_CHARACTERS,
  MAX_AGY_DESCRIPTION_CHARACTERS,
  agyToolEventToActivity,
} from "../src/agy/agyChatMapper.js";
import {
  normalizeSessionResponse,
  normalizeSessionUpdate,
  type AgyEvent,
} from "../src/agy/agyEvents.js";
import type { ControlMessage } from "../src/protocol.js";

interface RecordedFrame {
  t: number;
  dir: ">>" | "<<";
  m: Record<string, unknown>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures", "agy");

function loadRecording(filename: string): RecordedFrame[] {
  const content = fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedFrame);
}

function collectIncomingEvents(frames: RecordedFrame[]): AgyEvent[] {
  const events: AgyEvent[] = [];
  for (const frame of frames) {
    if (frame.dir !== "<<") continue;
    if (frame.m["method"] === "session/update") {
      events.push(...normalizeSessionUpdate(frame.m["params"]));
    }
  }
  return events;
}

describe("AgyChatMapper", () => {
  test("① streamId の規則: steer-cancel.ndjson の 2 ターンで t0-u / t0-a0 と t1-u / t1-a0 が付与され、eof: true で確定する", () => {
    const frames = loadRecording("steer-cancel.ndjson");
    const newResFrame = frames.find((f) => f.dir === "<<" && f.m["id"] === 2)!;
    const { sessionId } = normalizeSessionResponse(newResFrame.m["result"]);
    expect(sessionId).toBe("2b4a4cb3-a6ce-4058-88c1-918db9eb78b4");

    const mapper = new AgyChatMapper(sessionId);
    const messages: ControlMessage[] = [];

    // 実際のフレーム順に沿って session/update と session/prompt 応答（ターン終了）を流す
    for (const frame of frames) {
      if (frame.dir !== "<<") continue;
      if (frame.m["method"] === "session/update") {
        const events = normalizeSessionUpdate(frame.m["params"]);
        messages.push(...mapper.mapEvents(events));
      } else if (frame.m["id"] === 5 || frame.m["id"] === 6) {
        // id=5, id=6 は各ターンの session/prompt 完了応答
        messages.push(...mapper.endTurn());
      }
    }

    const chatOutputs = messages.filter(
      (m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output",
    );

    // ターン 0: ユーザー発言（即 eof: true）+ assistant 発言チャンク 3 件（eof: false）+ 確定（eof: true）
    // ターン 1: ユーザー発言（即 eof: true）+ assistant 発言チャンク 1 件（eof: false）+ 確定（eof: true）
    expect(chatOutputs).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t0-u`,
        role: "user",
        text: "Run the shell command pwd, then the shell command sleep 30, then tell me the pwd output.",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t0-a0`,
        role: "assistant",
        text: "I have",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t0-a0`,
        role: "assistant",
        text: " executed `pwd` and have started running `sleep 30` in the background. I will",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t0-a0`,
        role: "assistant",
        text: " notify you with the `pwd` output once the sleep finishes.",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t0-a0`,
        role: "assistant",
        text: "",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t1-u`,
        role: "user",
        text: "Reply with just the word OK.",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t1-a0`,
        role: "assistant",
        text: "OK",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: `agy-${sessionId}-t1-a0`,
        role: "assistant",
        text: "",
        eof: true,
      },
    ]);
  });

  test("② ツール呼び出しで assistant 発言が区切られ、同一ターン内で K が a0 -> a1 -> a2 と進む", () => {
    const sid = "sess-k-split";
    const mapper = new AgyChatMapper(sid);

    const out: ControlMessage[] = [];
    out.push(...mapper.startTurn());
    out.push(
      ...mapper.mapEvents([
        { type: "message", role: "user", text: "Check files and summarize" },
        { type: "message", role: "assistant", text: "First, " },
        { type: "message", role: "assistant", text: "I will read a.txt." },
        {
          type: "tool",
          toolCallId: "tc-1",
          kind: "read",
          name: "read_file",
          title: "File a.txt",
          status: "in_progress",
          locations: [{ path: "/work/a.txt" }],
        },
        {
          type: "tool",
          toolCallId: "tc-1",
          kind: "read",
          name: "read_file",
          title: "File a.txt",
          status: "completed",
          locations: [{ path: "/work/a.txt" }],
        },
        { type: "message", role: "assistant", text: "Now running ls." },
        {
          type: "tool",
          toolCallId: "tc-2",
          kind: "execute",
          name: "run_command",
          title: "ls",
          status: "completed",
          input: { CommandLine: "ls", toolSummary: "List files" },
          locations: [],
        },
        { type: "message", role: "assistant", text: "All done!" },
      ]),
    );
    out.push(...mapper.endTurn());

    expect(out).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-u",
        role: "user",
        text: "Check files and summarize",
        eof: true,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a0",
        role: "assistant",
        text: "First, ",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a0",
        role: "assistant",
        text: "I will read a.txt.",
        eof: false,
      },
      // ツールイベント到来で t0-a0 が eof: true で確定する
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a0",
        role: "assistant",
        text: "",
        eof: true,
      },
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-tc-1",
          name: "Read",
          label: "既読 a.txt",
          file: "/work/a.txt",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-tc-1",
          name: "Read",
          label: "既読 a.txt",
          file: "/work/a.txt",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
      // ツール後の assistant 発言は t0-a1 になる（連続する tool_call_update では余分に K が進まない）
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a1",
        role: "assistant",
        text: "Now running ls.",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a1",
        role: "assistant",
        text: "",
        eof: true,
      },
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-tc-2",
          name: "Bash",
          label: "実行済み List files",
          command: "ls",
          description: "List files",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
      // 2 つ目のツール後の assistant 発言は t0-a2 になる
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a2",
        role: "assistant",
        text: "All done!",
        eof: false,
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-k-split-t0-a2",
        role: "assistant",
        text: "",
        eof: true,
      },
    ]);
  });

  test("③ turn.ndjson（live）→ 続く回答ターン と load.ndjson（再送 + 回答ターン）で同じ発言の streamId が一致する", () => {
    const turnFrames = loadRecording("turn.ndjson");
    const loadFrames = loadRecording("load.ndjson");
    const sid = "b04a7cb9-7b25-4369-a1de-4d26b5b39bac";

    // load.ndjson を「session/load 応答（id=2）までの再送部分」と「その後の回答ターン（id=3）の live 部分」に分ける
    const loadResponseIndex = loadFrames.findIndex(
      (f) => f.dir === "<<" && f.m["id"] === 2,
    );
    expect(loadResponseIndex).toBeGreaterThan(0);
    const loadReplayFrames = loadFrames.slice(0, loadResponseIndex + 1);
    const turn2LiveFrames = loadFrames.slice(loadResponseIndex + 1);

    // 経路 A: 初回からずっと live で動かした場合（turn.ndjson のターン 0 + turn2LiveFrames のターン 1）
    const liveMapper = new AgyChatMapper(sid);
    const liveMessages: ControlMessage[] = [
      ...liveMapper.startTurn(),
      ...liveMapper.mapEvents(collectIncomingEvents(turnFrames)),
      ...liveMapper.endTurn(),
      ...liveMapper.startTurn(),
      ...liveMapper.mapEvents(collectIncomingEvents(turn2LiveFrames)),
      ...liveMapper.endTurn(),
    ];

    // 経路 B: session/load で過去履歴を再送してからターン 1 を live で動かした場合
    const reloadMapper = new AgyChatMapper(sid);
    const reloadMessages: ControlMessage[] = [
      ...reloadMapper.mapEvents(collectIncomingEvents(loadReplayFrames)),
      ...reloadMapper.endTurn(),
      ...reloadMapper.startTurn(),
      ...reloadMapper.mapEvents(collectIncomingEvents(turn2LiveFrames)),
      ...reloadMapper.endTurn(),
    ];

    const liveChatOutputs = liveMessages.filter(
      (m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output",
    );
    const reloadChatOutputs = reloadMessages.filter(
      (m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output",
    );

    // 設問ターンの assistant 本文（選択肢の焼き直し）が live 側で捨てられるため、
    // 両経路の chat_output 列は streamId・本文・eof に至るまで完全に一致する
    expect(liveChatOutputs).toEqual(reloadChatOutputs);

    const uniqueStreamIds = [...new Set(liveChatOutputs.map((m) => m.streamId))];
    expect(uniqueStreamIds).toEqual([
      `agy-${sid}-t0-u`,
      `agy-${sid}-t1-u`,
      `agy-${sid}-t1-a0`,
    ]);
  });

  test("④ clientUserMessageId があるとき、ユーザー発言の直前に chat_stream_alias を出す", () => {
    const sid = "sess-alias";
    const mapper = new AgyChatMapper(sid);

    const out1 = [
      ...mapper.startTurn({ clientUserMessageId: "uuid-user-1" }),
      ...mapper.mapEvent({ type: "message", role: "user", text: "Hello agy" }),
      ...mapper.endTurn(),
    ];

    expect(out1).toEqual([
      {
        type: "chat_stream_alias",
        v: 1,
        streamId: "agy-sess-alias-t0-u",
        aliasStreamIds: ["agy-user-uuid-user-1"],
      },
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-alias-t0-u",
        role: "user",
        text: "Hello agy",
        eof: true,
      },
    ]);

    // clientUserMessageId 無しの次ターンでは alias を出さない
    const out2 = [
      ...mapper.startTurn(),
      ...mapper.mapEvent({ type: "message", role: "user", text: "Second turn" }),
      ...mapper.endTurn(),
    ];

    expect(out2).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-alias-t1-u",
        role: "user",
        text: "Second turn",
        eof: true,
      },
    ]);
  });

  test("⑤ ツールの写像: execute / edit / read / その他、failed の outcome、状態遷移での同一 id 再送、command・description の切り詰め", () => {
    const sid = "sess-tools";
    const mapper = new AgyChatMapper(sid);

    // 1. execute (run_command): in_progress -> completed
    const execInProgress = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_exec_1",
      kind: "execute",
      name: "run_command",
      title: "npm test",
      status: "in_progress",
      input: {
        CommandLine: "npm test",
        toolSummary: "Run unit tests",
      },
      locations: [],
    });
    const execCompleted = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_exec_1",
      kind: "execute",
      name: "run_command",
      title: "npm test",
      status: "completed",
      input: {
        CommandLine: "npm test",
        toolSummary: "Run unit tests",
      },
      output: "PASS",
      locations: [],
    });
    expect(execInProgress).toEqual([
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-call_exec_1",
          name: "Bash",
          label: "実行済み Run unit tests",
          command: "npm test",
          description: "Run unit tests",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    ]);
    expect(execCompleted).toEqual(execInProgress);

    // 2. edit (write_file と edit_file): locations[0].path および input.Path からの抽出
    const writeMsg = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_write_1",
      kind: "edit",
      name: "write_file",
      title: "File b.txt",
      status: "completed",
      input: { Path: "/work/project/fallback.txt", Content: "world" },
      locations: [{ path: "/work/project/b.txt" }],
    });
    expect(writeMsg).toEqual([
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-call_write_1",
          name: "Write",
          label: "作成済み b.txt",
          file: "/work/project/b.txt",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    ]);

    const editMsg = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_edit_1",
      kind: "edit",
      name: "edit_file",
      title: "Edit c.txt",
      status: "completed",
      input: { Path: "/work/project/c.txt", Target: "a", Replacement: "b" },
      locations: [],
    });
    expect(editMsg).toEqual([
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-call_edit_1",
          name: "Edit",
          label: "編集済み c.txt",
          file: "/work/project/c.txt",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    ]);

    // 3. read (read_file) の失敗: status: "failed" -> outcome: "failed"
    const readFailedMsg = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_read_1",
      kind: "read",
      name: "read_file",
      title: "File missing.txt",
      status: "failed",
      input: { Path: "/work/missing.txt" },
      locations: [{ path: "/work/missing.txt" }],
    });
    expect(readFailedMsg).toEqual([
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-call_read_1",
          name: "Read",
          label: "既読 missing.txt",
          file: "/work/missing.txt",
          outcome: "failed",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    ]);

    // 4. その他のツール: name = agy のツール名, label = title
    const otherToolMsg = mapper.mapEvent({
      type: "tool",
      toolCallId: "call_search_1",
      kind: "other",
      name: "search_web",
      title: "Search ACP specification",
      status: "completed",
      input: { query: "ACP specification" },
      locations: [],
    });
    expect(otherToolMsg).toEqual([
      {
        type: "tool_activity",
        v: 1,
        activity: {
          id: "agy-tool-call_search_1",
          name: "search_web",
          label: "Search ACP specification",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    ]);

    // 5. command / description の切り詰め確認
    const longCommand = "x".repeat(MAX_AGY_COMMAND_CHARACTERS + 250);
    const longDescription = "y".repeat(MAX_AGY_DESCRIPTION_CHARACTERS + 100);
    const truncatedActivity = agyToolEventToActivity({
      type: "tool",
      toolCallId: "call_long",
      kind: "execute",
      name: "run_command",
      title: "long command",
      status: "completed",
      input: {
        CommandLine: longCommand,
        toolSummary: longDescription,
      },
      locations: [],
    });
    expect(truncatedActivity).not.toBeNull();
    expect(truncatedActivity!.commandTruncated).toBe(true);
    expect(truncatedActivity!.command?.length).toBe(MAX_AGY_COMMAND_CHARACTERS);
    expect(truncatedActivity!.descriptionTruncated).toBe(true);
    expect(truncatedActivity!.description?.length).toBe(MAX_AGY_DESCRIPTION_CHARACTERS);
  });

  test("⑥ ask_question はどの status でも tool_activity にならず、in_progress / pending 後の assistant 本文をそのターン終了まで捨てる", () => {
    const turnFrames = loadRecording("turn.ndjson");
    const loadFrames = loadRecording("load.ndjson");
    const sid = "b04a7cb9-7b25-4369-a1de-4d26b5b39bac";

    const mapper = new AgyChatMapper(sid);
    const turnMessages = [
      ...mapper.mapEvents(collectIncomingEvents(turnFrames)),
      ...mapper.endTurn(),
    ];

    // turn.ndjson には ask_question (call_16366498760361599828) の in_progress / pending が含まれるが、
    // tool_activity には一切含まれないこと
    const toolIdsInTurn = turnMessages
      .filter((m): m is Extract<ControlMessage, { type: "tool_activity" }> => m.type === "tool_activity")
      .map((m) => m.activity.id);
    expect(toolIdsInTurn).not.toContain("agy-tool-call_16366498760361599828");

    // load.ndjson には ask_question (call_16366498760361599828) の failed が含まれるが、
    // こちらも tool_activity にならないこと
    const loadMapper = new AgyChatMapper(sid);
    const loadMessages = loadMapper.mapEvents(collectIncomingEvents(loadFrames));
    const toolIdsInLoad = loadMessages
      .filter((m): m is Extract<ControlMessage, { type: "tool_activity" }> => m.type === "tool_activity")
      .map((m) => m.activity.id);
    expect(toolIdsInLoad).not.toContain("agy-tool-call_16366498760361599828");
  });

  test("⑦ agy 1.5.16 規則: usage_update で発言を閉じ、既存ツールの tool_call_update では閉じず、mapHistory は chunk ごとに確定発言を出す", () => {
    const sid = "sess-1516";
    const mapper = new AgyChatMapper(sid);

    const liveOut = [
      ...mapper.startTurn({ text: "Run task", clientUserMessageId: "c-1" }),
      // 遅れて届いた同一本文エコーは無視される
      ...mapper.mapEvent({ type: "message", role: "user", text: "Run task" }),
      // 初回の tool_call
      ...mapper.mapEvent({
        type: "tool",
        toolCallId: "tc-bg",
        kind: "execute",
        name: "run_command",
        title: "sleep 1",
        status: "in_progress",
        input: { CommandLine: "sleep 1", toolSummary: "Sleep" },
        locations: [],
      }),
      // 1 応答目のチャンク途中に既存ツールの tool_call_update が挟まっても発言を閉じない
      ...mapper.mapEvent({ type: "message", role: "assistant", text: "part1-" }),
      ...mapper.mapEvent({
        type: "tool",
        toolCallId: "tc-bg",
        kind: "execute",
        name: "run_command",
        title: "sleep 1",
        status: "completed",
        input: { CommandLine: "sleep 1", toolSummary: "Sleep" },
        locations: [],
      }),
      ...mapper.mapEvent({ type: "message", role: "assistant", text: "part2" }),
      // usage_update で t0-a0 が閉じる
      ...mapper.mapEvent({ type: "usage", used: 100, size: 1000 }),
      // 次の応答が t0-a1 になる
      ...mapper.mapEvent({ type: "message", role: "assistant", text: "next" }),
      ...mapper.mapEvent({ type: "usage", used: 200, size: 1000 }),
      ...mapper.endTurn(),
    ];

    const liveChats = liveOut.filter(
      (m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output",
    );
    expect(liveChats).toEqual([
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-u", role: "user", text: "Run task", eof: true },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a0", role: "assistant", text: "part1-", eof: false },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a0", role: "assistant", text: "part2", eof: false },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a0", role: "assistant", text: "", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: "1000", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: "100", eof: true },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a1", role: "assistant", text: "next", eof: false },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a1", role: "assistant", text: "", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: "1000", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: "200", eof: true },
    ]);

    // 再送 (mapHistory) は agent_message_chunk 1 つ = 1 つの確定発言
    const replayMapper = new AgyChatMapper(sid);
    const replayChats = replayMapper
      .mapHistory([
        { type: "message", role: "user", text: "Run task" },
        {
          type: "tool",
          toolCallId: "tc-bg",
          kind: "execute",
          name: "run_command",
          title: "sleep 1",
          status: "completed",
          input: { CommandLine: "sleep 1", toolSummary: "Sleep" },
          locations: [],
        },
        { type: "message", role: "assistant", text: "part1-part2" },
        { type: "message", role: "assistant", text: "next" },
        { type: "usage", used: 200, size: 1000 },
      ])
      .filter((m): m is Extract<ControlMessage, { type: "chat_output" }> => m.type === "chat_output");

    expect(replayChats).toEqual([
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-u", role: "user", text: "Run task", eof: true },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a0", role: "assistant", text: "part1-part2", eof: true },
      { type: "chat_output", v: 1, streamId: "agy-sess-1516-t0-a1", role: "assistant", text: "next", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: "1000", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: "200", eof: true },
    ]);
  });

  test("使用数と上限がそろった usage_update だけを表示する", () => {
    const mapper = new AgyChatMapper("sess-context");
    expect(mapper.mapEvent({ type: "usage", used: null, size: 1000 })).toEqual([]);
    expect(mapper.mapEvent({ type: "usage", used: 30, size: null })).toEqual([]);
    expect(mapper.mapEvent({ type: "usage", used: 30, size: 0 })).toEqual([]);
    expect(mapper.mapEvent({ type: "usage", used: 0, size: 1000 })).toEqual([
      { type: "chat_output", v: 1, streamId: "pc:context-window", role: "system", text: "1000", eof: true },
      { type: "chat_output", v: 1, streamId: "pc:context", role: "system", text: "0", eof: true },
    ]);
  });

  test("再送では最新の設問だけを保留し、後続のユーザー発言で閉じる", () => {
    const question = (toolCallId: string) => normalizeSessionUpdate({
      sessionUpdate: "tool_call", toolCallId, name: "ask_question", status: "pending",
      rawInput: { questions: [{ question: toolCallId, options: ["赤", "青"] }] },
    });
    const message: AgyEvent = { type: "message", role: "user", text: "続けてください" };
    const old = question("old");
    const latest = question("latest");
    const mapper = new AgyChatMapper("sid");
    mapper.mapHistory([...old, ...latest]);
    expect(mapper.pendingQuestionFromHistory?.toolCallId).toBe("latest");
    expect(mapper.isResolvedQuestion("old")).toBe(true);
    mapper.mapEvents(old);
    mapper.mapEvent(message);
    expect(mapper.hasPendingQuestion).toBe(true);
    mapper.mapEvents(normalizeSessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "latest", status: "completed" }));
    expect(mapper.hasPendingQuestion).toBe(false);

    const reopened = new AgyChatMapper("sid");
    reopened.mapHistory([...old, ...latest, message, ...latest]);
    expect(reopened.pendingQuestionFromHistory).toBeNull();
    expect(reopened.hasPendingQuestion).toBe(false);
    reopened.mapEvents(latest);
    expect(reopened.hasPendingQuestion).toBe(false);
  });

  test("⑧ 設問状態 (hasPendingQuestion) と本文に頼らないライブエコー二重防止", () => {
    const sid = "sess-echo-q";
    const mapper = new AgyChatMapper(sid);

    // 1. startTurn({ text }) 後は、本文が異なる user_message_chunk エコーでも同ターン中は無視し、次ターンで解除される
    const t0Start = mapper.startTurn({ text: "  Hello world  ", clientUserMessageId: "c-0" });
    expect(t0Start.filter((m) => m.type === "chat_output")).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-echo-q-t0-u",
        role: "user",
        text: "  Hello world  ",
        eof: true,
      },
    ]);
    // 空白がトリムされた別本文のエコーや複数チャンクが届いても二重出力・ターン進行しない
    expect(mapper.mapEvent({ type: "message", role: "user", text: "Hello world" })).toEqual([]);
    expect(mapper.mapEvent({ type: "message", role: "user", text: "extra chunk" })).toEqual([]);
    expect(mapper.turnIndex).toBe(0);

    // 2. ask_question が pending になると endTurn() 後も hasPendingQuestion === true のまま残る
    mapper.mapEvent({
      type: "tool",
      toolCallId: "q-1",
      kind: "other",
      name: "ask_question",
      title: "Run ask_question",
      status: "in_progress",
      locations: [],
    });
    mapper.mapEvent({
      type: "tool",
      toolCallId: "q-1",
      kind: "other",
      name: "ask_question",
      title: "Run ask_question",
      status: "pending",
      locations: [],
    });
    mapper.endTurn();
    expect(mapper.hasPendingQuestion).toBe(true);

    // failed（cancel 等）を受け取ると hasPendingQuestion === false になり、次の startTurn は t1 に進む
    mapper.mapEvent({
      type: "tool",
      toolCallId: "q-1",
      kind: "other",
      name: "ask_question",
      title: "Run ask_question",
      status: "failed",
      locations: [],
    });
    expect(mapper.hasPendingQuestion).toBe(false);

    const t1Start = mapper.startTurn({ text: "Next turn" });
    expect(mapper.turnIndex).toBe(1);
    expect(t1Start).toEqual([
      {
        type: "chat_output",
        v: 1,
        streamId: "agy-sess-echo-q-t1-u",
        role: "user",
        text: "Next turn",
        eof: true,
      },
    ]);

    // 3. mapHistory でも未終了の ask_question (pending) があれば hasPendingQuestion === true になる
    const replayMapper = new AgyChatMapper(sid);
    replayMapper.mapHistory([
      { type: "message", role: "user", text: "Ask me" },
      {
        type: "tool",
        toolCallId: "q-reload",
        kind: "other",
        name: "ask_question",
        title: "Run ask_question",
        status: "pending",
        locations: [],
      },
    ]);
    expect(replayMapper.hasPendingQuestion).toBe(true);
    expect(replayMapper.turnIndex).toBe(0);

    replayMapper.continueQuestionTurn({ text: "Blue", clientUserMessageId: "c-ans" });
    expect(replayMapper.hasPendingQuestion).toBe(false);
    expect(replayMapper.turnIndex).toBe(0);
  });

  test("⑨ 本文に混ざって届くシステムの知らせ（`user` + <SYSTEM_MESSAGE>）は、ライブでも再送でも出さず、streamId も揃う", () => {
    const sid = "sess-fabricated";
    const fabricated =
      "\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n" +
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T09:00:46Z sender=sess-fabricated/task-3 priority=MESSAGE_PRIORITY_HIGH " +
      "content=Background command is still running after 600s: make test\n</SYSTEM_MESSAGE>";
    const tool = (toolCallId: string, status: string): AgyEvent => ({
      type: "tool",
      toolCallId,
      kind: "execute",
      name: "run_command",
      title: "make test",
      status,
      input: { CommandLine: "make test" },
      locations: [],
    });

    // ライブ: 知らせの頭が差分の途中で切れて届く。2 つ目の発言はまるごと知らせ。
    const live = new AgyChatMapper(sid);
    const liveOut: ControlMessage[] = [...live.startTurn({ text: "進めて" })];
    liveOut.push(...live.mapEvents([
      { type: "message", role: "assistant", text: "生成を完了しました。\nus" },
      { type: "message", role: "assistant", text: "er\nThe following is a <SYSTEM_MESSAGE> not" },
      { type: "message", role: "assistant", text: fabricated.slice(fabricated.indexOf(" not") + 4) },
      tool("t-1", "in_progress"),
      { type: "message", role: "assistant", text: fabricated.slice(1) },
      tool("t-1", "completed"),
      tool("t-2", "in_progress"),
      { type: "message", role: "assistant", text: "テストも通りました。" },
    ]));
    liveOut.push(...live.endTurn());

    const assistantOf = (messages: ControlMessage[]): Map<string, string> => {
      const texts = new Map<string, string>();
      for (const message of messages) {
        if (message.type !== "chat_output" || message.role !== "assistant") continue;
        texts.set(message.streamId, (texts.get(message.streamId) ?? "") + message.text);
      }
      return texts;
    };
    const liveTexts = assistantOf(liveOut);
    expect([...liveTexts]).toEqual([
      ["agy-sess-fabricated-t0-a0", "生成を完了しました。"],
      ["agy-sess-fabricated-t0-a1", "テストも通りました。"],
    ]);
    expect(liveOut.every((m) => m.type !== "chat_output" || !m.text.includes("SYSTEM_MESSAGE"))).toBe(true);

    // 再送: 1 つの agent_message_chunk が 1 つの完成した発言。
    const replay = new AgyChatMapper(sid);
    const replayOut = replay.mapHistory([
      { type: "message", role: "user", text: "進めて" },
      { type: "message", role: "assistant", text: `生成を完了しました。${fabricated}` },
      tool("t-1", "completed"),
      { type: "message", role: "assistant", text: fabricated.slice(1) },
      tool("t-2", "completed"),
      { type: "message", role: "assistant", text: "テストも通りました。" },
    ]);
    expect([...assistantOf(replayOut)]).toEqual([...liveTexts]);
  });
});
