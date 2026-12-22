// apiAgentWorker.test.ts — API 作業プロセス（Agent SDK を読む側）のテスト。SDK は偽物に差し替え、実 API は呼ばない。

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { acceptableAgentAuth, runApiAgentWorker } from "../src/apiAgent/worker.js";
import type { AgentSdkModule, AgentSdkQuery } from "../src/apiAgent/sdkLoader.js";
import { decodeHubToWorker, decodeWorkerToHub, type HubToWorker, type WorkerToHub } from "../src/apiAgent/workerProtocol.js";
import { apiAgentChildEnvironment, apiAgentWorkerEnvironment } from "../src/apiAgent/keyEnvironment.js";

const CONV = "7b2c6a3f-ba60-45fd-89ae-cba51afaf7dc";
const KEY = "sk-ant-api03-" + "x".repeat(40);
const ACCOUNT_SWITCH_HINT = "To continue on the current sign-in, add --allow-account-switch (same session)";
const UNCHECKED_RESULT = {
  type: "result", subtype: "success", is_error: true, terminal_reason: "completed",
  result: "一部の操作を行えませんでした。",
  errors: ["Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, try again or use another permission mode. [auto_mode_unchecked]"],
  permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_x", tool_input: { command: "private input" }, auto_mode_unchecked: "no_verdict" }],
  total_cost_usd: 0.03, num_turns: 1, session_id: CONV,
};

function start(overrides: Partial<Extract<HubToWorker, { t: "start" }>> = {}): string {
  return JSON.stringify({
    t: "start", conversationId: CONV, resume: false, cwd: "/tmp/work", prompt: "hello", model: "claude-haiku-5-5",
    permissionMode: "default", maxTurns: 3, maxBudgetUsd: 0.5, settingSources: ["project"], ...overrides,
  });
}

