import { existsSync } from "node:fs";
import { tailiiBots } from "../tailiiBot/store.js";
import { isBotCliInvocation } from "../tailiiBot/service.js";
import { botCliTokenEnv, claudeBotPermissions, claudeBotSandboxPaths } from "../tailiiBot/runtime.js";
// apiAgent/worker.ts
// API 作業プロセスの本体（1 プロセス = 1 回の予算付き Agent SDK `query()`）。
//
// - API キーは自分の環境変数（ANTHROPIC_API_KEY）からだけ受け取り、SDK の子プロセスの env へ渡す。
//   引数・標準出力・ログへは出さない。
// - モデルを呼ぶ前に `initializationResult()` の認証元を確かめ、API キー以外（サブスクのログイン等）なら
//   プロンプトを送らずに終わる（実測 2026-11-11: キーありは apiKeySource="ANTHROPIC_API_KEY"、
//   ログインのみは apiKeySource 欄なし + subscriptionType あり）。
// - 承認・設問（canUseTool）は hub へ問い合わせ、答えが来るまで待つ。

import { randomUUID } from "node:crypto";
import { versionAtLeast } from "../shared/cliVersions.js";
import { installedClaudeVersion } from "./sdkStatus.js";
import { apiAgentChildEnvironment } from "./keyEnvironment.js";
import type { ApiAgentProgress } from "../protocol/messages.js";
import { progressFromSdkMessage, toolProgress } from "./progress.js";
import type { AgentSdkModule, AgentSdkQuery } from "./sdkLoader.js";
import {
  decodeHubToWorker,
  encodeWorkerLine,
  isApiAgentResetPrompt,
  supportsApiAgentSendNow,
  type WorkerPermissionResponse,
  type WorkerStartCommand,
  type WorkerToHub,
  type WorkerFailureKind,
} from "./workerProtocol.js";

export interface ApiAgentWorkerIo {
  /** hub からの行（改行なし）。終わり = hub が居なくなった。 */
  lines: AsyncIterable<string>;
  write: (message: WorkerToHub) => void;
  env: NodeJS.ProcessEnv;
  loadSdk: () => Promise<AgentSdkModule | null>;
  /** User-Agent に載せる識別子（`tailii-host/<版>`）。 */
  clientApp?: string;
}

/** モデルを呼ぶ前の認証判定。API キー（環境変数）・Anthropic 直結だけを通す。 */
export function acceptableAgentAuth(account: Record<string, unknown> | undefined): boolean {
  if (account === undefined) return false;
  const provider = account["apiProvider"];
  return account["apiKeySource"] === "ANTHROPIC_API_KEY" && (provider === undefined || provider === "firstParty");
}

/** SDK のエラー本文や認証値を使わず、構造化された分類だけを親へ渡す。 */
export function apiTaskFailureKind(error: unknown): WorkerFailureKind | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const value = error as Record<string, unknown>;
  if (value["type"] === "result" && isUncheckedAutoModeResult(value)) return "auto_mode_unchecked";
  const status = value["status"] ?? value["statusCode"];
  if (typeof status === "number" && status >= 500 && status <= 599) return "server_error";
  if (status === 401 || status === 403 || value["error"] === "authentication_failed") return "authentication_failed";
  if (status === 429 || value["error"] === "rate_limit") return "rate_limited";
  if (value["error"] === "server_error" || value["error"] === "overloaded_error") return "server_error";
  const cause = value["cause"];
  const code = value["code"] ?? (cause !== null && typeof cause === "object" ? (cause as Record<string, unknown>)["code"] : undefined);
  if (typeof code === "string" && ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "ENETUNREACH", "EAI_AGAIN"].includes(code)) {
    return "connection_error";
  }
  return undefined;
}

const ACCOUNT_SWITCH_HINT = "To continue on the current sign-in, add --allow-account-switch (same session)";

function hasAccountSwitchHint(value: unknown): boolean {
  return typeof value === "string" && value.includes(ACCOUNT_SWITCH_HINT);
}

function taskQueryFailed(failureKind: WorkerFailureKind | undefined): WorkerToHub {
  return { t: "error", code: "query_failed", ...(failureKind !== undefined ? { failureKind } : {}) };
}

