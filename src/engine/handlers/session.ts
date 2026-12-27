import { CODEX_START_REJECTED, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE, CODEX_TERMINAL_FAILED, codexTerminalFailedMessage } from "../../codex/threadStart.js";
import { acquireCodexArchiveLock } from "../../shared/codexArchiveLock.js";
import { codexResumeArchiveError } from "./codexArchive.js";
import { apiBotDefaults, canResumeTaskBotProvider, newBotLaunch, resolveBotProjectPath, taskExecutionBotError, type TailiiBotLaunch } from "../../tailiiBot/runtime.js";
import { tailiiBots, type TailiiBotProvider } from "../../tailiiBot/store.js";
// engine/handlers/session.ts
// セッションライフサイクル: 一覧・reattach（resume 再起動含む）・kill（worktree 掃除含む）・
// 新規/再開起動（session_start）・離脱（session_idle_hint）。

import { randomUUID } from "node:crypto";
import * as os from "node:os";
import type { ChatAgent } from "../../chat/chatTailController.js";
import {
  beginWorktreeLaunch,
  rollbackFailedLaunchWorktree,
  settleWorktreeAfterKill,
} from "../worktreeJanitor.js";
import { makeSessionLauncher, claudeInnerCommand, RESUME_NAME_CONFLICT, resumeNameConflict } from "../../commands/launch.js";
import type { ControlMessage, SessionInfo } from "../../protocol.js";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import {
  activateOrTouchSession,
  claimRuntime,
  demoteToBackgroundSubscription,
  emitPendingQuestion,
  engineDiag,
  sessionInfoFromMeta,
  subscribeConversation,
  waitForLiveSession,
  writeError,
  writeSessionListResponse,
  type HandlerContext,
  type HandlerRegistry,
  type WorktreeResponseFields,
} from "../context.js";
import { isNonBlockingQuestionId } from "../../codex/codexAsyncQuestion.js";
import { questionPendingSummary } from "../remotePendingQuestions.js";
import { AgySessionsUnavailableError, type SessionBackendKind } from "../../backend/sessionBackend.js";
import { paneControlMetadataIdentity } from "../../backend/paneControl.js";
import type { SessionMeta } from "../../sessions/sessionMetadataStore.js";
import { PREWARM_TTL_SECONDS, prewarmExpired, prewarmFingerprint } from "../../sessions/prewarmStore.js";
import { claudeTranscriptExists } from "../../sessions/claudeTranscriptExists.js";
import { missingWorktreeFallback } from "../../shared/paths.js";
import { API_AGENT_ERROR_MESSAGES } from "../../apiAgent/config.js";
import { reopenIdleClosedApiAgent, startApiAgentSession } from "./apiAgent.js";
import { ApiAgentLedgerStore } from "../../apiAgent/ledger.js";
import type { LaunchTakeover } from "../../commands/launch.js";
import {
  acquireTakeoverLock,
  checkPeersBeforeResume,
  peerBlocksAutoRestart,
  type TakeoverLock,
} from "./peerCheck.js";

