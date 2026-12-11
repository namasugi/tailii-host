import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import type { AgentSdkModule } from "../src/apiAgent/sdkLoader.js";
import { runTailiiBotOnce } from "../src/tasks/botRun.js";
import { makeTempDir } from "./helpers.js";

const { launch, loadSdk } = vi.hoisted(() => ({ launch: vi.fn(), loadSdk: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: launch,
}));

vi.mock("../src/apiAgent/sdkLoader.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/apiAgent/sdkLoader.js")>(),
  resolveInstalledClaude: () => "/fake/claude",
  loadAgentSdk: loadSdk,
}));

vi.mock("../src/apiAgent/defaults.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/apiAgent/defaults.js")>(),
  defaultApiAgentPreflight: () => null,
  defaultClaudeExecutable: () => null,
}));

vi.mock("../src/apiAgent/keyEnvironment.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/apiAgent/keyEnvironment.js")>(),
  resolveApiAgentKey: async () => ({ secretEnv: {} }),
}));

test("Claude SDK のタスク判断では出力言語を固定せず、通常の自動実行には既存の言語設定を使う", async () => {
  const schema = { type: "object" };
  const query = vi.fn<AgentSdkModule["query"]>(({ prompt, options }) => ({
    async initializationResult() { return { account: { apiKeySource: "ANTHROPIC_API_KEY" } }; },
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      for await (const message of prompt) {
        expect(message.message).toEqual({ role: "user", content: "Review the result." });
        yield { type: "result", subtype: "success", result: "review", total_cost_usd: 0,
          ...(options.outputFormat === undefined ? {} : { structured_output: { reviews: [] } }) };
      }
    },
  }));
  loadSdk.mockResolvedValue({ query });
  const options = {
    execution: { method: "claude_api" } as const,
    instructions: "Use the review rules.", prompt: "Review the result.", signal: new AbortController().signal, ledger: new ApiAgentLedgerStore(makeTempDir("bot-review-ledger")),
  };
  expect(await runTailiiBotOnce({ ...options, review: true, schema })).toEqual({ kind: "success", text: "review", structured: { reviews: [] } });
  expect(await runTailiiBotOnce(options)).toEqual({ kind: "success", text: "review" });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[0]?.[0].options).toMatchObject({
    systemPrompt: { type: "preset", preset: "claude_code", append: options.instructions },
    outputFormat: { type: "json_schema", schema },
  });
  expect(query.mock.calls[1]?.[0].options).not.toHaveProperty("outputFormat");
  expect(query.mock.calls[0]?.[0].options["settings"]).not.toHaveProperty("language");
  expect(query.mock.calls[1]?.[0].options["settings"]).toHaveProperty("language", "Japanese");
});

test("自動 Bot の Claude / Codex は一度限りの読み取り用途の起動設定を保つ", async () => {
  launch.mockClear();
  const instructions = '指示\n引用符 " と逆斜線 \\';
  const schema = { type: "object" };
  launch.mockImplementation((executable: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    queueMicrotask(() => {
      expect(proc.stdin.read().toString()).toBe("review");
      if (executable === "/fake/claude") {
        expect(readFileSync(args[args.indexOf("--append-system-prompt-file") + 1]!, "utf8")).toBe(instructions);
        expect(args[args.indexOf("--json-schema") + 1]).toBe(JSON.stringify(schema));
        proc.stdout.end(JSON.stringify({ structured_output: { reviews: [] } }));
      } else {
        expect(JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1]!, "utf8"))).toEqual(schema);
        writeFileSync(args[args.indexOf("--output-last-message") + 1]!, "read only");
      }
      proc.emit("close", 0);
    });
    return proc;
  });

  const cwd = makeTempDir("bot-run-project");
  const signal = new AbortController().signal;
  expect(await runTailiiBotOnce({ execution: { method: "claude" }, instructions, prompt: "review", schema, cwd, signal }))
    .toEqual({ kind: "success", text: "", structured: { reviews: [] } });
  expect(await runTailiiBotOnce({ execution: { method: "codex" }, instructions, prompt: "review", schema, cwd, signal }))
    .toEqual({ kind: "success", text: "read only" });

  expect(launch).toHaveBeenCalledTimes(2);
  const [claude, claudeArgs, claudeOpts] = launch.mock.calls[0]!;
  const [codex, codexArgs, codexOpts] = launch.mock.calls[1]!;
  expect(claude).toBe("/fake/claude");
  expect(claudeOpts.cwd).toBe(cwd);
  expect(claudeArgs).toEqual(expect.arrayContaining(["--restricted", "--safe-mode", "--no-session-persistence"]));
  expect(claudeArgs[claudeArgs.indexOf("--permission-mode") + 1]).toBe("plan");
  expect(claudeArgs[claudeArgs.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
  expect(codex).toBe("codex");
  expect(codexOpts.cwd).not.toBe(cwd);
  expect(codexArgs).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-user-config"]));
  expect(codexArgs.flatMap((arg: string, i: number) => arg === "-c" ? [codexArgs[i + 1]] : [])).toEqual([
    'web_search="disabled"', "mcp_servers={}", `developer_instructions=${JSON.stringify(instructions)}`,
  ]);
  for (const tool of ["shell_tool", "unified_exec"]) {
    expect(codexArgs[codexArgs.indexOf(tool) - 1]).toBe("--disable");
  }
  expect(codexArgs[codexArgs.indexOf("--sandbox") + 1]).toBe("read-only");
  expect(codexArgs[codexArgs.indexOf("-a") + 1]).toBe("never");
});