/** Claude Code 2.1.337 は未確認の拒否を、結果の errors に固定マーカーを足して失敗へ昇格する。 */
function isUncheckedAutoModeResult(message: Record<string, unknown>): boolean {
  if (message["is_error"] !== true ||
    (message["subtype"] !== "success" && message["subtype"] !== "error_during_execution")) return false;
  const errors = message["errors"];
  const denials = message["permission_denials"];
  return Array.isArray(errors) && errors.some((error) => typeof error === "string" && error.endsWith(" [auto_mode_unchecked]")) &&
    Array.isArray(denials) && denials.some((denial: unknown) => {
      if (typeof denial !== "object" || denial === null || !("auto_mode_unchecked" in denial)) return false;
      return typeof denial.auto_mode_unchecked === "string" && denial.auto_mode_unchecked.length > 0;
    });
}

class InputQueue implements AsyncIterable<Record<string, unknown>> {
  private readonly items: Record<string, unknown>[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  push(text: string, id?: string, steer = id !== undefined): void {
    if (this.closed) return;
    this.items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "",
      ...(id !== undefined ? { uuid: id } : {}), ...(steer ? { priority: "now", origin: { kind: "human" } } : {}) });
    this.wake?.();
  }
  close(): string[] {
    const discarded = this.items.flatMap((item) => typeof item["uuid"] === "string" ? [item["uuid"]] : []);
    this.closed = true; this.items.length = 0; this.wake?.();
    return discarded;
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
    while (true) {
      while (this.items.length > 0) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
  }
}

export async function runApiAgentWorker(io: ApiAgentWorkerIo): Promise<number> {
  const iterator = io.lines[Symbol.asyncIterator]();
  const first = await iterator.next();
  const start = first.done === true ? null : decodeHubToWorker(first.value);
  if (start === null || start.t !== "start") {
    io.write({ t: "error", code: "invalid_start" });
    return 2;
  }
  if (!io.env["ANTHROPIC_API_KEY"]) {
    // hub はキー無しで起動しない。念のためここでも止める（ログインへ切り替えない）。
    io.write({ t: "auth", ok: false, apiKeySource: null, apiProvider: null, cliVersion: null });
    io.write({ t: "error", code: "unexpected_auth" });
    return 3;
  }
  const sdk = await io.loadSdk();
  if (sdk === null) {
    io.write({ t: "error", code: "sdk_unavailable" });
    return 4;
  }
  return runTurn(sdk, start, iterator, io);
}