class BotContextUnavailable extends Error {
  constructor(cause: unknown) {
    super(`ボットの起動情報を取得できませんでした: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** 生きている端末の reattach 応答に、この端末に対応する会話 ID を補う。 */
function attachedTerminalInfo(info: SessionInfo, previous: SessionMeta | null, current: SessionMeta | null): SessionInfo {
  if (previous === null || current === null || info.name !== current.name || !info.alive ||
    info.executionRoute === "api" || current.executionRoute === "api" || current.agent === "agy" ||
    (info.backend !== "tmux" && info.backend !== "herdr") || info.backend !== (current.backend ?? "tmux") ||
    paneControlMetadataIdentity(previous) !== paneControlMetadataIdentity(current)) return info;
  const agent = current.agent ?? "claude";
  const providerSessionId = current.providerSessionId ?? (agent === "claude" ? current.claudeSessionId : undefined);
  if ((info.agent !== undefined && info.agent !== agent) ||
    (info.providerSessionId !== undefined && info.providerSessionId !== providerSessionId) ||
    (info.claudeSessionId !== undefined && info.claudeSessionId !== current.claudeSessionId)) return info;
  return {
    ...info,
    agent,
    ...(providerSessionId !== undefined && { providerSessionId }),
    ...(current.claudeSessionId !== undefined && { claudeSessionId: current.claudeSessionId }),
  };
}

async function resolveTaskExecutionBotLaunch(
  message: SessionStartMessage, ctx: HandlerContext, token: string,
): Promise<TailiiBotLaunch> {
  const id = randomUUID();
  const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "task_execution_bot_context_result" }>>({
    type: "task_execution_bot_context", id, token, session: message.name,
  }, id, 10_000).catch((error: unknown) => { throw new BotContextUnavailable(error); });
  const context = result.context;
  const provider = message.executionRoute === "api" ? "claude_api" : message.agentType;
  if (context === undefined || context.botId !== message.tailiiBotId || context.provider !== provider) {
    throw new Error("bot_context_not_found");
  }
  const error = taskExecutionBotError(context.botId, context.provider);
  if (error !== undefined) throw new Error(error);
  if (message.resumeSessionId !== undefined) {
    const prior = tailiiBots.conversation(message.resumeSessionId);
    if (prior?.botId !== context.botId || !canResumeTaskBotProvider(prior.provider, provider)) throw new Error("session_bot_conflict");
    return { ...prior, provider };
  }
  const { botId, projectPath, scopes, ownerAtStart, missionName, taskTitle } = context;
  return { botId, provider, projectPath, scopes, ownerAtStart: ownerAtStart === true, missionName, taskTitle };
}

/** 自動の再起動を見送ったときの案内（peer-takeover）。 */
export const PEER_RUNNING_MESSAGE =
  "この会話は別の場所で実行中のため、開き直していません。会話一覧から開くと、確かめてから開き直せます。";

/** 会話を開き直せなかった（答えられない backend で動いている可能性がある）ときの文言。backend 名は出さない。 */
export const RESUME_BLOCKED_BY_UNAVAILABLE_BACKEND =
  "ホスト側の端末が応答しないため、この会話を開けませんでした（ホストで動いている可能性があり、二重に起動しないよう止めました）。";

/**
 * 答えられなかった backend で、この会話（同じエージェント・同じ provider の会話 id）が動いている可能性があるか。
 * その backend の Tailii セッションの記録のうち、この起動の後に作られたもの（`createdAt`）があれば「ある」。見えない
 * だけで動いていることがある（tmux の socket ファイルだけが消えた等）。起動より前の記録は、そのプロセスごと止まって
 * いる（tmux サーバも herdr の pane も再起動を越えない。tmux は起動のたびに createdAt を書き直し、herdr は pane を
 * 作った時刻を保つ）ので数えない（独立検証 2026-10-26: 起動前の古い tmux の記録が残っているだけで、その会話を開け
 * なくなっていた）。heartbeat では判定しない: hub が処理中・設問を戻した会話の heartbeat を毎分書き直すので、
 * 再起動で止まった会話まで「起動後に動いている」に見える（同 6 周目）。メタの backend 欄が無い記録は tmux 扱い
 * （CompositeSessionBackend と同じ後方互換）。
 */
export function conversationMayRunOn(
  metas: SessionMeta[], unavailable: SessionBackendKind[], agent: ChatAgent, providerSessionId: string,
  bootedAtSeconds: number,
): boolean {
  return metas.some((meta) =>
    unavailable.includes(meta.backend ?? "tmux") &&
    (meta.agent ?? "claude") === agent &&
    (meta.providerSessionId ?? meta.claudeSessionId) === providerSessionId &&
    meta.createdAt >= bootedAtSeconds);
}

/**
 * 会話名ごとの起動の直列化（session-prewarm）。hub の runtime claim は同じ接続（engine）からの要求を
 * 再入で通すので、同じ接続から続けて来る `session_prewarm` と `session_start` を排他できない。
 * 先行起動の途中に送信が来ても、起動を終えて記録が揃ってから採用を判断する。
 */
const launchLocks = new Map<string, Promise<void>>();
async function withLaunchLock<T>(name: string, body: () => Promise<T>): Promise<T> {
  const previous = launchLocks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  launchLocks.set(name, chained);
  await previous;
  try {
    return await body();
  } finally {
    release();
    if (launchLocks.get(name) === chained) launchLocks.delete(name);
  }
}

/** Claude のモデル等の起動フラグがあれば、その場で launcher を組む（session_start / prewarm 共通）。 */
function claudeLauncherFor(
  ctx: HandlerContext,
  flags: { model?: string | undefined; permissionMode?: string | undefined; effort?: string | undefined; worktree?: string | undefined },
): HandlerContext["launcher"] {
  if (flags.model === undefined && flags.permissionMode === undefined &&
      flags.effort === undefined && flags.worktree === undefined) {
    return ctx.launcher;
  }
  return makeSessionLauncher({
    ...(ctx.metadataStore !== null && { store: ctx.metadataStore }),
    agent: "claude",
    backend: ctx.backendKind,
    herdrSession: ctx.herdrSessionName,
    probeClaudeVersionOnLaunch: true,
    innerCommand: claudeInnerCommand({
      model: flags.model ?? null,
      permissionMode: flags.permissionMode ?? null,
      effort: flags.effort ?? null,
      worktree: flags.worktree ?? null,
    }),
  });
}

/** 起動の途中の先行起動を待って採用へ回すときの上限（pane 作成は通常 1 秒未満）。 */
const PREWARM_CLAIM_WAIT_MS = 8_000;
/** 採用を打ち切る、期限（PREWARM_TTL_SECONDS）の手前の余裕（秒）。reaper の tick（60 秒）より長く取る。 */
const PREWARM_ADOPT_MARGIN_SECONDS = 120;

/** runtime claim が空くまで待って取る（取れなければ held）。 */
async function waitForRuntimeClaim(ctx: HandlerContext, name: string): Promise<"granted" | "held"> {
  const deadline = Date.now() + PREWARM_CLAIM_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (await claimRuntime(ctx, name) === "granted") return "granted";
  }
  return "held";
}

/**
 * 先行起動の会話が、いま一覧に生きていて Claude が動いているか（session-prewarm）。
 * `agentProcessAlive` だけでは足りない: セッション・pane が**無い**ときも true を返す（二重起動を避ける
 * 既存の規約）。送信前に Claude ごと消えた先行起動を「採用」すると、起動しないまま無い会話を返す。
 * 一覧を取れなければ `unknown`（呼び出し側が安全側へ倒す）。
 */
async function prewarmSessionLive(ctx: HandlerContext, name: string): Promise<"live" | "gone" | "unknown"> {
  let listed: boolean;
  try {
    if (ctx.sessionManager.listAvailable !== undefined) {
      // 答えなかった backend があっても、この会話の backend が答えていれば判定できる（tmux の socket ファイルが
      // 消える障害は数分続く。一覧ごと「判定不能」にすると、その間この名前で送れなくなる）。
      const available = await ctx.sessionManager.listAvailable();
      const backend = ctx.metadataStore?.get(name)?.backend ?? "tmux";
      if (available.unavailable.includes(backend)) return "unknown";
      listed = available.sessions.some((info) => info.name === name && info.alive);
    } else {
      listed = (await ctx.sessionManager.list()).some((info) => info.name === name && info.alive);
    }
  } catch {
    return "unknown";
  }
  if (!listed) return "gone";
  return await ctx.sessionManager.agentProcessAlive(name).catch(() => false) ? "live" : "gone";
}

/**
 * 先行起動を閉じて記録を消す（使われなかった・パラメータが変わった・取り消された）。
 * 閉じられたか、もともと無かったら true。**閉じられずに残っている**ときは false で、記録も残す
 * （同じ名前で起動し直すと既存の pane を再利用し、新しく採番した会話 id と実際に動いている Claude の id が
 * 食い違う。記録を残せば、次の要求でもう一度閉じにいく）。
 */
async function discardPrewarm(ctx: HandlerContext, name: string, reason: string): Promise<boolean> {
  try {
    await ctx.sessionManager.kill(name);
  } catch (error) {
    // 既に無い（起動に失敗した・利用者が閉じた）なら閉じられたのと同じ。残っていれば失敗。
    if (await prewarmSessionLive(ctx, name) !== "gone") {
      engineDiag(`session_prewarm 閉じられず name=${name} reason=${reason}: ${String(error)}`);
      return false;
    }
  }
  ctx.prewarmStore?.remove(name);
  engineDiag(`session_prewarm 破棄 name=${name} reason=${reason}`);
  return true;
}

export const sessionHandlers: HandlerRegistry = {
  session_list_request: async (message, ctx) => {
    const { writer, state, sessionManager } = ctx;
    const v = state.negotiatedVersion;
    // ページング応答。service 未注入時は従来の全件 list にフォールバックする（後方互換）。
    try {
      if (ctx.sessionListService !== null) {
        const page = await ctx.sessionListService.page(message.limit, message.cursor);
        writeSessionListResponse(ctx, v, message.id, page.sessions, page.nextCursor);
      } else {
        const sessions = await sessionManager.list();
        writeSessionListResponse(ctx, v, message.id, sessions, null);
      }
    } catch (error) {
      writeError(writer, v, message.id, "tmux_error", String(error));
    }
  },

  session_alive_query: async (message, ctx) => {
    const { writer, state, sessionManager } = ctx;
    const v = state.negotiatedVersion;
    try {
      const isAgyMeta = ctx.metadataStore?.get(message.name)?.agent === "agy";
      let listed: { sessions: SessionInfo[]; unavailable: SessionBackendKind[]; agyUnavailable?: boolean };
      if (sessionManager.listAvailable !== undefined) {
        listed = await sessionManager.listAvailable();
      } else if (isAgyMeta && sessionManager.listStrict !== undefined) {
        try {
          listed = { sessions: await sessionManager.listStrict(), unavailable: [] };
        } catch (error) {
          if (error instanceof AgySessionsUnavailableError) {
            writer.write({ type: "session_alive_query_result", v, id: message.id, name: message.name });
            return;
          }
          throw error;
        }
      } else {
        listed = { sessions: await sessionManager.list(), unavailable: [] };
      }
      const found = listed.sessions.find((info) => info.name === message.name);
      // 見つからなくても、答えられなかった端末の置き場があれば「分からない」（alive を載せない）。
      const alive = found !== undefined
        ? found.alive
        : (listed.unavailable.length > 0 || (isAgyMeta && listed.agyUnavailable === true))
          ? undefined
          : false;
      writer.write({ type: "session_alive_query_result", v, id: message.id, name: message.name,
        ...(alive !== undefined ? { alive } : {}) });
    } catch (error) {
      writeError(writer, v, message.id, "session_alive_query_failed", String(error));
    }
  },

  session_reattach: async (message, ctx) => {
    // iPhone の時計が host より進んでいると、起点が未来になり共有 tail が新着まで捨て続ける（全購読者）。
    // host の現在時刻で頭打ちにする（reattach-since）。
    const reattachSince = (newerThanMs: number | undefined): number | undefined =>
      newerThanMs === undefined ? undefined : Math.min(newerThanMs, Date.now());
    const { writer, state, sessionManager, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const needsApi = message.webExecutionRoute === "api";
    const matchesApi = (info: SessionInfo | SessionMeta | null | undefined): boolean =>
      info?.executionRoute === "api" && (message.webConversationId === undefined
        || message.webConversationId === (info.providerSessionId ?? info.claudeSessionId));
    const routeChanged = () => writeError(writer, v, message.id, "api_agent_route_changed", "API 作業の実行経路が変わりました。会話一覧を確認してください。");
    // 再アクティブ化（heartbeat 更新 = アイドル計時リセット）→ 生存なら即 reattach /
    // メタあり tmux 不在は記録 cwd で resume 再起動 → attached / メタ無しは従来の not_found。
    let restartLock: TakeoverLock | null = null;
    let archiveLock: ReturnType<typeof acquireCodexArchiveLock> | undefined;
    let releaseWorktreeRestart: (() => void) | null = null;
    try {
      const agyMeta = metadataStore?.get(message.name);
      if (needsApi && !matchesApi(agyMeta)) return routeChanged();
      if (agyMeta?.agent === "codex" && ctx.codexSessionStore !== null) {
        archiveLock = acquireCodexArchiveLock("shared", ctx.codexSessionStore.codexHome);
        const error = archiveLock === null ? "codex_archive_busy"
          : codexResumeArchiveError(ctx, agyMeta.providerSessionId ?? agyMeta.claudeSessionId);
        if (error !== undefined) {
          writeError(writer, v, message.id, error, "会話の状態を再取得してください。");
          return;
        }
      }
      if (agyMeta?.agent === "agy") {
        // 片付けた（消えた）ワークツリーの会話は本体で開き直す（hub も同じ判断で記録を本体へ直す）。
        const agyCwd = missingWorktreeFallback(agyMeta.cwd) ?? agyMeta.cwd;
        const chosenAgyResume = ctx.agyResumeLauncher ?? ctx.agyLauncher;
        if (chosenAgyResume !== null) {
          const res = await chosenAgyResume(
            agyCwd,
            message.name,
            null,
            agyMeta.providerSessionId ?? null,
          );
          if (res.exitCode !== 0) {
            const m = res.errorText || `resume 失敗 (exit ${res.exitCode})`;
            writeError(writer, v, message.id, "launch_failed", m);
            return;
          }
          preserveAgyMetaFields(metadataStore, message.name, {
            title: agyMeta.title,
            updatedAt: agyMeta.updatedAt,
          });
        }
        const info = sessionInfoFromMeta(metadataStore, message.name, agyCwd);
        writeSessionListResponse(ctx, v, message.id, [info], null);
        subscribeConversation(ctx, message.name, reattachSince(message.newerThanMs));
        await emitPendingQuestion(ctx, message.name);
        return;
      }
      const result = await sessionManager.reattach(message.name);
      if (result.kind === "attached") {
        if (needsApi && (!matchesApi(result.info) || !result.info.alive)) return routeChanged();
        const current = metadataStore?.get(message.name) ?? null;
        const info = attachedTerminalInfo(result.info, agyMeta ?? null, current);
        writeSessionListResponse(ctx, v, message.id, [info], null);
        subscribeConversation(ctx, message.name, reattachSince(message.newerThanMs));
        await emitPendingQuestion(ctx, message.name);
      } else {
        const meta = metadataStore?.get(message.name) ?? null;
        if (needsApi && !matchesApi(meta)) return routeChanged();
        const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
        if (conversationId !== undefined) {
          restartLock = acquireTakeoverLock(conversationId);
          if (restartLock === null) {
            writeError(writer, v, message.id, "launch_failed", "対象の会話は別の操作で使用中です。");
            return;
          }
        }
        if (meta !== null) {
          releaseWorktreeRestart = beginWorktreeLaunch(meta.cwd);
          if (releaseWorktreeRestart === null) {
            writeError(writer, v, message.id, "launch_failed", "ワークツリーは別の操作で使用中です。");
            return;
          }
        }
        // 30 分使われずに自動で閉じた API 作業の会話は、端末で起動し直さず、閉じたときの設定で API 作業として開き直す。
        if (meta?.executionRoute === "api") {
          const reopened = await reopenIdleClosedApiAgent(ctx, message.name, meta);
          if (reopened === null) {
            writeSessionListResponse(ctx, v, message.id, [sessionInfoFromMeta(metadataStore, message.name, meta.cwd)], null);
            subscribeConversation(ctx, message.name, reattachSince(message.newerThanMs));
            await emitPendingQuestion(ctx, message.name);
            return;
          }
          if (reopened !== "not_idle_closed") {
            writeError(writer, v, message.id, "launch_failed", API_AGENT_ERROR_MESSAGES[reopened]);
            return;
          }
          writeError(writer, v, message.id, "api_agent_stopped", "API 作業の会話は停止中です。API 作業として再開してください。");
          return;
        }
        if (ctx.resumeLauncher !== null && meta !== null) {
          // codex セッションは codex 用 resume launcher で再起動する。
          const reAgent = meta.agent ?? (ctx.defaultAgent === "agy" ? "claude" : ctx.defaultAgent);
          const providerSessionId = meta.providerSessionId ?? meta.claudeSessionId ?? null;
          // claude で会話 id が記録済みなら通常 launcher の `--resume <id>` で同一会話を
          // 厳密に再開する（resumeLauncher の `--continue` は cwd の最新会話を拾うため、
          // 別会話を再開して tail 束縛と食い違い得る）。id 未記録の旧メタは従来経路。
          const strictClaudeResume =
            reAgent === "claude" && providerSessionId !== null && ctx.launcher !== null;
          const chosenResume =
            reAgent === "codex"
              ? (ctx.codexResumeLauncher ?? ctx.resumeLauncher)
              : strictClaudeResume
                ? ctx.launcher!
                : ctx.resumeLauncher;
          // 他所で同じ会話が動いていれば自動では再起動しない（確認なしに 2 つ目を起動しない, peer-takeover / Fable A-3）。
          if (reAgent === "claude" && providerSessionId !== null &&
            await peerBlocksAutoRestart(providerSessionId, metadataStore, ctx.peerProbe, message.name)) {
            engineDiag(`session_reattach 再起動見送り（他所で動いている） name=${message.name} id=${providerSessionId}`);
            writeError(writer, v, message.id, "peer_running", PEER_RUNNING_MESSAGE);
            return;
          }
          const claim = await claimRuntime(ctx, message.name);
          if (claim === "held") {
            const appeared = await waitForLiveSession(sessionManager, (info) => info.name === message.name);
            if (appeared !== null) {
              writeSessionListResponse(ctx, v, message.id, [appeared], null);
              subscribeConversation(ctx, message.name, reattachSince(message.newerThanMs));
              await emitPendingQuestion(ctx, message.name);
            } else {
              writeError(writer, v, message.id, "launch_failed", "他の接続による会話の起動を確認できませんでした。");
            }
            return;
          }
          let res;
          try {
            res = await chosenResume(
              meta.cwd, message.name, null,
              reAgent === "codex" || strictClaudeResume ? providerSessionId : null,
            );
          } finally {
            ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
          }
          if (res.exitCode === 0) {
            // launcher は worktree 削除済み resume で cwd を repo ルートへ振り替え得る
            // （deleted-worktree-resume）ため、応答は起動後の権威記録メタ（cwd / backend /
            // 会話 id）から組む。backend を欠くと iOS が herdr 会話を tmux 表示する。
            const info = sessionInfoFromMeta(metadataStore, message.name, meta.cwd);
            writeSessionListResponse(ctx, v, message.id, [info], null);
            subscribeConversation(ctx, message.name, reattachSince(message.newerThanMs));
            await emitPendingQuestion(ctx, message.name);
          } else {
            const m = res.errorText || `resume 失敗 (exit ${res.exitCode})`;
            writeError(writer, v, message.id, "launch_failed", m);
          }
        } else if (result.error.type === "error") {
          writeError(writer, v, message.id, result.error.code, result.error.message);
        } else {
          writeError(
            writer, v, message.id,
            "session_not_found", `セッション '${message.name}' は存在しません。`,
          );
        }
      }
    } catch (error) {
      writeError(writer, v, message.id, "tmux_error", String(error));
    } finally {
      releaseWorktreeRestart?.();
      restartLock?.release();
      archiveLock?.release();
    }
  },

  session_kill: (message, ctx) => {
    const pendingCodex = ctx.pendingCodexStarts?.get(message.name);
    const launchPending = pendingCodex !== undefined || launchLocks.has(message.name);
    const kill = Promise.resolve(pendingCodex).catch(() => {}).then(() => withLaunchLock(message.name, async () => {
      const { writer, state, sessionManager } = ctx;
      const v = state.negotiatedVersion;
      const meta = ctx.metadataStore?.get(message.name);
      const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
      const lock = conversationId === undefined ? undefined : acquireTakeoverLock(conversationId);
      if (lock === null) {
        writeError(writer, v, message.id, "tmux_error", "対象の会話は別の操作で使用中です。");
        return;
      }
      try {
        const meta = ctx.metadataStore?.get(message.name);
        const agy = meta?.agent === "agy" ? sessionInfoFromMeta(ctx.metadataStore, message.name, meta.cwd) : null;
        const worktreeResponse = await killSessionForUser(ctx, message.name);
        // kill 成功は list 応答（現況一覧）で返す（疎通確認）。
        let sessions: SessionInfo[] = [];
        try {
          sessions = await sessionManager.list();
        } catch {
          sessions = [];
        }
        if (agy !== null) sessions = [...sessions.filter((info) => info.name !== message.name), { ...agy, alive: false }];
        writeSessionListResponse(ctx, v, message.id, sessions, null, null, worktreeResponse);
      } catch (error) {
        writeError(writer, v, message.id, "tmux_error", String(error));
      } finally {
        lock?.release();
      }
    }));
    // 同じ名前の開始の後で終了する。長い起動を待つ間は別の会話の要求を読める。
    if (launchPending) ctx.trackBackground(kill);
    else return kill;
  },

  session_idle_hint: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    // アイドル起点を更新する（chat 離脱, 要件 4.2）。以後 reaper daemon が timeout 超過で kill する。
    // state は保持（bump）: 処理中（active）に離脱しても idle へ降格させない — state の権威は
    // hook / turn controller のライフサイクル通知であり、離脱はただの計時リセット。
    if (ctx.activeChatSession.name === message.name) {
      ctx.activeChatSession.name = null;
      if (ctx.processingSessions.has(message.name)) {
        // 背景購読へ降格（engine 本体の閉包経由: LRU 上限・冪等購読・猶予タイマー取消を 1 箇所に集約）。
        demoteToBackgroundSubscription(ctx, message.name);
      } else {
        ctx.hubLink.send({ type: "conversation_unsubscribe", session: message.name });
      }
      // 未回答の設問を残して離脱した → 一覧バッジへ引き継ぐ（question-hook-relay）。
      const pending = await ctx.requestHubState(message.name);
      // turn を止めない設問（Codex の非同期質問）は「あなたの番」のバッジにしない（作業中表示が消える）。
      if (pending !== null && !isNonBlockingQuestionId(pending.id)) {
        writer.write({
          type: "remote_pending",
          v,
          id: pending.id,
          session: message.name,
          kind: "question",
          summary: questionPendingSummary(pending.questions),
        });
      }
    }
    // focus の有無にかかわらず、指定 session の離脱時刻を Hub に記録する。ただし処理中会話を背景
    // 購読へ降格した直後（または hub_state で処理中と判り watch した直後）は送らない: Hub の
    // unsubscribe は購読自体を落とすため、engine の backgroundChatSessions と Hub の購読が食い違い、
    // 次の hook で再購読 → 全履歴 backfill を繰り返す嵐の一因になっていた（2026-09-07）。
    if (!ctx.backgroundChatSessions.has(message.name)) {
      ctx.hubLink.send({ type: "conversation_unsubscribe", session: message.name });
    }
  },

  session_title_set: async (message, ctx) => {
    const { writer, state, sessionManager } = ctx;
    const v = state.negotiatedVersion;
    if (ctx.metadataStore?.get(message.session)?.agent === "agy") {
      writer.write({ type: "session_title_set_result", v, id: message.id, ok: false, error: "Agy の会話に端末タイトルはありません。" });
      return;
    }
    // 会話カスタムタイトルの端末表示追随（session-title）: herdr はタブラベルへ反映、
    // tmux は no-op（SessionBackend が backend 毎に吸収）。空 title は解除=セッション名へ戻す。
    engineDiag(`session_title_set id=${message.id} session=${message.session} title=${message.title.slice(0, 40)}`);
    try {
      await sessionManager.setDisplayTitle(message.session, message.title);
      writer.write({ type: "session_title_set_result", v, id: message.id, ok: true, error: null });
    } catch (error) {
      engineDiag(`session_title_set 失敗 id=${message.id}: ${String(error)}`);
      writer.write({
        type: "session_title_set_result", v, id: message.id, ok: false, error: String(error),
      });
    }
  },

  session_start: async (message, ctx) => {
    if ((message.agentType ?? ctx.defaultAgent) === "agy") {
      const previousBot = message.resumeSessionId !== undefined && tailiiBots.conversation(message.resumeSessionId) !== undefined;
      if (previousBot || ctx.taskExecutionBotToken !== undefined ||
          message.tailiiBotId !== undefined || message.tailiiBotTaskId !== undefined ||
          message.tailiiBotMissionId !== undefined || message.tailiiBotConsultation === true ||
          message.executionRoute === "api" || message.takeOver !== undefined ||
          message.backend !== undefined || message.herdrSession !== undefined) {
        writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "launch_failed",
          "Agy の会話では Bot・API 作業・他所からの開き直し・端末の起動先指定は使えません。");
        return;
      }
    }
    let botLaunch: TailiiBotLaunch | undefined;
    try {
      if (ctx.taskExecutionBotToken !== undefined) {
        // タスクの model・権限・cwd は通常の起動指定を使い、選択した bot の文脈だけを加える。
        botLaunch = await resolveTaskExecutionBotLaunch(message, ctx, ctx.taskExecutionBotToken);
      } else {
        const previous = message.resumeSessionId ? tailiiBots.conversation(message.resumeSessionId) : undefined;
        if (previous && message.tailiiBotId !== undefined && message.tailiiBotId !== previous.botId) throw new Error("session_bot_conflict");
        const selected = previous?.botId ?? message.tailiiBotId;
        const bot = selected ? tailiiBots.get(selected) : undefined;
        if (message.tailiiBotId !== undefined && bot === undefined && !previous) throw new Error("bot_not_found");
        if (bot) {
          if (previous) {
            const provider: TailiiBotProvider = message.executionRoute === "api" ? "claude_api"
              : previous.provider === "codex" ? "codex" : "claude";
            tailiiBots.allowProvider(bot.id, provider, message.confirmTailiiBotProvider === true);
            botLaunch = { ...previous, provider };
            message = { ...message, agentType: provider === "codex" ? "codex" : "claude", tailiiBotId: bot.id };
          } else {
            if (message.resumeSessionId) throw new Error("session_bot_conflict");
            const taskId = message.tailiiBotTaskId || undefined;
            const missionId = message.tailiiBotMissionId || undefined;
            const scoped = taskId !== undefined || missionId !== undefined;
            const projectPath = await resolveBotProjectPath(message.cwd, message.baseDir, scoped);
            type BotContextReply = Extract<HubServerMessage, { type: "tailii_bot_context_result" }>;
            let result: BotContextReply | undefined;
            if (projectPath !== undefined) {
              const id = randomUUID();
              const lookup = ctx.hubRpc<BotContextReply>({
                type: "tailii_bot_context", id, projectPath, taskId, missionId,
              }, id, scoped ? 10_000 : 1_500);
              result = await lookup.catch((error: unknown) => {
                if (scoped) throw new BotContextUnavailable(error);
                return undefined;
              });
            }
            if (scoped && result?.context?.botId !== bot.id) throw new Error("bot_context_not_found");
            const provider = bot.execution.method;
            // 旧 hub が通常の問い合わせにも context を付ける場合は、担当 ID だけを読む。
            botLaunch = newBotLaunch({ bot, provider, projectPath,
              result: scoped ? result : { assignedBotId: result?.assignedBotId },
              consultation: message.tailiiBotConsultation });
            message = {
              ...message, cwd: (scoped ? result?.context?.cwd : undefined) ?? message.cwd, agentType: provider === "codex" ? "codex" : "claude",
              executionRoute: provider === "claude_api" ? "api" : undefined,
              apiAgent: provider === "claude_api" ? { ...apiBotDefaults(bot), ...message.apiAgent,
                model: bot.execution.model ?? message.apiAgent?.model ?? apiBotDefaults(bot).model,
                keySource: bot.execution.keySource ?? message.apiAgent?.keySource } : undefined,
              model: provider === "claude" ? bot.execution.model ?? message.model : undefined,
              codexModel: provider === "codex" ? bot.execution.model ?? message.codexModel : undefined,
            };
          }
        }
      }
    } catch (error) {
      if (error instanceof BotContextUnavailable && launchRejectionCode(message, message.agentType ?? ctx.defaultAgent) === CODEX_START_REJECTED) {
        writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "bot_context_unavailable", error.message);
      } else {
        const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "launch_failed";
        writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, code, code);
      }
      return;
    }
    // コピー先が端末を閉じていても、その runtime 名を元会話の再開に使い回さない。
    const namedMeta = ctx.metadataStore?.get(message.name);
    if (message.resumeSessionId !== undefined && namedMeta?.claudeCopiedFromSessionId === message.resumeSessionId &&
      (message.agentType ?? ctx.defaultAgent) === "claude") {
      message = { ...message, name: `cs-original-${message.resumeSessionId}` };
    }
    // 再開・開き直し・削除は同じ会話の排他を共有する。
    let takeoverLock: TakeoverLock | null = null;
    let archiveLock: ReturnType<typeof acquireCodexArchiveLock> | undefined;
    if (message.resumeSessionId !== undefined) {
      takeoverLock = acquireTakeoverLock(message.resumeSessionId);
      if (takeoverLock === null) {
        ctx.writer.write({
          type: "session_peer_conflict", v: ctx.state.negotiatedVersion, id: message.id,
          conversationId: message.resumeSessionId, holder: "unknown", busy: false, canTakeOver: false,
          reason: "別の端末がこの会話を開き直しています。少し待ってから開いてください。",
        });
        return;
      }
    }
    try {
    if ((message.agentType ?? ctx.defaultAgent) === "codex" && message.resumeSessionId !== undefined && ctx.codexSessionStore !== null) {
      archiveLock = acquireCodexArchiveLock("shared", ctx.codexSessionStore.codexHome);
      const error = archiveLock === null ? "codex_archive_busy" : codexResumeArchiveError(ctx, message.resumeSessionId);
      if (error !== undefined) {
        writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, error, "会話の状態を再取得してください。");
        return;
      }
    }
    // 端末なしの会話（API 作業, api-agent）。pane は作らず、hub の ApiAgentManager に開かせる。
    if (message.executionRoute === "api") {
      await withLaunchLock(message.name, async () => {
        if (await claimRuntime(ctx, message.name) === "held") {
          writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "launch_failed", "この会話は別の接続で起動中です。");
          return;
        }
        // 端末の起動と同じく、開いている間は掃除・巻き戻しの対象にせず、開けなければ今作った worktree を巻き戻す
        // （判定は worktreeJanitor が安全側で行う。resume・使用中・変更ありは消さない）。
        const releaseLaunch = beginWorktreeLaunch(message.cwd);
        if (releaseLaunch === null) {
          ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
          writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "launch_failed", "ワークツリーは別の操作で使用中です。");
          return;
        }
        let opened = false;
        try {
          if (botLaunch && !message.resumeSessionId && ctx.prewarmStore?.get(message.name) &&
              !await discardPrewarm(ctx, message.name, "bot-start")) {
            writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "launch_failed", "先行起動を終了できませんでした。");
            return;
          }
          opened = await startApiAgentSession(message, ctx, botLaunch);
        } finally {
          releaseLaunch();
          ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
          if (!opened) await rollbackLaunchWorktree(ctx, message, message.resumeSessionId ?? null);
        }
      });
      return;
    }
    const { writer, state, sessionManager, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    // agentType でセッション毎の launcher を選ぶ（未指定は host 既定 defaultAgent）。
    const sessionAgent: ChatAgent = message.agentType ?? ctx.defaultAgent;
    // Claude の新規起動と、hub が認証したタスクの再開には、指定されたモデル・権限・effort を適用する。
    // 手動で会話を再開するときは、元セッションの設定を継ぐ既定 launcher を使う。
    const perSessionClaudeLauncher =
      sessionAgent === "claude" && (message.resumeSessionId === undefined || ctx.taskExecutionBotToken !== undefined)
        ? claudeLauncherFor(ctx, message)
        : null;
    const chosenLauncher =
      sessionAgent === "agy"
        ? ctx.agyLauncher
        : sessionAgent === "codex"
          ? (ctx.codexLauncher ?? ctx.launcher)
          : (perSessionClaudeLauncher ?? ctx.launcher);
    const resumeSessionId = message.resumeSessionId ?? null;
    const shouldSubscribe = message.deferSubscribe !== true;
    if (resumeSessionId !== null && metadataStore !== null) {
      // 片方の backend が答えられなくても（tmux の socket ファイルが無い等）、答えた方で同じ会話を探す。以前は一覧ごと
      // 投げ、engine の読み取りループまで落ちて接続が切れていた（独立検証 2026-10-26）。
      const listed = sessionManager.listAvailable !== undefined
        ? await sessionManager.listAvailable()
        : { sessions: await sessionManager.list(), unavailable: [] };
      const aliases = listed.sessions;
      if (ctx.taskExecutionBotToken !== undefined && sessionAgent === "claude" && aliases.some((info) =>
        info.alive && info.executionRoute === "api" && (info.providerSessionId ?? info.claudeSessionId) === resumeSessionId)) {
        writeError(writer, v, message.id, "held_externally", "この会話は API 作業で開いています。");
        return;
      }
      const liveAliases = aliases.filter((info) => {
        if (!info.alive || info.name === message.name) return false;
        const aliasAgent = info.agent ?? "claude";
        return aliasAgent === sessionAgent && info.providerSessionId === resumeSessionId;
      });
      let liveAlias: SessionInfo | undefined;
      for (const candidate of liveAliases) {
        // Claude の tmux が残っていても pane がシェルだけなら再利用不能。launcher の
        // --resume 経路へ進める。Codex / Agy は TUI の状態に依存しない。
        if ((sessionAgent === "codex" || sessionAgent === "agy" || await sessionManager.agentProcessAlive(candidate.name)) &&
            !resumeNameConflict(metadataStore.get(candidate.name), sessionAgent, resumeSessionId)) {
          liveAlias = candidate;
          break;
        }
      }
      if (liveAlias !== undefined) {
        engineDiag(
          `session_start resume alias reuse existing=${liveAlias.name} requested=${message.name} providerSessionId=${resumeSessionId}`,
        );
        // 通常再開はここで購読してアクティブ化する。prepare は正しい serve が開くまで遅延する。
        if (!await activateOrTouchSession(
          ctx, writer, v, message.id, liveAlias.name, shouldSubscribe,
        )) return;
        writeSessionListResponse(
          ctx, v, message.id, shouldSubscribe ? aliases : [liveAlias], null, liveAlias.name,
        );
        return;
      }
      // 答えた backend に動いている同じ会話が無い。答えられなかった backend に、この起動の後に動いていた記録があれば、
      // 見えないだけで動いている可能性がある（socket ファイルだけが消えた tmux 等）ので起動しない（二重になる）。
      if (sessionAgent !== "agy" && listed.unavailable.length > 0 && conversationMayRunOn(
        metadataStore.all(), listed.unavailable, sessionAgent, resumeSessionId, Date.now() / 1_000 - os.uptime(),
      )) {
        engineDiag(
          `session_start resume 見送り（backend 応答なし: ${listed.unavailable.join(",")}） providerSessionId=${resumeSessionId}`,
        );
        writeError(writer, v, message.id, "tmux_error", RESUME_BLOCKED_BY_UNAVAILABLE_BACKEND);
        return;
      }
    }
    if (chosenLauncher === null) {
      // 未注入（テスト構成漏れ等）: 安全側 — 実起動せず構造化 error を返す。
      process.stderr.write("[tailii-host engine] session_start: launcher 未構成\n");
      writeError(writer, v, message.id, launchRejectionCode(message, sessionAgent), "launch 機能が構成されていません。");
      return;
    }
    // 他所で動いている同じ会話を確かめる（peer-takeover）。Claude の再開だけ（Codex は書き込みロックで別に断られる）。
    let takeover: LaunchTakeover | null = null;
    if (resumeSessionId !== null && sessionAgent === "claude") {
      const outcome = await checkPeersBeforeResume({
        conversationId: resumeSessionId,
        requestedName: message.name,
        peerCheck: message.peerCheck === true,
        takeOver: message.takeOver,
        allowParallel: message.allowParallel === true,
        store: metadataStore,
        ...(ctx.peerProbe !== undefined ? { probe: ctx.peerProbe } : {}),
        log: engineDiag,
      });
      if (outcome.kind === "conflict") {
        writer.write({ type: "session_peer_conflict", v, id: message.id, ...outcome.conflict });
        return;
      }
      if (outcome.kind === "takeover") takeover = outcome.takeover;
    }
    await withLaunchLock(message.name, () => startUnderLock(message, ctx, {
      sessionAgent, chosenLauncher, resumeSessionId, shouldSubscribe, takeover, botLaunch,
    }));
    } finally {
      archiveLock?.release();
      takeoverLock?.release();
    }
  },

  session_peer_check: async (message, ctx) => {
    // 会話を開く前の問い合わせ（peer-takeover）。起動はしない。アプリは一覧の上で確認を出す。
    const v = ctx.state.negotiatedVersion;
    const agy = ctx.metadataStore?.findByProviderSessionId("agy", message.conversationId) ?? null;
    if (agy !== null) {
      writeError(ctx.writer, v, message.id, "peer_check_unsupported", "Agy の会話は開き直しの確認に対応していません。");
      return;
    }
    const outcome = await checkPeersBeforeResume({
      conversationId: message.conversationId,
      ...(message.name !== undefined ? { requestedName: message.name } : {}),
      peerCheck: true,
      takeOver: undefined,
      allowParallel: false,
      store: ctx.metadataStore,
      ...(ctx.peerProbe !== undefined ? { probe: ctx.peerProbe } : {}),
      log: engineDiag,
    });
    if (outcome.kind === "conflict") {
      ctx.writer.write({ type: "session_peer_check_response", v, id: message.id, clear: false, ...outcome.conflict });
      return;
    }
    ctx.writer.write({
      type: "session_peer_check_response", v, id: message.id, conversationId: message.conversationId, clear: true,
    });
  },

  session_prewarm: async (message, ctx) => {
    // 新規会話（Claude）の先行起動（session-prewarm）。応答は無い（iOS は送りっぱなし）。
    const { sessionManager, metadataStore, prewarmStore } = ctx;
    if (prewarmStore === null || metadataStore === null) return;
    await withLaunchLock(message.name, async () => {
      if (metadataStore.get(message.name)?.agent === "agy") return;
      const fingerprint = prewarmFingerprint(message);
      const nowSeconds = Math.floor(Date.now() / 1_000);
      const existing = prewarmStore.get(message.name);
      if (existing === null) {
        // 先行起動の記録が無い同名の会話（実在の会話）には触らない。
        const meta = metadataStore.get(message.name);
        if (meta !== null) {
          const id = meta.providerSessionId ?? meta.claudeSessionId;
          const used = id !== undefined && claudeTranscriptExists(meta.cwd, id);
          if (used || await prewarmSessionLive(ctx, message.name) !== "gone") {
            engineDiag(`session_prewarm 見送り（同名の会話あり） name=${message.name}`);
            return;
          }
        }
      } else if (existing.fingerprint === fingerprint && await prewarmSessionLive(ctx, message.name) === "live") {
        // 同じ起動パラメータで先行起動済み。期限だけ延ばす。
        prewarmStore.put({ ...existing, touchedAt: nowSeconds });
        return;
      } else {
        // パラメータが変わった（モデル・モード・会話名等）か、起動済みの Claude が居ない。閉じて起動し直す。
        if (!await discardPrewarm(ctx, message.name, existing.fingerprint === fingerprint ? "dead" : "params-changed")) {
          return;
        }
      }
      const launcher = claudeLauncherFor(ctx, message);
      if (launcher === null) return;
      if (await claimRuntime(ctx, message.name) === "held") {
        // 別の接続が同じ名前を起動中（送信の session_start 等）。先行起動はしない。
        engineDiag(`session_prewarm 見送り（起動中） name=${message.name}`);
        return;
      }
      const claudeSessionId = randomUUID();
      // 記録は起動の前に書く: 起動の途中で別の接続の session_start が来ても先行起動だと分かる。
      prewarmStore.put({
        name: message.name, fingerprint, claudeSessionId, createdAt: nowSeconds, touchedAt: nowSeconds,
      });
      let launched = false;
      try {
        const result = await launcher(
          message.cwd, message.name, message.baseDir ?? null, null, claudeSessionId,
          message.title ?? null,
          message.outputStyle !== undefined || message.todoTools === true
            ? { outputStyle: message.outputStyle ?? null, todoTools: message.todoTools === true, worktree: null }
            : undefined,
        );
        launched = result.exitCode === 0;
        engineDiag(
          `session_prewarm 起動 name=${message.name} exit=${result.exitCode} id=${claudeSessionId}` +
            (launched ? "" : ` err=${result.errorText.slice(0, 100)}`),
        );
      } catch (error) {
        engineDiag(`session_prewarm 起動失敗 name=${message.name}: ${String(error)}`);
      } finally {
        ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
        if (!launched) prewarmStore.remove(message.name);
      }
    });
  },

  session_prewarm_cancel: async (message, ctx) => {
    // 送らずにドラフトを離れた（session-prewarm）。先行起動のまま使われていないものだけ閉じる。
    const { prewarmStore, metadataStore } = ctx;
    if (prewarmStore === null) return;
    await withLaunchLock(message.name, async () => {
      const record = prewarmStore.get(message.name);
      if (record === null) return;
      const cwd = metadataStore?.get(message.name)?.cwd ?? null;
      if (cwd !== null && claudeTranscriptExists(cwd, record.claudeSessionId)) {
        // 会話が始まっている（記録の消し忘れ）。閉じずに記録だけ消す。
        prewarmStore.remove(message.name);
        return;
      }
      await discardPrewarm(ctx, message.name, "cancelled");
    });
  },
};

type SessionStartMessage = Extract<ControlMessage, { type: "session_start" }>;

/** 起動 ID を送る新しい依頼元には、作成前の失敗を判別できるコードで返す。 */
function launchRejectionCode(message: SessionStartMessage, agent: ChatAgent): string {
  return agent === "codex" && message.resumeSessionId === undefined && message.codexStartId !== undefined
    ? CODEX_START_REJECTED : "launch_failed";
}

/** 起動（または先行起動の採用）が成立した session_start へ、現況一覧で応答する。 */
async function writeLaunchedResponse(
  ctx: HandlerContext,
  message: SessionStartMessage,
  shouldSubscribe: boolean,
  createdCodexThreadId?: string,
): Promise<void> {
  const { writer, state, sessionManager, metadataStore } = ctx;
  const v = state.negotiatedVersion;
  const isAgy = (message.agentType ?? ctx.defaultAgent) === "agy" ||
    metadataStore?.get(message.name)?.agent === "agy";
  const exactResponse = (row: SessionInfo): boolean =>
    createdCodexThreadId === undefined || row.providerSessionId === createdCodexThreadId;
  const writeSingle = (row: SessionInfo): void => {
    if (exactResponse(row)) writeSessionListResponse(ctx, v, message.id, [row], null, message.name);
    else writeError(writer, v, message.id, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE);
  };
  const metadataRow = () => sessionInfoFromMeta(metadataStore, message.name, message.cwd);

  if (!shouldSubscribe) {
    // prepare の応答は対象会話だけを返す。端末一覧が読めなければメタデータを使う。
    let adopted: SessionInfo | undefined;
    if (!isAgy) {
      try {
        adopted = (await sessionManager.list()).find((row) => row.name === message.name && exactResponse(row));
      } catch { /* メタデータから応答する。 */ }
    }
    writeSingle(adopted ?? metadataRow());
    return;
  }
  try {
    const sessions = await sessionManager.list();
    const index = sessions.findIndex((row) => row.name === message.name);
    if (isAgy || createdCodexThreadId !== undefined && (index < 0 || !exactResponse(sessions[index]!))) {
      const row = metadataRow();
      if (!exactResponse(row)) {
        writeError(writer, v, message.id, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE);
        return;
      }
      if (index < 0) sessions.push(row);
      else sessions[index] = row;
    }
    writeSessionListResponse(ctx, v, message.id, sessions, null, message.name);
  } catch {
    // 一覧生成中にメタデータが差し替わっても、元の RPC と一致する場合だけ成功を返す。
    try { writeSingle(metadataRow()); }
    catch { /* 切断後の書き込み失敗は握り潰す。 */ }
  }
}

/** session_start の起動部分（会話名ごとの直列化の内側で走る, session-prewarm）。 */
async function startUnderLock(
  message: SessionStartMessage,
  ctx: HandlerContext,
  plan: {
    sessionAgent: ChatAgent;
    chosenLauncher: NonNullable<HandlerContext["launcher"]>;
    resumeSessionId: string | null;
    shouldSubscribe: boolean;
    /** 他所の同じ会話を終了させて開き直す（peer-takeover）。 */
    takeover?: LaunchTakeover | null;
    botLaunch?: TailiiBotLaunch;
  },
): Promise<void> {
  const { writer, state, sessionManager, metadataStore } = ctx;
  const v = state.negotiatedVersion;
  const { sessionAgent, chosenLauncher, resumeSessionId, shouldSubscribe } = plan;
  const takeover = plan.takeover ?? null;
  let runtimeClaim = await claimRuntime(ctx, message.name);
  if (sessionAgent === "codex" && resumeSessionId === null && message.codexReasoningSummary !== undefined &&
    await ctx.codexReasoningSummaryHubState() !== "supported") {
    if (runtimeClaim !== "held") {
      try { await rollbackLaunchWorktree(ctx, message, resumeSessionId); }
      finally { ctx.hubLink.send({ type: "runtime_claim_release", session: message.name }); }
    }
    writeError(writer, v, message.id, launchRejectionCode(message, sessionAgent), "思考の要約の設定を適用できるホストに接続できません。");
    return;
  }
  if (runtimeClaim === "held" && resumeSessionId === null && ctx.prewarmStore?.get(message.name) != null) {
    // 別の接続（再接続前の engine 等）がこの名前を先行起動している最中。現れた会話をそのまま使うと、
    // 起動パラメータ（モード・モデル・会話名）を照合せずに採用してしまう。起動を終えて claim が空くのを
    // 待ち、下の照合つきの採用へ進む。
    runtimeClaim = await waitForRuntimeClaim(ctx, message.name);
    if (runtimeClaim === "held") {
      // 下の「現れるのを待って使う」へは進まない（照合なしの採用になる。session_start は直列処理なので、
      // さらに待つと別の会話への送信まで ACK 予算を超えて待たせる）。
      writeError(writer, v, message.id, "launch_failed",
        "他の接続による会話の起動準備が終わりませんでした。もう一度送信してください。");
      return;
    }
  }
  if (runtimeClaim === "held" && sessionAgent === "codex" && resumeSessionId === null) {
    // 名前だけが一致する他の接続の会話を、新規作成の応答として採用しない。
    writeError(writer, v, message.id, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE);
    return;
  }
  if (runtimeClaim === "held" && plan.botLaunch && resumeSessionId === null) {
    writeError(writer, v, message.id, "launch_failed", "この会話は別の接続で起動中です。");
    return;
  }
  if (runtimeClaim === "held") {
    const appeared = await waitForLiveSession(sessionManager, (info) => {
      if (resumeSessionId === null) return info.name === message.name;
      return (info.agent ?? "claude") === sessionAgent && info.providerSessionId === resumeSessionId &&
        !(ctx.taskExecutionBotToken !== undefined && info.executionRoute === "api") &&
        !resumeNameConflict(metadataStore?.get(info.name) ?? null, sessionAgent, resumeSessionId);
    });
    if (appeared !== null) {
      // 別の接続の先行起動（session-prewarm）が起動中だった。その Claude をこの会話として使うので、
      // 先行起動の印を外す（残すと一覧に出ず、期限切れで閉じられる）。
      if (resumeSessionId === null) ctx.prewarmStore?.remove(message.name);
      if (!await activateOrTouchSession(
        ctx, writer, v, message.id, appeared.name, shouldSubscribe,
      )) return;
      if (shouldSubscribe) {
        try { writeSessionListResponse(ctx, v, message.id, await sessionManager.list(), null, appeared.name); }
        catch { writeSessionListResponse(ctx, v, message.id, [appeared], null, appeared.name); }
      } else {
        writeSessionListResponse(ctx, v, message.id, [appeared], null, appeared.name);
      }
    } else {
      writeError(writer, v, message.id, "launch_failed", "他の接続による会話の起動を確認できませんでした。");
    }
    return;
  }
  if (resumeSessionId !== null && metadataStore !== null) {
    const meta = metadataStore.get(message.name);
    if (meta?.executionRoute === "api" || resumeNameConflict(meta, sessionAgent, resumeSessionId)) {
      let canLaunch = false;
      try {
        const available = sessionManager.listAvailable !== undefined
          ? await sessionManager.listAvailable()
          : { sessions: await sessionManager.list(), unavailable: [] };
        canLaunch = !available.sessions.some((info) => info.name === message.name && info.alive) &&
          (meta?.executionRoute === "api" || !available.unavailable.includes(meta?.backend ?? "tmux"));
      } finally {
        if (!canLaunch) ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
      }
      if (!canLaunch) {
        writeError(writer, v, message.id, "launch_failed", RESUME_NAME_CONFLICT);
        return;
      }
    }
  }
  // 先行起動（session-prewarm）の採用: ドラフトで打ち始めた時点で同じ起動パラメータの Claude を
  // 裏で起動済みなら、それをこの会話として使う（送信してから Claude の起動を待たない）。
  // パラメータが違う・Claude が居ない先行起動は閉じてから従来どおり起動する（同じ名前の pane を
  // 再利用すると、新しく採番した会話 id と実際に動いている Claude の id が食い違う）。
  const prewarm = resumeSessionId === null ? ctx.prewarmStore?.get(message.name) ?? null : null;
  if (prewarm !== null) {
    let adopted = false;
    try {
      const meta = metadataStore?.get(message.name) ?? null;
      adopted = plan.botLaunch === undefined && sessionAgent === "claude" && message.worktree === undefined &&
        prewarm.fingerprint === prewarmFingerprint(message) &&
        // 更新前の先行起動には Remote Control の起動限定設定と初回入力の確認がない。
        meta?.claudeLaunchId !== undefined &&
        (meta?.claudeSessionId ?? meta?.providerSessionId) === prewarm.claudeSessionId &&
        // 期限の間際は採用しない（reaper は engine の直列化の外で期限切れを閉じる。採用と閉じるが
        // すれ違って採用直後の会話を閉じないよう、reaper の期限より手前で打ち切る）。
        !prewarmExpired(prewarm, Math.floor(Date.now() / 1_000), PREWARM_TTL_SECONDS - PREWARM_ADOPT_MARGIN_SECONDS) &&
        await prewarmSessionLive(ctx, message.name) === "live";
      if (adopted) {
        ctx.prewarmStore?.remove(message.name);
        engineDiag(
          `session_start 先行起動を採用 name=${message.name} id=${prewarm.claudeSessionId} ` +
            `先行=${Math.max(0, Math.floor(Date.now() / 1_000) - prewarm.createdAt)}s`,
        );
      } else if (!await discardPrewarm(ctx, message.name, "start-mismatch")) {
        // 閉じられないまま起動すると既存の pane を再利用して会話 id が食い違う（出力の出ない会話になる）。
        ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
        writeError(writer, v, message.id, "launch_failed",
          "前の起動準備を片付けられませんでした。もう一度送信してください。");
        return;
      }
    } finally {
      if (adopted) ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
    }
    if (adopted) {
      if (!await activateOrTouchSession(ctx, writer, v, message.id, message.name, shouldSubscribe)) return;
      await writeLaunchedResponse(ctx, message, shouldSubscribe);
      return;
    }
  }
  // 新規起動は host 生成の session-id で claude を起動し（`--session-id <uuid>`）、
  // 会話 jsonl 名を事前に確定させる。tail はその id の jsonl だけを追うため、同一 cwd に
  // 別の稼働セッションがあっても、そのログが新セッションへ流れ込まない（取り違え防止）。
  const newSessionId =
    sessionAgent === "claude" && resumeSessionId === null ? randomUUID() : null;
  // codex は session-id 固定を持たず mtime で rollout を解決するため、新規起動は
  // 「起動時刻より後に更新された rollout」に限定する（古い rollout の流入防止）。
  // claude は preferred=newSessionId で厳密束縛するため newerThanMs は効かない（無害）。
  const launchedAtMs = Date.now();
  const prevAgyMeta = sessionAgent === "agy" ? metadataStore?.get(message.name) ?? null : null;
  engineDiag(
    `session_start launcher 呼出前 cwd=${message.cwd} name=${message.name} resume=${resumeSessionId ?? "nil"} newId=${newSessionId ?? "nil"}`,
  );
  let result;
  // 起動中の cwd は掃除・巻き戻しの対象にしない（同じ worktree へ並行して起動する場合の保護）。
  const releaseLaunch = beginWorktreeLaunch(message.cwd);
  if (releaseLaunch === null) {
    ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
    writeError(writer, v, message.id, launchRejectionCode(message, sessionAgent), "ワークツリーは別の操作で使用中です。");
    return;
  }
  try {
    result = await chosenLauncher(
      message.cwd, message.name, message.baseDir ?? null, resumeSessionId, newSessionId,
      message.title ?? null,
      sessionAgent === "agy"
        ? (message.model !== undefined || message.agyMode !== undefined || message.agyEffort !== undefined
            ? {
                ...(message.model !== undefined ? { model: message.model } : {}),
                ...(message.agyMode !== undefined ? { agyMode: message.agyMode } : {}),
                ...(message.agyEffort !== undefined ? { agyEffort: message.agyEffort } : {}),
              }
            : undefined)
        : sessionAgent === "codex"
        ? {
            codexModel: message.codexModel ?? null,
            codexSandbox: message.codexSandbox ?? null,
            ...(resumeSessionId === null && message.codexReasoningSummary !== undefined
              ? { codexReasoningSummary: message.codexReasoningSummary } : {}),
            ...(resumeSessionId === null && message.codexStartId !== undefined ? { codexStartId: message.codexStartId } : {}),
            ...(resumeSessionId === null && message.codexRecoverThreadId !== undefined
              ? { codexRecoverThreadId: message.codexRecoverThreadId } : {}),
            ...(resumeSessionId === null && ctx.startCodexThread !== undefined
              ? { startCodexThread: (options, recoverThreadId) => ctx.startCodexThread!(options, message.name, recoverThreadId) } : {}),
            tailiiBot: plan.botLaunch,
            ...(message.backend !== undefined || message.herdrSession !== undefined
              ? { placement: {
                  ...(message.backend !== undefined ? { backend: message.backend } : {}),
                  ...(message.herdrSession !== undefined ? { herdrSession: message.herdrSession } : {}),
                } }
              : {}),
          }
        : sessionAgent === "claude" && (message.outputStyle !== undefined || message.todoTools === true ||
            message.worktree !== undefined || takeover !== null || message.backend !== undefined ||
            message.herdrSession !== undefined || plan.botLaunch !== undefined)
          ? {
              // 出力スタイル（新規起動の `--settings`）・Task/Todo ツール env（新規 / resume 共通）・
              // PR/MR worktree（メタデータ cwd の記録先, worktree-from-pr）・開き直し（peer-takeover）・
              // 起動先の明示（tailii-chat-cli 第 2 段）。
              outputStyle: message.outputStyle ?? null,
              tailiiBot: plan.botLaunch,
              todoTools: message.todoTools === true,
              worktree: message.worktree ?? null,
              ...(takeover !== null ? { takeover } : {}),
              ...(message.backend !== undefined || message.herdrSession !== undefined
                ? { placement: {
                  ...(message.backend !== undefined ? { backend: message.backend } : {}),
                  ...(message.herdrSession !== undefined ? { herdrSession: message.herdrSession } : {}),
                } }
                : {}),
            }
          : undefined,
    );
  } catch (error) {
    releaseLaunch();
    await rollbackLaunchWorktree(ctx, message, resumeSessionId);
    throw error;
  } finally {
    releaseLaunch();
    ctx.hubLink.send({ type: "runtime_claim_release", session: message.name });
  }
  engineDiag(
    `session_start launcher 結果 exit=${result.exitCode} err=${result.errorText.slice(0, 100)}`,
  );
  if (result.exitCode === 0) {
    if (sessionAgent === "agy") {
      preserveAgyMetaFields(metadataStore, message.name, {
        title: message.title ?? prevAgyMeta?.title,
        updatedAt: prevAgyMeta?.updatedAt,
      });
    }
    // API 作業を使ったことがある会話を端末で再開した → 最後の実行経路を端末にする（一覧からの開き直しを端末にする。
    // 台帳＝利用額の記録は消さない。台帳が無い会話には何も書かない, api-agent-handoff）。
    if (resumeSessionId !== null && sessionAgent === "claude") {
      try { new ApiAgentLedgerStore().setRoute(resumeSessionId, "terminal"); } catch { /* 一覧の印だけの問題。 */ }
    }
    const providerSessionId =
      result.providerSessionId ?? resumeSessionId ?? newSessionId;
    if (sessionAgent === "codex" && resumeSessionId === null && result.providerSessionId !== undefined &&
      metadataStore?.get(message.name)?.providerSessionId !== result.providerSessionId) {
      writeError(writer, v, message.id, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE);
      return;
    }
    // cwd は launcher が権威記録した解決後 cwd（メタ）を優先。
    // 通常起動/再開はここで購読してアクティブ化する。prepare は reattach まで遅延する。
    // tail は確定した会話 id（resume=既存 id / 新規=生成 id）だけを追う。newerThanMs は
    // codex（mtime 解決）の新規起動でのみ効き、claude は preferred で厳密束縛される。
    const activate = shouldSubscribe && ctx.isLaunchForegroundCurrent?.() !== false;
    if (!await activateOrTouchSession(
      ctx, writer, v, message.id, message.name, activate,
      providerSessionId === null && resumeSessionId === null ? launchedAtMs : undefined,
    )) return;
    await writeLaunchedResponse(ctx, message, activate,
      sessionAgent === "codex" && resumeSessionId === null ? result.providerSessionId : undefined);
  } else {
    if (sessionAgent === "codex" && resumeSessionId === null && result.providerSessionId !== undefined) {
      writeError(writer, v, message.id, CODEX_TERMINAL_FAILED, codexTerminalFailedMessage(result.providerSessionId),
        result.providerSessionId);
      return;
    }
    if (result.errorCode === CODEX_START_UNCERTAIN) {
      // スレッドが作られた可能性がある cwd は残す。
      writeError(writer, v, message.id, CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE);
      return;
    }
    const m = result.errorText || `launch 失敗 (exit ${result.exitCode})`;
    await rollbackLaunchWorktree(ctx, message, resumeSessionId);
    writeError(writer, v, message.id, launchRejectionCode(message, sessionAgent), m);
  }
}

/**
 * 新規起動に失敗したとき、ドラフトが今作った worktree を巻き戻す（再送のたびに増えないように）。
 * resume や PR / MR worktree（claude 自身が作る）は対象外。判定は worktreeJanitor が安全側で行う。
 */
async function rollbackLaunchWorktree(
  ctx: HandlerContext,
  message: Extract<ControlMessage, { type: "session_start" }>,
  resumeSessionId: string | null,
): Promise<void> {
  if (resumeSessionId !== null || message.worktree !== undefined || message.codexRecoverThreadId !== undefined) return;
  if ((message.agentType ?? ctx.defaultAgent) === "codex" && ctx.metadataStore?.hasCodexThreadStart(message.name)) return;
  await rollbackFailedLaunchWorktree(ctx, message.cwd);
}

/**
 * 利用者の明示操作によるセッション終了（session_kill / conversation_delete 共用）。
 * 端末の kill に失敗したら throw する。Tailii 作成の worktree は clean なら掃除する（fail-open）。
 */
export async function killSessionForUser(
  ctx: HandlerContext,
  name: string,
  /**
   * `tailiiWorktreesOnly`: Tailii が作った worktree だけを片付け対象にする（会話の完全削除）。
   * `keepWorktree`: 作業フォルダ（worktree）を消さない。API 作業への引き継ぎ・元へ戻すでは
   * 同じ作業フォルダで会話を続けるので、変更なしの worktree の自動削除を走らせない（api-agent-handoff）。
   */
  options: { tailiiWorktreesOnly?: boolean; keepWorktree?: boolean } = {},
): Promise<WorktreeResponseFields | null> {
  const { sessionManager, metadataStore } = ctx;
  // cwd の権威は tmux の現在位置ではなく永続 SessionMetadataStore。
  const killedMeta = metadataStore?.get(name) ?? null;
  const killedCwd = killedMeta?.cwd ?? null;
  const killedConversationId = killedMeta?.providerSessionId ?? killedMeta?.claudeSessionId ?? null;
  // 明示 kill はユーザー意思なので処理中保護より優先する（保護記録も掃除）。
  ctx.processingSessions.delete(name);
  ctx.backgroundChatSessions.delete(name);
  ctx.hubLink.send({ type: "conversation_unsubscribe", session: name });
  ctx.codexTurnController?.closeSession(name);
  // kill する会話を tail 中なら止める（生かしたままだと再オープンの open() が
  // 「同一会話 tail 中」でスキップし、履歴が再生されず空表示になる）。
  if (ctx.activeChatSession.name === name) {
    ctx.activeChatSession.name = null;
  }
  if (killedMeta?.agent !== "agy") {
    await sessionManager.kill(name);
  }
  // kill 成功後だけ Hub の actor / durable queue / delivered receipt を廃棄する。
  // 同名セッションを後日作り直しても、旧会話の queued 入力を注入させない。
  ctx.hubLink.send({ type: "session_retire", session: name });
  if (options.keepWorktree === true) return null;
  if (killedCwd === null) return null;
  try {
    return await settleWorktreeAfterKill(
      ctx, { name, cwd: killedCwd, conversationId: killedConversationId },
      { tailiiOnly: options.tailiiWorktreesOnly === true },
    );
  } catch (error) {
    // worktree の判定・掃除は fail-open。ユーザーが要求した kill の成功を覆さない。
    engineDiag(`session_kill worktree 掃除失敗 path=${killedCwd}: ${String(error)}`);
    return { worktreePath: killedCwd };
  }
}

function preserveAgyMetaFields(
  store: HandlerContext["metadataStore"],
  name: string,
  prev: { title?: string | undefined; updatedAt?: number | undefined },
): void {
  if (store == null) return;
  try {
    const current = store.get(name);
    if (current === null || current.agent !== "agy") return;
    const nextTitle = current.title ?? (prev.title && prev.title.length > 0 ? prev.title : undefined);
    const nextUpdatedAt =
      prev.updatedAt !== undefined
        ? Math.max(current.updatedAt ?? 0, prev.updatedAt)
        : current.updatedAt;
    if (nextTitle === current.title && nextUpdatedAt === current.updatedAt) return;
    store.put({
      ...current,
      ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
    });
  } catch {
    // メタデータの補助保存失敗で session_start / reattach を落とさない。
  }
}
