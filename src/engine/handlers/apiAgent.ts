import { type TailiiBotLaunch } from "../../tailiiBot/runtime.js";
import { tailiiBots } from "../../tailiiBot/store.js";
// engine/handlers/apiAgent.ts
// API 作業（api-agent）の engine 側: 会話の作成（session_start の executionRoute:"api"）・設定変更・中断。
//
// 端末（pane）は作らない。メタデータ（executionRoute:"api"）を書き、hub に会話を開かせ、会話の表示は
// 通常の Claude 会話と同じく JSONL の tail（conversation_subscribe）で配る。発話は通常の chat_send で
// hub へ届き、hub の chatInjector が API 作業のターンへ渡す。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { API_AGENT_ERROR_MESSAGES } from "../../apiAgent/config.js";
import { conversationHolders } from "../../apiAgent/exclusivity.js";
import { ApiAgentLedgerStore } from "../../apiAgent/ledger.js";
import type { SessionMeta } from "../../sessions/sessionMetadataStore.js";
import { isConversationUuid } from "../../apiAgent/workerProtocol.js";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import type { ApiAgentErrorCode, ControlMessage } from "../../protocol.js";
import { expandTilde, standardize } from "../../shared/paths.js";
import {
  activateOrTouchSession,
  engineDiag,
  writeError,
  writeSessionListResponse,
  sessionInfoFromMeta,
  type HandlerContext,
  type HandlerRegistry,
} from "../context.js";

type SessionStartMessage = Extract<ControlMessage, { type: "session_start" }>;
type ApiAgentResult = Extract<HubServerMessage, { type: "api_agent_result" }>;

const HUB_TIMEOUT_MS = 5_000;

/** 接続待ちは、排他の確認や引き継ぎ元の停止より前に済ませる。 */
export async function waitForApiAgentHub(ctx: HandlerContext): Promise<boolean> {
  return await ctx.hubLink.waitUntilReady?.(10_000) !== false;
}

function errorText(code: ApiAgentErrorCode | undefined): string {
  return API_AGENT_ERROR_MESSAGES[code ?? "worker_failed"];
}

