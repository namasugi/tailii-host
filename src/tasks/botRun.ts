import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { defaultApiAgentPreflight, defaultClaudeExecutable } from "../apiAgent/defaults.js";
import { apiAgentWorkerEnvironment, resolveApiAgentKey } from "../apiAgent/keyEnvironment.js";
import { roundUsd, type ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { acceptableAgentAuth } from "../apiAgent/worker.js";
import { loadAgentSdk, resolveInstalledClaude } from "../apiAgent/sdkLoader.js";
import { apiExecutionEnvironment, hostApiKey } from "../services/apiDelegateHostKeys.js";
import type { TailiiBot } from "../tailiiBot/types.js";
import { REVIEW_DEADLINE_MS } from "./types.js";

export type BotExecution = TailiiBot["execution"];
export type BotRunResult = { kind: "success"; text: string } | { kind: "failed" | "quota" | "cancelled" };
const READ_TOOLS = ["Read", "Grep", "Glob"];
const MAX_OUTPUT = 256 * 1024;

function readSettings() {
  const protectedPath = join(homedir(), ".tailii");
  return { disableAllHooks: true, autoMemoryEnabled: false, permissions: { deny: [
    `Read(/${protectedPath}/**)`,
  ] } };
}

function quotaError(text: string): boolean {
  return /rate.limit|quota.exhausted|usage.limit|usage limit|hit your limit|max_budget_usd/i.test(text);
}

function runProcess(executable: string, args: string[], prompt: string, cwd: string, signal: AbortSignal):
  Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(executable, args, { cwd, env: apiAgentWorkerEnvironment(process.env, {}),
      stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length + chunk.length > MAX_OUTPUT) child.kill("SIGKILL");
      else stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.slice(0, MAX_OUTPUT - stderr.length);
    });
    child.stdin.on("error", () => undefined);
    child.once("error", reject);
    child.once("close", (code) => resolve({ stdout, stderr, code }));
    child.stdin.end(prompt);
  });
}

interface BotRunOptions {
  execution: BotExecution;
  prompt: string;
  cwd?: string;
  signal: AbortSignal;
  ledger?: ApiAgentLedgerStore;
  maxBudgetUsd?: number;
  review?: true;
}

