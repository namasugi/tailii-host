import { tailiiBots } from "../tailiiBot/store.js";
// engine/context.ts
// engine の 1 接続分の共有状態（HandlerContext）と、ハンドラ横断で使う小ヘルパー群。
// handleLine のドメイン別ハンドラ（handlers/）は全てここ経由で状態に触る。

import { randomUUID } from "node:crypto";
import type { ChatAgent } from "../chat/chatTailController.js";
import type { CodexAccountUsageProvider } from "../codex/codexAccountUsage.js";
import type { AgyAccountUsageProvider } from "../agy/agyUsage.js";
import type { AgyDraftModelsProvider } from "../agy/agyModelCatalog.js";
import type { CodexAppServerManager, CodexThreadStartOptions } from "../codex/codexAppServer.js";
import type { CodexTurnControllerRuntime } from "../codex/codexNativeTurnController.js";
import type { ClaudeSessionStore } from "../sessions/claudeSessionStore.js";
import type { CodexSessionStore } from "../codex/codexSessionStore.js";
import type { AgySessionStoreLike } from "../agy/agySessionStore.js";
import type { HubLink } from "../hub/hubClient.js";
import type { HubClientMessage, HubServerMessage } from "../hub/hubProtocol.js";
import { bumpHeartbeat } from "../sessions/heartbeat.js";
import type { ImageService } from "../chat/imageService.js";
import type { EngineLauncher } from "../commands/launch.js";
import type { LineWriter } from "../shared/lineWriter.js";
import type { AccountIdentityProvider } from "../services/accountIdentity.js";
import type { ClaudeModelListProvider } from "../services/claudeModelCatalog.js";
import type { HostVersionsProvider } from "../services/hostVersions.js";
import type { PlanUsageProvider } from "../services/planUsageFetcher.js";
import type { PreviewServer } from "../services/previewServer.js";
import type { AuthFlowManager } from "../services/authFlowManager.js";
import {
  PROTOCOL_V1,
  type ControlMessage,
  type QuestionPromptQuestion,
  type SessionInfo,
} from "../protocol.js";
import type { SessionListService } from "../sessions/sessionListService.js";
import type { SessionMeta, SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { PrewarmStore as PrewarmStoreImpl, type PrewarmStore } from "../sessions/prewarmStore.js";
import type {
  OfficialAppProvider,
  OfficialAppRuntimeContext,
  OfficialAppsService,
} from "../services/officialApps.js";
import { claudeTranscriptPathFor } from "../sessions/transcriptPath.js";
import { sleep } from "../shared/sleep.js";
import type { SessionBackend, SessionBackendKind } from "../backend/sessionBackend.js";
import type { PeerProbe } from "../services/peerTakeover.js";

export function engineDiag(message: string): void {
  if (process.env["TAILII_DEBUG"] === "1") process.stderr.write(`[tailii-host engine] ${message}\n`);
}

export interface EngineState {
  codexListedIds?: Set<string>;
  codexSearchSnapshot?: { scope: string; results: import("../protocol.js").SessionSearchResult[] };
  codexListRequestGeneration?: number;
  negotiatedVersion: number;
  /** 相手が `tailii-host chat`（Bot・スクリプト）か。会話の購読（前面表示扱い）をしない（tailii-chat-cli）。 */
  clientKind?: "cli";
  /**
   * 相手のアプリが `pc:cwd` を理解すると名乗った（channel_hello の `workdirChange`, session-workdir-change）。名乗らない
   * 接続へは `pc:cwd` を送らない（古いアプリは知らない `pc:*` を通常の行として表示する）。
   */
  workdirChange?: boolean;
  /** 相手のアプリが pc:model-fallback を理解すると名乗った。 */
  modelFallback?: boolean;
  codexConfirmedPermissions?: boolean;
  autoCompactWindow?: boolean;
  /** 相手のアプリが pc:claude-context-window の現在値を受け取れる。 */
  claudeContextWindow?: boolean;
  ownMaxVersion: number;
  modeSetInFlight: Set<string>;
  sessionSearchAbort?: AbortController;
  apiDelegates?: Map<string, AbortController>;
  apiDelegateResponses?: Map<string, Extract<ControlMessage, { type: "api_delegate_response" }>>;
  apiDelegateCancelled?: Set<string>;
  apiDelegateAttempted?: Set<string>;
  /** この接続の端末が最後に申告した在席（push v1。hub 再接続時に送り直す）。 */
  pushPresence?: { deviceId: string; state: "foreground" | "background" };
  /** アプリ背景中に転送を止めた画面プレビュー。会話ごとの最新 1 枚だけを前面復帰時に送る。 */
  pendingPanePreviews: Map<string, Extract<ControlMessage, { type: "pane_preview" }>>;
}

export interface ModeTiming {
  getPollMs: number;
  getAttempts: number;
  setInitialPollMs: number;
  setInitialTimeoutMs: number;
  setSettleMs: number;
  setChangePollMs: number;
  setChangeTimeoutMs: number;
  /** 中断キー注入後、書き戻された発話を入力欄に探す間隔 / 上限（prompt-cancelled）。 */
  cancelDetectPollMs: number;
  cancelDetectTimeoutMs: number;
}

export const DEFAULT_MODE_TIMING: ModeTiming = {
  getPollMs: 250,
  getAttempts: 4,
  setInitialPollMs: 300,
  setInitialTimeoutMs: 10_000,
  setSettleMs: 150,
  setChangePollMs: 150,
  setChangeTimeoutMs: 1_500,
  // 実測 2.1.263: C-c から書き戻しまで 1.5s 未満。TUI 再描画の遅れを見て 2.5s まで待つ。
  cancelDetectPollMs: 300,
  cancelDetectTimeoutMs: 2_500,
};

export interface HandlerContext {
  writer: LineWriter;
  state: EngineState;
  sessionManager: SessionBackend;
  /** 新規セッションの端末バックエンド解決子（launch 毎に読む）。 */
  backendKind: () => SessionBackendKind;
  /** backend_set の永続化先。 */
  backendWriter: (kind: SessionBackendKind) => void;
  /** 新しい会話を入れる herdr セッション名の解決子（launch 毎に読む, herdr-session-setting）。 */
  herdrSessionName: () => string;
  /** backend_set の `herdrSession` の永続化先。 */
  herdrSessionWriter: (name: string) => void;
  /** herdr 導入済み判定。 */
  herdrInstalledProbe: () => boolean;
  /** 他所で動いている同じ会話を調べる手段（peer-takeover。テスト注入用。未指定は実プロセスを調べる）。 */
  peerProbe?: PeerProbe;
  imageService: ImageService | null;
  launcher: EngineLauncher | null;
  /** codex セッション用 launcher（session_start の agentType=codex 時に使用）。 */
  codexLauncher: EngineLauncher | null;
  startCodexThread?: (options: CodexThreadStartOptions, session: string, recoverThreadId?: string) => Promise<string | null>;
  codexReasoningSummaryHubState: () => Promise<"supported" | "unsupported" | "unavailable">;
  /** agy セッション用 launcher（session_start の agentType=agy 時に使用）。 */
  agyLauncher: EngineLauncher | null;
  sessionListService: SessionListService | null;
  metadataStore: SessionMetadataStore | null;
  /** 新規会話の先行起動の記録（session-prewarm）。null は先行起動を扱わない（テスト構成等）。 */
  prewarmStore: PrewarmStore | null;
  hubLink: HubLink;
  requestHubState: (session: string) => Promise<{ id: string; questions: QuestionPromptQuestion[] } | null>;
  hubRpc: <T extends HubServerMessage>(request: HubClientMessage, id: string, timeoutMs: number) => Promise<T>;
  taskExecutionBotToken?: string;
  setTaskWatch?: (enabled: boolean) => void;
  startHostNotices?: () => void;
  hasTaskSessions?: () => boolean;
  taskIdFor?: (entry: { name?: string; conversationId?: string }) => string | undefined;
  taskCodexSandboxScopeFor?: (conversationId: string) => "work" | "review" | undefined;
  taskLifecycleSupported?: () => boolean;
  taskReviewCardsSupported?: () => boolean | undefined;
  taskExclusiveTagsSupported?: () => boolean | undefined;
  taskAutomationSupported?: () => boolean | undefined;
  codexHubRpcTimeoutMs: number;
  /** 利用者の発話の Codex turn 開始の結果の待機時間。省略は codexHubRpcTimeoutMs。 */
  codexTurnHubRpcTimeoutMs?: number;
  heartbeatDir: string;
  resumeLauncher: EngineLauncher | null;
  /** codex セッションの reattach 時 resume 用 launcher。 */
  codexResumeLauncher: EngineLauncher | null;
  /** agy セッションの reattach 時 resume 用 launcher。 */
  agyResumeLauncher: EngineLauncher | null;
  claudeSessionStore: ClaudeSessionStore | null;
  /** codex 会話一覧の導出（agent-tag）。 */
  codexSessionStore: CodexSessionStore | null;
  /** agy 会話一覧の導出（ACP `session/list` 経由）。 */
  agySessionStore?: AgySessionStoreLike | null;
  planUsage: PlanUsageProvider;
  /** Claude モデル一覧の取得（Models API, ベストエフォート。テストは固定値/null を注入）。 */
  claudeModelList: ClaudeModelListProvider;
  /**
   * Codex アカウント使用量の取得（App Server `account/rateLimits/read`, ベストエフォート,
   * account-usage）。テストは固定値/null を注入する。
   */
  codexAccountUsage: CodexAccountUsageProvider;
  /** アカウント使用量の要求時に公式 CLI から Antigravity の使用枠を取得する。 */
  agyAccountUsage?: AgyAccountUsageProvider;
  /** 新しい会話（下書き）で選べる agy のモデル一覧（`agy models`）。agy が使えないときは無い。 */
  agyDraftModels?: AgyDraftModelsProvider;
  /**
   * ホスト環境のバージョン情報（tailii host / claude / codex, account-usage）。
   * プロセス内キャッシュは provider 側が持つ。テストは固定値/null を注入する。
   */
  hostVersions: HostVersionsProvider;
  /**
   * ログイン中アカウントのマスク済み表示（account-usage）。
   * 生 email は provider の内側で捨てる（ここへ来るのは既にマスク済みの文字列だけ）。
   */
  accountIdentity: AccountIdentityProvider;
  homeDir: string;
  /** iOS クライアントの最新ビルド番号の記録先（host-auto-update, 既定 ~/.tailii/host/client-build.json）。 */
  clientBuildRecordPath: string;
  modeTiming: ModeTiming;
  /** 会話の claude transcript パス（prompt-cancelled の照合用。既定は ~/.claude/projects 規則。テスト注入用）。 */
  transcriptPathFor: (meta: SessionMeta) => string | null;
  /** host 側の既定エージェント（session_start が agentType を指定しないときのフォールバック）。 */
  defaultAgent: ChatAgent;
  activeChatSession: { name: string | null };
  foregroundRequest?: { revision: number; session?: string };
  isLaunchForegroundCurrent?: () => boolean;
  pendingCodexStarts?: Map<string, Promise<void>>;
  watchCodexBootstrapPermissions?: (session: string) => void;
  /** アプリが望む一覧 watch 状態。アプリ背景中は保持したまま hub 側だけ無効にする。 */
  listPreviewWatch: { enabled: boolean };
  /** 処理中セッションの最終ハートビート（Unix 秒）。明示 kill 時に掃除する。 */
  processingSessions: Map<string, number>;
  /** 一覧・別画面でも差分同期を続けるフォーカス外会話。 */
  backgroundChatSessions: Set<string>;
  /**
   * フォーカス外会話の背景購読を開始する（engine 本体の閉包。LRU 上限・冪等な `conversation_subscribe`・
   * unwatch 猶予タイマーの取消を 1 箇所に集約する）。handler が台帳へ直接 add して購読を送る経路を
   * 残すと、上限や冪等性の規則がここと食い違うため、降格はすべてこの閉包を通す。
   */
  watchBackgroundSession: (session: string) => void;
  /**
   * iOS の背景同期ヒント（`background_sync_hints`）を取り込み、ヒント待ちで保留していた背景購読を送る
   * （background-sync-hints）。
   */
  applyBackgroundSyncHints: (hints: readonly { session: string; newerThanMs: number }[]) => void;
  /** 前面購読を送った会話の背景同期ヒントを捨てる（前面から降格したときに古いヒントを付けない）。 */
  consumeBackgroundSyncHint: (session: string) => void;
  /** Hub 世代内で iOS へ連続配送済みの最後の conversation seq。 */
  lastServerSeq: Map<string, number>;
  /** Codex モデル一覧を取得する共有 App Server。 */
  codexAppServer: CodexAppServerManager | null;
  /** Codex native turn/approval 接続。 */
  codexTurnController: CodexTurnControllerRuntime | null;
  /** Claude / ChatGPT 公式アプリ連携。 */
  officialApps: OfficialAppsService | null;
  /** Web プレビュー用 loopback 静的ファイルサーバー。 */
  previewServer: PreviewServer;
  /** 統一アカウント・MCP OAuth 認証マネージャ（省略時は未対応扱い）。 */
  authFlowManager?: AuthFlowManager;
  /**
   * read loop から切り離した処理を engine の終了待ちへ載せる（チャネル断・stale dist 終了でも
   * 途中で打ち切らない。conversation-delete の kill→削除）。
   */
  trackBackground: (task: Promise<unknown>) => void;
}

/** ドメイン別ハンドラの契約: message type ごとに narrow された ControlMessage を受ける。 */
export type MessageHandler<K extends ControlMessage["type"]> = (
  message: Extract<ControlMessage, { type: K }>,
  ctx: HandlerContext,
) => void | Promise<void>;

export type HandlerRegistry = { [K in ControlMessage["type"]]?: MessageHandler<K> };

/**
 * chat オープン/再オープン時、そのセッションに未回答の設問があれば question_prompt を再送する。
 * 未回答の間 transcript に tool_use 行が無く履歴再生では設問が復元されないため、engine の
 * 保持分から再掲する（question-hook-relay）。
 */
export async function emitPendingQuestion(ctx: HandlerContext, session: string): Promise<void> {
  const pending = await ctx.requestHubState(session);
  if (pending === null) return;
  ctx.writer.write({
    type: "question_prompt",
    v: PROTOCOL_V1,
    id: pending.id,
    questions: pending.questions,
  });
}

/**
 * 前面から外れた処理中会話を背景購読へ降格する（`subscribeConversation` の前会話処理と
 * `session_idle_hint` で共用）。engine 本体の閉包（LRU 上限・冪等購読・猶予タイマー取消を集約）に
 * 委ねる。呼び手は先に `activeChatSession.name` を更新しておく（閉包は前面会話に対しては何もしない）。
 */
export function demoteToBackgroundSubscription(ctx: HandlerContext, session: string): void {
  ctx.watchBackgroundSession(session);
}

export function subscribeConversation(ctx: HandlerContext, session: string, newerThanMs?: number): void {
  const previous = ctx.activeChatSession.name;
  // 前会話の降格より先に前面を更新する（背景購読の閉包は前面会話には何もしないため）。
  ctx.activeChatSession.name = session;
  if (previous !== null && previous !== session) {
    if (ctx.processingSessions.has(previous)) {
      demoteToBackgroundSubscription(ctx, previous);
    } else {
      ctx.backgroundChatSessions.delete(previous);
      ctx.hubLink.send({ type: "conversation_unsubscribe", session: previous });
    }
  }
  ctx.backgroundChatSessions.delete(session);
  ctx.consumeBackgroundSyncHint(session);
  ctx.watchCodexBootstrapPermissions?.(session);
  ctx.hubLink.send({ type: "conversation_subscribe", session,
    ...(newerThanMs !== undefined
      ? { newerThanMs }
      : ctx.lastServerSeq.has(session) ? { afterSeq: ctx.lastServerSeq.get(session)! } : {}),
    preview: true, ...(ctx.state.clientKind !== "cli" && ctx.taskLifecycleSupported?.() ? { taskForeground: true } : {}) });
}

export function annotateTaskIds<T extends { taskId?: string; agent?: string; tailiiBotId?: string; taskCodexSandboxScope?: "work" | "review" }>(
  ctx: HandlerContext, rows: T[], key: (row: T) => { name?: string; conversationId?: string },
): T[] {
  if (ctx.state.clientKind === "cli") return rows;
  return rows.map((row) => {
    if (row.agent === "agy") return row;
    const identity = key(row);
    const taskId = ctx.hasTaskSessions?.() ? ctx.taskIdFor?.(identity) : undefined;
    const bot = identity.conversationId ? tailiiBots.botSessionSummary(identity.conversationId) : undefined;
    const taskCodexSandboxScope = row.agent === "codex" && identity.conversationId !== undefined
      ? ctx.taskCodexSandboxScopeFor?.(identity.conversationId) : undefined;
    return taskId === undefined && bot === undefined && !taskCodexSandboxScope ? row : { ...row,
      ...(taskCodexSandboxScope ? { taskCodexSandboxScope } : {}),
      ...(taskId === undefined ? {} : { taskId }), ...bot,
    };
  });
}

/** prepare 中は購読を始めず、reaper が読む権威ファイルの idle deadline だけを即時に更新する。 */
export function touchPreparedSession(ctx: HandlerContext, session: string): boolean {
  try {
    bumpHeartbeat(ctx.heartbeatDir, session, Date.now() / 1_000, "session-prepare");
    return true;
  } catch {
    // heartbeat を更新できないまま成功 ack を返すと、直後の reaper tick による kill を
    // クライアントが防げない。prepare 自体を構造化エラーとして失敗させる。
    return false;
  }
}

/** 通常オープンは購読を開始し、prepare は購読せず heartbeat だけを保護する。 */
export async function activateOrTouchSession(
  ctx: HandlerContext,
  writer: LineWriter,
  version: number,
  requestId: string,
  session: string,
  shouldSubscribe: boolean,
  newerThanMs?: number,
): Promise<boolean> {
  if (shouldSubscribe) {
    subscribeConversation(ctx, session, newerThanMs);
    await emitPendingQuestion(ctx, session);
    return true;
  }
  if (touchPreparedSession(ctx, session)) {
    ctx.watchCodexBootstrapPermissions?.(session);
    return true;
  }
  writeError(writer, version, requestId, "session_prepare_heartbeat_failed",
    "セッションの保護時刻を更新できませんでした。");
  return false;
}

export async function claimRuntime(ctx: HandlerContext, session: string): Promise<"granted" | "held"> {
  const id = randomUUID();
  try {
    const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "runtime_claim_result" }>>(
      { type: "runtime_claim", id, session }, id, 1_500,
    );
    return result.status;
  } catch {
    // Hub 障害時は可用性を優先し、排他導入前と同じく engine 自身で起動を続行する。
    return "granted";
  }
}