/** 行を後から足せる入力。 */
class Lines implements AsyncIterable<string> {
  private items: string[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  push(line: string): void { this.items.push(line); this.wake?.(); }
  close(): void { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    while (true) {
      while (this.items.length > 0) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
  }
}

interface FakeScript {
  account: Record<string, unknown>;
  /** プロンプトを受け取ったら返すメッセージ。canUseTool を呼ぶ関数も書ける。 */
  onPrompt?: (prompt: string, canUseTool: (name: string, input: Record<string, unknown>) => Promise<unknown>,
    message: Record<string, unknown>, readNext: () => Promise<Record<string, unknown>>) => AsyncGenerator<Record<string, unknown>>;
  throwAfterResult?: boolean;
  interruptReceipt?: unknown;
  cliVersion?: string;
  bundledClaudeCodeVersion?: string;
  finishAfterPrompt?: boolean;
  onQuery?: () => void;
  onInitialize?: (stderr: (chunk: string) => void) => void;
}

function fakeSdk(script: FakeScript) {
  const seen: { options?: Record<string, unknown>; prompts: string[]; messages: Record<string, unknown>[]; interrupted: number; closed: boolean } =
    { prompts: [], messages: [], interrupted: 0, closed: false };
  const sdk: AgentSdkModule = {
    ...(script.bundledClaudeCodeVersion === undefined ? {} : { bundledClaudeCodeVersion: script.bundledClaudeCodeVersion }),
    query({ prompt, options }) {
      seen.options = options;
      script.onQuery?.();
      const canUseTool = options["canUseTool"] as (name: string, input: Record<string, unknown>, o: { signal: AbortSignal }) => Promise<unknown>;
      const controller = new AbortController();
      const q: AgentSdkQuery = {
        async initializationResult() {
          script.onInitialize?.(options["stderr"] as (chunk: string) => void);
          return { account: script.account, claude_code_version: script.cliVersion ?? "2.1.322" };
        },
        async interrupt() { seen.interrupted += 1; controller.abort(); return script.interruptReceipt; },
        close() { seen.closed = true; },
        async *[Symbol.asyncIterator]() {
          const input = prompt[Symbol.asyncIterator]();
          const readNext = async (): Promise<Record<string, unknown>> => {
            const next = await input.next();
            if (next.done === true) throw new Error("input ended");
            seen.messages.push(next.value);
            return next.value;
          };
          for (;;) {
            const next = await input.next();
            if (next.done === true) return;
            const message = next.value;
            seen.messages.push(message);
            const text = String((message["message"] as Record<string, unknown>)["content"]);
            seen.prompts.push(text);
            if (script.onPrompt) {
              for await (const out of script.onPrompt(text, (name, input) => canUseTool(name, input, { signal: controller.signal }), message, readNext)) yield out;
            }
            if (script.finishAfterPrompt) return;
            if (script.throwAfterResult) throw new Error("Claude Code returned an error result: x");
          }
        },
      };
      return q;
    },
  };
  return { sdk, seen };
}

async function runWith(script: FakeScript, env: NodeJS.ProcessEnv, opts: { onWrite?: (m: WorkerToHub, lines: Lines) => void; startLine?: string } = {}) {
  const lines = new Lines();
  const out: WorkerToHub[] = [];
  const { sdk, seen } = fakeSdk(script);
  lines.push(opts.startLine ?? start());
  const code = await runApiAgentWorker({
    lines, env, loadSdk: async () => sdk, clientApp: "tailii-host/test",
    write: (message) => {
      // 往復の形でも読めること（実プロセスは NDJSON で書く）。
      expect(decodeWorkerToHub(JSON.stringify(message))).toEqual(message);
      out.push(message);
      opts.onWrite?.(message, lines);
    },
  });
  lines.close();
  return { code, out, seen };
}

describe("acceptableAgentAuth", () => {
  test("API キー（環境変数）・Anthropic 直結だけを通す", () => {
    expect(acceptableAgentAuth({ apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", tokenSource: "claude.ai" })).toBe(true);
    // 実測: ログインのみは apiKeySource 欄が無く subscriptionType がある。
    expect(acceptableAgentAuth({ subscriptionType: "Claude Ultra", apiProvider: "firstParty" })).toBe(false);
    expect(acceptableAgentAuth({ apiKeySource: "apiKeyHelper", apiProvider: "firstParty" })).toBe(false);
    expect(acceptableAgentAuth({ apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "bedrock" })).toBe(false);
    expect(acceptableAgentAuth(undefined)).toBe(false);
  });
});

describe("背景シェルの既定の制限時間", () => {
  test.each([
    { label: "設定あり", base: { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: "3600000" }, expected: "3600000" },
    { label: "未設定", base: {}, expected: undefined },
    { label: "空文字列", base: { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: "" }, expected: undefined },
  ])("$label の hub 環境から作業プロセスと SDK に必要な値だけを渡す", async ({ base, expected }) => {
    const workerEnv = apiAgentWorkerEnvironment({
      ...base, BASH_DEFAULT_TIMEOUT_MS: "240000", BASH_MAX_TIMEOUT_MS: "7200000",
    }, { ANTHROPIC_API_KEY: KEY });
    const { code, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      cliVersion: "2.1.336",
      async *onPrompt() {
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.03, num_turns: 1, session_id: CONV };
      },
    }, workerEnv);

    expect(code).toBe(0);
    expect(seen.options?.["env"]).toBeDefined();
    for (const env of [workerEnv, seen.options?.["env"]]) {
      if (expected === undefined) {
        expect(env).not.toHaveProperty("BASH_DEFAULT_BACKGROUND_TIMEOUT_MS");
      } else {
        expect(env).toHaveProperty("BASH_DEFAULT_BACKGROUND_TIMEOUT_MS", expected);
      }
      expect(env).not.toHaveProperty("BASH_DEFAULT_TIMEOUT_MS");
      expect(env).not.toHaveProperty("BASH_MAX_TIMEOUT_MS");
    }
  });
});

describe("自動モードの安全確認ができなかった操作", () => {
  test.each([
    [{}, "auto_mode_unchecked"],
    [{ subtype: "error_during_execution", stopped_by_permission_check: true }, "auto_mode_unchecked"],
    [{ errors: [], error: "server_error" }, "server_error"],
    [{ errors: [], status: 401 }, "authentication_failed"],
    [{ is_error: false, errors: undefined }, undefined],
    [{ permission_denials: [{ tool_name: "Bash" }], is_error: false, errors: undefined }, undefined],
    [{ permission_denials: [{ tool_name: "Bash" }] }, undefined],
    [{ errors: undefined, result: UNCHECKED_RESULT.errors[0] }, undefined],
  ] as const)("結果 %j の失敗分類を判断し、SDK 本文は転送しない", async (override, failureKind) => {
    const { code, out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      cliVersion: "2.1.337",
      async *onPrompt() { yield { ...UNCHECKED_RESULT, ...override }; },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ permissionMode: "auto" }) });
    const result = { ...UNCHECKED_RESULT, ...override };
    expect(code).toBe(0);
    expect(out.at(-1)).toEqual({
      t: "result", subtype: result.subtype, isError: result.is_error, totalCostUsd: 0.03, numTurns: 1,
      sessionId: CONV, terminalReason: "completed", ...(failureKind === undefined ? {} : { failureKind }),
    });
  });

  test("親環境から安全確認エラーの無効化を引き継がない", () => {
    const base = { CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "1" };
    expect(apiAgentWorkerEnvironment(base, { ANTHROPIC_API_KEY: KEY })).not.toHaveProperty("CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR");
    expect(apiAgentChildEnvironment(base)).not.toHaveProperty("CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR");
  });
});

