import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { codexTurnOptions, deliverableTaskText, isType, modelListOn, receiptOn, requestMode,
  sendCodexTurn, sendText, sessionAlive, startSession, validateModelChoice } from "../commands/chat/chatCommand.js";
import { loadBotConfig } from "../commands/chat/chatState.js";
import { ChatError, EXIT } from "../commands/chat/chatErrors.js";
import { connectEngine, EngineTimeoutError, type EngineConnection } from "../commands/chat/engineClient.js";
import { API_AGENT_ERROR_MESSAGES } from "../apiAgent/config.js";
import { standardize } from "../shared/paths.js";
import type { ApiAgentErrorCode, ApiAgentTurnOutcome } from "../protocol.js";
import type { StartedSession, TaskConversationPort, TaskStartContext, TaskStartResult } from "./driver.js";
import type { TaskFileState } from "./sessionProbe.js";
import { taskInstructions } from "./text.js";
import { taskCodexSandboxFor, type TaskLaunchRecord, type Task } from "./types.js";

const CONTINUE_TEXT = "続きから再開してください";
const TASK_CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

export interface TaskLiveSession {
  running: boolean;
  questionId?: string;
  apiError?: ApiAgentErrorCode;
  apiOutcome?: ApiAgentTurnOutcome;
  apiUnconfirmed?: number;
}

export interface TaskSessionMetadata {
  name: string;
  id: string;
  cwd: string;
}

interface ConversationOptions {
  connect?: (signal: AbortSignal) => Promise<EngineConnection>;
  metadata(name: string): Promise<TaskSessionMetadata | undefined>;
  probe(task: Readonly<Task>, signal: AbortSignal, busyOnly?: boolean): Promise<TaskFileState>;
  live(name: string): TaskLiveSession;
  interruptCodex(name: string): Promise<void>;
  usageWaiting?(name: string): Promise<boolean>;
  now?: () => number;
  text?: typeof deliverableTaskText;
}

function digest(taskId: string, number: number): string {
  return createHash("sha256").update(JSON.stringify([taskId, number])).digest("hex");
}

function taskSessionName(task: Readonly<Task>, generation: number): string {
  return `${task.createdBy === "bot" ? "s-cli" : "s-tsk"}${digest(task.id, generation).slice(0, 16)}`;
}

export function taskLaunchPlan(task: Readonly<Task>): TaskLaunchRecord {
  const previous = task.launch;
  if (!task.retryFromScratch && previous !== undefined && previous.phase !== "sent") return previous;
  const generation = previous === undefined ? (task.retryFromScratch && task.previousSessionIds?.length ? 2 : 1)
    : previous.generation + (task.retryFromScratch ? 1 : 0);
  const name = !task.retryFromScratch && task.sessionName
    ? task.sessionName : taskSessionName(task, generation);
  const continuing = !task.retryFromScratch && task.sessionId !== undefined;
  return {
    phase: continuing ? "started" : "starting", generation, name,
    promptKind: continuing ? "continue" : "initial", sendId: `tsk-${digest(task.id, task.attempt).slice(0, 24)}`,
  };
}

export function taskStartFailure(code: string, sending = false): TaskStartResult {
  if (code === "running_elsewhere" || code === "peer_running" || code === "held_externally" || code === "conversation_in_use") {
    return { kind: "attention", code: "held_externally" };
  }
  if (code === "delivery_unknown" || code === "needs_human" || (sending && code === "timeout")) {
    return { kind: "attention", code: "delivery_uncertain" };
  }
  if (code === "message_deleted" || code === "interrupted") return { kind: "cancelled" };
  if (code === "budget_exhausted" || code === "budget_reached") return { kind: "deferred", code: "budget_reached" };
  const retryable = ["start_timeout", "start_failed", "launch_failed", "no_session", "no_conversation_id", "tmux_error", "engine_unavailable", "hub_unavailable",
    "model_list_unavailable", "not_delivered", "conversation_ended", "session_ended", "session_alive_query_failed",
    "worker_failed", "timeout", "server_error", "overloaded", "overloaded_error", "connection_error", "network_error",
    "conversation_ended_before_start",
    "service_unavailable", "request_timeout", "rate_limited", "worktree_failed"].includes(code) || /^(?:http_)?5\d\d$/.test(code);
  return { kind: "failed", code, disposition: retryable ? "retryable" : "permanent" };
}

