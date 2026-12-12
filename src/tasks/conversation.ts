import { CODEX_START_REJECTED, CODEX_START_UNCERTAIN, CODEX_TERMINAL_FAILED } from "../codex/threadStart.js";
import { autoMergeCheckFailure, mergeCheckError, mergePrompt, type MergeOptions } from "../hub/worktreeMerge.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { alignPermissionMode, codexTurnOptions, deliverableTaskText, isType, modelListOn, receiptOn, requestMode,
  sendCodexTurn, sendText, sessionAlive, startSession, validateModelChoice } from "../commands/chat/chatCommand.js";
import { loadBotConfig } from "../commands/chat/chatState.js";
import { ChatError, EXIT } from "../commands/chat/chatErrors.js";
import { connectEngine, EngineTimeoutError, type EngineConnection } from "../commands/chat/engineClient.js";
import { API_AGENT_ERROR_MESSAGES } from "../apiAgent/config.js";
import { canResumeTaskBotProvider, taskExecutionBotError, taskExecutionBotTokenEnv, type TaskExecutionBotContext } from "../tailiiBot/runtime.js";
import { tailiiBots } from "../tailiiBot/store.js";
import { gitMergeCheck, gitWorktreeCreate, gitWorktreeReopenBase, isTailiiSessionLock, isTailiiWorktreePath, resolveManagedWorktree, resolveManagedWorktreeForCwd,
  worktreesDirectory } from "../services/gitService.js";
import { canonicalPath, isInsideBase, missingWorktreeFallback, standardize } from "../shared/paths.js";
import { probeFileOpen } from "../shared/processFile.js";
import type { ApiAgentErrorCode, ApiAgentTurnOutcome } from "../protocol.js";
import type { StartedSession, TaskConversationPort, TaskStartContext, TaskStartResult } from "./driver.js";
import type { TaskFileState } from "./sessionProbe.js";
import { reviewCardsInstructions, taskLaunchInstructions } from "./text.js";
import { taskCodexSandboxFor, type TaskLaunchRecord, type TaskMergeFailure, type Task } from "./types.js";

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
  method?: Exclude<Task["execution"]["method"], "api_single">;
}