async function runApi(input: BotRunOptions & { cwd: string }): Promise<BotRunResult> {
  const { execution, prompt, cwd, signal, ledger } = input;
  if (execution.method !== "claude_api" || ledger === undefined || defaultApiAgentPreflight() !== null) return { kind: "failed" };
  const sdk = await loadAgentSdk();
  const key = await resolveApiAgentKey(execution.keySource, { hostApiKey, executionEnvironment: apiExecutionEnvironment });
  if (sdk === null || typeof key === "string") return { kind: "failed" };
  if (signal.aborted) return { kind: "cancelled" };
  const id = randomUUID();
  const usage = ledger.load(id);
  const turn = { id, taskId: `tailii-bot-${id}`, startedAt: Date.now(), status: "running" as const };
  usage.turns.push(turn);
  try { ledger.save(usage); }
  catch {
    usage.turns.pop();
    try { ledger.save(usage); } catch { /* 日次の集計から再試行される。 */ }
    return { kind: "failed" };
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let cost: number | undefined;
  let submitted = false;
  let startPrompt!: (accept: boolean) => void;
  const authorized = new Promise<boolean>((resolve) => { startPrompt = resolve; });
  let query: ReturnType<typeof sdk.query> | undefined;
  try {
    const maxBudgetUsd = Math.min(...[input.maxBudgetUsd, execution.budget?.turnUsd, execution.budget?.conversationUsd]
      .filter((value): value is number => value !== undefined && value > 0), Infinity);
    const executable = defaultClaudeExecutable();
    query = sdk.query({
      prompt: (async function* () {
        if (!(await authorized)) return;
        submitted = true;
        yield { type: "user", session_id: "", message: { role: "user", content: prompt }, parent_tool_use_id: null };
      })(),
      options: {
        cwd, model: execution.model, abortController: controller, persistSession: false,
        settingSources: [], strictMcpConfig: true, mcpServers: {}, permissionMode: "plan",
        tools: READ_TOOLS, allowedTools: READ_TOOLS, maxTurns: Math.min(execution.budget?.maxTurns || 12, 12), settings: { ...readSettings(), ...(input.review ? {} : { language: "Japanese" }) },
        extraArgs: { "safe-mode": null, "restricted": null },
        ...(executable === null ? {} : { pathToClaudeCodeExecutable: executable }),
        ...(Number.isFinite(maxBudgetUsd) ? { maxBudgetUsd } : {}),
        env: apiAgentWorkerEnvironment(process.env, key.secretEnv), stderr: () => undefined,
        canUseTool: async () => ({ behavior: "deny", message: "承認は行えません。" }),
      },
    });
    const initialized = await query.initializationResult();
    if (!acceptableAgentAuth(initialized.account) || signal.aborted) return { kind: signal.aborted ? "cancelled" : "failed" };
    startPrompt(true);
    for await (const message of query) {
      if (message["type"] !== "result") continue;
      const usd = message["total_cost_usd"];
      cost = typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
      const reply = message["result"];
      if (message["subtype"] === "success" && message["is_error"] !== true && typeof reply === "string") {
        return { kind: "success", text: reply };
      }
      const details = `${String(message["subtype"] ?? "")} ${typeof reply === "string" ? reply : ""}`;
      return { kind: quotaError(details) ? "quota" : "failed" };
    }
    return { kind: "failed" };
  } finally {
    startPrompt(false);
    signal.removeEventListener("abort", abort);
    try { query?.close?.(); } catch { /* 既に終了している。 */ }
    if (submitted) {
      usage.turns[0] = { ...turn, finishedAt: Date.now(),
        status: cost === undefined ? "unconfirmed" : "done", ...(cost === undefined ? {} : { costUsd: roundUsd(cost) }) };
    } else usage.turns.pop();
    try { ledger.save(usage); } catch { /* 日次の集計から再試行される。 */ }
  }
}

export async function runTailiiBotOnce(input: BotRunOptions): Promise<BotRunResult> {
  const { execution, prompt } = input;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(REVIEW_DEADLINE_MS)]);
  const scratch = await mkdtemp(join(tmpdir(), "tailii-bot-"));
  try {
    const requested = input.cwd === undefined ? undefined : normalize(input.cwd);
    const protectedPath = join(homedir(), ".tailii");
    const cwd = requested === undefined || requested === protectedPath || requested.startsWith(protectedPath + sep) ? scratch : requested;
    const model = execution.model === undefined ? [] : ["--model", execution.model];
    if (execution.method === "claude_api") return await runApi({ ...input, cwd, signal });
    if (execution.method === "claude") {
      const binary = resolveInstalledClaude();
      if (binary === null) return { kind: "failed" };
      const { stdout, stderr, code } = await runProcess(binary, ["-p", "--safe-mode", "--restricted",
        "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config",
        "--permission-mode", "plan", "--permission-prompts", "none", "--tools", READ_TOOLS.join(","),
        "--allowedTools", READ_TOOLS.join(","), "--settings", JSON.stringify(readSettings()), "--max-turns", "12",
        "--output-format", "json", ...model], prompt, cwd, signal);
      let result: { is_error?: boolean; result?: string } = {};
      try { result = JSON.parse(stdout) ?? {}; } catch { /* 判定できなければ失敗として扱う。 */ }
      if (code === 0 && result.is_error !== true && typeof result.result === "string") return { kind: "success", text: result.result };
      return { kind: quotaError(stderr + (result.result ?? "")) ? "quota" : "failed" };
    }
    // Codex のシェルには読み取り専用コマンドだけを公開する入口がない。外部と書き込みの道具は無効にし、文脈は事前に渡す。
    const output = join(scratch, "response");
    const { stderr, code } = await runProcess("codex", ["-a", "never", "exec", "--ignore-user-config", "--ignore-rules",
      "--disable", "hooks", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "skill_search",
      "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
      "--output-last-message", output, ...model, "-"], prompt, scratch, signal);
    if (code !== 0) return { kind: quotaError(stderr) ? "quota" : "failed" };
    return { kind: "success", text: (await readFile(output, "utf8")).slice(0, MAX_OUTPUT) };
  } catch {
    return { kind: input.signal.aborted ? "cancelled" : "failed" };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