describe("API 作業への即時反映", () => {
  const id = "98cc4122-019a-4cf5-aa55-020565ae2eca";
  const auth = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
  const steer = (expiresAtMs = Date.now() + 4000) => JSON.stringify({ t: "steer", id, prompt: "change course", expiresAtMs });
  const result = (overrides: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false,
    total_cost_usd: 0.03, num_turns: 1, session_id: CONV, user_message_uuids: [id], ...overrides });
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  test("ツール実行中の query に UUID・human origin・priority:now を渡す", async () => {
    const t = await runWith({ account: auth, async *onPrompt(_text, _tool, _message, readNext) {
      yield { type: "tool_progress", tool_name: "Read" };
      expect(await readNext()).toMatchObject({ uuid: id, priority: "now", origin: { kind: "human" }, message: { content: "change course" } });
      yield result();
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
    } });
    expect(t.code).toBe(0);
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "accepted" });
    expect(t.out.filter((m) => m.t === "result")).toHaveLength(1);
    expect(t.seen.options).toMatchObject({ maxBudgetUsd: 0.5, env: { TAILII_CONVERSATION: CONV } });
  });

  test.each([[undefined, true], [[], true], [[id], false]] as const)(
    "安全確認の失敗で終了し、結果の UUID が %j の追加指示だけを判定する", async (ids, shouldReturn) => {
      const t = await runWith({ account: auth, cliVersion: "2.1.337", async *onPrompt(_text, _tool, _message, readNext) {
        yield { type: "tool_progress", tool_name: "Bash" };
        expect(await readNext()).toMatchObject({ uuid: id });
        yield { ...UNCHECKED_RESULT, ...(ids === undefined ? {} : { user_message_uuids: ids }) };
        throw new Error("安全確認の失敗で終了済み");
      } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
        if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
      } });
      expect(t.code).toBe(0);
      expect(t.out).toContainEqual({ t: "steer_result", id, status: "accepted" });
      expect(t.out.filter((m) => m.t === "steer_result" && m.status === "not_applied")).toHaveLength(shouldReturn ? 1 : 0);
      expect(t.out.at(-1)).toMatchObject({ t: "result", failureKind: "auto_mode_unchecked", totalCostUsd: 0.03 });
      expect(t.seen.closed).toBe(true);
    },
  );

  test.each(["stderr", "exception"] as const)("結果なしのアカウント確認 (%s) で SDK が取得済みの追加指示も返す", async (source) => {
    let stderr!: (chunk: string) => void;
    const t = await runWith({
      account: auth, cliVersion: "2.1.353", finishAfterPrompt: true,
      onInitialize(capture) { stderr = capture; },
      async *onPrompt(_text, _tool, _message, readNext) {
        yield { type: "tool_progress", tool_name: "Read" };
        expect(await readNext()).toMatchObject({ uuid: id });
        if (source === "exception") throw KEY + ACCOUNT_SWITCH_HINT;
        stderr(KEY + ACCOUNT_SWITCH_HINT);
      },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume: true }), onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
    } });
    expect(t.code).toBe(5);
    expect(t.out.slice(-3)).toEqual([
      { t: "steer_result", id, status: "accepted" },
      { t: "steer_result", id, status: "not_applied" },
      { t: "error", code: "query_failed", failureKind: "account_switch_required" },
    ]);
  });

  test.each(["error_during_execution", "error_max_turns"])("%s の結果では閉じず、追加 UUID に答えた最後の累計額だけを返す", async (subtype) => {
    const t = await runWith({ account: auth, async *onPrompt(text, _tool, message) {
      if (text === "hello") {
        yield { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } };
        await tick();
        yield result({ subtype, is_error: true, terminal_reason: "aborted_streaming", total_cost_usd: 0.01, user_message_uuids: [] });
      } else {
        expect(message["priority"]).toBe("now");
        yield result();
      }
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "responding") lines.push(steer());
    } });
    expect(t.seen.prompts).toEqual(["hello", "change course"]);
    expect(t.out.filter((m) => m.t === "result")).toEqual([expect.objectContaining({ subtype: "success", totalCostUsd: 0.03 })]);
    expect(t.code).toBe(0);
  });

  test("承認待ちには追加指示を渡さず、元の承認を保つ", async () => {
    const t = await runWith({ account: auth, async *onPrompt(_text, tool) {
      expect(await tool("Write", { file_path: "/tmp/test" })).toMatchObject({ behavior: "allow" });
      yield result({ user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "permission_request") {
        lines.push(steer());
        lines.push(JSON.stringify({ t: "permission_response", requestId: message.requestId, behavior: "allow" }));
      }
    } });
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "blocked" });
    expect(t.seen.messages).toHaveLength(1);
    expect(t.seen.interrupted).toBe(0);
  });

  test("期限を過ぎた即時反映を後から実行しない", async () => {
    const t = await runWith({ account: auth, async *onPrompt() {
      yield { type: "tool_progress", tool_name: "Read" };
      await tick();
      yield result({ user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer(Date.now() - 1));
    } });
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "expired" });
    expect(t.seen.messages).toHaveLength(1);
  });

  test("未対応の CLI には worker 側でも即時反映を渡さない", async () => {
    const t = await runWith({ account: auth, cliVersion: "2.1.200", async *onPrompt() {
      yield { type: "tool_progress", tool_name: "Read" };
      await tick();
      yield result({ user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
    } });
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "blocked" });
    expect(t.seen.messages).toHaveLength(1);
  });

  test("同じ UUID の再送は SDK に一度だけ渡す", async () => {
    const t = await runWith({ account: auth, async *onPrompt(_text, _tool, _message, readNext) {
      yield { type: "tool_progress", tool_name: "Read" };
      await readNext();
      await tick();
      yield result();
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") { lines.push(steer()); lines.push(steer()); }
    } });
    expect(t.seen.messages).toHaveLength(2);
    expect(t.code).toBe(0);
  });

  test("予算に達して未読の追加指示は返し、次のモデル呼び出しを始めない", async () => {
    const t = await runWith({ account: auth, async *onPrompt() {
      yield { type: "tool_progress", tool_name: "Read" };
      await tick();
      yield result({ subtype: "error_max_budget_usd", is_error: true, user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
    } });
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "not_applied" });
    expect(t.out.filter((m) => m.t === "result")).toEqual([expect.objectContaining({ subtype: "error_max_budget_usd" })]);
    expect(t.seen.messages).toHaveLength(1);
  });

  test("Stop は SDK に残る未読キューも止め、receipt で確認できた分だけ返す", async () => {
    const t = await runWith({ account: auth, interruptReceipt: { still_queued: [id] }, async *onPrompt(_text, _tool, _message, readNext) {
      yield { type: "tool_progress", tool_name: "Read" };
      await readNext();
      await tick();
      yield result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
      if (message.t === "steer_result" && message.status === "accepted") lines.push(JSON.stringify({ t: "interrupt" }));
    } });
    expect(t.seen.interrupted).toBe(1);
    expect(t.seen.closed).toBe(true);
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "not_applied" });
  });

  test("SDK が入力を読む前の Stop でも、入力列に残った追加指示を失わない", async () => {
    const t = await runWith({ account: auth, async *onPrompt() {
      yield { type: "tool_progress", tool_name: "Read" };
      await tick();
      yield result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
      if (message.t === "steer_result" && message.status === "accepted") lines.push(JSON.stringify({ t: "interrupt" }));
    } });
    expect(t.seen.messages).toHaveLength(1);
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "not_applied" });
    expect(t.seen.interrupted).toBe(1);
  });

  test("ターン切り替え途中の異常終了で、古い結果を最終の利用額として返さない", async () => {
    const t = await runWith({ account: auth, throwAfterResult: true, async *onPrompt() {
      yield { type: "tool_progress", tool_name: "Read" };
      await tick();
      yield result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", user_message_uuids: [] });
    } }, { ANTHROPIC_API_KEY: KEY }, { onWrite(message, lines) {
      if (message.t === "progress" && message.progress.phase === "tool") lines.push(steer());
    } });
    expect(t.out.filter((m) => m.t === "result")).toEqual([]);
    expect(t.out).toContainEqual({ t: "error", code: "query_failed" });
    expect(t.seen.messages).toHaveLength(1);
    expect(t.out).toContainEqual({ t: "steer_result", id, status: "not_applied" });
    expect(t.code).toBe(5);
  });
});