interface ConversationOptions {
  connect?: (signal: AbortSignal, executionBotToken?: string) => Promise<EngineConnection>;
  authorizeExecutionBot?(taskId: string, session: string, provider: TaskExecutionBotContext["provider"]):
    { token: string; revoke(): void };
  metadata(name: string): Promise<TaskSessionMetadata | undefined>;
  codexStartReply?(name: string, operationId: string): { threadId: string; cwd: string } | undefined;
  probe(task: Readonly<Task>, signal: AbortSignal, busyOnly?: boolean): Promise<TaskFileState>;
  live(name: string): TaskLiveSession;
  completionOccupied?(name: string | undefined, id: string | undefined): boolean;
  probeRolloutOpen?: typeof probeFileOpen;
  interruptCodex(name: string): Promise<void>;
  captureTaskInterrupt?(name: string, sessionId: string): (() => Promise<boolean>) | undefined;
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

export function taskUsageResumeLaunch(task: Task, failedAtMs: unknown, now: number): TaskLaunchRecord {
  const previous = task.launch;
  const launch = taskLaunchPlan({ ...task, retryFromScratch: undefined,
    launch: previous === undefined ? undefined : { ...previous, phase: "sent" } });
  return { ...launch, codexUsageFailedAtMs: typeof failedAtMs === "number" ? failedAtMs : now };
}

export function taskStartFailure(code: string, sending = false): TaskStartResult {
  if (code === "running_elsewhere" || code === "peer_running" || code === "held_externally" || code === "conversation_in_use") {
    return { kind: "attention", code: "held_externally" };
  }
  if (code === CODEX_START_UNCERTAIN) return { kind: "attention", code };
  if (code === "delivery_unknown" || code === "needs_human" || (sending && code === "timeout")) {
    return { kind: "attention", code: "delivery_uncertain" };
  }
  if (code === "message_deleted" || code === "interrupted") return { kind: "cancelled" };
  if (code === "budget_exhausted" || code === "budget_reached") return { kind: "deferred", code: "budget_reached" };
  const retryable = [CODEX_START_REJECTED, CODEX_TERMINAL_FAILED, "bot_context_unavailable", "start_timeout", "start_failed", "launch_failed", "no_session", "no_conversation_id", "tmux_error", "engine_unavailable", "hub_unavailable",
    "model_list_unavailable", "not_delivered", "conversation_ended", "session_ended", "session_alive_query_failed",
    "worker_failed", "timeout", "server_error", "overloaded", "overloaded_error", "connection_error", "network_error",
    "conversation_ended_before_start", "permission_mode_change_failed",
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
  // Codex の工数とモデルの組は、Plan の設定を反映した実際のターンの開始直前に照合する。
  const startupEffort = agent === "codex" ? undefined : execution.effort;
  const verified = await validateModelChoice({ connect: async () => engine, config: loadBotConfig, now: Date.now },
    false, agent, execution.model, startupEffort, cwd, () => modelListOn(engine, agent));
  if (!verified) throw new ChatError(EXIT.retryLater, "model_list_unavailable", "モデルの指定を照合できない");
}

async function taskCwd(
  engine: EngineConnection, task: Readonly<Task>, context: TaskStartContext, metadata: ConversationOptions["metadata"],
): Promise<string> {
  if (task.inheritWorktreeFrom != null) {
    let inheritancePath = context.inheritedWorktreePath;
    const source = context.inheritedWorktreeTask;
    if (source?.sessionName !== undefined && source.sessionId !== undefined) {
      const meta = await metadata(source.sessionName);
      if (meta !== undefined) inheritancePath = meta.id === source.sessionId
        ? await taskWorktreeForConversationCwd(source, meta.cwd) : undefined;
    }
    const inherited = await requireDirectory(inheritancePath, "worktree_missing");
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

/** 会話で確定した cwd から、同じリポジトリの登録済み worktree だけをタスクの引き継ぎ先にする。 */
export async function taskWorktreeForConversationCwd(task: Readonly<Task>, cwd: string): Promise<string | undefined> {
  if (task.project.kind !== "git" || !isTailiiWorktreePath(cwd)) return undefined;
  const managed = await resolveManagedWorktreeForCwd(cwd);
  return managed !== null && !managed.missing && canonicalPath(managed.mainRoot) === canonicalPath(task.project.path)
    ? managed.entry.path : undefined;
}

export async function taskRecordedConversationCwd(
  task: Readonly<Task>, metadata: ConversationOptions["metadata"], requireMetadata = false,
): Promise<string | undefined> {
  if (task.sessionName === undefined || task.sessionId === undefined) return undefined;
  const meta = await metadata(task.sessionName);
  if (meta === undefined ? requireMetadata : meta.id !== task.sessionId) return undefined;
  const recorded = meta?.cwd ?? task.worktreePath ?? task.cwd;
  return isAbsolute(recorded) ? recorded : undefined;
}

export async function taskConversationCwd(
  task: Readonly<Task>, metadata: ConversationOptions["metadata"], requireMetadata = false,
): Promise<string | undefined> {
  const recorded = await taskRecordedConversationCwd(task, metadata, requireMetadata);
  if (recorded === undefined) return undefined;
  const cwd = missingWorktreeFallback(recorded) ?? recorded;
  return stat(cwd).then((entry) => entry.isDirectory() ? cwd : undefined).catch(() => undefined);
}

async function moveReopenedSession(
  name: string, sessionId: string, cwd: string, target: string, engine: EngineConnection,
  metadata: ConversationOptions["metadata"], signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const id = randomUUID();
  const moved = await engine.request({
    type: "session_workdir_change", v: 2, id, session: name, cwd: target, expectedCwd: cwd, expectedConversationId: sessionId,
  }, isType("session_workdir_change_result", id), 120_000);
  if (moved.type !== "session_workdir_change_result" || !moved.ok || moved.cwd === undefined ||
      canonicalPath(moved.cwd) !== canonicalPath(target)) {
    throw new ChatError(EXIT.usage, "worktree_move_failed", "会話を差し戻し先の作業フォルダへ移動できない");
  }
  const updated = await metadata(name);
  if (updated?.id !== sessionId || canonicalPath(updated.cwd) !== canonicalPath(target)) {
    throw new ChatError(EXIT.usage, "worktree_move_failed", "会話が差し戻し先の作業フォルダになったことを確認できない");
  }
}

async function prepareReopenDirectory(
  task: Readonly<Task>, plan: NonNullable<Task["reopenWorktree"]>, name: string, sessionId: string, engine: EngineConnection,
  metadata: ConversationOptions["metadata"], signal: AbortSignal,
): Promise<{ cwd: string; worktreePath?: string }> {
  const { id: requestId } = plan;
  if (!/^[0-9a-f]{32}$/.test(requestId)) throw new ChatError(EXIT.usage, "worktree_reopen_unavailable", "ワークツリーの依頼 ID が不正");
  const meta = await metadata(name);
  if (meta?.id !== sessionId) throw new ChatError(EXIT.usage, "worktree_move_failed", "元の会話を確認できない");
  const cwd = missingWorktreeFallback(meta.cwd) ?? meta.cwd;
  const expectedSource = missingWorktreeFallback(plan.cwd) ?? plan.cwd;
  const sourceMatches = canonicalPath(cwd) === canonicalPath(expectedSource);
  const project = task.project.path;
  if (plan.mergedTarget === "main") {
    if (canonicalPath(meta.cwd) === canonicalPath(project)) return { cwd: project };
    if (!sourceMatches) throw new ChatError(EXIT.usage, "worktree_move_failed", "差し戻しを指定した作業フォルダが変わりました");
    await moveReopenedSession(name, sessionId, cwd, project, engine, metadata, signal);
    return { cwd: project };
  }
  const plannedPath = join(worktreesDirectory(project), `reopen-${requestId}`);
  // 移動の応答を取りこぼしたときは、既に同じ依頼の場所に着いていればそのまま進む。
  if (isInsideBase(canonicalPath(cwd), canonicalPath(plannedPath))) {
    const worktree = await resolveManagedWorktreeForCwd(cwd);
    if (worktree !== null && !worktree.missing && canonicalPath(worktree.entry.path) === canonicalPath(plannedPath)
        && canonicalPath(worktree.mainRoot) === canonicalPath(project)
        && worktree.entry.branch === `worktree-reopen-${requestId}` && isTailiiSessionLock(worktree.entry)) {
      return { cwd, worktreePath: worktree.entry.path };
    }
  }
  let worktreePath: string;
  const registered = await resolveManagedWorktree(plannedPath);
  const sourceWorktree = plan.mergedTarget === "worktree" ? await taskWorktreeForConversationCwd(task, cwd) : undefined;
  if (registered !== null) {
    const actualWorktree = await taskWorktreeForConversationCwd(task, registered.entry.path);
    if (!sourceMatches || registered.missing ||
        registered.entry.branch !== `worktree-reopen-${requestId}` || registered.entry.head !== plan.commit ||
        !isTailiiSessionLock(registered.entry) || actualWorktree === undefined ||
        canonicalPath(actualWorktree) !== canonicalPath(registered.entry.path)) {
      throw new ChatError(EXIT.usage, "worktree_move_failed", "作成済みのワークツリーまたは移動元を確認できない");
    }
    worktreePath = registered.entry.path;
  } else {
    const base = sourceMatches ? await gitWorktreeReopenBase(sourceWorktree === undefined ? cwd : project, project) : undefined;
    if (base?.branch !== plan.branch || base.commit !== plan.commit) {
      throw new ChatError(EXIT.usage, "worktree_base_changed", "差し戻しを指定した作業フォルダまたはブランチが変わりました");
    }
    signal.throwIfAborted();
    const result = await gitWorktreeCreate(project, plan.commit, requestId, plan.branch);
    if (!result.ok) throw new ChatError(EXIT.retryLater, "worktree_failed", "差し戻し先のワークツリーを作成できない");
    worktreePath = result.worktreePath;
  }
  const withinWorktree = join(worktreePath, relative(canonicalPath(sourceWorktree ?? project), canonicalPath(cwd)));
  const safeSubfolder = isInsideBase(canonicalPath(withinWorktree), canonicalPath(worktreePath))
    && await stat(withinWorktree).then((entry) => entry.isDirectory()).catch(() => false);
  const target = safeSubfolder ? withinWorktree : worktreePath;
  await moveReopenedSession(name, sessionId, cwd, target, engine, metadata, signal);
  return { cwd: target, worktreePath };
}

function sessionRequest(task: Readonly<Task>, name: string, cwd: string, resumeSessionId?: string): Record<string, unknown> {
  const { method, model, permissionMode, effort } = task.execution;
  const base = { name, cwd, title: task.title, ...(resumeSessionId !== undefined ? { resumeSessionId, peerCheck: true } : {}),
    ...(task.reviewKind === undefined && task.executionBotId !== undefined ? { tailiiBotId: task.executionBotId } : {}) };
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
export function connectTaskEngine(signal: AbortSignal, executionBotToken?: string): Promise<EngineConnection> {
  return connectEngine({ argv: [TASK_CLI, "engine"], signal, helloTimeoutMs: 10_000,
    env: { ...process.env, TAILII_ENGINE_OWNED_BY_HUB: "1", [taskExecutionBotTokenEnv]: executionBotToken } });
}

function verifyExecutionBot(botId: string, provider: TaskExecutionBotContext["provider"], sessionId?: string): boolean {
  const error = taskExecutionBotError(botId, provider);
  if (error !== undefined) throw new ChatError(EXIT.usage, error, error);
  if (sessionId === undefined) return true;
  const linked = tailiiBots.conversation(sessionId);
  if (linked?.botId !== botId || !canResumeTaskBotProvider(linked.provider, provider)) {
    throw new ChatError(EXIT.usage, "session_bot_conflict", "タスクに登録したボットと会話の設定が一致しない");
  }
  return linked.provider === provider;
}

export async function deliverTaskMerge(
  task: Readonly<Task>, intent: MergeOptions & { sourceHead?: string; targetHead?: string; commitTemplate?: string }, deliveryId: string,
  metadata: ConversationOptions["metadata"], authorizeExecutionBot?: ConversationOptions["authorizeExecutionBot"],
  mergeOwner?: Parameters<typeof gitMergeCheck>[2],
): Promise<(TaskMergeFailure & { uncertain?: boolean }) | undefined> {
  const name = task.sessionName;
  const conversationId = task.sessionId;
  if (name === undefined || conversationId === undefined || task.execution.method === "api_single") return { error: "merge_session_changed" };
  let engine: EngineConnection | undefined;
  let botAuthorization: ReturnType<NonNullable<ConversationOptions["authorizeExecutionBot"]>> | undefined;
  let sending = false;
  try {
    const cwd = await taskConversationCwd(task, metadata);
    const automatic = task.result?.merge?.auto === true;
    if (cwd === undefined) return { error: automatic ? "merge_session_unavailable" : "worktree_missing" };
    if (automatic && task.manualCompletionWorktree !== undefined &&
        await taskWorktreeForConversationCwd(task, cwd) !== task.manualCompletionWorktree) return { error: "merge_session_changed" };
    const check = await gitMergeCheck(cwd, intent.target, mergeOwner);
    const failure = automatic ? autoMergeCheckFailure(check, intent.onConflict) : undefined;
    if (failure !== undefined) return failure;
    if ("error" in check) return { error: check.error };
    const error = check.busy === undefined ? mergeCheckError(check) : undefined;
    if (error !== undefined) return { error };
    if (canonicalPath(task.project.path) !== check.repoRoot ||
        (intent.sourceHead !== undefined && intent.sourceHead !== check.sourceHead) ||
        (check.busy === undefined && intent.allowTargetAdvance !== true && intent.targetHead !== undefined &&
          intent.targetHead !== check.targetHead)) return { error: "merge_check_stale" };
    const botId = task.reviewKind === undefined ? task.executionBotId : undefined;
    const provider = task.execution.method;
    const providerMatches = botId === undefined || verifyExecutionBot(botId, provider, conversationId);
    if (botId !== undefined) {
      botAuthorization = authorizeExecutionBot?.(task.id, name, provider);
      if (botAuthorization === undefined) return { error: "bot_context_not_found" };
    }
    engine = await connectTaskEngine(AbortSignal.timeout(145_000), botAuthorization?.token);
    if (await sessionAlive(engine, name, true)) {
      if (!providerMatches) return { error: "merge_session_changed" };
    } else {
      const reopened = await startSession(engine, sessionRequest(task, name, cwd, conversationId));
      if (reopened.conversationId !== conversationId || reopened.session !== name ||
          (botId !== undefined && !verifyExecutionBot(botId, provider, conversationId))) return { error: "merge_session_changed" };
    }
    const target = { expectedConversationId: conversationId, expectedCwd: cwd };
    const text = mergePrompt({ ...check, targetHead: intent.targetHead ?? check.targetHead }, {
      target: check.target, method: intent.method, onConflict: intent.onConflict, endAfter: intent.endAfter,
      allowTargetAdvance: intent.allowTargetAdvance,
    }, intent.commitTemplate);
    sending = true;
    if (task.execution.method === "codex") {
      const turnOptions = codexTurnOptions(task.execution.permissionMode, taskCodexSandboxFor(task, conversationId) ?? null);
      await sendCodexTurn(engine, name, deliveryId, text, turnOptions, task.execution.effort, target);
    } else {
      await sendText(engine, name, deliveryId, text, target);
    }
    return undefined;
  } catch (error) {
    const code = error instanceof ChatError ? error.code : "merge_delivery_failed";
    if (code === "bad_effort" || code === "effort_needs_model" || code === "model_list_unavailable") return { error: code };
    const uncertain = sending && !["not_delivered", "task_delivery_target_changed", "held_externally"].includes(code);
    return { error: task.result?.merge?.auto === true && !sending ? "merge_session_unavailable" : code, uncertain };
  } finally {
    await engine?.close().catch(() => {});
    botAuthorization?.revoke();
  }
}

export interface TaskReviewCardsConversation {
  session: string;
  conversationId: string;
  cwd: string;
  method: Exclude<Task["execution"]["method"], "api_single">;
}

export interface TaskReviewCardsSubmission extends TaskReviewCardsConversation {
  deliveryId: string;
  text: string;
  turnOptions?: ReturnType<typeof codexTurnOptions>;
  effort?: string;
}

export async function openTaskReviewCardsConversation(
  task: Readonly<Task>, metadata: ConversationOptions["metadata"],
  occupied: NonNullable<ConversationOptions["completionOccupied"]>,
  authorizeExecutionBot?: ConversationOptions["authorizeExecutionBot"],
): Promise<TaskReviewCardsConversation | { error: string }> {
  const { sessionName: session, sessionId: conversationId, execution: { method } } = task;
  const unavailable = { error: "review_cards_session_unavailable" };
  const busy = { error: "review_cards_session_busy" };
  if (session === undefined || conversationId === undefined || method === "api_single") return unavailable;
  if (occupied(session, conversationId)) return busy;
  let engine: EngineConnection | undefined;
  let authorization: ReturnType<NonNullable<ConversationOptions["authorizeExecutionBot"]>> | undefined;
  try {
    const cwd = await taskConversationCwd(task, metadata);
    const current = await metadata(session);
    if (cwd === undefined || (current !== undefined && (current.id !== conversationId || current.method !== method))) {
      return unavailable;
    }
    const botId = task.executionBotId;
    if (botId !== undefined) {
      authorization = authorizeExecutionBot?.(task.id, session, method);
      if (authorization === undefined) return unavailable;
    }
    engine = await connectTaskEngine(AbortSignal.timeout(35_000), authorization?.token);
    if (!await sessionAlive(engine, session, true)) {
      if (occupied(session, conversationId)) return busy;
      const reopened = await startSession(engine, sessionRequest(task, session, cwd, conversationId));
      if (reopened.conversationId !== conversationId || reopened.session !== session) return unavailable;
    }
    if (botId !== undefined && !verifyExecutionBot(botId, method, conversationId)) return unavailable;
    return { session, conversationId, cwd, method };
  } catch {
    return unavailable;
  } finally {
    await engine?.close().catch(() => {});
    authorization?.revoke();
  }
}

export async function deliverTaskReviewCards(
  task: Readonly<Task>, deliveryId: string, metadata: ConversationOptions["metadata"],
  occupied: NonNullable<ConversationOptions["completionOccupied"]>,
  submit: (request: TaskReviewCardsSubmission) => Promise<string | undefined>,
  authorizeExecutionBot?: ConversationOptions["authorizeExecutionBot"],
): Promise<string | undefined> {
  const target = await openTaskReviewCardsConversation(task, metadata, occupied, authorizeExecutionBot);
  if ("error" in target) return target.error;
  const execution = task.execution;
  const turnOptions = execution.method === "codex" ?
    codexTurnOptions(execution.permissionMode, taskCodexSandboxFor(task, target.conversationId) ?? null) : undefined;
  return submit({ ...target, deliveryId, turnOptions, effort: execution.effort,
    text: "このタスクではすでに作業が終わっています。作業内容をもとに確認カードを作ってください。修正作業は行わず、カードを作るための確認だけを行ってください。\n\n" +
      reviewCardsInstructions(target.session) });
}

export async function endMergedConversation(
  name: string, conversationId: string, cwd: string, metadata: ConversationOptions["metadata"],
): Promise<boolean> {
  const engine = await connectTaskEngine(AbortSignal.timeout(30_000));
  try {
    const current = await metadata(name);
    if (current?.id !== conversationId || canonicalPath(current.cwd) !== canonicalPath(cwd)) return false;
    const id = randomUUID();
    const response = await engine.request({ type: "session_kill", v: 2, id, name }, isType("session_list_response", id), 20_000);
    if (response.type !== "session_list_response") throw new Error("取り込み済み会話を終了できませんでした。");
    return response.worktreeRemoved === true;
  } finally {
    await engine.close();
  }
}

export function makeTaskConversationPort(options: ConversationOptions): TaskConversationPort {
  const connect = options.connect ?? connectTaskEngine;
  const now = options.now ?? Date.now;
  return {
    async start(task, context) {
      let engine: EngineConnection | undefined;
      let botAuthorization: ReturnType<NonNullable<ConversationOptions["authorizeExecutionBot"]>> | undefined;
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
        const botId = task.reviewKind === undefined ? task.executionBotId : undefined;
        const provider = task.execution.method;
        if (botId !== undefined && provider === "api_single") return taskStartFailure("execution_bot_requires_conversation");
        if (botId !== undefined && provider !== "api_single") {
          const name = launch.phase === "starting" ? launch.name : session.sessionName ?? launch.name;
          botAuthorization = options.authorizeExecutionBot?.(task.id, name, provider);
          if (botAuthorization === undefined) return taskStartFailure("bot_context_not_found");
        }
        engine = await connect(context.signal, botAuthorization?.token);
        let opened = false;
        const codexStartId = launch.sendId;
        let recoveredCodex: { cwd: string; threadId: string } | undefined;
        if (launch.phase === "starting" && launch.requested) {
          const meta = await options.metadata(launch.name);
          if (provider === "codex") {
            const reply = options.codexStartReply?.(launch.name, codexStartId);
            if (reply === undefined || (meta !== undefined && (meta.method !== "codex" || meta.name !== launch.name ||
              meta.id !== reply.threadId || canonicalPath(meta.cwd) !== canonicalPath(reply.cwd)))) {
              // 台帳のこの試行と一致する作成応答がない。別会話の採用も新規作成も行わない。
              return taskStartFailure(CODEX_START_UNCERTAIN);
            }
            recoveredCodex = reply;
          }
          if (meta !== undefined) {
            session = { ...session, sessionId: meta.id, sessionName: meta.name };
            await checkpoint({ phase: "started" });
          }
        }
        if (launch.phase === "starting") {
          if (botId !== undefined && provider !== "api_single") verifyExecutionBot(botId, provider);
          const cwd = recoveredCodex?.cwd ?? await taskCwd(engine, task, context, options.metadata);
          if (recoveredCodex === undefined) {
            session.worktreePath = task.createWorktree || task.inheritWorktreeFrom != null
              ? cwd : await taskWorktreeForConversationCwd(task, cwd) ?? session.worktreePath;
            await checkpoint({});
          }
          await checkpoint({ requested: true });
          context.signal.throwIfAborted();
          const request = sessionRequest(task, launch.name, cwd);
          if (provider === "codex") request.codexStartId = codexStartId;
          if (recoveredCodex !== undefined) request.codexRecoverThreadId = recoveredCodex.threadId;
          if (task.reviewKind === "manager" && task.execution.method === "claude" && task.execution.model === undefined) {
            const models = await modelListOn(engine, "claude").catch(() => null);
            const light = models?.find(({ id }) => /(?:^|-)haiku(?:-|$)/i.test(id));
            if (light !== undefined) request.model = light.id;
          }
          const result = await startSession(engine, request);
          if (result.conversationId === null) return taskStartFailure(provider === "codex" ? CODEX_START_UNCERTAIN : "no_conversation_id");
          if (recoveredCodex !== undefined && result.conversationId !== recoveredCodex.threadId) {
            return taskStartFailure(CODEX_START_UNCERTAIN);
          }
          session = { ...session, sessionName: result.session, sessionId: result.conversationId,
            ...(session.worktreePath === undefined ? {} : { worktreePath: result.cwd ?? session.worktreePath }) };
          opened = true;
          await checkpoint({ phase: "started", name: result.session });
          if (task.execution.method === "codex") {
            const id = randomUUID();
            // 新規の loaded thread にタスクのタイトルを渡し、初回送信後の自動生成と競合させない。
            await engine.request({ type: "codex_thread_title_set", v: 2, id, threadId: result.conversationId, title: task.title },
              isType("codex_thread_title_set_result", id), 3_000).catch(() => {});
          }
        }
        const name = session.sessionName ?? launch.name;
        const sessionId = session.sessionId;
        if (sessionId === undefined) return taskStartFailure("no_conversation_id");
        const pinnedRecovery = task.returnedToHold === true && task.reopenWorktree === undefined;
        const recoveryTree = !pinnedRecovery || task.worktreePath === undefined
          ? undefined : await taskWorktreeForConversationCwd(task, task.worktreePath);
        const recoveryCwd = async (): Promise<string | undefined> => {
          const cwd = await taskRecordedConversationCwd({ ...task, sessionName: name, sessionId }, options.metadata);
          return cwd !== undefined && await taskWorktreeForConversationCwd(task, cwd) === recoveryTree ? cwd : undefined;
        };
        if (pinnedRecovery && (recoveryTree === undefined || await recoveryCwd() === undefined)) {
          return { kind: "failed", code: recoveryTree === undefined ? "worktree_missing" : "task_delivery_target_changed", disposition: "permanent" };
        }
        if (!opened) {
          const meta = await options.metadata(name);
          if (meta !== undefined && meta.id !== sessionId) return { kind: "attention", code: "held_externally", ...session };
        }
        const text = launch.text ?? await (options.text ?? deliverableTaskText)(taskLaunchInstructions(task, launch), launch.sendId);
        const received = async (): Promise<TaskStartResult> => {
          await checkpoint({ phase: "sent", turnAttempt: task.attempt });
          return { kind: "started", ...session };
        };
        let pending = false;
        let snapshot: TaskFileState | null = null;
        /** 止まっていた会話をこの試行で開き直した（API 作業はタスクの設定を当て直す）。 */
        let reopened = false;
        let reopenCwd: string | undefined;
        const prepareReopen = async (plan: NonNullable<Task["reopenWorktree"]>): Promise<string> => {
          const prepared = await prepareReopenDirectory(task, plan, name, sessionId, engine!, options.metadata, context.signal);
          session.worktreePath = prepared.worktreePath;
          await checkpoint({});
          return prepared.cwd;
        };
        if (launch.inputAtMs !== undefined) {
          // 受領を先に調べ、pending には同じ ID で合流する。記録が無い場合だけ本文も照合する。
          const receipt = await receiptOn(engine, name, launch.sendId).catch(() => "unavailable");
          if (receipt === "delivered") return await received();
          if (receipt === "deleted") return { kind: "cancelled" };
          if (receipt === "pending") pending = true;
          else if (receipt === "unknown") {
            snapshot = await options.probe({ ...task, ...session, launch }, context.signal).catch(() => null);
            if (snapshot?.recorded === true) return await received();
            if (snapshot === null) return { kind: "attention", code: "delivery_uncertain", ...session };
          } else return { kind: "attention", code: "delivery_uncertain", ...session };
        }
        if (!pending && launch.codexUsageFailedAtMs !== undefined) {
          snapshot ??= await options.probe({ ...task, ...session, launch }, context.signal).catch(() => null);
          if (!snapshot?.exists) return { kind: "attention", code: "delivery_uncertain", ...session };
          if ((snapshot.latestUserAtMs ?? 0) > launch.codexUsageFailedAtMs) {
            return { kind: "attention", code: "held_externally", ...session };
          }
        }
        if (!pending && !opened) {
          const providerMatches = botId === undefined || provider === "api_single" || verifyExecutionBot(botId, provider, sessionId);
          const alive = await sessionAlive(engine, name, true);
          // 引き継ぎ先で開いている会話へは送らない。閉じていれば登録済みの実行方法で開き直す。
          if (alive && !providerMatches) return { kind: "attention", code: "held_externally", ...session };
          const canFollowCwd = launch.promptKind === "continue";
          if (!alive || canFollowCwd) {
            const recordedMeta = await options.metadata(name);
            if (recordedMeta !== undefined && recordedMeta.id !== sessionId) {
              return { kind: "attention", code: "held_externally", ...session };
            }
            const meta = recordedMeta;
            if (!alive) {
              const recordedCwd = meta?.cwd ?? session.worktreePath ?? standardize(task.cwd);
              const fallback = !pinnedRecovery && launch.codexUsageFailedAtMs === undefined && (canFollowCwd || task.reopenWorktree !== undefined)
                ? missingWorktreeFallback(recordedCwd) : null;
              // 閉じた会話のログを移してから、差し戻し先で同じ会話を再開する。
              if (task.reopenWorktree?.mergedTarget !== undefined) reopenCwd = await prepareReopen(task.reopenWorktree);
              const cwd = await requireDirectory(reopenCwd ?? fallback ?? recordedCwd,
                task.inheritWorktreeFrom != null ? "worktree_missing" : "invalid_cwd");
              await validateModel(engine, task, cwd);
              const resumed = await startSession(engine, sessionRequest(task, name, cwd, sessionId));
              if (resumed.conversationId !== sessionId) return { kind: "attention", code: "delivery_uncertain", ...session };
              session = { ...session, sessionName: resumed.session };
              if (canFollowCwd && reopenCwd === undefined) {
                session.worktreePath = await taskWorktreeForConversationCwd(task, resumed.cwd ?? cwd);
              }
              await checkpoint({ phase: "started", name: resumed.session });
              opened = true;
              reopened = true;
            } else if (meta !== undefined) {
              session.worktreePath = await taskWorktreeForConversationCwd(task, meta.cwd);
            }
          }
        }
        if (!pending && botId !== undefined && provider !== "api_single" && !verifyExecutionBot(botId, provider, sessionId)) {
          return { kind: "attention", code: "held_externally", ...session };
        }
        if (!pending && options.live(launch.name).running) {
          // 受領済みでも同じ ID の保留中でもない入力を、動いている別のターンに割り込ませない。
          return { kind: "attention", code: "held_externally", ...session };
        }
        if (!pending && task.reopenWorktree !== undefined && reopenCwd === undefined) {
          reopenCwd = await prepareReopen(task.reopenWorktree);
        }
        // 開いている会話へ続きを送るときと、30 分使われずに自動で閉じた会話を開き直したとき（host は閉じたときの設定で
        // 開き直す）は、タスクの実行プリセットを当て直す（docs/api-agent.md 14 節）。
        if (task.execution.method === "claude_api" && !pending && (!opened || reopened)) {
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
        if (!pending && (!opened || reopened) && task.execution.method === "claude" && task.reviewKind === undefined &&
            task.reopenPermissionMode !== undefined) {
          // タスクの設定（差し戻し・編集）で許可モードを変えた。続きを送る前に会話の許可モードをそろえる。
          // 閉じていた会話も開き直しのときに許可モードが渡らないことがある（bot の無い再開）ので、開き直した後にそろえる。
          // そろえられなければ元のモードへ戻して送らない（変えたつもりの権限と違う権限で続けない）。
          const aligned = await alignPermissionMode(engine, session.sessionName ?? name, task.reopenPermissionMode, reopened ? 12 : 1);
          if (!aligned) return taskStartFailure("permission_mode_change_failed");
        }
        let expectedCwd: string | undefined;
        if (reopenCwd !== undefined) {
          const meta = await options.metadata(launch.name);
          if (meta?.id !== sessionId || canonicalPath(meta.cwd) !== canonicalPath(reopenCwd)) {
            return taskStartFailure("worktree_move_failed");
          }
          expectedCwd = canonicalPath(meta.cwd);
        }
        if (launch.codexUsageFailedAtMs !== undefined) {
          const meta = await options.metadata(launch.name);
          if (meta?.id !== sessionId) return { kind: "attention", code: "held_externally", ...session };
          // CWD 指定の Codex 送信は新しいターンが始まっていれば steer せずに止まる。
          expectedCwd = canonicalPath(await requireDirectory(meta.cwd, "invalid_cwd"));
        }
        if (pinnedRecovery) {
          expectedCwd = await recoveryCwd();
          if (expectedCwd === undefined) return { kind: "failed", code: "task_delivery_target_changed", disposition: "permanent" };
          expectedCwd = canonicalPath(expectedCwd);
        }
        await checkpoint({ inputAtMs: launch.inputAtMs ?? now(), text, turnAttempt: task.attempt });
        if (launch.codexUsageFailedAtMs !== undefined && !pending && options.live(launch.name).running) {
          return { kind: "attention", code: "held_externally", ...session };
        }
        if (!context.beginDelivery()) return { kind: "requeue" };
        sending = true;
        const target = { expectedConversationId: sessionId, expectedCwd };
        if (task.execution.method === "codex") {
          const sandbox = taskCodexSandboxFor(task, task.sessionId === sessionId ? sessionId : undefined);
          const turnOptions = task.reviewKind === undefined
            ? codexTurnOptions(task.execution.permissionMode, sandbox ?? null)
            : { approvalPolicy: "never" as const, sandbox: "read-only" as const };
          await sendCodexTurn(engine, launch.name, launch.sendId, text, turnOptions, task.execution.effort, target);
        } else {
          await sendText(engine, launch.name, launch.sendId, text, target);
        }
        return await received();
      } catch (error) {
        if (context.signal.aborted) return sending ? { kind: "attention", code: "delivery_uncertain", ...session } : { kind: "requeue" };
        let code = error instanceof ChatError ? error.code : error instanceof EngineTimeoutError ? (sending ? "timeout" : "start_timeout")
          : sending ? "delivery_unknown" : "start_failed";
        if (code === "not_delivered" && task.execution.method === "claude_api" && session.sessionName !== undefined) {
          code = options.live(session.sessionName).apiError ?? code;
        }
        if ((code === "launch_failed" || code === CODEX_START_REJECTED) && error instanceof Error) {
          for (const candidate of ["conversation_in_use", "held_externally", "no_api_key", "unexpected_auth", "sdk_unavailable"] as const) {
            if (error.message === API_AGENT_ERROR_MESSAGES[candidate]) code = candidate;
          }
          if (/作業フォルダが見つかりません|許可されていません/.test(error.message)) code = "invalid_cwd";
        }
        if (code === "checkpoint_closed") return sending ? { kind: "attention", code: "delivery_uncertain", ...session } : { kind: "requeue" };
        if (task.execution.method === "codex" && launch.phase === "starting" && launch.requested) {
          // Bot の照会と設定検証は、作成要求より前にだけ行われる。
          const rejectedBeforeDispatch = error instanceof ChatError && [
            CODEX_START_REJECTED, "bot_context_unavailable", "bot_context_not_found", "bot_not_found",
            "provider_consent_required", "session_bot_conflict",
          ].includes(error.code);
          if (rejectedBeforeDispatch) {
            // 端末だけの再試行で作成前に拒まれた場合、以前の確定応答はそのまま使う。
            if (options.codexStartReply?.(launch.name, launch.sendId) === undefined) await checkpoint({ requested: undefined });
          } else if (code !== CODEX_TERMINAL_FAILED) {
            code = CODEX_START_UNCERTAIN;
          }
        }
        if (code === "task_delivery_target_changed") {
          code = task.reopenWorktree !== undefined ? "worktree_move_failed" :
            task.returnedToHold === true ? "task_delivery_target_changed" : "held_externally";
        }
        if (code === "conversation_ended_before_start" && task.execution.method === "codex" && launch.promptKind === "initial") {
          // App Server の最初の発話前に消えた thread。共有の送信分類で非配達が確定した場合だけ作り直せる。
          const generation = launch.generation + 1;
          session = { ...session, sessionName: undefined, sessionId: undefined };
          await checkpoint({ phase: "starting", generation, name: taskSessionName(task, generation),
            requested: undefined, inputAtMs: undefined, turnAttempt: undefined });
        }
        const result = taskStartFailure(code, sending);
        if (result.kind === "failed" && sending && task.execution.method === "codex" &&
            (code === "bad_effort" || code === "effort_needs_model" || code === "model_list_unavailable")) {
          // hub は turn/start の前に照合で拒否した場合だけ、このコードを返す。
          return { ...result, deliveryRejected: true };
        }
        return result.kind === "attention" ? { ...result, ...session } : result;
      } finally {
        botAuthorization?.revoke();
        await engine?.close();
      }
    },
    async prepareManualCompletion(task, signal) {
      const name = task.sessionName ?? task.launch?.name;
      const before = name === undefined ? undefined : await options.metadata(name);
      if (before !== undefined && before.id !== task.sessionId) return { error: "invalid_state" };
      const isLiveBusy = () => {
        const live = name === undefined ? undefined : options.live(name);
        return live?.running === true || live?.questionId !== undefined ||
          options.completionOccupied?.(name, task.sessionId) === true;
      };
      if (isLiveBusy()) return { error: "task_conversation_busy" };
      const worktreePath = before === undefined ? task.worktreePath : await taskWorktreeForConversationCwd(task, before.cwd);
      if (task.sessionId !== undefined) {
        // Claude の登録簿と Codex のログも調べ、hub の外で動いているターンを確認する。
        const method = (before?.method ?? task.execution.method) === "codex" ? "codex" : "claude";
        const file = await options.probe({ ...task, sessionName: name, worktreePath, cwd: before?.cwd ?? task.cwd, launch: undefined,
          execution: { method, permissionMode: "default" } }, signal);
        if (file.state === "waiting" || file.approvalId !== undefined) {
          return { error: "task_conversation_busy" };
        }
        if (file.state === "busy") {
          // Codex が異常終了すると開始の印だけが残る。記録を開いているプロセスがいなければ、その印だけでは拒否しない。
          if (file.busyCodexRollout === undefined ||
              await (options.probeRolloutOpen ?? probeFileOpen)(file.busyCodexRollout, signal) !== false) {
            return { error: "task_conversation_busy" };
          }
        }
      }
      const latest = name === undefined ? undefined : await options.metadata(name);
      if (latest?.id !== before?.id || latest?.cwd !== before?.cwd || latest?.method !== before?.method) return { error: "invalid_state" };
      signal.throwIfAborted();
      return isLiveBusy() ? { error: "task_conversation_busy" } : { worktreePath };
    },
    async stop(task, signal, verifyConversation) {
      const name = task.sessionName;
      if (name === undefined || (task.status === "starting" && task.launch?.inputAtMs === undefined)) return true;
      if (task.attention?.code === "held_externally") return true;
      let engine: EngineConnection | undefined;
      try {
        if (verifyConversation) {
          const current = await options.metadata(name);
          if (current === undefined || task.sessionId === undefined || current.id !== task.sessionId ||
              (current.method !== undefined && current.method !== task.execution.method)) return false;
        }
        const interrupt = verifyConversation && task.sessionId !== undefined
          ? options.captureTaskInterrupt?.(name, task.sessionId) : undefined;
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
        const usageWait = task.execution.method !== "codex" && task.status === "deferred" &&
          task.reason?.code === "usage_limit" && !options.live(name).running;
        if (verifyConversation && options.captureTaskInterrupt !== undefined && !usageWait) {
          // 受領照会の間に別の発話が始まっても、最初に照合したターンだけを止める。
          if (interrupt !== undefined && !await interrupt()) return false;
        } else if (task.execution.method === "codex") {
          await options.interruptCodex(name);
        } else {
          engine ??= await connect(signal);
          if (verifyConversation && (await options.metadata(name))?.id !== task.sessionId) return false;
          const id = randomUUID();
          const reply = await engine.request({ type: "pane_key_send", v: 2, id, session: name, key: usageWait ? "Escape" : "C-c" },
            isType("pane_key_send_result", id), 3_000);
          if (reply.type !== "pane_key_send_result" || !reply.ok) return false;
        }
        while (!signal.aborted) {
          if (!options.live(name).running &&
              (task.execution.method === "codex" || task.reason?.code !== "usage_limit" ||
                await options.usageWaiting?.(name) === false) &&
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