/** 作業フォルダ（baseDir 相対・`~` を解決し、実在するディレクトリだけ）。 */
function resolveCwd(cwd: string, baseDir: string | undefined): string | null {
  const expanded = expandTilde(cwd);
  const absolute = path.isAbsolute(expanded) ? expanded : baseDir !== undefined ? path.join(expandTilde(baseDir), expanded) : null;
  if (absolute === null) return null;
  const normalized = standardize(absolute);
  try {
    return fs.statSync(normalized).isDirectory() ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * session_start（executionRoute:"api"）。成功時は通常の起動と同じ様式（一覧）で応答する。
 * 返り値は会話を開けた（既存の API 作業を使った場合を含む）か。false なら呼び手が今作った worktree を巻き戻す。
 */
export async function startApiAgentSession(message: SessionStartMessage, ctx: HandlerContext, botLaunch?: TailiiBotLaunch): Promise<boolean> {
  const { writer, state, metadataStore, sessionManager } = ctx;
  const v = state.negotiatedVersion;
  const config = message.apiAgent;
  if (config === undefined || metadataStore === null || (message.agentType !== undefined && message.agentType !== "claude")) {
    writeError(writer, v, message.id, "launch_failed", errorText("invalid_config"));
    return false;
  }
  const cwd = resolveCwd(message.cwd, message.baseDir);
  if (cwd === null) {
    writeError(writer, v, message.id, "launch_failed", "作業フォルダが見つかりません。");
    return false;
  }
  const resume = message.resumeSessionId !== undefined;
  const conversationId = message.resumeSessionId ?? randomUUID();
  if (!isConversationUuid(conversationId) || (resume && metadataStore.findByProviderSessionId("agy", conversationId) !== null)) {
    writeError(writer, v, message.id, "launch_failed", errorText("invalid_config"));
    return false;
  }
  // 一覧を読めても hub は起動・再接続中のことがある。待機中に他の接続で会話が開かれ得るので、
  // 名前・会話の排他は接続ができてから確かめる（アプリの prepare の期限は 30 秒）。
  if (!await waitForApiAgentHub(ctx)) {
    writeError(writer, v, message.id, "launch_failed", errorText("worker_failed"));
    return false;
  }
  // 同じ会話を端末側（Tailii の pane・Tailii 外の claude）で動かしていれば作らない（hub もターンの直前に確かめる）。
  const existing = metadataStore.get(message.name);
  if (existing !== null && existing.executionRoute !== "api") {
    writeError(writer, v, message.id, "launch_failed", errorText("conversation_in_use"));
    return false;
  }
  const shouldSubscribe = message.deferSubscribe !== true;
  try {
    const sessions = sessionManager.listAvailable === undefined ? await sessionManager.list()
      : (await sessionManager.listAvailable()).sessions;
    const live = sessions.find((info) => info.alive && info.name !== message.name &&
      (info.agent ?? "claude") === "claude" && (info.providerSessionId ?? info.claudeSessionId) === conversationId);
    if (live !== undefined && live.executionRoute === "api") {
      // 同じ会話を別の名前の API 作業で開いている → それを使う（端末の会話の別名再利用と同じ）。
      engineDiag(`api-agent resume alias reuse existing=${live.name} requested=${message.name}`);
      if (!await activateOrTouchSession(ctx, writer, v, message.id, live.name, shouldSubscribe)) return true;
      writeSessionListResponse(ctx, v, message.id, [live], null, live.name);
      return true;
    }
    // 既に自分（この名前の API 作業）が開いている会話なら、実行中のターンの claude が登録簿に載っていても断らない。
    const ownsAlready = existing?.executionRoute === "api" &&
      (existing.providerSessionId ?? existing.claudeSessionId) === conversationId;
    const sameNameInUse = sessions.some((info) => info.alive && info.name === message.name &&
      (info.executionRoute !== "api" || (info.providerSessionId ?? info.claudeSessionId) !== conversationId));
    if (sameNameInUse || live !== undefined || (!ownsAlready && conversationHolders(conversationId).length > 0)) {
      writeError(writer, v, message.id, "launch_failed", errorText("conversation_in_use"));
      return false;
    }
  } catch {
    // 一覧が取れなくても、hub がターンの直前に登録簿で確かめる。
  }
  const title = process.env["TAILII_ENGINE_OWNED_BY_HUB"] === "1" ? message.title : undefined;
  if (botLaunch && !resume) tailiiBots.linkConversation({ ...botLaunch, provider: "claude_api", sessionId: conversationId });
  const opened = await openApiAgentRuntime(ctx, { name: message.name, cwd, conversationId, resume, config, title });
  if (opened !== null) {
    // ACK が失われただけなら hub は開いている可能性があり、仮登録と bot の結び付きを保つ。
    if (botLaunch && !resume && metadataStore.get(message.name)?.providerSessionId !== conversationId) {
      tailiiBots.forgetConversation(conversationId);
    }
    writeError(writer, v, message.id, "launch_failed", errorText(opened));
    return false;
  }
  engineDiag(`api-agent open name=${message.name} id=${conversationId} resume=${resume}`);
  if (!await activateOrTouchSession(ctx, writer, v, message.id, message.name, shouldSubscribe)) return true;
  try {
    writeSessionListResponse(ctx, v, message.id,
      shouldSubscribe ? await sessionManager.list() : [sessionInfoFromMeta(metadataStore, message.name, cwd)], null, message.name);
  } catch {
    writeSessionListResponse(ctx, v, message.id, [sessionInfoFromMeta(metadataStore, message.name, cwd)], null, message.name);
  }
  return true;
}

/**
 * API 作業のメタデータを書いて hub に会話を開かせる（新規・開き直し・引き継ぎで共有）。失敗は理由を返し、
 * 書き換えたメタデータは元へ戻す（端末で今までどおり開き直せる状態を保つ）。
 * 呼び手が接続待ちを済ませて排他を確かめた後に使う。ここではオフライン待機・要求の再送をしない。
 */
export async function openApiAgentRuntime(
  ctx: HandlerContext,
  request: { name: string; cwd: string; conversationId: string; resume: boolean; title?: string; config: import("../../protocol.js").ApiAgentConfig },
): Promise<ApiAgentErrorCode | null> {
  const { metadataStore } = ctx;
  if (metadataStore === null) return "invalid_config";
  const previous = metadataStore.get(request.name);
  // 一覧の確認後でも、別の会話がこの名前に記録された場合は上書きしない。
  if (previous !== null && ((previous.agent ?? "claude") !== "claude" ||
    (previous.providerSessionId ?? previous.claudeSessionId) !== request.conversationId)) return "conversation_in_use";
  metadataStore.put({
    name: request.name, cwd: request.cwd, createdAt: Math.floor(Date.now() / 1_000), agent: "claude",
    claudeSessionId: request.conversationId, providerSessionId: request.conversationId, executionRoute: "api",
  });
  const id = randomUUID();
  let result: ApiAgentResult;
  try {
    result = await ctx.hubRpc<ApiAgentResult>(
      { type: "api_agent_open", id, session: request.name, conversationId: request.conversationId, cwd: request.cwd,
        config: request.config, resume: request.resume, ...(request.title === undefined ? {} : { title: request.title }) }, id, HUB_TIMEOUT_MS,
    );
  } catch (error) {
    engineDiag(`api-agent open 失敗 name=${request.name}: ${String(error)}`);
    if (previous !== null && previous.executionRoute !== "api") metadataStore.put(previous);
    return "worker_failed";
  }
  if (result.status !== "ok") {
    if (previous === null) metadataStore.discardApiAgentOpen(request.name, request.conversationId);
    else metadataStore.put(previous);
    return result.error ?? "worker_failed";
  }
  return null;
}

/**
 * 30 分使われずに hub が自動で閉じた API 作業の会話を、閉じたときの設定で開き直す（session_reattach。アプリが会話を
 * 開いたまま背景にいた・一覧が古いまま開いた）。自動で閉じた会話でなければ "not_idle_closed"（呼び手は従来の経路へ）。
 * 開けなければ止めた理由、開けたら null。
 */
export async function reopenIdleClosedApiAgent(
  ctx: HandlerContext, name: string, meta: SessionMeta, ledger: ApiAgentLedgerStore = new ApiAgentLedgerStore(),
): Promise<ApiAgentErrorCode | "not_idle_closed" | null> {
  const conversationId = meta.providerSessionId ?? meta.claudeSessionId;
  if (meta.executionRoute !== "api" || conversationId === undefined || !isConversationUuid(conversationId)) return "not_idle_closed";
  const saved = ledger.load(conversationId);
  if (saved.idleClosed === undefined || saved.route === "terminal" || saved.idleClosed.session !== name) return "not_idle_closed";
  if (!await waitForApiAgentHub(ctx)) return "worker_failed";
  const reopened = await openApiAgentRuntime(ctx, { name, cwd: meta.cwd, conversationId, resume: true, config: saved.idleClosed.config });
  engineDiag(`api-agent 自動終了した会話を開き直す name=${name} id=${conversationId} result=${reopened ?? "ok"}`);
  return reopened;
}

/** api_agent_configure（予算・モデル・権限モード・キーの取得元の変更）。 */
export async function configureApiAgent(
  message: Extract<ControlMessage, { type: "api_agent_configure" }>,
  ctx: HandlerContext,
): Promise<void> {
  const { writer, state } = ctx;
  const v = state.negotiatedVersion;
  const id = randomUUID();
  let ok = false;
  let error: ApiAgentErrorCode | undefined;
  try {
    const result = await ctx.hubRpc<ApiAgentResult>(
      { type: "api_agent_configure", id, session: message.session, config: message.config,
        ...(message.expectedApiConversationId !== undefined ? { expectedConversationId: message.expectedApiConversationId } : {}) }, id, HUB_TIMEOUT_MS,
    );
    ok = result.status === "ok";
    error = result.error;
  } catch {
    error = "worker_failed";
  }
  writer.write({
    type: "api_agent_configure_result", v, id: message.id, session: message.session, ok,
    ...(!ok ? { error: error ?? "worker_failed" } : {}),
  });
}

/** 中断（端末の Esc / C-c に相当）。処理中のターンが無ければ false。 */
export async function interruptApiAgent(ctx: HandlerContext, session: string, expectedConversationId?: string): Promise<boolean> {
  const id = randomUUID();
  const result = await ctx.hubRpc<ApiAgentResult>({ type: "api_agent_interrupt", id, session,
    ...(expectedConversationId !== undefined ? { expectedConversationId } : {}) }, id, HUB_TIMEOUT_MS);
  if (expectedConversationId !== undefined && result.status !== "ok") throw new Error(errorText(result.error));
  return result.status === "ok" && result.interrupted === true;
}

export const apiAgentHandlers: HandlerRegistry = {
  api_agent_configure: (message, ctx) => configureApiAgent(message, ctx),
};
