// agyEvents.test.ts — agy ACP の session/update・応答の正規化テスト

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  deriveAgyModelSupportedEfforts,
  normalizeAgyConfig,
  normalizeAgyToolCall,
  normalizePromptResult,
  normalizeSessionResponse,
  normalizeSessionUpdate,
  type AgyCommandsEvent,
  type AgyConfigEvent,
  type AgyEvent,
  type AgyMessageEvent,
  type AgyQuestionEvent,
  type AgyTitleEvent,
  type AgyToolEvent,
} from "../src/agy/agyEvents.js";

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

describe("agyEvents", () => {
  test("turn.ndjson: session/new 応答の設定と、ターン中の全正規化イベント（ツール状態遷移・設問・タイトル・設定・コマンド）", () => {
    const frames = loadRecording("turn.ndjson");

    // id=2 は session/new の応答
    const sessionNewFrame = frames.find((f) => f.dir === "<<" && f.m["id"] === 2);
    expect(sessionNewFrame).toBeDefined();
    const meta = normalizeSessionResponse(sessionNewFrame!.m["result"]);
    expect(meta.sessionId).toBe("b04a7cb9-7b25-4369-a1de-4d26b5b39bac");
    expect(meta.tier).toEqual({
      id: "free-tier",
      name: "Antigravity Starter Quota",
      upgradeUri: "https://antigravity.google/docs/faq",
    });
    expect(meta.config.model?.currentValue).toBe("gemini-3.8-flash");
    expect(meta.config.model?.options.map((o) => o.value)).toEqual([
      "gemini-3.8-flash",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ]);
    expect(meta.config.thoughtLevel?.currentValue).toBe("high");
    expect(meta.config.thoughtLevel?.options.map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(meta.config.mode?.currentValue).toBe("default");
    expect(meta.config.mode?.options.map((o) => o.value)).toEqual([
      "default",
      "accept-edits",
      "plan",
    ]);
    expect(meta.config.currentModelId).toBe("gemini-3.8-flash-high");
    expect(meta.config.availableModels).toHaveLength(6);

    const events = collectIncomingEvents(frames);

    // 1. set_model 後の config_option_update（thought_level が low へ変化）
    const configEvents = events.filter((e): e is AgyConfigEvent => e.type === "config");
    expect(configEvents).toHaveLength(1);
    expect(configEvents[0]?.thoughtLevel?.currentValue).toBe("low");
    expect(configEvents[0]?.model?.currentValue).toBe("gemini-3.8-flash");

    // 2. スラッシュコマンド一覧
    const commandEvents = events.filter((e): e is AgyCommandsEvent => e.type === "commands");
    expect(commandEvents.length).toBeGreaterThanOrEqual(1);
    expect(commandEvents[0]?.commands.map((c) => c.name)).toContain("goal");
    expect(commandEvents[0]?.commands.map((c) => c.name)).toContain("grill-me");

    // 3. タイトル更新（session_info_update）
    const titleEvents = events.filter((e): e is AgyTitleEvent => e.type === "title");
    expect(titleEvents).toEqual([
      { type: "title", title: "File Creation and Shell Commands" },
    ]);

    // 4. ツールの状態遷移
    const toolEvents = events.filter((e): e is AgyToolEvent => e.type === "tool");
    // read_file (失敗): in_progress -> failed
    const firstReadStates = toolEvents
      .filter((t) => t.toolCallId === "call_17987421673320883410")
      .map((t) => t.status);
    expect(firstReadStates).toEqual(["in_progress", "failed"]);

    // run_command (ls -la): in_progress -> pending -> in_progress -> completed
    const lsCommandEvents = toolEvents.filter(
      (t) => t.toolCallId === "call_4959504822078539643",
    );
    expect(lsCommandEvents.map((t) => t.status)).toEqual([
      "in_progress",
      "pending",
      "in_progress",
      "completed",
    ]);
    const completedLs = lsCommandEvents[lsCommandEvents.length - 1]!;
    expect(completedLs.kind).toBe("execute");
    expect(completedLs.name).toBe("run_command");
    expect(completedLs.title).toBe("ls -la");
    expect(completedLs.input).toEqual({
      CommandLine: "ls -la",
      WaitMsBeforeAsync: 5000,
      toolSummary: "List directory contents",
    });
    expect(completedLs.output).toContain("Command exited with code 0.");

    // read_file (成功): locations と input の確認
    const secondReadEvents = toolEvents.filter(
      (t) => t.toolCallId === "call_194980343600350893",
    );
    expect(secondReadEvents.map((t) => t.status)).toEqual(["in_progress", "completed"]);
    expect(secondReadEvents[0]?.locations).toEqual([{ path: "/work/project/a.txt" }]);

    // 5. ask_question ツールから設問イベントが生成され、(Recommended) 接頭辞が recommended: true に変わる
    const questionEvents = events.filter((e): e is AgyQuestionEvent => e.type === "question");
    expect(questionEvents).toEqual([
      {
        type: "question",
        toolCallId: "call_16366498760361599828",
        questions: [
          {
            question: "Should the new file be named b.txt or c.txt?",
            multiSelect: false,
            options: [
              { label: "b.txt", recommended: true },
              { label: "c.txt", recommended: false },
            ],
          },
        ],
      },
    ]);

    // 6. user / assistant の本文差分
    const userMsgs = events.filter(
      (e): e is AgyMessageEvent => e.type === "message" && e.role === "user",
    );
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0]?.text).toContain("Do these steps:");

    const assistantMsgs = events.filter(
      (e): e is AgyMessageEvent => e.type === "message" && e.role === "assistant",
    );
    expect(assistantMsgs.map((m) => m.text).join("")).toContain(
      "Should the new file be named b.txt or c.txt?",
    );

    // 7. session/prompt 応答の正規化
    const promptResFrame = frames.find((f) => f.dir === "<<" && f.m["id"] === 4);
    expect(normalizePromptResult(promptResFrame!.m["result"])).toEqual({
      stopReason: "end_turn",
      usage: {
        inputTokens: 37674,
        outputTokens: 304,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 37978,
      },
    });
  });

  test("load.ndjson: 再開時の履歴再送（終了済み ask_question では question イベントを出さない）と回答ターンの本文ストリーム結合", () => {
    const frames = loadRecording("load.ndjson");
    const events = collectIncomingEvents(frames);

    // load.ndjson の再送には ask_question (status: "failed") が含まれるが、question イベントは出ない
    const askQuestionTool = events.find(
      (e): e is AgyToolEvent =>
        e.type === "tool" && e.toolCallId === "call_16366498760361599828",
    );
    expect(askQuestionTool?.status).toBe("failed");
    const questionEvents = events.filter((e): e is AgyQuestionEvent => e.type === "question");
    expect(questionEvents).toHaveLength(0);

    const writeToolEvents = events.filter(
      (e): e is AgyToolEvent =>
        e.type === "tool" && e.toolCallId === "call_4574786909123649519",
    );
    expect(writeToolEvents.map((e) => e.status)).toEqual([
      "in_progress",
      "pending",
      "in_progress",
      "completed",
    ]);
    expect(writeToolEvents[0]?.kind).toBe("edit");
    expect(writeToolEvents[0]?.locations).toEqual([{ path: "/work/project/b.txt" }]);

    const assistantText = events
      .filter((e): e is AgyMessageEvent => e.type === "message" && e.role === "assistant")
      .map((e) => e.text)
      .join("");
    expect(assistantText).toBe(
      'I have created [b.txt](file:///work/project/b.txt) containing the word "world" and executed `ls` as requested.',
    );
  });

  test("steer-cancel.ndjson: モード変更と steer の end_turn・cancel の stopReason 正規化", () => {
    const frames = loadRecording("steer-cancel.ndjson");
    const events = collectIncomingEvents(frames);

    const configEvents = events.filter((e): e is AgyConfigEvent => e.type === "config");
    // set_model 後の config_option_update, set_mode 後の current_mode_update, config_option_update
    expect(configEvents.length).toBeGreaterThanOrEqual(3);
    expect(configEvents[1]?.mode?.currentValue).toBe("accept-edits");
    expect(configEvents[2]?.mode?.currentValue).toBe("accept-edits");

    // 処理中の追加 prompt（steer）で前のターンが usage なしの end_turn で切り上げられた応答
    expect(normalizePromptResult({ stopReason: "end_turn" })).toEqual({
      stopReason: "end_turn",
      usage: null,
    });

    // session/cancel で stopReason: "cancelled" が返った応答
    expect(normalizePromptResult({ stopReason: "cancelled" })).toEqual({
      stopReason: "cancelled",
      usage: null,
    });
  });

  test("configOptions が無く models / modes のみの場合でも設定を構築し、camelCase を snake_case より優先する", () => {
    const config = normalizeAgyConfig({
      models: {
        currentModelId: "claude-sonnet-4-6",
        current_model_id: "wrong-snake-model",
        availableModels: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      },
      modes: {
        currentModeId: "plan",
        current_mode_id: "wrong-snake-mode",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan", description: "Plan mode" },
        ],
      },
    });

    expect(config.model).toEqual({
      currentValue: "claude-sonnet-4-6",
      options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    });
    expect(config.mode).toEqual({
      currentValue: "plan",
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan", description: "Plan mode" },
      ],
    });
    expect(config.thoughtLevel).toBeNull();
  });

  test("execute の完了は、出力と終了コード（rawOutput.exit_code）を持つ", () => {
    const base = { toolCallId: "call_1", name: "run_command", kind: "execute", title: "false", status: "completed" };
    expect(normalizeAgyToolCall({
      ...base,
      rawOutput: { output: "Command exited with code 1.\n\nCommand output:\n", exit_code: 1 },
    })).toMatchObject({ status: "completed", output: "Command exited with code 1.\n\nCommand output:\n", exitCode: 1 });
    // 終了コードが無い・整数でないものは付けない。
    expect(normalizeAgyToolCall({ ...base, rawOutput: { output: "x" } })).not.toHaveProperty("exitCode");
    expect(normalizeAgyToolCall({ ...base, rawOutput: { output: "x", exit_code: 1.5 } })).not.toHaveProperty("exitCode");
    expect(normalizeAgyToolCall({ ...base, rawOutput: { output: "x", exit_code: "1" } })).not.toHaveProperty("exitCode");
  });

  test("未知の sessionUpdate は type: unknown として素通しする", () => {
    const rawUpdate = {
      sessionUpdate: "custom_experimental_update",
      session_update: "ignored_snake_case",
      extraField: 42,
    };
    const events = normalizeSessionUpdate({
      sessionId: "s-1",
      update: rawUpdate,
    });
    expect(events).toEqual([
      {
        type: "unknown",
        sessionUpdate: "custom_experimental_update",
        raw: rawUpdate,
      },
    ]);
  });

  test("usage_update は used / size を持つ usage イベントに正規化する", () => {
    expect(
      normalizeSessionUpdate({
        sessionId: "s-1",
        update: {
          sessionUpdate: "usage_update",
          used: 0,
          size: 1048576,
        },
      }),
    ).toEqual([
      {
        type: "usage",
        used: 0,
        size: 1048576,
      },
    ]);
  });

  test("H8: tool_call / request_permission の content から type === 'diff' を抽出する", () => {
    const createEvents = normalizeSessionUpdate({
      sessionId: "s-diff",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-create",
        name: "write_file",
        kind: "edit",
        title: "File ../probe-outside.txt",
        status: "pending",
        content: [
          { type: "content", content: { type: "text", text: "ignored" } },
          { type: "diff", path: "/work/probe-outside.txt", newText: "x\n" },
        ],
      },
    });
    expect(createEvents).toHaveLength(1);
    expect((createEvents[0] as AgyToolEvent).diffs).toEqual([
      { path: "/work/probe-outside.txt", newText: "x\n" },
    ]);

    const editEvents = normalizeSessionUpdate({
      sessionId: "s-diff",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-edit",
        name: "edit_file",
        kind: "edit",
        title: "Edit a.ts",
        status: "pending",
        content: [
          { type: "diff", path: "/work/a.ts", oldText: "old\n", newText: "new\n" },
        ],
      },
    });
    expect((editEvents[0] as AgyToolEvent).diffs).toEqual([
      { path: "/work/a.ts", oldText: "old\n", newText: "new\n" },
    ]);
  });

  test("deriveAgyModelSupportedEfforts: 現モデルは thought_level を正とし、他モデルは availableModels から速い→賢い順で導く（工数なしモデルは空）", () => {
    const config = normalizeAgyConfig({
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        ],
      },
      configOptions: [
        {
          id: "model", category: "model", currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          ],
        },
        {
          id: "thought_level", category: "thought_level", currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
    });
    expect(config.hasConfigOptions).toBe(true);
    expect(deriveAgyModelSupportedEfforts(config, "gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(deriveAgyModelSupportedEfforts(config, "gemini-4-carbon")).toEqual(["low", "medium", "high"]);
    expect(deriveAgyModelSupportedEfforts(config, "gemini-pro-orchestrator-neon")).toEqual([]);
    expect(deriveAgyModelSupportedEfforts(config, "gemini-pro-orchestrator")).toEqual([]);

    const orchConfig = normalizeAgyConfig({
      configOptions: [
        {
          id: "model", category: "model", currentValue: "gemini-pro-orchestrator-neon",
          options: [{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
        },
      ],
    });
    expect(orchConfig.hasConfigOptions).toBe(true);
    expect(orchConfig.thoughtLevel).toBeNull();
    expect(deriveAgyModelSupportedEfforts(orchConfig, "gemini-pro-orchestrator-neon")).toEqual([]);
  });
});
