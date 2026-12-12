import { describe, expect, it } from "vitest";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { describeTask, summarizeTask } from "../src/protocol/taskValues.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import { task } from "./taskFixtures.js";

function decode(raw: Record<string, unknown>) {
  return decodeControlMessage(JSON.stringify({ v: 1, ...raw }));
}

describe("タスク管理のワイヤー", () => {
  it.each(["ultra", "persistent", "future-effort"])("Codex の工数 %s を登録と詳細で往復させる", (effort) => {
    const execution = { method: "codex", permissionMode: "default", effort } as const;
    expect(decode({ type: "task_put", id: "put", task: { execution } })).toMatchObject({ task: { execution } });
    expect(decode({ type: "task_detail_response", id: "detail", ok: true, task: describeTask(task("detail", { execution })) }))
      .toMatchObject({ task: { execution } });
    expect(() => decode({ type: "task_put", id: "put", task: { execution: { ...execution, method: "claude" } } }))
      .toThrow("missing-field: effort");
    expect(() => decode({ type: "task_put", id: "put", task: { execution: {
      ...execution, method: "claude_api", model: "claude-sonnet-4-6", budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 },
    } } })).toThrow("missing-field: effort");
  });

  it.each(["", "  ", 1, null])("Codex タスクは空白や文字列以外の工数 (%s) を拒む", (effort) => {
    expect(() => decode({ type: "task_put", id: "put", task: { execution: { method: "codex", permissionMode: "default", effort } } }))
      .toThrow("missing-field: effort");
  });

  it("登録の再送の印を往復させ、行の中の U+2028 / U+2029 はエスケープして出す", () => {
    const summary = summarizeTask(task("put", { title: "一行目\u2028二行目\u2029" }));
    const line = encodeControlMessage({ type: "task_put_result", v: 1, id: "put", ok: true, task: summary, replayed: true });
    expect(line).not.toMatch(/[\u2028\u2029]/);
    expect(line).toContain("\\u2028");
    expect(decodeControlMessage(line)).toMatchObject({ ok: true, replayed: true, task: { title: "一行目\u2028二行目\u2029" } });
    expect(decodeControlMessage(encodeControlMessage({ type: "task_put_result", v: 1, id: "put", ok: true, task: summary })))
      .not.toHaveProperty("replayed");
  });

  it("設定の部分変更は false・0・null を扱い、未知の欄と省略された欄を送らない", () => {
    const message = decode({
      type: "task_settings_set", id: "a",
      patch: { paused: false, retryLimit: 0, defaultPresetId: null, futureMode: "auto" },
    });
    expect(message).toEqual({ v: 1, type: "task_settings_set", id: "a", patch: { paused: false, retryLimit: 0, defaultPresetId: null } });
    expect(() => decode({ type: "task_settings_set", id: "a", patch: { retryLimit: 6 } })).toThrow("missing-field: retryLimit");
    expect(() => decode({ type: "task_settings_set", id: "a", patch: { paused: null } })).toThrow("missing-field: paused");
  });

  it("ワークツリーの既定は 3 値を扱い、旧ホストの応答では省略を保持する", () => {
    const request = { type: "task_settings_set", id: "worktree" };
    const response = { type: "task_settings_result", id: "worktree", ok: true };
    const { defaultWorktreeMode: _defaultWorktreeMode, ...legacySettings } = defaultTaskSettings();
    expect(decode({ ...response, settings: legacySettings })).not.toHaveProperty("settings.defaultWorktreeMode");
    for (const defaultWorktreeMode of ["auto", "on", "off"]) {
      expect(decode({ ...request, patch: { defaultWorktreeMode } })).toMatchObject({ patch: { defaultWorktreeMode } });
      const message = decode({ ...response, settings: { ...legacySettings, defaultWorktreeMode } });
      expect(JSON.parse(encodeControlMessage(message))).toMatchObject({ settings: { defaultWorktreeMode } });
    }
    for (const defaultWorktreeMode of [true, null, "unknown"]) {
      expect(() => decode({ ...request, patch: { defaultWorktreeMode } })).toThrow("missing-field: defaultWorktreeMode");
    }
  });

  it("実行ボットの選択、解除と対応フラグをワイヤーで保つ", () => {
    expect(decode({ type: "task_list_request", id: "list", supportsTaskExecutionBot: true }))
      .toMatchObject({ supportsTaskExecutionBot: true });
    expect(decode({ type: "task_put", id: "put", task: { executionBotId: "selected-bot" } }))
      .toMatchObject({ task: { executionBotId: "selected-bot" } });
    expect(decode({ type: "task_put", id: "put", task: {} })).not.toHaveProperty("task.executionBotId");
    expect(decode({ type: "task_schedule_put", id: "edit", scheduleId: "saved", schedule: { executionBotId: null } }))
      .toMatchObject({ schedule: { executionBotId: null } });
    expect(decode({ type: "task_detail_response", id: "detail", ok: true,
      task: describeTask(task("detail", { executionBotId: "selected-bot" })) }))
      .toMatchObject({ task: { executionBotId: "selected-bot" } });
  });

  it("プロジェクトの完了確認は値か null を要求し、旧クライアントの省略と区別する", () => {
    const request = { type: "task_settings_set", id: "s" };
    for (const confirmation of ["none", "self", "manager", null]) {
      const patch = { projectConfirmation: { projectPath: "/work", confirmation } };
      expect(decode({ ...request, patch })).toMatchObject({ patch });
    }
    for (const projectConfirmation of [{ projectPath: "/work" }, { projectPath: "/work", confirmation: "auto" }]) {
      expect(() => decode({ ...request, patch: { projectConfirmation } })).toThrow("confirmation");
    }
  });

  it("結果の未知の理由コードと値を落とさず、詳細の未知の欄は読み飛ばす", () => {
    const current = describeTask(task("詳細"));
    const values = { used: 3, ["__proto__"]: "将来の値", note: ["将来の形"] };
    const message = decode({
      type: "task_detail_response", id: "a", ok: true,
      task: { ...current, conversationCwd: "/work/a/actual", reason: { code: "future_reason", values, futureField: {} }, futureField: {} },
    });
    const output = JSON.parse(encodeControlMessage(message));
    expect(output.task).toEqual({ ...current, conversationCwd: "/work/a/actual",
      reason: { code: "future_reason", values: { used: 3, ["__proto__"]: "将来の値" } } });
    expect(Object.hasOwn(output.task.reason.values, "__proto__")).toBe(true);
  });

  it("長い内容は文字の途中で切らず、詳細だけに全文と元の改行を載せる", () => {
    const current = task("長文", { prompt: "🦝".repeat(160) + "\n末尾", putRequests: [{ origin: "app", requestId: "内部" }] });
    expect(summarizeTask(current)).toMatchObject({ promptPreview: "🦝".repeat(160), promptTruncated: true });
    expect(summarizeTask(current)).not.toHaveProperty("prompt");
    expect(summarizeTask(current)).not.toHaveProperty("putRequests");
    expect(describeTask(current).prompt).toBe(current.prompt);
    expect(summarizeTask({ ...current, prompt: "🦝".repeat(160) }).promptTruncated).toBe(false);
  });

  it("未知の操作名が拒否結果に使え、全許可と対象外の経路の予算は受理しない", () => {
    expect(decode({ type: "task_action", id: "a", taskId: "b", action: "future_action" })).toMatchObject({ action: "future_action" });
    expect(() => decode({
      type: "task_put", id: "a", task: { execution: { method: "claude", permissionMode: "bypassPermissions" } },
    })).toThrow("missing-field: permissionMode");
    expect(() => decode({
      type: "task_put", id: "a", task: { execution: { method: "codex", permissionMode: "default", budget: {} } },
    })).toThrow("missing-field: budget");
    expect(() => decode({
      type: "task_put", id: "a", task: { execution: {
        method: "claude_api", model: "claude-sonnet-4-6", permissionMode: "default",
        budget: { turnUsd: 0, conversationUsd: 501, maxTurns: 30 },
      } },
    })).toThrow("missing-field: execution");
  });

  it("旧版 hello と会話一覧の行を保持し、未知のメッセージは既存の破棄経路へ送る", () => {
    const hello = '{"maxVersion":2,"type":"channel_hello","v":1}';
    const sessions = '{"id":"a","sessions":[{"alive":false,"cwd":"/work","name":"s-123"}],"type":"session_list_response","v":1}';
    const history = '{"claudeSessions":[{"cwd":"/work","sessionId":"c","title":"題名"}],"id":"a","type":"claude_session_list_response","v":1}';
    for (const line of [hello, sessions, history]) expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    expect(() => decode({ type: "task_future_request", id: "a" })).toThrow("unknown-type");
    expect(() => decode({ type: "task_detail_request", id: "a" })).toThrow("missing-field: taskId");
    expect(decode({ type: "task_lookup_request", id: "a", taskIds: ["x", "y"] })).toEqual({ type: "task_lookup_request", v: 1, id: "a", taskIds: ["x", "y"] });
    for (const taskIds of [[], [""], Array.from({ length: 51 }, (_, i) => `t${i}`)]) {
      expect(() => decode({ type: "task_lookup_request", id: "a", taskIds })).toThrow("missing-field: taskIds");
    }
    expect(() => decodeControlMessage('{"type":"task_changed"}')).toThrow("legacy-unsupported-type");
  });

  it("API 作業のキー取得元を保持し、キー本体と不正な取得元は拒否する", () => {
    const execution = { method: "claude_api", model: "claude-sonnet-4-6", permissionMode: "default",
      budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 } };
    const request = (keySource: unknown) => decode({ type: "task_action", id: "a", taskId: "b", action: "retry",
      execution: { ...execution, keySource } });
    expect(request({ mode: "environment", environmentVariable: "TASK_API_KEY" })).toMatchObject({
      execution: { keySource: { mode: "environment", environmentVariable: "TASK_API_KEY" } },
    });
    expect(() => request({ mode: "automatic", apiKey: "test-key" })).toThrow("keySource.apiKey");
    expect(() => request({ mode: "disabled" })).toThrow("execution");
    expect(() => request({ mode: "file", path: "./relative" })).toThrow("apiCredentials.path");
  });
});
