import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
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
  const query = vi.fn<AgentSdkModule["query"]>(({ prompt }) => ({
    async initializationResult() { return { account: { apiKeySource: "ANTHROPIC_API_KEY" } }; },
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      for await (const _message of prompt) {
        yield { type: "result", subtype: "success", result: "review", total_cost_usd: 0 };
      }
    },
  }));
  loadSdk.mockResolvedValue({ query });
  const options = {
    execution: { method: "claude_api" } as const,
    prompt: "Review the result.", signal: new AbortController().signal, ledger: new ApiAgentLedgerStore(makeTempDir("bot-review-ledger")),
  };
  expect(await runTailiiBotOnce({ ...options, review: true })).toEqual({ kind: "success", text: "review" });
  expect(await runTailiiBotOnce(options)).toEqual({ kind: "success", text: "review" });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[0]?.[0].options["settings"]).not.toHaveProperty("language");
  expect(query.mock.calls[1]?.[0].options["settings"]).toHaveProperty("language", "Japanese");
});

test("自動 Bot の Claude / Codex は一度限りの読み取り用途の起動設定を保つ", async () => {
  launch.mockImplementation((executable: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    queueMicrotask(() => {
      if (executable === "/fake/claude") proc.stdout.end(JSON.stringify({ result: "read only" }));
      else writeFileSync(args[args.indexOf("--output-last-message") + 1]!, "read only");
      proc.emit("close", 0);
    });
    return proc;
  });

  const cwd = makeTempDir("bot-run-project");
  const signal = new AbortController().signal;
  expect(await runTailiiBotOnce({ execution: { method: "claude" }, prompt: "review", cwd, signal }))
    .toEqual({ kind: "success", text: "read only" });
  expect(await runTailiiBotOnce({ execution: { method: "codex" }, prompt: "review", cwd, signal }))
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
  for (const tool of ["shell_tool", "unified_exec"]) {
    expect(codexArgs[codexArgs.indexOf(tool) - 1]).toBe("--disable");
  }
  expect(codexArgs[codexArgs.indexOf("--sandbox") + 1]).toBe("read-only");
  expect(codexArgs[codexArgs.indexOf("-a") + 1]).toBe("never");
});