describe("runApiAgentWorker", () => {
  test.each([
    [{ status: 529, message: "private body" }, "server_error"],
    [{ status: 401, message: "private body" }, "authentication_failed"],
    [{ cause: { code: "ECONNRESET" } }, "connection_error"],
  ])("SDK の失敗を本文なしの分類で hub へ返す", async (error, failureKind) => {
    const { out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      async *onPrompt() { throw error; },
    }, { ANTHROPIC_API_KEY: KEY });
    expect(out).toContainEqual({ t: "error", code: "query_failed", failureKind });
    expect(JSON.stringify(out)).not.toContain("private body");
  });
  test("SDK の進捗を配り、同じ状態や本文・思考の内容を配らない", async () => {
    const { seen, out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      async *onPrompt(_prompt, canUseTool) {
        yield { type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking", thinking: "private-thinking" } } };
        yield { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text", text: "private-body" } } };
        yield { type: "tool_progress", tool_name: "Read" };
        yield { type: "tool_progress", tool_name: "Read" };
        yield { type: "user", message: { content: [{ type: "tool_result", content: "private-result" }] } };
        await canUseTool("Write", { file_path: "private-path" });
        yield { type: "assistant", message: { content: [{ type: "text", text: "private-response" }] } };
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, num_turns: 1, session_id: CONV };
      },
    }, { ANTHROPIC_API_KEY: KEY }, {
      onWrite(message, lines) {
        if (message.t === "permission_request") lines.push(JSON.stringify({ t: "permission_response", requestId: message.requestId, behavior: "allow" }));
      },
    });
    expect(seen.options!["includePartialMessages"]).toBe(true);
    const progress = out.flatMap((message) => message.t === "progress" ? [message.progress] : []);
    expect(progress).toEqual([
      { phase: "thinking" }, { phase: "responding" }, { phase: "tool", toolName: "Read" }, { phase: "thinking" },
      { phase: "approval", toolName: "Write" }, { phase: "tool", toolName: "Write" }, { phase: "responding" },
    ]);
    expect(JSON.stringify(progress)).not.toContain("private");
  });

  test.each([0, 1, 6, 200])("往復上限 %s を正確に渡し、0 は SDK の上限指定を省く", async (limit) => {
    const { code, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      async *onPrompt() {
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, num_turns: 1, session_id: CONV };
      },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ maxTurns: limit, maxBudgetUsd: 0, effort: "xhigh" }) });
    expect(code).toBe(0);
    expect(seen.options!["maxTurns"]).toBe(limit || undefined);
    expect(seen.options).not.toHaveProperty("maxBudgetUsd");
    expect(seen.options!["effort"]).toBe("xhigh");
  });

  test("auto は SDK に同名で渡し、判断できない操作の canUseTool を残す", async () => {
    const { code, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      async *onPrompt(_prompt, canUseTool) {
        expect(await canUseTool("Bash", { command: "test-command" })).toEqual({ behavior: "allow", updatedInput: { command: "test-command" } });
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, num_turns: 1, session_id: CONV };
      },
    }, { ANTHROPIC_API_KEY: KEY }, {
      startLine: start({ permissionMode: "auto", resume: true }),
      onWrite(message, lines) {
        if (message.t === "permission_request") lines.push(JSON.stringify({
          t: "permission_response", requestId: message.requestId, behavior: "allow",
        }));
      },
    });
    expect(code).toBe(0);
    expect(seen.options!["permissionMode"]).toBe("auto");
    expect(seen.options!["resume"]).toBe(CONV);
    expect(seen.options!["allowDangerouslySkipPermissions"]).toBeUndefined();
  });

  test("成功: 認証を確かめてからプロンプトを送り、結果をそのまま返す。新規は sessionId で会話 id を固定する", async () => {
    const { code, out, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
      async *onPrompt() {
        yield { type: "assistant", message: { content: [{ type: "text", text: "OK" }] } };
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0019, num_turns: 1, session_id: CONV, terminal_reason: "completed" };
      },
    }, { ANTHROPIC_API_KEY: KEY, PATH: "/usr/bin", HOME: "/Users/x", CLAUDECODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "secret", ANTHROPIC_BASE_URL: "https://evil" });
    expect(code).toBe(0);
    expect(out).toEqual([
      { t: "auth", ok: true, apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", cliVersion: "2.1.322" },
      { t: "progress", progress: { phase: "thinking" } },
      { t: "progress", progress: { phase: "responding" } },
      { t: "result", subtype: "success", isError: false, totalCostUsd: 0.0019, numTurns: 1, sessionId: CONV, terminalReason: "completed" },
    ]);
    expect(seen.prompts).toEqual(["hello"]);
    const options = seen.options!;
    expect(options["sessionId"]).toBe(CONV);
    expect(options["resume"]).toBeUndefined();
    expect(options["model"]).toBe("claude-haiku-5-5");
    expect(options["maxBudgetUsd"]).toBe(0.5);
    expect(options["maxTurns"]).toBe(3);
    expect(options["permissionMode"]).toBe("default");
    expect(options["settingSources"]).toEqual(["project"]);
    expect(options["enableFileCheckpointing"]).toBe(true);
    // 子の env は選び直す: キーは渡し、親の Claude Code 用の変数・接続先の上書きは渡さない。
    const env = options["env"] as Record<string, string>;
    expect(env["ANTHROPIC_API_KEY"]).toBe(KEY);
    expect(env["CLAUDECODE"]).toBeUndefined();
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
    expect(env["CLAUDE_AGENT_SDK_CLIENT_APP"]).toBe("tailii-host/test");
    // 出力（hub への行）にキーは載らない。
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  test("keep_alive が届いても進捗・結果にはせず、最終結果で query を閉じる", async () => {
    let readPastResult = false;
    const { code, out, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      cliVersion: "2.1.334",
      async *onPrompt(_prompt, _canUseTool, input) {
        expect(input).not.toHaveProperty("uuid");
        yield { type: "keep_alive" };
        yield { type: "system", subtype: "task_started", task_id: "background-test" };
        yield { type: "keep_alive" };
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, session_id: CONV };
        readPastResult = true;
      },
    }, { ANTHROPIC_API_KEY: KEY });
    expect(code).toBe(0);
    expect(seen.closed).toBe(true);
    expect(readPastResult).toBe(false);
    expect(out.map((message) => message.t)).toEqual(["auth", "progress", "result"]);
    expect(out.at(-1)).toMatchObject({ subtype: "success", totalCostUsd: 0.01 });
  });

  test("Claude API Bot は利用者の permission mode を保ち、sandbox の有効化を上書きしない", async () => {
    const { code, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      async *onPrompt() { yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0 }; },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({
      permissionMode: "acceptEdits", tailiiBot: { token: "b".repeat(64), prompt: "Bot instructions" },
    }) });
    expect(code).toBe(0);
    expect(seen.options).toMatchObject({ permissionMode: "acceptEdits", settingSources: ["project"],
      systemPrompt: { append: "Bot instructions" } });
    const settings = JSON.parse((seen.options!["extraArgs"] as Record<string, string>)["settings"]!);
    expect(settings).toMatchObject({
      permissions: { allow: ["Bash(tailii-host tailii-bot *)"], deny: expect.any(Array) },
      sandbox: { filesystem: { denyRead: expect.any(Array), denyWrite: expect.any(Array) },
        network: { allowUnixSockets: expect.any(Array) } },
    });
    expect(settings).not.toHaveProperty("sandbox.enabled");
    expect(settings).not.toHaveProperty("sandbox.allowUnsandboxedCommands");
  });

  test.each([
    { resume: true, version: "2.1.341", flag: true },
    { resume: true, version: "2.1.340", flag: false },
    { resume: true, version: undefined, flag: false },
    { resume: false, version: "2.1.353", flag: false },
  ])("同梱 CLI $version の resume=$resume でアカウント切り替えフラグを選ぶ", async ({ resume, version, flag }) => {
    const { seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      ...(version === undefined ? {} : { bundledClaudeCodeVersion: version }),
      async *onPrompt() { yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0026 }; },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({
      resume, tailiiBot: { token: "b".repeat(64), prompt: "Bot instructions" },
    }) });
    expect(seen.options?.["resume"]).toBe(resume ? CONV : undefined);
    expect(seen.options?.["sessionId"]).toBe(resume ? undefined : CONV);
    const args = seen.options?.["extraArgs"] as Record<string, unknown>;
    expect(args["allow-account-switch"]).toBe(flag ? null : undefined);
    expect(args["system-prompt-snapshot"]).toBe("off");
    expect(args["settings"]).toEqual(expect.any(String));
  });

  test.each([true, false])("再開=%s の初期化エラーは認証切り替え案内だけを分類する", async (resume) => {
    const { code, out, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      onInitialize(stderr) {
        stderr("This session was started with " + KEY + ". To continue on the current");
        stderr(" sign-in, add --allow-account-switch (same session) or start a new session.");
        throw new Error(KEY);
      },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume }) });
    expect(code).toBe(5);
    expect(seen.prompts).toEqual([]);
    expect(out).toEqual([{ t: "error", code: "query_failed", ...(resume ? { failureKind: "account_switch_required" } : {}) }]);
  });

  test.each([
    { phase: "query", resume: true }, { phase: "init", resume: true }, { phase: "init", resume: false },
  ])("$phase の例外だけに固定文がある場合に再開=$resume で分類する", async ({ phase, resume }) => {
    const fail = () => { throw new Error(KEY + ACCOUNT_SWITCH_HINT); };
    const { code, out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      ...(phase === "query" ? { onQuery: fail } : { onInitialize: fail }),
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume }) });
    expect(code).toBe(5);
    expect(out).toEqual([{ t: "error", code: "query_failed", ...(resume ? { failureKind: "account_switch_required" } : {}) }]);
  });

  test("標準エラーに案内があっても構造化された自動モード失敗を優先する", async () => {
    const { out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      onInitialize(stderr) { stderr(KEY + ACCOUNT_SWITCH_HINT); },
      async *onPrompt() { yield UNCHECKED_RESULT; },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume: true }) });
    expect(out.at(-1)).toMatchObject({ t: "result", failureKind: "auto_mode_unchecked", terminalReason: "completed" });
  });

  test("SDK の失敗結果に同じ案内があれば、分類だけを送る", async () => {
    const { out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      async *onPrompt() {
        yield {
          type: "result", subtype: "error_during_execution", is_error: true,
          errors: [KEY + ". To continue on the current sign-in, add --allow-account-switch (same session)"],
        };
      },
    }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume: true }) });
    expect(out.at(-1)).toEqual({
      t: "result", subtype: "error_during_execution", isError: true, failureKind: "account_switch_required",
      terminalReason: null, totalCostUsd: null, numTurns: null, sessionId: null,
    });
  });

  test("外部 CLI が指定されていれば同梱版より優先する", async () => {
    const dir = mkdtempSync(join(tmpdir(), "api-agent-claude-"));
    const file = join(dir, "claude");
    try {
      writeFileSync(file, '#!/bin/sh\n[ "$1" = "--version" ] && echo "2.1.353 (Claude Code)"\n', { mode: 0o700 });
      const { seen } = await runWith({
        account: { apiKeySource: "ANTHROPIC_API_KEY" },
        bundledClaudeCodeVersion: "2.1.322",
        async *onPrompt() { yield { type: "result", subtype: "success", is_error: false }; },
      }, { ANTHROPIC_API_KEY: KEY }, { startLine: start({ resume: true, claudeExecutable: file }) });
      expect(seen.options).toMatchObject({
        pathToClaudeCodeExecutable: file,
        extraArgs: { "allow-account-switch": null },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("認証が想定外（サブスクのログイン）ならプロンプトを 1 つも送らずに終わる", async () => {
    const { code, out, seen } = await runWith({
      account: { subscriptionType: "Claude Ultra", apiProvider: "firstParty", email: "a@example.com" },
      async *onPrompt() { yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 1 }; },
    }, { ANTHROPIC_API_KEY: KEY });
    expect(code).toBe(3);
    expect(seen.prompts).toEqual([]);
    expect(out).toEqual([
      { t: "auth", ok: false, apiKeySource: null, apiProvider: "firstParty", cliVersion: "2.1.322" },
      { t: "error", code: "unexpected_auth" },
    ]);
    // アカウントのメールアドレス等は hub へ返さない。
    expect(JSON.stringify(out)).not.toContain("example.com");
  });

  test("キーが env に無ければ SDK を読まずに止める（ログインへ切り替えない）", async () => {
    let loaded = false;
    const lines = new Lines();
    lines.push(start());
    const out: WorkerToHub[] = [];
    const code = await runApiAgentWorker({ lines, env: {}, write: (m) => out.push(m), loadSdk: async () => { loaded = true; return null; } });
    expect(code).toBe(3);
    expect(loaded).toBe(false);
    expect(out.at(-1)).toEqual({ t: "error", code: "unexpected_auth" });
  });

  test("SDK が入っていなければ sdk_unavailable", async () => {
    const lines = new Lines();
    lines.push(start());
    const out: WorkerToHub[] = [];
    const code = await runApiAgentWorker({ lines, env: { ANTHROPIC_API_KEY: KEY }, write: (m) => out.push(m), loadSdk: async () => null });
    expect(code).toBe(4);
    expect(out).toEqual([{ t: "error", code: "sdk_unavailable" }]);
  });

  test("最初の行が start でなければ invalid_start", async () => {
    const lines = new Lines();
    lines.push(JSON.stringify({ t: "interrupt" }));
    const out: WorkerToHub[] = [];
    await runApiAgentWorker({ lines, env: { ANTHROPIC_API_KEY: KEY }, write: (m) => out.push(m), loadSdk: async () => null });
    expect(out).toEqual([{ t: "error", code: "invalid_start" }]);
  });

  test("canUseTool は hub へ問い合わせ、答え（allow / deny・updatedInput）を SDK へ返す", async () => {
    const decisions: unknown[] = [];
    const { out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      async *onPrompt(_prompt, canUseTool) {
        decisions.push(await canUseTool("Write", { file_path: "/tmp/a.txt", content: "hi" }));
        decisions.push(await canUseTool("AskUserQuestion", { questions: [{ question: "色は？" }] }));
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001 };
      },
    }, { ANTHROPIC_API_KEY: KEY }, {
      onWrite: (message, lines) => {
        if (message.t !== "permission_request") return;
        if (message.toolName === "Write") lines.push(JSON.stringify({ t: "permission_response", requestId: message.requestId, behavior: "deny", message: "やめて" }));
        else lines.push(JSON.stringify({ t: "permission_response", requestId: message.requestId, behavior: "allow", updatedInput: { questions: [], answers: { "色は？": "青" } } }));
      },
    });
    expect(out.filter((m) => m.t === "permission_request").map((m) => (m as { toolName: string }).toolName)).toEqual(["Write", "AskUserQuestion"]);
    expect(decisions).toEqual([
      { behavior: "deny", message: "やめて" },
      { behavior: "allow", updatedInput: { questions: [], answers: { "色は？": "青" } } },
    ]);
  });

  test("SDK が質問を取り消すと、開始済みの質問だけを同じ ID で閉じる", async () => {
    const { out } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      async *onPrompt(_prompt, canUseTool) {
        await expect(canUseTool("AskUserQuestion", {})).resolves.toMatchObject({ behavior: "deny" });
        await expect(canUseTool("AskUserQuestion", {})).resolves.toMatchObject({ behavior: "deny" });
        yield { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0 };
      },
    }, { ANTHROPIC_API_KEY: KEY }, {
      onWrite: (message, lines) => {
        if (message.t === "permission_request") lines.push(JSON.stringify({ t: "interrupt" }));
      },
    });
    const request = out.find((message) => message.t === "permission_request");
    expect(request).toBeDefined();
    expect(out.filter((message) => message.t.startsWith("permission_"))).toEqual([
      request,
      { t: "permission_cancelled", requestId: request?.requestId },
    ]);
    expect(decodeWorkerToHub(JSON.stringify({ t: "permission_cancelled", requestId: "request" })))
      .toEqual({ t: "permission_cancelled", requestId: "request" });
  });

  test("中断の指示は query.interrupt() へ渡す。失敗の結果の後に SDK が投げる例外は失敗にしない（実測）", async () => {
    const { code, out, seen } = await runWith({
      account: { apiKeySource: "ANTHROPIC_API_KEY" },
      throwAfterResult: true,
      async *onPrompt() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.0001276, terminal_reason: "aborted_streaming" };
      },
    }, { ANTHROPIC_API_KEY: KEY }, {
      onWrite: (message, lines) => { if (message.t === "auth") lines.push(JSON.stringify({ t: "interrupt" })); },
    });
    expect(code).toBe(0);
    expect(seen.interrupted).toBe(1);
    expect(out.at(-1)).toEqual({ t: "result", subtype: "error_during_execution", isError: true, totalCostUsd: 0.0001276, numTurns: null, sessionId: null, terminalReason: "aborted_streaming" });
    expect(out.some((m) => m.t === "error")).toBe(false);
  });
});