async function runTurn(
  sdk: AgentSdkModule,
  start: WorkerStartCommand,
  iterator: AsyncIterator<string>,
  io: ApiAgentWorkerIo,
): Promise<number> {
  const input = new InputQueue();
  const waiting = new Map<string, (response: WorkerPermissionResponse) => void>();
  const pendingProgress = new Map<string, ApiAgentProgress>();
  let lastProgress = "";
  const publishProgress = (progress: ApiAgentProgress): void => {
    const pending = [...pendingProgress.values()];
    const next = pending.find((item) => item.phase === "question") ?? pending[0] ?? progress;
    const fingerprint = JSON.stringify(next);
    if (fingerprint === lastProgress) return;
    lastProgress = fingerprint;
    io.write({ t: "progress", progress: next });
  };
  const claudeVersion = start.resume
    ? (start.claudeExecutable === undefined ? sdk.bundledClaudeCodeVersion ?? null : installedClaudeVersion(start.claudeExecutable))
    : null;
  const extraArgs: Record<string, string | null> = {};
  if (start.tailiiBot) extraArgs["system-prompt-snapshot"] = "off";
  if (start.tailiiBot || existsSync(tailiiBots.root)) {
    extraArgs.settings = JSON.stringify({
      permissions: claudeBotPermissions(start.tailiiBot !== undefined),
      sandbox: claudeBotSandboxPaths(start.tailiiBot !== undefined),
    });
  }
  if (versionAtLeast(claudeVersion, "2.1.341") === true) {
    extraArgs["allow-account-switch"] = null;
  }

  let accountSwitchRequired = false;
  let stderrTail = "";
  const captureStderr = (chunk: string): void => {
    if (!start.resume || accountSwitchRequired) return;
    const text = stderrTail + chunk;
    accountSwitchRequired = hasAccountSwitchHint(text);
    // SDK のコールバック境界をまたぐ固定文だけを検出する。生の標準エラーは外へ渡さない。
    stderrTail = accountSwitchRequired ? "" : text.slice(-(ACCOUNT_SWITCH_HINT.length - 1));
  };

  const queryFailureKind = (error: unknown): WorkerFailureKind | undefined => {
    const knownFailure = apiTaskFailureKind(error);
    if (knownFailure !== undefined) return knownFailure;
    if (start.resume && (accountSwitchRequired || hasAccountSwitchHint(error instanceof Error ? error.message : error))) {
      return "account_switch_required";
    }
    return undefined;
  };

  let query: AgentSdkQuery;
  try {
    query = sdk.query({
      prompt: input,
      options: {
        cwd: start.cwd,
        model: start.model,
        permissionMode: start.permissionMode,
        includePartialMessages: true,
        ...(start.effort !== undefined ? { effort: start.effort } : {}),
        ...(start.maxTurns > 0 ? { maxTurns: start.maxTurns } : {}),
        ...(start.maxBudgetUsd > 0 ? { maxBudgetUsd: start.maxBudgetUsd } : {}),
        settingSources: start.settingSources,
        systemPrompt: { type: "preset", preset: "claude_code", ...(start.tailiiBot ? { append: start.tailiiBot.prompt } : {}) },
        ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
        tools: { type: "preset", preset: "claude_code" },
        env: { ...apiAgentChildEnvironment(io.env, io.clientApp), TAILII_CONVERSATION: start.conversationId, ...(start.tailiiBot ? { [botCliTokenEnv]: start.tailiiBot.token } : {}) },
        // ファイルの控えを残す（端末へ戻した後も /rewind でコードを巻き戻せる。既定では SDK のターンが
        // 「No code restore」になる。実測 2026-11-11）。
        enableFileCheckpointing: true,
        ...(start.resume ? { resume: start.conversationId } : { sessionId: start.conversationId }),
        ...(start.claudeExecutable !== undefined ? { pathToClaudeCodeExecutable: start.claudeExecutable } : {}),
        stderr: captureStderr,
        canUseTool: (toolName: string, toolInput: Record<string, unknown>, options: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            if (start.tailiiBot && toolName === "Bash" && isBotCliInvocation(toolInput["command"], start.tailiiBot.token, "claude")) {
              resolve({ behavior: "allow", updatedInput: toolInput });
              return;
            }
            const requestId = randomUUID();
            const onAbort = (): void => {
              const wasWaiting = waiting.delete(requestId);
              if (wasWaiting && toolName === "AskUserQuestion") {
                io.write({ t: "permission_cancelled", requestId });
              }
              pendingProgress.delete(requestId);
              publishProgress({ phase: "thinking" });
              resolve({ behavior: "deny", message: "中止されました。" });
            };
            if (options.signal.aborted) { onAbort(); return; }
            options.signal.addEventListener("abort", onAbort, { once: true });
            waiting.set(requestId, (response) => {
              options.signal.removeEventListener("abort", onAbort);
              waiting.delete(requestId);
              pendingProgress.delete(requestId);
              publishProgress(response.behavior === "allow" ? toolProgress("tool", toolName) : { phase: "thinking" });
              resolve(response.behavior === "allow"
                ? { behavior: "allow", updatedInput: response.updatedInput ?? toolInput }
                : { behavior: "deny", message: response.message ?? "利用者が拒否しました。" });
            });
            pendingProgress.set(requestId, toolProgress(toolName === "AskUserQuestion" ? "question" : "approval", toolName));
            publishProgress({ phase: "thinking" });
            io.write({ t: "permission_request", requestId, toolName, input: toolInput });
          }),
      },
    });
  } catch (error) {
    io.write(taskQueryFailed(queryFailureKind(error)));
    return 5;
  }

  let interrupted = false;
  let accepting = false;
  let sendNowSupported = false;
  const pendingSteers = new Set<string>();
  const acceptedSteers = new Set<string>();
  const returnUnapplied = (ids: Iterable<string>): void => {
    for (const id of ids) {
      if (!pendingSteers.delete(id)) continue;
      io.write({ t: "steer_result", id, status: "not_applied" });
    }
  };
  let interruptWork: Promise<void> | null = null;
  const interrupt = (): void => {
    if (interrupted) return;
    interrupted = true;
    accepting = false;
    returnUnapplied(input.close());
    const hasSteers = pendingSteers.size > 0;
    interruptWork = query.interrupt().then((receipt) => {
      if (hasSteers) {
        // 通常の interrupt は CLI の未読キューを残す。receipt で未読と確認できた分だけ返し、
        // query を閉じて Stop の後に追加指示が勝手に実行されるのを防ぐ。
        if (typeof receipt === "object" && receipt !== null && "still_queued" in receipt && Array.isArray(receipt.still_queued)) {
          const queued = receipt.still_queued.filter((id): id is string => typeof id === "string" && pendingSteers.has(id));
          returnUnapplied(queued);
        }
        query.close?.();
      }
    }).catch(() => { if (hasSteers) query.close?.(); });
  };
  // hub からの後続の指示（承認の答え・中断）。hub が居なくなったら中断する。
  const control = (async () => {
    while (true) {
      const next = await iterator.next();
      if (next.done === true) break;
      const command = decodeHubToWorker(next.value);
      if (command === null) continue;
      if (command.t === "permission_response") waiting.get(command.requestId)?.(command);
      else if (command.t === "interrupt") interrupt();
      else if (command.t === "steer") {
        if (acceptedSteers.has(command.id)) {
          io.write({ t: "steer_result", id: command.id, status: "accepted" });
        } else if (Date.now() >= command.expiresAtMs) {
          io.write({ t: "steer_result", id: command.id, status: "expired" });
        } else if (!accepting || interrupted) {
          io.write({ t: "steer_result", id: command.id, status: "not_running" });
        } else if (!sendNowSupported || waiting.size > 0 || isApiAgentResetPrompt(command.prompt)) {
          io.write({ t: "steer_result", id: command.id, status: "blocked" });
        } else {
          acceptedSteers.add(command.id);
          pendingSteers.add(command.id);
          input.push(command.prompt, command.id);
          io.write({ t: "steer_result", id: command.id, status: "accepted" });
        }
      }
    }
    if (!interrupted) {
      interrupt();
    }
  })();
  void control;

  let init: Awaited<ReturnType<AgentSdkQuery["initializationResult"]>>;
  try {
    init = await query.initializationResult();
  } catch (error) {
    io.write(taskQueryFailed(queryFailureKind(error)));
    input.close();
    query.close?.();
    return 5;
  }
  const account = init.account;
  const ok = acceptableAgentAuth(account);
  sendNowSupported = supportsApiAgentSendNow(init.claude_code_version ?? null);
  io.write({
    t: "auth", ok,
    apiKeySource: typeof account?.["apiKeySource"] === "string" ? account["apiKeySource"] as string : null,
    apiProvider: typeof account?.["apiProvider"] === "string" ? account["apiProvider"] as string : null,
    cliVersion: typeof init.claude_code_version === "string" ? init.claude_code_version : null,
  });
  if (!ok) {
    // プロンプトは 1 つも送っていない（モデルは呼ばれない）。
    io.write({ t: "error", code: "unexpected_auth" });
    input.close();
    query.close?.();
    return 3;
  }
  if (interrupted) {
    input.close();
    query.close?.();
    io.write({ t: "result", subtype: "interrupted_before_start", isError: true, totalCostUsd: null, numTurns: 0, sessionId: null, terminalReason: "aborted_before_prompt" });
    return 0;
  }

  input.push(start.prompt, start.promptId, false);
  accepting = true;
  publishProgress({ phase: "thinking" });
  const reportQueryFailure = (failureKind: WorkerFailureKind | undefined): void => {
    if (!interrupted && failureKind === "account_switch_required") returnUnapplied(pendingSteers);
    io.write(taskQueryFailed(failureKind));
  };
  let sawResult = false;
  let lastFailure: WorkerFailureKind | undefined;
  try {
    for await (const message of query) {
      if (message["type"] === "assistant" && "error" in message) lastFailure = apiTaskFailureKind(message);
      const progress = progressFromSdkMessage(message);
      if (progress !== null) publishProgress(progress);
      if (message["type"] !== "result") continue;
      const answered = Array.isArray(message["user_message_uuids"]) ? message["user_message_uuids"] : [message["user_message_uuid"]];
      for (const id of answered) if (typeof id === "string") pendingSteers.delete(id);
      const subtype = typeof message["subtype"] === "string" ? message["subtype"] : "unknown";
      const errors = message["errors"];
      const accountHint = start.resume && (accountSwitchRequired || (Array.isArray(errors) && errors.some(hasAccountSwitchHint)));
      const failureKind = message["is_error"] !== true ? undefined
        : apiTaskFailureKind(message) ?? lastFailure ?? (accountHint ? "account_switch_required" : undefined);
      const terminalReason = failureKind !== "account_switch_required" && typeof message["terminal_reason"] === "string"
        ? message["terminal_reason"] : null;
      const stop = failureKind === "auto_mode_unchecked" || failureKind === "account_switch_required";
      // 即時反映は同じターンに合流する場合と、現在の応答を中断して次のターンになる場合がある。
      // 追加した UUID を回答した結果まで、同じ query（同じ金額上限）のまま読み続ける。
      if (!interrupted && !stop && pendingSteers.size > 0 && (subtype === "success" || subtype === "error_max_turns" ||
        (subtype === "error_during_execution" && terminalReason?.startsWith("aborted_") === true))) continue;
      accepting = false;
      // 2.1.337 の結果は取り込んだ追加 UUID を返す。元の発話に UUID がなくても、
      // 未確認の操作で終了するときは、それまでの結果に現れなかった追加指示を戻す。
      if (interrupted) await interruptWork;
      else if (stop || Array.isArray(message["user_message_uuids"]) || typeof message["user_message_uuid"] === "string") {
        returnUnapplied([...pendingSteers]);
      }
      sawResult = true;
      io.write({
        t: "result",
        subtype,
        isError: message["is_error"] === true,
        totalCostUsd: typeof message["total_cost_usd"] === "number" && Number.isFinite(message["total_cost_usd"])
          ? message["total_cost_usd"] : null,
        numTurns: typeof message["num_turns"] === "number" ? message["num_turns"] : null,
        sessionId: typeof message["session_id"] === "string" ? message["session_id"] : null,
        terminalReason,
        ...(failureKind !== undefined ? { failureKind } : {}),
      });
      // 追加 UUID への回答が揃ったら終える（結果の後に来る提案などは待たない）。
      break;
    }
    if (!sawResult && accountSwitchRequired && !interrupted) reportQueryFailure("account_switch_required");
  } catch (error) {
    // 失敗の結果（中断・予算到達）の後、SDK は「error result を返した」として例外を投げる（実測）。
    // 結果を受け取れていればそれが正。受け取れていなければ失敗として返す。
    if (!sawResult) reportQueryFailure(queryFailureKind(error));
  } finally {
    accepting = false;
    for (const resolve of waiting.values()) resolve({ t: "permission_response", requestId: "", behavior: "deny", message: "ターンが終わりました。" });
    // 異常終了でも、作業プロセスの入力列に残っていた追加指示は SDK に渡っていない。
    returnUnapplied(input.close());
    query.close?.();
  }
  return sawResult ? 0 : 5;
}

/** stdin を行単位で読む（作業プロセスの実体用）。 */
export async function* readLines(stream: NodeJS.ReadableStream): AsyncIterable<string> {
  let buffer = "";
  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.length > 0) yield line;
    }
  }
  if (buffer.length > 0) yield buffer;
}

export function writeWorkerMessage(stream: NodeJS.WritableStream, message: WorkerToHub): void {
  stream.write(encodeWorkerLine(message));
}