export async function waitForLiveSession(
  sessionManager: SessionBackend, predicate: (info: SessionInfo) => boolean,
): Promise<SessionInfo | null> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    // 片方の backend が答えられなくても、答えた方で探す（一覧ごと投げると、待っている要求ごと失敗する）。
    const sessions = sessionManager.listAvailable !== undefined
      ? (await sessionManager.listAvailable()).sessions
      : await sessionManager.list();
    const found = sessions.find((info) => info.alive && predicate(info));
    if (found !== undefined) return found;
    await sleep(500);
  }
  return null;
}

export async function officialAppRuntimeContext(
  ctx: HandlerContext,
  session: string,
  provider: OfficialAppProvider,
): Promise<{ context: OfficialAppRuntimeContext } | { reason: string }> {
  if (ctx.activeChatSession.name !== session) return { reason: "official_app_focus_changed" };
  const meta = ctx.metadataStore?.get(session) ?? null;
  if ((meta?.agent ?? ctx.defaultAgent) !== provider) {
    return { reason: "official_app_provider_mismatch" };
  }
  try {
    if (!(await ctx.sessionManager.agentProcessAlive(session))) {
      return { reason: "official_app_session_not_live" };
    }
  } catch {
    return { reason: "official_app_session_not_live" };
  }
  let pending: { id: string; questions: QuestionPromptQuestion[] } | null;
  try {
    const id = randomUUID();
    const response = await ctx.hubRpc<Extract<HubServerMessage, { type: "hub_state_response" }>>(
      { type: "hub_state_request", id, session },
      id,
      1_500,
    );
    pending = response.pendingQuestion;
    if (response.processing) {
      ctx.processingSessions.set(session, Math.floor(Date.now() / 1_000));
    } else {
      ctx.processingSessions.delete(session);
    }
  } catch {
    return { reason: "official_hub_state_unavailable" };
  }
  if (ctx.activeChatSession.name !== session) return { reason: "official_app_focus_changed" };

  let codexTurnActive = false;
  for (const processingSession of ctx.processingSessions.keys()) {
    const processingMeta = ctx.metadataStore?.get(processingSession) ?? null;
    if ((processingMeta?.agent ?? ctx.defaultAgent) === "codex") {
      codexTurnActive = true;
      break;
    }
  }
  // Remote Control URL の権威は transcript の bridge_status 行（pane 引用に汚染されない）。
  const claudeSessionId = meta?.claudeSessionId;
  const claudeTranscriptPath =
    provider === "claude" &&
    meta !== null &&
    typeof claudeSessionId === "string" &&
    /^[A-Za-z0-9-]+$/u.test(claudeSessionId)
      ? claudeTranscriptPathFor({ ...meta, providerSessionId: claudeSessionId })
      : null;
  return {
    context: {
      session,
      provider,
      sessionManager: ctx.sessionManager,
      canInjectClaudeCommand: !ctx.processingSessions.has(session) && pending === null,
      canMutateCodexDaemon: !codexTurnActive,
      claudeTranscriptPath,
    },
  };
}