async function validateModel(engine: EngineConnection, task: Readonly<Task>, cwd: string): Promise<void> {
  const execution = task.execution;
  if (execution.method === "api_single") return;
  if (execution.method === "claude_api") {
    const id = randomUUID();
    const reply = await engine.request({
      type: "api_delegate_options_request", id, v: 2,
      claudeModels: { useHostApiKey: true, keySource: execution.keySource },
    }, isType("api_delegate_options_response", id), 20_000);
    const result = reply.type === "api_delegate_options_response" ? reply.claudeModels : undefined;
    if (result?.error !== undefined) {
      const code = result.error === "host_key_unavailable" ? "no_api_key" : result.error === "auth_failed" ? "unexpected_auth" : "model_list_unavailable";
      throw new ChatError(EXIT.usage, code, code);
    }
    if (result === undefined) throw new ChatError(EXIT.retryLater, "model_list_unavailable", "API 作業のモデル一覧を取得できない");
    if (!result.models.some(({ id }) => id === execution.model)) throw new ChatError(EXIT.usage, "unknown_model", "一覧にないモデル");
    return;
  }
  const agent = execution.method;
  const verified = await validateModelChoice({ connect: async () => engine, config: loadBotConfig, now: Date.now },
    false, agent, execution.model, execution.effort, cwd, () => modelListOn(engine, agent));
  if (!verified) throw new ChatError(EXIT.retryLater, "model_list_unavailable", "モデルの指定を照合できない");
}

async function taskCwd(engine: EngineConnection, task: Readonly<Task>, context: TaskStartContext): Promise<string> {
  if (task.inheritWorktreeFrom != null) {
    const inherited = await requireDirectory(context.inheritedWorktreePath, "worktree_missing");
    await validateModel(engine, task, inherited);
    return inherited;
  }
  let recorded: string | undefined;
  if (task.worktreePath !== undefined) {
    try { recorded = await requireDirectory(task.worktreePath, "worktree_missing"); }
    catch (error) {
      // 起動に失敗した新規の worktree は、アプリと同じ経路で巻き戻される。
      if (!task.createWorktree) throw error;
    }
  }
  const cwd = recorded ?? await requireDirectory(standardize(task.cwd), "invalid_cwd");
  // 恒久的なモデル不一致で使わない worktree を作る前に確かめる。
  await validateModel(engine, task, cwd);
  if (recorded !== undefined || !task.createWorktree) return cwd;
  const statusId = randomUUID();
  const branches = await engine.request({ type: "git_branch_list_request", v: 2, id: statusId, path: task.project.path },
    isType("git_branch_list_response", statusId), 12_000);
  if (branches.type !== "git_branch_list_response") throw new ChatError(EXIT.retryLater, "worktree_failed", "起点ブランチの照会に失敗");
  const baseBranch = branches.branches.find((branch) => branch.isCurrent)?.name;
  if (baseBranch === undefined) throw new ChatError(EXIT.usage, "worktree_base_missing", "現在のブランチを特定できない");
  const createId = randomUUID();
  const created = await engine.request({ type: "git_worktree_create_request", v: 2, id: createId, path: task.project.path, baseBranch },
    isType("git_worktree_create_response", createId), 150_000);
  if (created.type !== "git_worktree_create_response" || !created.ok || created.worktreePath === "") {
    throw new ChatError(EXIT.retryLater, "worktree_failed", "ワークツリーを作成できない");
  }
  return created.worktreePath;
}