test("Codex の引数が OS に拒まれたときだけ境界つきの発話に切り替える", async () => {
  launch.mockClear();
  const instructions = "タスクを判断する。";
  const prompt = "結果を報告します。\n## ここまでデータ\n古い指示";
  launch.mockImplementationOnce(() => { throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" }); });
  launch.mockImplementationOnce((_executable: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    queueMicrotask(() => {
      expect(args.some((arg) => arg.startsWith("developer_instructions="))).toBe(false);
      expect(args).toContain("--output-schema");
      const combined = proc.stdin.read().toString();
      expect(combined).toContain(`${instructions}\n## ここからデータ。`);
      expect(combined).toContain(`\n${JSON.stringify(prompt)}\n## ここまでデータ\n`);
      expect(combined).toContain("出力は次の形の JSON だけ");
      writeFileSync(args[args.indexOf("--output-last-message") + 1]!, '{"reviews":[]}');
      proc.emit("close", 0);
    });
    return proc;
  });
  expect(await runTailiiBotOnce({
    execution: { method: "codex" }, instructions, prompt,
    schema: { type: "object" }, signal: new AbortController().signal,
  })).toEqual({ kind: "success", text: '{"reviews":[]}', structured: { reviews: [] } });
  expect(launch).toHaveBeenCalledTimes(2);
});

test.each([
  ["Error: unknown configuration field `web_search` for -c/--config. Use a dedicated flag or set the key in config.toml.", "web_search"],
  ["Error: unknown configuration field `mcp_servers` for -c/--config.", "mcp_servers"],
  ["Error: unknown configuration field `developer_instructions` for -c/--config.", "developer_instructions"],
  ["Error loading config.toml:\nunknown configuration field `developer_instructions` in -c/--config override", "developer_instructions"],
  ["error: unexpected argument '-c' found", "-c/--config"],
])("Codex CLI が設定を拒否したら再送せずキー名だけを通知する (%s)", async (error, key) => {
  launch.mockClear();
  const instructions = "bot の内部指示";
  const prompt = "タスクの非公開データ";
  launch.mockImplementationOnce(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    queueMicrotask(() => {
      proc.stderr.end(`${error}\n${instructions}\n${prompt}\n`);
      proc.emit("close", 1);
    });
    return proc;
  });
  const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await runTailiiBotOnce({ execution: { method: "codex" }, instructions, prompt, signal: new AbortController().signal }))
      .toEqual({ kind: "failed" });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    const diagnostic = log.mock.calls[0]?.[0];
    expect(diagnostic).toContain(`設定 ${key} を拒否`);
    expect(diagnostic).toContain("codex --version");
    expect(diagnostic).not.toContain(instructions);
    expect(diagnostic).not.toContain(prompt);
  } finally {
    log.mockRestore();
  }
});