/**
 * メタデータ由来の SessionInfo（launcher 成功直後など、list を引かずに 1 件だけ応答する経路用）。
 *
 * backend はメタが読めた場合は常に明示する（backend 欄未記録のメタ = tmux launcher 由来 =
 * tmux）。iOS は `session_list_response` の各行で backend 欄が無い行を「host 未申告」として
 * 既知の観測値を保持するため、reattach の resume 再起動応答が欄なしだと herdr 会話のバッジが
 * tmux に見えたまま固定される（2026-09-06 実機で発症）。逆に、メタ自体が読めない
 * （不在・一時的な読取失敗 = 種別不明）ときは tmux と断定せず欄を省く: 断定すると iOS が
 * 「申告あり」として既知の herdr を巻き戻す。launcher が権威記録した解決後 cwd
 * （deleted-worktree-resume の repo ルート振替を含む）を優先し、未記録なら呼び出し側の cwd を使う。
 */
export function sessionInfoFromMeta(
  store: SessionMetadataStore | null,
  name: string,
  fallbackCwd: string,
): SessionInfo {
  const meta = store?.get(name) ?? null;
  const agent = meta?.agent;
  const providerSessionId =
    meta?.providerSessionId ?? (agent === "claude" || agent === undefined ? meta?.claudeSessionId : undefined);
  return {
    name,
    cwd: meta?.cwd ?? fallbackCwd,
    alive: true,
    // API 作業と agy は端末を持たない。
    ...(meta?.executionRoute === "api" ? { executionRoute: "api" as const }
      : meta !== null && agent !== "agy" ? { backend: meta.backend ?? "tmux" } : {}),
    ...(meta?.claudeSessionId !== undefined ? { claudeSessionId: meta.claudeSessionId } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(providerSessionId !== undefined ? { providerSessionId } : {}),
    ...(agent === "agy" && meta?.title !== undefined ? { displayTitle: meta.title } : {}),
    ...(agent === "agy" && meta?.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
  };
}

/**
 * worktree 掃除結果フィールド（session_kill の session_list_response・conversation_delete_result に同乗）。
 * 件数は変更あり（worktreeDirty）のときだけ、判定できた場合に載る。
 */
export interface WorktreeResponseFields {
  worktreePath: string;
  worktreeRemoved?: boolean;
  worktreeDirty?: boolean;
  /** 未保存（未コミット・未追跡）のファイル数。 */
  worktreeUncommittedCount?: number;
  /** 他のブランチにもリモートにも含まれないコミット数。 */
  worktreeUnmergedCommitCount?: number;
}

/** session_list_response を書き出す（optional cursor / host 採用名は null なら省略）。 */
export function writeSessionListResponse(
  ctx: HandlerContext,
  v: number,
  id: string,
  sessions: SessionInfo[],
  nextCursor: string | null,
  adoptedName: string | null = null,
  worktree: WorktreeResponseFields | null = null,
): void {
  // 先行起動のまま使われていない会話（session-prewarm）はアプリの一覧に出さない（送信前の下書きが
  // 「動いている会話」として現れる）。採用を伝える応答（adoptedName）の当の会話は出す。
  const hidden = prewarmNamesToHide();
  const visible = hidden.size === 0
    ? sessions
    : sessions.filter((info) => info.name === adoptedName || !hidden.has(info.name));
  const annotated = annotateTaskIds(ctx, visible, (row) => ({
    name: row.name, conversationId: row.providerSessionId ?? row.claudeSessionId,
  }));
  ctx.writer.write({
    type: "session_list_response",
    v,
    id,
    sessions: annotated,
    ...(nextCursor !== null && { nextCursor }),
    ...(adoptedName !== null && { adoptedName }),
    ...(worktree !== null && worktree),
  });
}

/** 一覧から隠す先行起動中の会話名（session-prewarm）。差し替えはテスト用。 */
let prewarmNamesToHide: () => Set<string> = () => defaultPrewarmStore().names();
let sharedPrewarmStore: PrewarmStore | null = null;
function defaultPrewarmStore(): PrewarmStore {
  sharedPrewarmStore ??= new PrewarmStoreImpl();
  return sharedPrewarmStore;
}
/** テスト用: 一覧から隠す先行起動名の供給元を差し替える（null で既定へ戻す）。 */
export function setPrewarmNamesProviderForTesting(provider: (() => Set<string>) | null): void {
  prewarmNamesToHide = provider ?? (() => defaultPrewarmStore().names());
}

/** error 封筒を書き出す小ヘルパー。 */
export function writeError(
  writer: LineWriter,
  v: number,
  id: string | undefined,
  code: string,
  message: string,
  conversationId?: string,
): void {
  try {
    writer.write({ type: "error", v, ...(id !== undefined && { id }), code, message,
      ...(conversationId === undefined ? {} : { conversationId }) });
  } catch (error) {
    process.stderr.write(`[tailii-host engine] error 送出失敗: ${String(error)}\n`);
  }
}