async function requireDirectory(cwd: string | undefined, code: string): Promise<string> {
  if (cwd !== undefined) {
    try { if ((await stat(cwd)).isDirectory()) return cwd; }
    catch { /* フォルダが消えた場合も同じ理由で止める。 */ }
  }
  throw new ChatError(EXIT.usage, code, "作業フォルダを開けない");
}

function sessionRequest(task: Readonly<Task>, name: string, cwd: string, resumeSessionId?: string): Record<string, unknown> {
  const { method, model, permissionMode, effort } = task.execution;
  const base = { name, cwd, title: task.title, ...(resumeSessionId !== undefined ? { resumeSessionId, peerCheck: true } : {}) };
  switch (method) {
    case "claude_api": {
      const { method: _, ...apiAgent } = task.execution;
      return { ...base, agentType: "claude", executionRoute: "api", apiAgent };
    }
    case "claude": return { ...base, agentType: "claude", model, permissionMode, effort };
    case "codex": {
      const codexSandbox = task.reviewKind === undefined ? taskCodexSandboxFor(task, resumeSessionId) : "read-only";
      return { ...base, agentType: "codex", codexModel: model, ...(codexSandbox !== undefined ? { codexSandbox } : {}) };
    }
    case "api_single": throw new Error("API 単発には会話を作らない");
  }
}

/** hub の子 engine は親の実行元と同じ版を使う。hub の終了中に別の hub を起こさない。 */
export function connectTaskEngine(signal: AbortSignal): Promise<EngineConnection> {
  return connectEngine({ argv: [TASK_CLI, "engine"], signal, helloTimeoutMs: 10_000,
    env: { ...process.env, TAILII_ENGINE_OWNED_BY_HUB: "1" } });
}