describe("workerProtocol", () => {
  test("start の検証: 会話 id・作業フォルダ・権限モード・予算の値域", () => {
    expect(decodeHubToWorker(start())).not.toBeNull();
    expect(decodeHubToWorker(start({ conversationId: "../etc" }))).toBeNull();
    expect(decodeHubToWorker(start({ cwd: "relative" }))).toBeNull();
    expect(decodeHubToWorker(start({ permissionMode: "bypassPermissions" as never }))).toBeNull();
    expect(decodeHubToWorker(start({ maxBudgetUsd: 0 }))).not.toBeNull();
    expect(decodeHubToWorker(start({ maxBudgetUsd: -1 }))).toBeNull();
    expect(decodeHubToWorker(start({ maxTurns: 0 }))).not.toBeNull();
    expect(decodeHubToWorker(start({ maxTurns: -1 }))).toBeNull();
    expect(decodeHubToWorker(start({ effort: "invalid" as never }))).toBeNull();
    expect(decodeHubToWorker(start({ claudeExecutable: "claude" }))).toBeNull();
    expect(decodeHubToWorker("not json")).toBeNull();
  });

  test("作業プロセス → hub の不正な行は捨てる", () => {
    expect(decodeWorkerToHub(JSON.stringify({ t: "error", code: "whatever" }))).toBeNull();
    expect(decodeWorkerToHub(JSON.stringify({ t: "result", subtype: "success" }))).toBeNull();
    expect(decodeWorkerToHub(JSON.stringify({ t: "permission_request", requestId: "r", toolName: "Bash", input: [] }))).toBeNull();
  });

  test("子プロセスの env は許可した変数だけ", () => {
    const env = apiAgentChildEnvironment({ HOME: "/h", PATH: "/bin", ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "t", NODE_OPTIONS: "--require x" });
    expect(env).toEqual({ HOME: "/h", PATH: "/bin", ANTHROPIC_API_KEY: KEY });
  });
});