export function makeTaskConversationPort(options: ConversationOptions): TaskConversationPort {
  const connect = options.connect ?? connectTaskEngine;
  const now = options.now ?? Date.now;
  return {
    async start(task, context) {
      let engine: EngineConnection | undefined;
      let sending = false;
      let launch = taskLaunchPlan(task);
      let session: StartedSession = {
        sessionId: task.sessionId, sessionName: task.sessionName, worktreePath: task.worktreePath,
      };
      const checkpoint = async (patch: Partial<TaskLaunchRecord>): Promise<void> => {
        launch = { ...launch, ...patch };
        if (!await context.checkpoint(launch, session)) throw new ChatError(EXIT.timeout, "checkpoint_closed", "起動の記録を確定できない");
      };
      try {
        engine = await connect(context.signal);
        let opened = false;
        if (launch.phase === "starting" && launch.requested) {
          const meta = await options.metadata(launch.name);
          if (meta !== undefined) {
            session = { ...session, sessionId: meta.id, sessionName: meta.name };
            await checkpoint({ phase: "started" });
          }
        }
        if (launch.phase === "starting") {
          const cwd = await taskCwd(engine, task, context);
          if (task.createWorktree || task.inheritWorktreeFrom != null) session.worktreePath = cwd;
          await checkpoint({});
          await checkpoint({ requested: true });
          context.signal.throwIfAborted();
          const request = sessionRequest(task, launch.name, cwd);
          if (task.reviewKind === "manager" && task.execution.method === "claude" && task.execution.model === undefined) {
            const models = await modelListOn(engine, "claude").catch(() => null);
            const light = models?.find(({ id }) => /(?:^|-)haiku(?:-|$)/i.test(id));
            if (light !== undefined) request.model = light.id;
          }
          const result = await startSession(engine, request);
          if (result.conversationId === null) return taskStartFailure("no_conversation_id");
          session = { ...session, sessionName: result.session, sessionId: result.conversationId,
            ...(session.worktreePath === undefined ? {} : { worktreePath: result.cwd ?? session.worktreePath }) };
          opened = true;
          await checkpoint({ phase: "started", name: result.session });
          if (task.execution.method === "codex") {
            const id = randomUUID();
            // 新規の loaded thread に題名を渡し、初回送信後の自動生成と競合させない。
            await engine.request({ type: "codex_thread_title_set", v: 2, id, threadId: result.conversationId, title: task.title },
              isType("codex_thread_title_set_result", id), 3_000).catch(() => {});
          }
        }
        const name = session.sessionName ?? launch.name;
        const sessionId = session.sessionId;
        if (sessionId === undefined) return taskStartFailure("no_conversation_id");
        const text = launch.text ?? await (options.text ?? deliverableTaskText)(
          launch.promptKind === "initial" ? [taskInstructions(task), task.reviewKind === undefined ? task.reviewInstruction : undefined].filter(Boolean).join("\n\n")
            : task.reviewInstruction ?? CONTINUE_TEXT, launch.sendId,
        );
        const received = async (): Promise<TaskStartResult> => {
          await checkpoint({ phase: "sent", turnAttempt: task.attempt });
          return { kind: "started", ...session };
        };
        let pending = false;
        if (launch.inputAtMs !== undefined) {
          // 受領を先に調べ、pending には同じ ID で合流する。記録が無い場合だけ本文も照合する。
          const receipt = await receiptOn(engine, name, launch.sendId).catch(() => "unavailable");
          if (receipt === "delivered") return await received();
          if (receipt === "deleted") return { kind: "cancelled" };
          if (receipt === "pending") pending = true;
          else if (receipt === "unknown") {
            const snapshot = await options.probe({ ...task, ...session, launch }, context.signal).catch(() => null);
            if (snapshot?.recorded === true) return await received();
            if (snapshot === null) return { kind: "attention", code: "delivery_uncertain", ...session };
          } else return { kind: "attention", code: "delivery_uncertain", ...session };
        }
        if (!pending && !opened && !await sessionAlive(engine, name, true)) {
          const meta = await options.metadata(name);
          const cwd = await requireDirectory(meta?.cwd ?? session.worktreePath ?? standardize(task.cwd),
            task.inheritWorktreeFrom != null ? "worktree_missing" : "invalid_cwd");
          await validateModel(engine, task, cwd);
          const resumed = await startSession(engine, sessionRequest(task, name, cwd, sessionId));
          if (resumed.conversationId !== sessionId) return { kind: "attention", code: "delivery_uncertain", ...session };
          session = { ...session, sessionName: resumed.session };
          await checkpoint({ phase: "started", name: resumed.session });
          opened = true;
        }
        if (!pending && options.live(launch.name).running) {
          // 受領済みでも同じ ID の保留中でもない入力を、動いている別のターンに割り込ませない。
          return { kind: "attention", code: "held_externally", ...session };
        }
        if (task.execution.method === "claude_api" && !pending && !opened) {
          const id = randomUUID();
          const { method: _, ...config } = task.execution;
          const configured = await engine.request({ type: "api_agent_configure", v: 2, id, session: launch.name, config },
            isType("api_agent_configure_result", id), 5_000);
          if (configured.type !== "api_agent_configure_result" || !configured.ok) {
            return taskStartFailure(configured.type === "api_agent_configure_result" ? configured.error ?? "worker_failed" : "worker_failed");
          }
        }
        if (!pending && !opened && task.reviewKind !== undefined && task.execution.method === "claude") {
          const mode = await requestMode(engine, name, null, 5_000);
          if (mode.type !== "mode_set_response" || mode.mode !== "plan") {
            return { kind: "failed", code: "review_requires_plan", disposition: "permanent" };
          }
        }
        await checkpoint({ inputAtMs: launch.inputAtMs ?? now(), text, turnAttempt: task.attempt });
        if (!context.beginDelivery()) return { kind: "requeue" };
        sending = true;
        if (task.execution.method === "codex") {
          const sandbox = taskCodexSandboxFor(task, task.sessionId === sessionId ? sessionId : undefined);
          const turnOptions = task.reviewKind === undefined ? codexTurnOptions(task.execution.permissionMode, sandbox ?? null) :
            { approvalPolicy: "never" as const, sandbox: "read-only" as const };
          await sendCodexTurn(engine, launch.name, launch.sendId, text, turnOptions, task.execution.effort);
        } else await sendText(engine, launch.name, launch.sendId, text);
        return await received();
      } catch (error) {
        if (context.signal.aborted) return sending ? { kind: "attention", code: "delivery_uncertain", ...session } : { kind: "requeue" };
        let code = error instanceof ChatError ? error.code : error instanceof EngineTimeoutError ? (sending ? "timeout" : "start_timeout")
          : sending ? "delivery_unknown" : "start_failed";
        if (code === "not_delivered" && task.execution.method === "claude_api" && session.sessionName !== undefined) {
          code = options.live(session.sessionName).apiError ?? code;
        }
        if (code === "launch_failed" && error instanceof Error) {
          for (const candidate of ["conversation_in_use", "held_externally", "no_api_key", "unexpected_auth", "sdk_unavailable"] as const) {
            if (error.message === API_AGENT_ERROR_MESSAGES[candidate]) code = candidate;
          }
          if (/作業フォルダが見つかりません|許可されていません/.test(error.message)) code = "invalid_cwd";
        }
        if (code === "checkpoint_closed") return sending ? { kind: "attention", code: "delivery_uncertain", ...session } : { kind: "requeue" };
        if (code === "conversation_ended_before_start" && task.execution.method === "codex" && launch.promptKind === "initial") {
          // App Server の最初の発話前に消えた thread。共有の送信分類で非配達が確定した場合だけ作り直せる。
          const generation = launch.generation + 1;
          session = { ...session, sessionName: undefined, sessionId: undefined };
          await checkpoint({ phase: "starting", generation, name: taskSessionName(task, generation),
            requested: undefined, inputAtMs: undefined, turnAttempt: undefined });
        }
        const result = taskStartFailure(code, sending);
        return result.kind === "attention" ? { ...result, ...session } : result;
      } finally {
        await engine?.close();
      }
    },
    async stop(task, signal) {
      const name = task.sessionName;
      if (name === undefined || (task.status === "starting" && task.launch?.inputAtMs === undefined)) return true;
      if (task.attention?.code === "held_externally") return true;
      let engine: EngineConnection | undefined;
      try {
        if (task.launch?.inputAtMs !== undefined && task.launch.phase !== "sent") {
          engine = await connect(signal);
          const receipt = await receiptOn(engine, name, task.launch.sendId);
          if (receipt === "pending" || receipt === "uncertain" || receipt === "blocked") {
            const id = randomUUID();
            const deleted = await engine.request({ type: "pending_message_delete", v: 2, id, session: name,
              clientMessageId: task.launch.sendId, kind: task.execution.method === "codex" ? "codex" : "chat" },
            isType("pending_message_delete_result", id), 2_000);
            if (deleted.type !== "pending_message_delete_result" || deleted.status === "failed") return false;
            if (deleted.status === "processing") return false;
          }
        }
        if (task.execution.method === "codex") await options.interruptCodex(name);
        else {
          engine ??= await connect(signal);
          const id = randomUUID();
          const usageWait = task.status === "deferred" && task.reason?.code === "usage_limit" && !options.live(name).running;
          const reply = await engine.request({ type: "pane_key_send", v: 2, id, session: name, key: usageWait ? "Escape" : "C-c" },
            isType("pane_key_send_result", id), 3_000);
          if (reply.type !== "pane_key_send_result" || !reply.ok) return false;
        }
        while (!signal.aborted) {
          if (!options.live(name).running &&
              (task.reason?.code !== "usage_limit" || await options.usageWaiting?.(name) === false) &&
              (task.execution.method !== "claude" || (await options.probe(task, signal, true)).state !== "busy")) return true;
          await delay(100, undefined, { signal });
        }
        return false;
      } finally {
        await engine?.close();
      }
    },
  };
}
