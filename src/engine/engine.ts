import { OPS_APPROVAL_VERSION } from "../ops/approvalWire.js";
// engine.ts
// tailii (TS host) — engine サブコマンド実装（EngineControl）
// Swift 版 Engine.swift の移植。
//
// セッション横断制御チャネル。stdin/stdout（SSH exec の stdio）で NDJSON 制御メッセージを
// 送受信し、session_* を TmuxSessionManager に橋渡しする。承認 socket は経由しない
// （横断制御を承認中継から位相分離）。
//
// 責務:
//   - チャネル確立直後に channel_hello(maxVersion) を送出し、相手 hello 受信で
//     採用版 = min(双方 maxVersion) を決める（4.3）。
//   - session_list_request / session_reattach / session_kill / session_start /
//     session_idle_hint / usage / mode / image / dir / browse / claude-sessions の橋渡し。
//   - decode 失敗行は破棄（承認文脈でないので単に無視、クラッシュしない）。

import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { ChatAgent } from "../chat/chatTailController.js";
import {
  CodexRolloutTailer,
  CONTEXT_STREAM_ID as CODEX_CONTEXT_STREAM_ID,
  CONTEXT_WINDOW_STREAM_ID as CODEX_CONTEXT_WINDOW_STREAM_ID,
  COLLABORATION_MODE_STREAM_ID as CODEX_COLLABORATION_MODE_STREAM_ID,
  MODEL_STREAM_ID as CODEX_MODEL_STREAM_ID,
} from "../codex/codexRolloutTailer.js";
import {
  fetchCodexAccountUsage,
  type CodexAccountUsageProvider,
} from "../codex/codexAccountUsage.js";
import { invalidateCodexArchive } from "./handlers/codexArchive.js";
import { CodexAppServerManager } from "../codex/codexAppServer.js";
import { CODEX_HUB_THREAD_START_TIMEOUT_MS, CodexThreadStartUncertainError } from "../codex/threadStart.js";
import { fetchAndCacheCodexPlanUsage } from "../tasks/admissionSources.js";
import {
  CodexNativeTurnController,
  type CodexTurnControllerRuntime,
} from "../codex/codexNativeTurnController.js";
import { ClaudeSessionStore } from "../sessions/claudeSessionStore.js";
import { CWD_STREAM_ID } from "../shared/cwdMarker.js";
import { readStreamLfLines } from "../shared/lineSplitter.js";
import { undecodableTaskRequestFailure } from "./handlers/tasks.js";
import { CodexSessionStore, codexWorktreeCwdMemoFile, defaultCodexHome } from "../codex/codexSessionStore.js";
import type { AgySessionStoreLike } from "../agy/agySessionStore.js";
import { detectAgyAvailability, type AgyAvailability } from "../agy/agyDoctor.js";
import { fetchAgyAccountUsage, type AgyAccountUsageProvider } from "../agy/agyUsage.js";
import { sharedAgyDraftModels, type AgyDraftModelsProvider } from "../agy/agyModelCatalog.js";
import { defaultListMemoDir, ListMemoFile } from "../sessions/listMemoFile.js";
import { ensureHubDaemonAsync } from "../hub/hubDaemonClient.js";
import { connectHubSocket, type HubLink } from "../hub/hubClient.js";
import type { AgyOpenSessionSnapshot, HubClientMessage, HubServerMessage } from "../hub/hubProtocol.js";
import { defaultHeartbeatDir } from "../sessions/heartbeat.js";
import { ImageService } from "../chat/imageService.js";
import type { QuestionEventMessage, SessionProcessingMessage } from "../hub/engineRelaySocket.js";
import { makeSessionLauncher, type EngineLauncher } from "../commands/launch.js";
import { tmuxInstalled } from "../backend/tmux.js";
import { StartupImageWriter } from "./startupImageWriter.js";
import { fetchClaudeModelList, type ClaudeModelListProvider } from "../services/claudeModelCatalog.js";
import {
  fetchAccountIdentities,
  type AccountIdentityProvider,
} from "../services/accountIdentity.js";
import { fetchHostVersions, type HostVersionsProvider } from "../services/hostVersions.js";
import {
  sharedPlanUsage,
  primeClaudeKeychainMirror,
  type PlanUsageProvider,
} from "../services/planUsageFetcher.js";
import { PreviewServer } from "../services/previewServer.js";
import { AuthFlowManager } from "../services/authFlowManager.js";
import {
  decodeControlMessage,
  ProtocolDecodeError,
  PROTOCOL_MAX_SUPPORTED,
  PROTOCOL_V1,
  type ControlMessage,
  type QuestionPromptQuestion,
  type SessionInfo,
} from "../protocol.js";
import { ownTranscriptActivityProvider } from "../sessions/sessionActivityProvider.js";
import { SessionListService } from "../sessions/sessionListService.js";
import { SessionMetadataStore, type SessionMeta } from "../sessions/sessionMetadataStore.js";
import { PrewarmStore } from "../sessions/prewarmStore.js";
import { claudeTranscriptPathFor } from "../sessions/transcriptPath.js";
import { OfficialAppsService } from "../services/officialApps.js";
import { createClaudeAutoCompactResolver } from "../chat/claudeAutoCompactWindow.js";
import {
  AUTO_COMPACT_WINDOW_STREAM_ID, CLAUDE_CONTEXT_WINDOW_STREAM_ID,
  HISTORY_BEGIN_STREAM_ID, HISTORY_CANCELLED_STREAM_ID, HISTORY_DONE_STREAM_ID,
  MODEL_FALLBACK_STREAM_ID, TranscriptTailer,
} from "../chat/transcriptTailer.js";
import {
  AgySessionsUnavailableError,
  makeSessionBackend,
  resolveHerdrSessionName,
  resolveSessionBackendKind,
  writeHerdrSessionName,
  writeSessionBackendKind,
  type SessionBackend,
  type SessionBackendKind,
} from "../backend/sessionBackend.js";
import { herdrInstalled } from "../backend/herdr.js";
import { createStaleDistGuard, isStaleDist, readPackageVersion, type StaleDistGuard } from "../shared/version.js";
import { readRecentUpdateError, resolveInstallState } from "../commands/selfUpdate.js";
import { advertisedClientBuild, clientBuildRecordPath as defaultClientBuildRecordPath, readLatestClientBuild } from "../shared/clientBuild.js";
import { resolveHostDisplayName } from "../shared/hostDisplayName.js";
import { readHostNotices } from "../shared/hostNotices.js";
import {
  DEFAULT_MODE_TIMING,
  engineDiag,
  writeError,
  type EngineState,
  type HandlerContext,
  type ModeTiming,
} from "./context.js";
import { taskExecutionBotTokenEnv } from "../tailiiBot/runtime.js";
import { terminalSupported } from "../terminal/terminalSupport.js";

/** 順番に処理する要求の処理が投げたときの、アプリへの答え（理由はホストのログへ）。 */
const HANDLER_FAILED_MESSAGE = "ホスト側で要求を処理できませんでした。少し待ってもう一度試してください。";
import { ENGINE_HANDLERS } from "./handlers/index.js";
import { isNonBlockingQuestionId } from "../codex/codexAsyncQuestion.js";
import { questionPendingSummary, remotePendingQuestionSnapshot } from "./remotePendingQuestions.js";
import type { PeerProbe } from "../services/peerTakeover.js";

// MARK: - エントリポイント（cli から呼ばれる）

/**
 * engine サブコマンドのエントリポイント。実 stdin/stdout を使って EngineControl を起動する。
 * 引数（省略可、統合テスト注入用）: --sessions-dir / --inner-command / --images-dir /
 * --transcript / --claude-projects-dir / --idle-timeout / --resume-command。
 */
/**
 * 既定エージェントを host 側設定から解決する（`--agent` 未指定時のフォールバック）。
 * `~/.tailii/agent` の内容が `codex` / `agy` ならその値、それ以外/不在は claude。
 * これにより iOS を改修せず（engine 起動コマンドは `<binary> engine` のまま）codex に切替できる。
 */
export function resolveDefaultAgent(
  agentFilePath: string = path.join(os.homedir(), ".tailii", "agent"),
): ChatAgent {
  try {
    const value = fs.readFileSync(agentFilePath, "utf8").trim().toLowerCase();
    if (value === "codex" || value === "agy") return value;
  } catch {
    // 不在/読取失敗は既定 claude。
  }
  return "claude";
}

export async function runEngineCommand(args: string[]): Promise<number> {
  process.stderr.write("[tailii-host engine] 起動（横断制御チャネル）\n");
  // hub がこの子 engine にだけ渡す。起動される agent や Git の環境へは引き継がない。
  const taskExecutionBotToken = process.env["TAILII_ENGINE_OWNED_BY_HUB"] === "1"
    ? process.env[taskExecutionBotTokenEnv] : undefined;
  delete process.env[taskExecutionBotTokenEnv];

  let sessionsDirArg: string | null = null;
  let innerCommandArg: string | null = null;
  let imagesDirArg: string | null = null;
  let transcriptArg: string | null = null;
  let claudeProjectsDirArg: string | null = null;
  let resumeCommandArg: string | null = null;
  // 既定エージェントは host 側設定ファイルで切替可能（iOS 改修不要のトグル）。
  // `--agent` フラグが渡ればそちらが優先する。
  let agentArg: ChatAgent = resolveDefaultAgent();
  for (let i = 0; i < args.length; i += 1) {
    const next = (): string | null => (i + 1 < args.length ? args[++i]! : null);
    switch (args[i]) {
      case "--sessions-dir":
        sessionsDirArg = next();
        break;
      case "--inner-command":
        innerCommandArg = next();
        break;
      case "--agent": {
        const raw = next();
        if (raw === "codex" || raw === "claude" || raw === "agy") agentArg = raw;
        break;
      }
      case "--images-dir":
        imagesDirArg = next();
        break;
      case "--transcript":
        transcriptArg = next();
        break;
      case "--claude-projects-dir":
        claudeProjectsDirArg = next();
        break;
      case "--resume-command":
        resumeCommandArg = next();
        break;
      default:
        break;
    }
  }

  // list と launch が同一の cwd 権威ストアを共有するよう、ここで1つだけ構築して両者へ渡す。
  const store = new SessionMetadataStore(sessionsDirArg ?? undefined);

  // 画像シーム: hook が投入した pending の drain と image_fetch_request の index 逆引き配信。
  const imageService = imagesDirArg
    ? new ImageService({
        pendingBase: path.join(imagesDirArg, "pending"),
        indexBase: path.join(imagesDirArg, "index"),
      })
    : new ImageService();

  // 会話出力シーム: --transcript 注入時だけ TranscriptTailer を構築する（後方互換）。
  const transcriptTailer = transcriptArg ? new TranscriptTailer({
    tailIndefinitely: true, resolveAutoCompactWindow: createClaudeAutoCompactResolver(),
  }) : null;

  // claude 会話ルート（`~/.claude/projects`）。セッション連動 chat_output tail の解決基点。
  const claudeProjectsRoot =
    claudeProjectsDirArg ?? path.join(os.homedir(), ".claude", "projects");

  // 一覧整形（session-list-lifecycle）: updatedAt 付与・整列・ページング。
  // updatedAt の権威はセッション自身の会話 transcript（会話が無ければ最下位）。
  // 端末バックエンド（tmux / herdr）は設定ファイル or アプリ（backend_set）で切替可能。
  // 稼働系は常時 Composite（per-session ルーティング）なので、切替は再起動なしで
  // 「次に起動するセッション」から反映され、既存セッションは元のバックエンドで操作し続ける。
  const backendKind = resolveSessionBackendKind;
  let openAgySessionsStatusProvider: FetchOpenAgySessionsStatus = async () => ({
    sessions: [],
    available: true,
  });
  const sessionManager = wrapSessionBackendWithAgy(
    makeSessionBackend({ store }),
    (waitForHub) => openAgySessionsStatusProvider(waitForHub),
  );
  // 一覧の読み取りメモはディスクにも置き、接続ごとに立つ次の engine へ引き継ぐ
  // （接続直後の 1 回目に全件を読み直さない, session-list-memo-persist）。
  const claudeSessionStore = new ClaudeSessionStore(claudeProjectsRoot, {
    memoFile: new ListMemoFile(path.join(defaultListMemoDir(), "claude-session-list.json"), claudeProjectsRoot),
  });
  const codexHome = defaultCodexHome();
  const codexSessionStore = new CodexSessionStore(codexHome, undefined, {
    memoFile: new ListMemoFile(path.join(defaultListMemoDir(), "codex-session-list.json"), codexHome),
    worktreeCwdMemoFile: codexWorktreeCwdMemoFile(codexHome),
  });
  const sessionListService = new SessionListService(
    sessionManager,
    ownTranscriptActivityProvider({
      metadataStore: store,
      claudeStore: claudeSessionStore,
      codexStore: codexSessionStore,
    }),
  );

  // アイドルライフサイクル: kill 判定は Session Hub の周期 tick が担う。
  // engine は heartbeat（判定権威ファイル）の書き手 + Hub 常駐の保証だけを行う。
  if (process.env["TAILII_ENGINE_OWNED_BY_HUB"] !== "1") void ensureHubDaemonAsync();
  // resume 再起動 launcher（kill 済みセッションを記録 cwd で claude --continue 再起動）。
  const resumeLauncher = makeSessionLauncher({
    store,
    innerCommand: resumeCommandArg ?? "claude --continue",
    probeClaudeVersionOnLaunch: resumeCommandArg === null,
    agent: "claude",
    backend: backendKind,
    herdrSession: resolveHerdrSessionName,
    claudeProjectsDir: claudeProjectsRoot,
  });
  // per-session: agentType=codex のセッション用に codex launcher / resume launcher を用意する。
  // codex は resume 未対応のため既定コマンドで新規起動する（新しい rollout を tail）。
  const codexAppServer = new CodexAppServerManager({
    // 版ずれ診断・daemon の入れ替え・履歴スナップショットの fallback 理由を engine 経路でも残す。
    // engine の stderr はアプリとの接続へ流れて残らないので、hub と同じ hub.log にも追記する。
    log: (message) => {
      process.stderr.write(`[tailii-host engine] ${message}\n`);
      try {
        fs.appendFileSync(
          path.join(os.homedir(), ".tailii", "hub.log"),
          `[tailii-host engine ${new Date().toISOString()} pid=${process.pid}] ${message}\n`,
        );
      } catch {
        // ログが書けなくても engine は止めない。
      }
    },
  });
  const codexLauncher = makeSessionLauncher({
    store,
    agent: "codex",
    codexAppServer,
    backend: backendKind,
    herdrSession: resolveHerdrSessionName,
  });
  const codexResumeLauncher = makeSessionLauncher({
    store,
    agent: "codex",
    codexAppServer,
    backend: backendKind,
    herdrSession: resolveHerdrSessionName,
  });

  try {
    await runEngine({
      input: process.stdin,
      output: process.stdout,
      backgroundSyncHintsWaitMs: BACKGROUND_SYNC_HINTS_WAIT_MS,
      taskExecutionBotToken,
      agyAvailability: () => detectAgyAvailability(),
      sessionManager,
      imageService,
      transcriptTailer,
      transcriptPath: transcriptArg,
      // launcher は常に claude 版。codex は codexLauncher で分岐する（per-session）。
      // agentType 未指定時にどちらへ倒すかは engine 内 defaultAgent(=agentArg) が決める。
      launcher: makeSessionLauncher({
        store,
        innerCommand: innerCommandArg,
        agent: "claude",
        backend: backendKind,
        herdrSession: resolveHerdrSessionName,
        claudeProjectsDir: claudeProjectsRoot,
      }),
      backendKind,
      codexLauncher,
      sessionListService,
      metadataStore: store,
      resumeLauncher,
      codexResumeLauncher,
      claudeSessionStore,
      codexSessionStore,
      codexAppServer,
      bindOpenAgySessionsStatusProvider: (provider) => {
        openAgySessionsStatusProvider = provider;
      },
      officialApps: new OfficialAppsService({
        codexRemoteControl: codexAppServer,
        diagnosticLogPath: path.join(os.homedir(), ".tailii", "official-app.log"),
      }),
      agent: agentArg,
    });
    return 0;
  } catch (error) {
    process.stderr.write(`[tailii-host engine] 異常終了: ${String(error)}\n`);
    return 1;
  }
}

// MARK: - EngineControl コア (テスタブル)

export interface RunEngineOptions {
  /** "stdin" 側（iOS→Mac の制御要求が流れてくる）。 */
  input: Readable;
  /** "stdout" 側（Mac→iOS の応答を流す）。 */
  output: Writable;
  sessionManager: SessionBackend;
  /** 新規セッションの端末バックエンド解決子（既定 tmux 固定。per-session launcher 組立と backend_get/set に使う）。 */
  backendKind?: () => SessionBackendKind;
  /** backend_set の永続化先（テスト注入用。既定は `~/.tailii/backend` への書き込み）。 */
  backendWriter?: (kind: SessionBackendKind) => void;
  /** 新しい会話を入れる herdr セッション名の解決子（テスト注入用。既定は `~/.tailii/herdr-session` を読む）。 */
  herdrSessionName?: () => string;
  /** backend_set の `herdrSession` の永続化先（テスト注入用。既定は `~/.tailii/herdr-session` への書き込み）。 */
  herdrSessionWriter?: (name: string) => void;
  /** herdr 導入済み判定（テスト注入用。既定は実バイナリの存在検査）。 */
  herdrInstalledProbe?: () => boolean;
  /** 他所で動いている同じ会話を調べる手段（peer-takeover。テスト注入用。既定は実プロセスを調べる）。 */
  peerProbe?: PeerProbe;
  /** 画像通知/取得の橋渡し（省略時は画像処理なし = 後方互換）。 */
  imageService?: ImageService | null;
  /** 会話出力キャプチャ（省略時は chat_output なし = 後方互換）。 */
  transcriptTailer?: TranscriptTailer | null;
  /** tail 対象の claude セッショントランスクリプト JSONL の絶対パス。 */
  transcriptPath?: string | null;
  /** session_start の橋渡し先。省略時（null）は error(launch_failed) を返す安全側既定。 */
  launcher?: EngineLauncher | null;
  /** codex セッション用 launcher（agentType=codex 時）。省略時は launcher にフォールバック。 */
  codexLauncher?: EngineLauncher | null;
  /** agy セッション用 launcher（agentType=agy 時）。省略時は metadataStore 経由の Hub RPC launcher を使う。 */
  agyLauncher?: EngineLauncher | null;
  sessionListService?: SessionListService | null;
  metadataStore?: SessionMetadataStore | null;
  /** 新規会話の先行起動の記録（session-prewarm）。省略時は metadataStore があれば既定の場所を使う。 */
  prewarmStore?: PrewarmStore | null;
  /** @deprecated heartbeat 書き込みは Hub が所有する。 */
  heartbeatDir?: string | null;
  /** @deprecated heartbeat tick は Hub が所有する。 */
  heartbeatTickSeconds?: number;
  resumeLauncher?: EngineLauncher | null;
  /** codex セッションの reattach 時 resume 用 launcher。省略時は resumeLauncher にフォールバック。 */
  codexResumeLauncher?: EngineLauncher | null;
  /** agy セッションの reattach 時 resume 用 launcher。省略時は agyLauncher を使う。 */
  agyResumeLauncher?: EngineLauncher | null;
  claudeSessionStore?: ClaudeSessionStore | null;
  /** codex 会話一覧の導出（agent-tag）。省略時は codex 会話を一覧に含めない（後方互換）。 */
  codexSessionStore?: CodexSessionStore | null;
  /** agy 会話一覧の導出（テスト注入用。省略時は hub RPC `agy_session_list` を使用）。 */
  agySessionStore?: AgySessionStoreLike | null;
  /** @internal `runEngineCli` が `SessionListService` 側の `sessionManager` と openAgySessions を共有するフック。 */
  bindOpenAgySessionsProvider?: (provider: () => Promise<AgyOpenSessionSnapshot[]>) => void;
  bindOpenAgySessionsStatusProvider?: (provider: FetchOpenAgySessionsStatus) => void;
  /** 対象エージェント（既定 claude）。codex は rollout tail を使う。 */
  agent?: ChatAgent;
  /** Codex turn/approval を同一 App Server 接続で扱う共有 runtime。 */
  codexAppServer?: CodexAppServerManager | null;
  /** Claude / ChatGPT 公式アプリ連携。null は機能無効、未指定は固定コマンド実装。 */
  officialApps?: OfficialAppsService | null;
  /** テスト注入用の native turn controller。指定時は codexAppServer より優先する。 */
  codexTurnController?: CodexTurnControllerRuntime | null;
  /** 自分がサポートする最大版（既定 PROTOCOL_MAX_SUPPORTED）。 */
  maxVersion?: number;
  /** プラン使用状況の取得（既定は実 OAuth 使用量 API。テストは () => null を注入する）。 */
  planUsage?: PlanUsageProvider;
  /** Claude モデル一覧の取得（既定は実 Models API。テストは固定値/null を注入する）。 */
  claudeModelList?: ClaudeModelListProvider;
  /**
   * Codex アカウント使用量の取得（既定は `codexAppServer` 経由の実 App Server 呼び出し。
   * テストは固定値/null を注入する, account-usage）。
   */
  codexAccountUsage?: CodexAccountUsageProvider;
  /** Antigravity アカウント使用量の取得（テスト注入用）。 */
  agyAccountUsage?: AgyAccountUsageProvider;
  /** 新しい会話（下書き）の agy のモデル一覧の取得（テスト注入用）。 */
  agyDraftModels?: AgyDraftModelsProvider;
  /**
   * ホスト環境のバージョン情報（既定は package.json + `claude/codex --version`。
   * プロセス内キャッシュ付き。テストは固定値/null を注入する, account-usage）。
   */
  hostVersions?: HostVersionsProvider;
  /**
   * ログイン中アカウントのマスク済み表示（既定は `claude auth status` + `~/.codex/auth.json`。
   * プロセス内キャッシュ付き。テストは固定値を注入する, account-usage）。
   */
  accountIdentity?: AccountIdentityProvider;
  /** slash_list のユーザーレベル探索ルート（既定は os.homedir()）。 */
  homeDir?: string;
  /** iOS クライアントの最新ビルド番号の記録先（テスト注入用。既定 ~/.tailii/host/client-build.json）。 */
  clientBuildRecordPath?: string;
  /** mode_get/mode_set の待機間隔（テストは短縮値を注入する）。 */
  modeTiming?: Partial<ModeTiming>;
  /** 会話の claude transcript パス解決（prompt-cancelled の照合用。テスト注入用）。 */
  transcriptPathFor?: (meta: SessionMeta) => string | null;
  /** 起動時 package version と現在の package version を比較する stale 判定（テスト注入用）。 */
  staleDistGuard?: StaleDistGuard | null;
  /**
   * channel_hello に載せるマシン名（既定は scutil ComputerName → os.hostname()）。
   * iOS の接続先一覧タイトルの供給源。null は省略（テスト注入用）。
   */
  hostDisplayName?: string | null;
  /** stale dist 検出時の通知（CLI では return によりプロセス終了、テストは観測用）。 */
  onStaleDist?: () => void;
  /** @deprecated Hub 移管前のテスト互換。現在は使用しない。 */
  engineRelaySocketPath?: string | null;
  /** Session Hub link。省略時は daemon の hub.sock へ接続する。 */
  hubLink?: HubLink;
  taskExecutionBotToken?: string;
  /** Codex Hub start ACK の待機時間（テスト注入用、既定15秒）。 */
  codexHubRpcTimeoutMs?: number;
  /** 利用者の発話の Codex turn 開始（codex_turn_submit）の結果の待機時間（テスト注入用、既定 45 秒）。 */
  codexTurnHubRpcTimeoutMs?: number;
  /**
   * 境界の無い背景購読（新しい engine の初回）を、iOS の背景同期ヒント（`background_sync_hints`）が
   * 届くまで保留する上限（ms, background-sync-hints）。0 は待たない（ヒントは届いた後の購読から使う）。
   * CLI の engine は {@link BACKGROUND_SYNC_HINTS_WAIT_MS}。
   */
  backgroundSyncHintsWaitMs?: number;
  /** H3: agy CLI 利用可否プローブ（テスト注入用、null で省略、`requireDataDir` は既定 true）。 */
  agyAvailability?: AgyAvailability | (() => Promise<AgyAvailability> | AgyAvailability) | null;
}

/**
 * iOS の背景同期ヒントを待つ既定の上限（ms）。iOS は engine チャネルを開いた直後の名乗りに続けて送るので
 * ふつうは往復 1 回で届く。ヒントを送らない旧アプリでも、この時間だけ背景購読が遅れるだけで済む。
 */
export const BACKGROUND_SYNC_HINTS_WAIT_MS = 2_000;

/**
 * EngineControl の本体。`input` から NDJSON 行を読み、session_* を `sessionManager` に
 * 橋渡しし、応答を `output` へ NDJSON 行で書く。EOF（input end）で正常終了する。
 */
export async function runEngine(options: RunEngineOptions): Promise<void> {
  const {
    sessionManager,
    backendKind = () => "tmux" as SessionBackendKind,
    backendWriter = writeSessionBackendKind,
    herdrSessionName = resolveHerdrSessionName,
    herdrSessionWriter = writeHerdrSessionName,
    herdrInstalledProbe = herdrInstalled,
    peerProbe,
    imageService = null,
    transcriptTailer = null,
    transcriptPath = null,
    launcher = null,
    codexLauncher = null,
    agyLauncher: injectedAgyLauncher = undefined,
    sessionListService = null,
    metadataStore = null,
    prewarmStore = metadataStore !== null ? new PrewarmStore() : null,
    resumeLauncher = null,
    codexResumeLauncher = null,
    agyResumeLauncher: injectedAgyResumeLauncher = undefined,
    claudeSessionStore = null,
    codexSessionStore = null,
    agySessionStore: injectedAgySessionStore = undefined,
    bindOpenAgySessionsProvider = undefined,
    bindOpenAgySessionsStatusProvider = undefined,
    agent = "claude",
    codexAppServer = null,
    officialApps = new OfficialAppsService(),
    codexTurnController: injectedCodexTurnController = null,
    maxVersion = PROTOCOL_MAX_SUPPORTED,
    planUsage = sharedPlanUsage,
    claudeModelList = () => fetchClaudeModelList(),
    codexAccountUsage: injectedCodexAccountUsage = undefined,
    agyAccountUsage: injectedAgyAccountUsage = undefined,
    agyDraftModels: injectedAgyDraftModels = undefined,
    hostVersions = fetchHostVersions,
    accountIdentity = fetchAccountIdentities,
    homeDir = os.homedir(),
    clientBuildRecordPath = defaultClientBuildRecordPath(),
    modeTiming = {},
    transcriptPathFor = claudeTranscriptPathFor,
    staleDistGuard = createStaleDistGuard(),
    hostDisplayName = resolveHostDisplayName() ?? null,
    onStaleDist = undefined,
    hubLink: injectedHubLink = undefined,
    codexHubRpcTimeoutMs = 15_000,
    // hub は App Server の turn/start を最大 30 秒待つ（混んでいると turn の開始まで 10 秒を超える）。その前の thread の
    // 開き直し・作業フォルダの確かめを含めて、hub の確かな結果を待つ。iOS は先に配送不明を出し、遅れて届いた
    // started で送信済みに直す。
    codexTurnHubRpcTimeoutMs = 45_000,
    heartbeatDir = defaultHeartbeatDir(),
    backgroundSyncHintsWaitMs = 0,
    agyAvailability: injectedAgyAvailability = undefined,
  } = options;
  // 既定の Codex 使用量フェッチャは共有 App Server 経由（未接続・停止中は null を返す）。
  // 分割代入の中では codexAppServer をまだ参照できないため、確定後にここで束ねる。
  const codexAccountUsage: CodexAccountUsageProvider =
    injectedCodexAccountUsage ?? (() => codexAppServer === null ? Promise.resolve(null) :
      fetchAndCacheCodexPlanUsage(codexAppServer.codexHome, () => fetchCodexAccountUsage(codexAppServer)));
  const resolvedModeTiming: ModeTiming = { ...DEFAULT_MODE_TIMING, ...modeTiming };
  const resolvedHeartbeatDir = heartbeatDir ?? defaultHeartbeatDir();
  const hubLink = injectedHubLink ?? connectHubSocket(process.env["TAILII_ENGINE_OWNED_BY_HUB"] === "1"
    ? { ensureDaemon: () => {} } : {});
  // GUI 文脈（QUIC 接続）で起動した engine は Keychain ミラーを温める（fire-and-forget）。
  // 使用量シートを開かない日でも、QUIC 接続があるだけで SSH 文脈用の第2候補が新鮮に保たれる。
  if (options.planUsage === undefined) {
    void primeClaudeKeychainMirror().catch(() => {});
  }

  // 出力の直列化（Node の Writable は書込順序を保証する）。
  const writer = new StartupImageWriter(options.output, imageService !== null);

  // 採用版（negotiated version）。相手 hello 受信で min を採る。
  const state: EngineState = {
    negotiatedVersion: maxVersion,
    ownMaxVersion: maxVersion,
    modeSetInFlight: new Set(),
    pendingPanePreviews: new Map(),
  };

  const lifecycleAbort = new AbortController();
  const background: Promise<unknown>[] = [];
  const activeChatSession: { name: string | null } = { name: null };
  const foregroundRequest: NonNullable<HandlerContext["foregroundRequest"]> = { revision: 0 };
  const pendingCodexStarts = new Map<string, Promise<void>>();
  // アプリが望む一覧 watch 状態。アプリ背景中も、hub 再接続を跨いでも保持する。
  const listPreviewWatch = { enabled: false };
  let taskWatch = false;
  let taskQueueSupported = false;
  let taskReviewCardsSupported: boolean | undefined;
  let taskExclusiveTagsSupported: boolean | undefined;
  let taskAutomationSupported: boolean | undefined;
  let taskNames = new Map<string, string>();
  let taskConversationIds = new Map<string, string>();
  let taskCodexSandboxScopes = new Map<string, "work" | "review">();
  const lastServerSeq = new Map<string, number>();
  // socket close 時刻ではなく、engine channel へ最後に書き切った会話 event の時刻。
  // Hub 世代変更時の transcript backfill 境界として session ごとに保持する。
  const lastForwardedAtMs = new Map<string, number>();
  let hubBootId: string | null = null;
  // Hub ブロードキャストから作る接続ローカル read-model。
  const processingSessions = new Map<string, number>();
  // フォーカス外でも処理中の会話だけを購読し、一覧表示中のログキャッシュを更新する。
  // Hub 接続単位で上限を設け、異常な processing 通知でも購読を無制限に増やさない。
  const backgroundChatSessions = new Set<string>();
  // preview=false 中に iOS へ route できない event が来た場合、その直前 seq を保持する。
  // 後続 chat/tool を表示できても gap を飛び越えて checkpoint を進めず、前面復帰時に
  // Hub replay から image/subagent を含む連続区間を回収する。
  const backgroundReplayFloors = new Map<string, number>();
  // serverSeq=0 は transcript/rollout の履歴 backfill。完了マーカー前に Hub 世代が
  // 変わった場合は時刻境界を使わず全履歴を再開し、古い未配送行を落とさない。
  const historyBackfillSessions = new Set<string>();
  /** retire された前面会話。次の処理中通知（claude が実際に動いた証拠）で 1 回だけ前面購読を張り直す。 */
  const pendingForegroundResubscribe = new Set<string>();
  const backgroundUnwatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // ---- 背景同期ヒント（background-sync-hints）----
  // 新しい engine（= 新しい接続）は処理中会話を背景購読するとき、iOS へどこまで届いているかを知らない。
  // 境界なしで購読すると Hub は全履歴を送り直し、巨大な会話では数千件・数 MB を iOS が取り込み直して
  // メインスレッドが秒単位で止まる（2026-10-22 実機: 再接続のたびに 2,600 件超・約 1.5MB）。iOS が
  // 接続直後に送る会話ごとの境界を待ち、届いたらそれ以降だけを購読する。
  const backgroundSyncHints = new Map<string, number>();
  let backgroundSyncHintsSettled = backgroundSyncHintsWaitMs <= 0;
  /** ヒント待ちで送らずにいる背景購読（台帳 backgroundChatSessions には載っている）。 */
  const deferredBackgroundSubscribes = new Set<string>();
  /** Hub が「再開のヒント」（afterSeq と対の newerThanMs）を解釈できるか（hub_hello_ack.resumeHint）。 */
  let hubAcceptsResumeHint = false;
  // null は hello 待ち。古い Hub は hello を返すがこの機能を広告しない。
  let hubCreatesCodexThreads: boolean | null = null;
  const codexReasoningSummaryHubState: HandlerContext["codexReasoningSummaryHubState"] = async () => {
    if (hubCreatesCodexThreads === null) await hubLink.waitUntilReady?.(1_500);
    return hubCreatesCodexThreads === true ? "supported" : hubCreatesCodexThreads === false ? "unsupported" : "unavailable";
  };
  const unwatchBackgroundSession = (session: string): void => {
    const timer = backgroundUnwatchTimers.get(session);
    if (timer !== undefined) clearTimeout(timer);
    backgroundUnwatchTimers.delete(session);
    if (!backgroundChatSessions.delete(session)) return;
    // まだ購読を送っていない（ヒント待ち）なら Hub に解除するものは無い。
    if (deferredBackgroundSubscribes.delete(session)) return;
    if (activeChatSession.name !== session) {
      hubLink.send({ type: "conversation_unsubscribe", session });
    }
  };
  /**
   * 背景購読（preview=false）を送る。この engine の転送記録から境界が作れないとき（新しい engine の
   * 初回など）は iOS のヒントを境界にし、ヒントがまだ届いていなければ届くまで保留する。ヒントも無い
   * 会話（iOS が手元にログを持たない）は従来どおり全履歴を受け取る。
   */
  const sendBackgroundSubscribe = (
    session: string,
    boundary: { afterSeq?: number; newerThanMs?: number },
  ): void => {
    if (boundary.afterSeq === undefined && boundary.newerThanMs === undefined) {
      if (!backgroundSyncHintsSettled) {
        deferredBackgroundSubscribes.add(session);
        return;
      }
      const hint = backgroundSyncHints.get(session);
      if (hint !== undefined) boundary = { newerThanMs: hint };
    }
    // ヒントは「この engine がまだその会話を購読していない」ときの境界。一度購読したら以後は自分の
    // 転送記録で続ける（古いヒントを既存購読へ付けると Hub が古い時刻から backfill をやり直す）。
    backgroundSyncHints.delete(session);
    deferredBackgroundSubscribes.delete(session);
    hubLink.send({ type: "conversation_subscribe", session, ...boundary, preview: false });
  };
  /** この engine の転送記録から背景購読の境界を作る（無ければ空 = ヒントか全履歴）。 */
  const backgroundSubscribeBoundary = (session: string): { afterSeq?: number; newerThanMs?: number } => {
    const afterSeq = lastServerSeq.get(session);
    const forwardedAtMs = lastForwardedAtMs.get(session);
    if (afterSeq !== undefined) {
      // 同じ Hub 世代の続き。Hub の共有 tail が止まっていると afterSeq だけでは頭から再生し直すので、
      // 解釈できる Hub には最終転送時刻（− 5 秒）を「再開のヒント」として添える（使ってよいかは Hub が
      // 判定する。onReconnect と同じ規則。全履歴の再生が完走していない会話には添えない）。
      const resume = hubAcceptsResumeHint && forwardedAtMs !== undefined &&
        !historyBackfillSessions.has(session);
      return { afterSeq, ...(resume ? { newerThanMs: Math.max(0, forwardedAtMs - 5_000) } : {}) };
    }
    return forwardedAtMs !== undefined ? { newerThanMs: Math.max(0, forwardedAtMs - 5_000) } : {};
  };
  /** ヒント待ちを終え、保留していた背景購読を送る。 */
  const settleBackgroundSyncHints = (): void => {
    if (backgroundSyncHintsSettled) return;
    backgroundSyncHintsSettled = true;
    if (backgroundSyncHintsTimer !== null) clearTimeout(backgroundSyncHintsTimer);
    backgroundSyncHintsTimer = null;
    for (const session of [...deferredBackgroundSubscribes]) {
      deferredBackgroundSubscribes.delete(session);
      if (activeChatSession.name === session || !backgroundChatSessions.has(session)) continue;
      sendBackgroundSubscribe(session, backgroundSubscribeBoundary(session));
    }
  };
  let backgroundSyncHintsTimer: ReturnType<typeof setTimeout> | null = backgroundSyncHintsSettled
    ? null
    : setTimeout(settleBackgroundSyncHints, backgroundSyncHintsWaitMs);
  backgroundSyncHintsTimer?.unref();
  /** 前面購読を送った会話のヒントを捨てる（以後は前面購読の続きとして扱う）。 */
  const consumeBackgroundSyncHint = (session: string): void => {
    backgroundSyncHints.delete(session);
  };
  const applyBackgroundSyncHints = (hints: readonly { session: string; newerThanMs: number }[]): void => {
    // 前面の開き直し（subscribeConversation）と同じく host の現在時刻で頭打ちにする（端末の時計が
    // 進んでいると、共有 tail が新着まで境界より前として捨て続けるため）。
    const now = Date.now();
    for (const hint of hints) backgroundSyncHints.set(hint.session, Math.min(hint.newerThanMs, now));
    settleBackgroundSyncHints();
  };
  const watchBackgroundSession = (session: string, newerThanMs?: number, subscribe = true): void => {
    const timer = backgroundUnwatchTimers.get(session);
    if (timer !== undefined) clearTimeout(timer);
    backgroundUnwatchTimers.delete(session);
    if (activeChatSession.name === session) return;
    const alreadyWatching = backgroundChatSessions.has(session);
    if (!alreadyWatching && backgroundChatSessions.size >= 16) {
      const oldest = backgroundChatSessions.values().next().value as string | undefined;
      if (oldest !== undefined) unwatchBackgroundSession(oldest);
    }
    backgroundChatSessions.add(session);
    if (!subscribe) return;
    // 処理中会話の hook（PreToolUse / PostToolUse）ごとに session_processing(active) が届くが、Hub の
    // 購読は 1 回で足りる（unwatch 猶予中の再 active も購読は生きている）。購読済みで再送すると Hub は
    // 「既存購読者の afterSeq 回収」を行い、背景中は afterSeq が床値で止まるため replay buffer を
    // 外れた途端に全履歴 backfill になる — ツール呼び出しのたびに全履歴が iOS へ再送される嵐
    // （実測 2026-09-07: 1 会話で毎分 70 回超の tail 再起動、249 行 × 回数の再送）。
    if (alreadyWatching) return;
    // Hub 世代内の seq が無い（retire 後の再購読等）場合は、最終転送時刻を境界にして全履歴再生を避ける
    // （再接続の backfill と同じ規則: 転送遅延ぶん 5 秒重ねる）。どちらも無ければ iOS のヒント。
    sendBackgroundSubscribe(
      session,
      newerThanMs !== undefined ? { newerThanMs } : backgroundSubscribeBoundary(session),
    );
  };
  const finishWatchingBackgroundSession = (session: string): void => {
    if (activeChatSession.name === session || !backgroundChatSessions.has(session)) return;
    const previous = backgroundUnwatchTimers.get(session);
    if (previous !== undefined) clearTimeout(previous);
    // processing=done と transcript tail の最終 event は別経路なので、短い猶予を置いて
    // 最終 assistant/tool 出力を取りこぼさずキャッシュへ合流させる。
    const timer = setTimeout(() => unwatchBackgroundSession(session), 2_000);
    timer.unref();
    backgroundUnwatchTimers.set(session, timer);
  };
  let codexTurnController: CodexTurnControllerRuntime | null = injectedCodexTurnController;
  let previewServer: PreviewServer | null = null;
  let authFlowManager: AuthFlowManager | null = null;
  let codexArchiveWatcher: fs.FSWatcher | undefined;
  let codexArchiveWatchRetry: ReturnType<typeof setInterval> | undefined;
  let codexArchiveNotification: ReturnType<typeof setTimeout> | undefined;
  const watchCodexArchive = (): void => {
    if (codexSessionStore === null || codexAppServer === null || codexArchiveWatcher !== undefined) return;
    try {
      codexArchiveWatcher = fs.watch(codexSessionStore.codexHome, { recursive: true, persistent: false }, (event, filename) => {
        if (!filename || event !== "rename" || !/^(?:sessions|archived_sessions)(?:[\/]|$)/.test(filename)) return;
        invalidateCodexArchive(codexAppServer);
        clearTimeout(codexArchiveNotification);
        codexArchiveNotification = setTimeout(() => {
          try { writer.write({ type: "codex_archive_changed", v: state.negotiatedVersion }); }
          catch { /* 既に閉じた接続への通知は不要。 */ }
        }, 350);
        codexArchiveNotification.unref();
      });
      codexArchiveWatcher.on("error", () => {
        codexArchiveWatcher?.close();
        codexArchiveWatcher = undefined;
      });
    } catch { /* 保存先の初回作成や監視不能時は再取得で照合する。 */ }
  };
  let hostNoticeTimer: ReturnType<typeof setInterval> | undefined;
  let lastHostNoticeIDs = "";
  const sendHostNotices = (): void => {
    const entries = readHostNotices(homeDir);
    const ids = entries.map((entry) => entry.id).join(",");
    if (ids === lastHostNoticeIDs) return;
    writer.write({ type: "host_notices", v: state.negotiatedVersion, entries });
    lastHostNoticeIDs = ids;
  };
  const startHostNotices = (): void => {
    if (hostNoticeTimer !== undefined) return;
    sendHostNotices();
    hostNoticeTimer = setInterval(sendHostNotices, 30_000);
    hostNoticeTimer.unref();
  };

  // 作成元の購読はこの engine に残る。別プロセスの Hub へ現在値と後続通知を渡す。
  const codexBootstrapWatches = new Map<string, {
    remove: () => void;
    message: Extract<HubClientMessage, { type: "codex_bootstrap_permissions" }>;
  }>();
  const watchCodexBootstrapPermissions = (session: string): void => {
    const meta = metadataStore?.get(session);
    if (meta?.agent !== "codex") return;
    const threadId = meta.providerSessionId ?? meta.claudeSessionId;
    if (!threadId) return;
    const previous = codexBootstrapWatches.get(session);
    if (previous?.message.threadId === threadId) return;
    previous?.remove();
    codexBootstrapWatches.delete(session);
    let current: Extract<HubClientMessage, { type: "codex_bootstrap_permissions" }> | undefined;
    const remove = codexAppServer?.watchBootstrapPermissions(threadId, (snapshot) => {
      current = { type: "codex_bootstrap_permissions", session, threadId, snapshot };
      if (snapshot.state === "disconnected") codexBootstrapWatches.delete(session);
      else {
        const watch = codexBootstrapWatches.get(session);
        if (watch !== undefined) watch.message = current;
      }
      hubLink.send(current);
    });
    if (remove && current && current.snapshot.state !== "disconnected") {
      codexBootstrapWatches.set(session, { remove, message: current });
    }
  };

  try {
    if (codexSessionStore !== null && codexAppServer !== null) {
      watchCodexArchive();
      codexArchiveWatchRetry = setInterval(watchCodexArchive, 30_000);
      codexArchiveWatchRetry.unref();
    }
    // ---- 1. channel_hello を送出（確立直後）----
    const helloVersion = staleDistGuard?.startupVersion ?? readPackageVersion() ?? undefined;
    // 自動更新の能力広告と直近失敗の通知（host-auto-update）。
    // managed=true は「host_update_request を受けられる」ことも兼ねる。
    const installState = resolveInstallState();
    // updateError は managed のときだけ載せる（unmanaged では self-update が動かず提示先も無い。
    // dev 機に残った last-update.json が hello を環境依存にするのも防ぐ）。
    const updateError = installState.managed ? readRecentUpdateError(helloVersion ?? null) : undefined;
    // アプリの最新ビルド。過去の hello で記録した観測値と、この host 版が知っている
    // ピン（CLIENT_BUILD_PIN）の新しい方を広告する。アプリは自分の CFBundleVersion と
    // 比較して「より新しいビルドがある」を判定する（host-auto-update）。
    // 観測値だけだと host が先に更新されたときに古いアプリへ何も促せない。
    const latestClientBuild = advertisedClientBuild(readLatestClientBuild(clientBuildRecordPath));
    const agyAvailability =
      injectedAgyAvailability === null
        ? null
        : injectedAgyAvailability !== undefined
          ? await Promise.resolve(
              typeof injectedAgyAvailability === "function"
                ? injectedAgyAvailability()
                : injectedAgyAvailability,
            ).catch(() => null)
          : await detectAgyAvailability({ requireDataDir: true }).catch(() => null);
    // 使用量の取得時は接続時に確認した agy の可用性を使う。
    const agyAccountUsage = injectedAgyAccountUsage ?? (agyAvailability?.available === true
      ? () => fetchAgyAccountUsage(agyAvailability)
      : undefined);
    // 下書きのモデル一覧も、接続時に確認した agy の可用性で取る（使えないホストでは出さない）。
    const agyDraftModels = injectedAgyDraftModels ?? (agyAvailability?.available === true
      ? () => sharedAgyDraftModels(agyAvailability)
      : undefined);
    writer.write({
      type: "channel_hello",
      v: PROTOCOL_V1,
      maxVersion,
      ...(helloVersion !== undefined ? { serverVersion: helloVersion } : {}),
      // マシン名（iOS の接続先一覧タイトルの供給源）。取れない環境では省略する。
      ...(hostDisplayName !== null ? { hostName: hostDisplayName } : {}),
      managed: installState.managed,
      ...(updateError !== undefined ? { updateError } : {}),
      ...(latestClientBuild !== null ? { latestClientBuild } : {}),
      ...(agyAvailability !== null
        ? {
            agyAvailable: agyAvailability.available,
            ...(agyAvailability.available && agyAvailability.version !== undefined
              ? { agyVersion: agyAvailability.version }
              : {}),
          }
        : {}),
      // プッシュ通知の登録を受け付ける（push v1）。アプリはこれがある host にだけ push_register を送る。
      push: 1,
      opsApprovals: OPS_APPROVAL_VERSION,
      codexUpdate: 1,
      codexReasoningSummary: true,
      codexConfirmedPermissions: 1,
      paneApprovalTitleGuard: 1,
      ...(sessionManager.capturePaneControl !== undefined
        ? { paneControl: sessionManager.captureAgyPaneControl !== undefined && tmuxInstalled() ? 4 : 2 }
        : {}),
      claudeUpdate: 1,
      pendingMessageState: 1,
      taskQueue: 1,
      taskNotifications: 1,
      reviewCards: 1,
      reviewCardsAuto: 1,
      tailiiBots: true,
      ...(terminalSupported() ? { terminal: 1 } : {}),
    });

    // ---- 1.5 画像 pending を drain し image_available を送出 ----
    if (imageService !== null) {
      background.push((async () => {
        try {
          await imageService.drainPending((message) => writer.writePending(message));
        } catch (error) {
          process.stderr.write(`[tailii-host engine] pending 画像処理失敗: ${String(error)}\n`);
        }
        // 入力 EOF 後も出力が生きていれば送る。切断時の未送信 pending は drain 側で保持する。
        writer.finishPending([]);
      })().catch((error) => {
        process.stderr.write(`[tailii-host engine] pending 画像送出失敗: ${String(error)}\n`);
      }));
    }

    const shownForegroundQuestions = new Map<string, string>();
    const pendingQuestionReads = new Map<string, symbol>();
    // 設問の解決を iOS へ届ける（前面会話= question_dismiss / 別会話= remote_pending_cleared）。
    const dismissQuestion = (session: string, id: string): void => {
      if (shownForegroundQuestions.get(session) === id) shownForegroundQuestions.delete(session);
      const wire: ControlMessage =
        session === activeChatSession.name
          ? { type: "question_dismiss", v: PROTOCOL_V1, id }
          : { type: "remote_pending_cleared", v: PROTOCOL_V1, id, session, kind: "question" };
      try {
        writer.write(wire);
      } catch (error) {
        process.stderr.write(`[tailii-host engine] question dismiss 書込失敗: ${String(error)}\n`);
      }
    };

    // 設問イベントの反映（question-hook-relay）。前面会話ならネイティブ設問シート
    // （question_prompt）、別会話なら一覧バッジ（remote_pending kind=question）へ変換する。
    const handleQuestionEvent = (message: QuestionEventMessage): void => {
      pendingQuestionReads.delete(message.session);
      if (message.event === "dismiss") {
        dismissQuestion(message.session, message.id);
        return;
      }
      const questions = message.questions ?? [];
      // Codex の非同期質問（id 接頭辞 `codex-async:`）は turn を止めない。別会話の一覧バッジ
      // （remote_pending kind=question = 「あなたの番」）にすると作業中表示が消えるので出さない。
      // 会話を開けば hub_state の再配信で設問が届く。
      if (message.session !== activeChatSession.name && isNonBlockingQuestionId(message.id)) return;
      const wire: ControlMessage =
        message.session === activeChatSession.name
          ? { type: "question_prompt", v: PROTOCOL_V1, id: message.id, questions }
          : {
              type: "remote_pending",
              v: PROTOCOL_V1,
              id: message.id,
              session: message.session,
              kind: "question",
              summary: questionPendingSummary(questions),
            };
      try {
        writer.write(wire);
        if (wire.type === "question_prompt") shownForegroundQuestions.set(message.session, message.id);
      } catch (error) {
        process.stderr.write(`[tailii-host engine] question prompt 書込失敗: ${String(error)}\n`);
      }
    };

    // Hub ブロードキャストを接続ローカル read-model に反映する。
    const handleSessionProcessing = (message: SessionProcessingMessage): void => {
      const now = Math.floor(Date.now() / 1000);
      if (message.state === "active") {
        processingSessions.set(message.session, now);
        watchBackgroundSession(message.session);
        // retire された前面会話が再び処理中になった（同じ pane で claude が再起動した）→ 前面購読を
        // 1 回だけ張り直す（境界は最終転送時刻 − 5 秒）。開いたまま無音になるのを防ぐ。
        if (activeChatSession.name === message.session && pendingForegroundResubscribe.delete(message.session)) {
          // 履歴 backfill の途中で retire された会話は境界を付けない（切れた履歴を取り直す。
          // 再接続の requiresFullBackfill と同じ規則）。
          const forwardedAtMs = historyBackfillSessions.has(message.session)
            ? undefined : lastForwardedAtMs.get(message.session);
          consumeBackgroundSyncHint(message.session);
          hubLink.send({
            type: "conversation_subscribe", session: message.session,
            ...(forwardedAtMs !== undefined ? { newerThanMs: Math.max(0, forwardedAtMs - 5_000) } : {}),
            preview: true,
          });
        }
      } else {
        processingSessions.delete(message.session);
        finishWatchingBackgroundSession(message.session);
      }
      const startedAtMs = message.state === "active" && typeof message.sinceMs === "number"
        && Number.isFinite(message.sinceMs) && message.sinceMs > 0 ? message.sinceMs : undefined;
      writer.write({
        type: "session_processing_state",
        v: state.negotiatedVersion,
        session: message.session,
        active: message.state === "active",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      });
    };

    if (codexTurnController === null && codexAppServer !== null) {
      const writeCodexMarker = (session: string, streamId: string, text: string): void => {
        // chat_output には session ID が無いため、現在開いている会話だけへ流す。
        if (session !== activeChatSession.name) return;
        try {
          writer.write({
            type: "chat_output",
            v: state.negotiatedVersion,
            streamId,
            role: "system",
            text,
            eof: true,
          });
        } catch (error) {
          process.stderr.write(
            `[tailii-host engine] Codex model/context marker 書込失敗: ${String(error)}\n`,
          );
        }
      };
      codexTurnController = new CodexNativeTurnController({
        appServer: codexAppServer,
        log: (message) => {
          process.stderr.write(`[tailii-host engine] ${message}\n`);
        },
        onProcessing: (session, processingState) => {
          hubLink.send({
            type: "session_processing",
            session,
            state: processingState,
          });
        },
        onModel: (session, model) => {
          writeCodexMarker(session, CODEX_MODEL_STREAM_ID, model);
        },
        onTokenUsage: (session, totalTokens, contextWindow) => {
          writeCodexMarker(session, CODEX_CONTEXT_STREAM_ID, String(totalTokens));
          if (contextWindow !== null) {
            writeCodexMarker(
              session,
              CODEX_CONTEXT_WINDOW_STREAM_ID,
              String(contextWindow),
            );
          }
        },
        onQuestion: ({ session, id, questions }) => {
          handleQuestionEvent({ type: "question_event", session, event: "prompt", id, questions });
        },
        onQuestionDismiss: (session, id) => {
          handleQuestionEvent({ type: "question_event", session, event: "dismiss", id });
        },
      });
    }

    const rpcWaiters = new Map<string, (message: HubServerMessage) => void>();
    const rpcDisconnectFailures = new Map<string, () => void>();
    const writePendingMessageState = (message: Extract<ControlMessage, {
      type: "pending_message_state" | "pending_message_state_reset";
    }>): void => {
      if (state.clientKind === "cli") return;
      try { writer.write(message); }
      catch (error) { process.stderr.write(`[tailii-host engine] ${message.type} 書込失敗: ${String(error)}\n`); }
    };
    let confirmedPermissionsSession: string | null = null;
    const writeCodexConfirmedPermissions = (message: Extract<ControlMessage, { type: "codex_confirmed_permissions" }>): void => {
      if (state.codexConfirmedPermissions !== true || state.clientKind === "cli" ||
          message.session !== activeChatSession.name) return;
      try {
        writer.write(message);
        confirmedPermissionsSession = message.state === "confirmed" ? message.session : null;
      }
      catch (error) {
        process.stderr.write(`[tailii-host engine] Codex 権限表示の書込失敗: ${String(error)}\n`);
      }
    };

    hubLink.onMessage = (message) => {
      if (message.type === "hub_hello_ack") return;
      if (message.type === "pending_message_state") {
        writePendingMessageState({ ...message, v: state.negotiatedVersion });
        return;
      }
      if (message.type === "presence_ping") {
        // push 直前の生存確認（push v1 §6）。iOS がすぐ presence_pong で応える（presence_pong ハンドラが hub へ返す）。
        try { writer.write({ type: "presence_ping", v: state.negotiatedVersion, id: message.id }); }
        catch (error) { process.stderr.write(`[tailii-host engine] presence_ping 書込失敗: ${String(error)}\n`); }
        return;
      }
      // engine は push_request を送らない（hook の短命接続だけが使う）。届いても iOS へ流さない。
      if (message.type === "push_request_result") return;
      if (message.type === "conversation_event" && message.payload.type === "codex_confirmed_permissions") {
        if (message.payload.session === message.session) writeCodexConfirmedPermissions(message.payload);
        return;
      }
      if (message.type === "conversation_event") {
        let payload: ControlMessage | null = null;
        const isActive = message.session === activeChatSession.name;
        if (message.session === activeChatSession.name) {
          payload = message.payload;
        } else if (backgroundChatSessions.has(message.session)) {
          if (message.payload.type === "chat_stream_alias") {
            payload = {
              type: "session_chat_stream_alias",
              v: state.negotiatedVersion,
              session: message.session,
              serverSeq: message.serverSeq,
              streamId: message.payload.streamId,
              aliasStreamIds: message.payload.aliasStreamIds,
            };
          } else if (message.payload.type === "chat_output") {
            payload = {
              type: "session_chat_output",
              v: state.negotiatedVersion,
              session: message.session,
              serverSeq: message.serverSeq,
              streamId: message.payload.streamId,
              role: message.payload.role,
              text: message.payload.text,
              eof: message.payload.eof,
            };
          } else if (message.payload.type === "tool_activity") {
            payload = {
              type: "session_tool_activity",
              v: state.negotiatedVersion,
              session: message.session,
              serverSeq: message.serverSeq,
              activity: message.payload.activity,
            };
          } else if (message.payload.type === "codex_reasoning_summary") {
            payload = {
              ...message.payload,
              type: "session_codex_reasoning_summary",
              v: state.negotiatedVersion,
              session: message.session,
              serverSeq: message.serverSeq,
            };
          } else if (message.payload.type === "api_agent_status") {
            // API 状態は自身に session を持つので封筒の変換は不要。背景中も一覧のライブ表示を更新する。
            payload = message.payload;
          } else if (!backgroundReplayFloors.has(message.session)) {
            const floor = lastServerSeq.get(message.session) ?? Math.max(0, message.serverSeq - 1);
            backgroundReplayFloors.set(message.session, floor);
            lastServerSeq.set(message.session, floor);
          }
        }
        if (payload === null) return;
        try {
          const markerStreamId = payload.type === "chat_output" || payload.type === "session_chat_output"
            ? payload.streamId : null;
          // 未対応のアプリでは新しいマーカーが通常の行として表示される。
          // 送らなくても受信の記録（serverSeq）は下で同じように進める。
          if ((markerStreamId !== CWD_STREAM_ID || state.workdirChange === true) &&
            (markerStreamId !== MODEL_FALLBACK_STREAM_ID || state.modelFallback === true) &&
            (markerStreamId !== AUTO_COMPACT_WINDOW_STREAM_ID || state.autoCompactWindow === true) &&
            (markerStreamId !== CLAUDE_CONTEXT_WINDOW_STREAM_ID || state.claudeContextWindow === true)) writer.write(payload);
          if (message.serverSeq === 0) {
            // 状態の添え物（hub が backfill の前後に送るサブエージェントの最新状態・codex のモデル / モードの印）は
            // 履歴の読み直しではない。数えると history-done の後に届いたとき「読み直し途中」の印が外れず、
            // 再接続のたびに全履歴を取り直す（reconnect-full-replay の再発）。
            const isStateSnapshot = payload.type === "subagent_node" || payload.type === "api_agent_status"
              || payload.type === "codex_reasoning_summary" || payload.type === "session_codex_reasoning_summary"
              || payload.type === "claude_session_copied"
              || markerStreamId === CODEX_MODEL_STREAM_ID || markerStreamId === CODEX_COLLABORATION_MODE_STREAM_ID
              || markerStreamId === CWD_STREAM_ID || markerStreamId === MODEL_FALLBACK_STREAM_ID
              || markerStreamId === AUTO_COMPACT_WINDOW_STREAM_ID || markerStreamId === CLAUDE_CONTEXT_WINDOW_STREAM_ID;
            if (!isStateSnapshot) historyBackfillSessions.add(message.session);
            if (markerStreamId === HISTORY_DONE_STREAM_ID || markerStreamId === HISTORY_CANCELLED_STREAM_ID) {
              historyBackfillSessions.delete(message.session);
            }
          } else if (message.serverSeq > 0) {
            // 共有 tail の全履歴再生（history-begin〜history-done）も途中で切れたら全履歴から取り直す。
            // 完走前に時刻境界で再購読すると、まだ届けていない古い行が境界より前として落ちる。
            if (markerStreamId === HISTORY_BEGIN_STREAM_ID) historyBackfillSessions.add(message.session);
            else if (markerStreamId === HISTORY_DONE_STREAM_ID) historyBackfillSessions.delete(message.session);
            lastForwardedAtMs.set(message.session, Date.now());
            if (isActive) {
              lastServerSeq.set(message.session, message.serverSeq);
              backgroundReplayFloors.delete(message.session);
            } else if (!backgroundReplayFloors.has(message.session)) {
              lastServerSeq.set(message.session, message.serverSeq);
            }
          }
        }
        catch (error) { process.stderr.write(`[tailii-host engine] conversation_event 書込失敗: ${String(error)}\n`); }
        return;
      }
      if (message.type === "conversation_pane_preview") {
        // 前面会話は常時。他会話は一覧 Mission Control の watch 有効中のみ（iOS は
        // payload の session フィールドで一覧カードへルーティングする）。
        if (message.session !== activeChatSession.name && !listPreviewWatch.enabled) return;
        // 同じ封筒で届く input_suggestion / input_residue は従来どおり転送する。
        if (message.payload.type === "pane_preview" && state.pushPresence?.state === "background") {
          state.pendingPanePreviews.set(message.session, message.payload);
          return;
        }
        try { writer.write(message.payload); }
        catch (error) { process.stderr.write(`[tailii-host engine] pane_preview 書込失敗: ${String(error)}\n`); }
        return;
      }
      if (message.type === "conversation_retired") {
        codexBootstrapWatches.get(message.session)?.remove();
        codexBootstrapWatches.delete(message.session);
        if (confirmedPermissionsSession === message.session) {
          writeCodexConfirmedPermissions({
            type: "codex_confirmed_permissions", v: PROTOCOL_V1, session: message.session, state: "disconnected",
          });
        }
        // Hub 側で actor が retire（kill / demote / reclaim）され、この engine の購読も消えた。背景購読の
        // 台帳から外し、次の session_processing(active) で再購読できるようにする（背景購読は冪等化して
        // おり、台帳に残ったままだと再送しない）。seq / floor も Hub 世代内の値なので捨てる。
        const timer = backgroundUnwatchTimers.get(message.session);
        if (timer !== undefined) clearTimeout(timer);
        backgroundUnwatchTimers.delete(message.session);
        backgroundChatSessions.delete(message.session);
        lastServerSeq.delete(message.session);
        backgroundReplayFloors.delete(message.session);
        // historyBackfillSessions は消さない: 履歴 backfill 途中で retire された会話は「次に世代が変わったら
        // 全履歴を再送する」旗として残す（消すと切れた履歴が二度と配送されない）。
        // retire は処理完了（done）を broadcast しないため、読みモデルの処理中も自分で落として iOS へ
        // 通知する（開いている会話の停止ボタン / 一覧の処理中表示が永久に残らないように）。
        if (processingSessions.delete(message.session)) {
          try {
            writer.write({
              type: "session_processing_state", v: state.negotiatedVersion,
              session: message.session, active: false,
            });
          } catch (error) {
            process.stderr.write(`[tailii-host engine] session_processing_state 書込失敗: ${String(error)}\n`);
          }
        }
        // 前面会話でも、ここでは購読を張り直さない: 即時の再購読は Hub に actor を作り直し、heartbeat を
        // 蘇生（chat-open bump）させ、死んだ pane への preview pump / tail を再起動する → 次の tick で
        // 再び retire（kill / reclaim）→ 再購読… の無限ループになる（tick が retire を設けた理由そのもの）。
        // 代わりに「次の処理中通知（hook = claude が実際に動いている）で 1 回だけ張り直す」と記録する
        // （同じ pane で claude が再起動した場合の復帰。死んだ agent は hook を出さないのでループしない）。
        if (activeChatSession.name === message.session) pendingForegroundResubscribe.add(message.session);
        return;
      }
      if (message.type === "conversation_liveness") {
        // live-pill Phase 2: 一覧 watch 中のみ「稼働中ピルを外して一覧を取り直せ」を送る。
        // 前面会話の例外は要らない（チャット面は自身の生存を別経路で知る）。
        if (!listPreviewWatch.enabled) return;
        try {
          writer.write({
            type: "session_liveness_event", v: state.negotiatedVersion,
            session: message.session, alive: message.alive,
          });
        } catch (error) {
          process.stderr.write(`[tailii-host engine] session_liveness_event 書込失敗: ${String(error)}\n`);
        }
        return;
      }
      if (message.type === "conversation_mode") {
        // tmux 側で切り替わった permission mode の現況通知（mode_set_response 形式）。
        if (message.session !== activeChatSession.name) return;
        try { writer.write({ ...message.payload, v: state.negotiatedVersion }); }
        catch (error) { process.stderr.write(`[tailii-host engine] mode_push 書込失敗: ${String(error)}\n`); }
        return;
      }
      if (message.type === "task_session_index") {
        taskNames = new Map(message.names);
        taskConversationIds = new Map(message.conversationIds);
        taskCodexSandboxScopes = new Map(message.codexSandboxScopes);
        return;
      }
      if (message.type === "task_notification") {
        if (state.clientKind !== "cli") {
          try { writer.write({ ...message.payload, v: state.negotiatedVersion }); }
          catch (error) { process.stderr.write(`[tailii-host engine] task_notification 書込失敗: ${String(error)}\n`); }
        }
        return;
      }
      if (message.type === "review_cards_update") {
        if (state.clientKind !== "cli") {
          try { writer.write({ ...message.payload, v: state.negotiatedVersion }); }
          catch (error) { engineDiag(`確認カードの通知に失敗: ${String(error)}`); }
        }
        return;
      }
      if (message.type === "task_queue_changed") {
        if (taskWatch && state.clientKind !== "cli") {
          try { writer.write({ type: "task_changed", v: state.negotiatedVersion }); }
          catch (error) { process.stderr.write(`[tailii-host engine] task_changed 書込失敗: ${String(error)}\n`); }
        }
        return;
      }
      if (message.type === "hub_state_response" || message.type === "conversation_mcp_skills_response" ||
        message.type === "question_answer_result" ||
        message.type === "input_claim_result" || message.type === "runtime_claim_result" ||
        message.type === "codex_archive_group_check_result" || message.type === "codex_turn_result" || message.type === "chat_send_result" ||
        message.type === "codex_goal_result" || message.type === "codex_cwd_result" || message.type === "api_agent_result" ||
        message.type === "agy_session_open_result" ||
        message.type === "agy_turn_result" ||
        message.type === "agy_model_list_result" ||
        message.type === "agy_model_set_result" ||
        message.type === "agy_mode_set_result" ||
        message.type === "agy_effort_set_result" ||
        message.type === "agy_session_list_result" ||
        message.type === "agy_open_sessions_result" ||
        message.type === "pending_message_delete_result" ||
        message.type === "chat_receipt_query_result" ||
        message.type === "review_cards_app_response" || message.type === "review_cards_conversation_deleted_result" ||
        message.type === "task_queue_response" || message.type === "ops_approval_control_result" ||
        message.type === "auth_control_result" ||
        message.type === "api_delegate_job_result" || message.type === "api_delegate_job_keys_result" ||
        message.type === "tailii_bot_control_result" || message.type === "tailii_bot_context_result" ||
        message.type === "task_execution_bot_context_result" ||
        message.type === "chat_send_now_result" ||
        message.type === "background_command_stop_result" ||
        message.type === "subagent_control_result" ||
        message.type === "presence_response" ||
        message.type === "push_device_register_result" ||
        message.type === "push_device_unregister_result" ||
        message.type === "conversation_subagent_transcript_response" ||
        message.type === "conversation_history_page_response" || message.type === "codex_thread_start_result" ||
        message.type === "session_cwd_set_result" || message.type === "api_agent_relocate_result" ||
        message.type === "workdir_change_begin_result" || message.type === "pane_control_begin_result" || message.type === "git_merge_check_result" ||
        message.type === "git_merge_busy_result") {
        rpcWaiters.get(message.id)?.(message);
        rpcWaiters.delete(message.id);
        rpcDisconnectFailures.delete(message.id);
      } else if (message.type === "ops_approval_control_update") {
        try { writer.write({ ...message.payload, v: state.negotiatedVersion }); }
        catch (error) { engineDiag(`ops_approval_update write failed: ${String(error)}`); }
      } else if (message.type === "auth_control_event") {
        if (state.clientKind !== "cli") {
          try { writer.write({ ...message.payload, v: state.negotiatedVersion }); }
          catch (error) { engineDiag(`auth_flow_event write failed: ${String(error)}`); }
        }
      } else if (message.type === "session_processing") handleSessionProcessing(message);
      else if (message.type === "question_event") handleQuestionEvent(message);
      else if (message.type === "session_agents") {
        // 会話一覧の「エージェント N」（session-agent-count）。hub の数をそのまま iOS へ。
        try {
          writer.write({
            type: "session_agent_counts", v: state.negotiatedVersion, items: message.items,
            ...(message.replace === true ? { replace: true } : {}),
          });
        } catch (error) {
          process.stderr.write(`[tailii-host engine] session_agent_counts 書込失敗: ${String(error)}\n`);
        }
      } else if (message.type === "subagent_lifecycle" || message.type === "terminal_typing") {
        // hook → hub と、hub → `tailii-host terminal` の内部通知。engine には来ないが、届いても iOS へは流さない。
      } else if (message.type === "agy_commands_update") {
        try {
          writer.write({
            type: "agy_commands_update",
            v: state.negotiatedVersion,
            session: message.session,
            commands: message.commands,
          });
        } catch (error) {
          process.stderr.write(`[tailii-host engine] agy_commands_update 書込失敗: ${String(error)}\n`);
        }
      }
      else {
        try { writer.write({ ...message, v: state.negotiatedVersion }); }
        catch (error) { process.stderr.write(`[tailii-host engine] remote_pending 書込失敗: ${String(error)}\n`); }
      }
    };
    const hubRpc = <T extends HubServerMessage>(request: HubClientMessage, id: string, timeoutMs: number): Promise<T> =>
      new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
            rpcWaiters.delete(id);
            rpcDisconnectFailures.delete(id);
            reject(new Error("Session Hub RPC timeout"));
          }, timeoutMs)
          : null;
        rpcWaiters.set(id, (response) => {
          if (timer !== null) clearTimeout(timer);
          rpcDisconnectFailures.delete(id);
          resolve(response as T);
        });
        rpcDisconnectFailures.set(id, () => {
          if (timer !== null) clearTimeout(timer);
          rpcWaiters.delete(id);
          reject(new Error("Session Hub disconnected during RPC"));
        });
        // リンク不調で RPC が破棄された場合は待たずに即時失敗させる（chat_send が
        // 黙って消えて応答が永遠に返らず、アプリのバブルが pending のまま固まる実障害）。
        if (!hubLink.send(request)) {
          if (timer !== null) clearTimeout(timer);
          rpcWaiters.delete(id);
          rpcDisconnectFailures.delete(id);
          reject(new Error("Session Hub link unavailable"));
        }
      });
    const defaultAgyLauncher: EngineLauncher | null =
      metadataStore !== null
        ? makeSessionLauncher({
            store: metadataStore,
            agent: "agy",
            openAgySession: async (session, cwd, providerSessionId, model, mode, effort) => {
              const id = randomUUID();
              const res = await hubRpc<Extract<HubServerMessage, { type: "agy_session_open_result" }>>(
                {
                  type: "agy_session_open",
                  id,
                  session,
                  cwd,
                  ...(providerSessionId !== null && providerSessionId.length > 0 ? { providerSessionId } : {}),
                  ...(model !== undefined && model !== null && model.length > 0 ? { model } : {}),
                  ...(mode !== undefined && mode !== null && mode.length > 0 ? { mode } : {}),
                  ...(effort !== undefined && effort !== null && effort.length > 0 ? { effort } : {}),
                },
                id,
                codexHubRpcTimeoutMs,
              );
              if (res.error !== undefined) {
                throw new Error(res.error);
              }
              return res.providerSessionId ?? "";
            },
          })
        : null;
    const agyLauncher: EngineLauncher | null =
      injectedAgyLauncher !== undefined ? injectedAgyLauncher : defaultAgyLauncher;
    const agyResumeLauncher: EngineLauncher | null =
      injectedAgyResumeLauncher !== undefined ? injectedAgyResumeLauncher : agyLauncher;
    const fetchOpenAgySessionsWithStatus: FetchOpenAgySessionsStatus = async (waitForHub = false) => {
      if (hubLink.waitUntilReady === undefined) return { sessions: [], available: true };
      let hasAgyMeta = true;
      try {
        hasAgyMeta = metadataStore === null
          ? true
          : (await metadataStore.allAsync()).some((meta) => meta.agent === "agy");
        if (waitForHub && hasAgyMeta) {
          const ready = await hubLink.waitUntilReady(1_500);
          if (!ready) return { sessions: [], available: false };
        }
        const id = randomUUID();
        const res = await hubRpc<Extract<HubServerMessage, { type: "agy_open_sessions_result" }>>(
          { type: "agy_open_sessions", id },
          id,
          1_000,
        );
        return { sessions: res.sessions, available: true };
      } catch {
        return { sessions: [], available: !hasAgyMeta };
      }
    };
    const fetchOpenAgySessions = async (): Promise<AgyOpenSessionSnapshot[]> =>
      (await fetchOpenAgySessionsWithStatus(false)).sessions;
    bindOpenAgySessionsProvider?.(fetchOpenAgySessions);
    bindOpenAgySessionsStatusProvider?.(fetchOpenAgySessionsWithStatus);
    const effectiveSessionManager = wrapSessionBackendWithAgy(sessionManager, fetchOpenAgySessionsWithStatus);
    const agySessionStore: AgySessionStoreLike | null =
      injectedAgySessionStore !== undefined
        ? injectedAgySessionStore
        : {
            list: async () => {
              if (hubLink.waitUntilReady === undefined) return [];
              try {
                const ready = await hubLink.waitUntilReady(1_500);
                if (!ready) return [];
                const id = randomUUID();
                const res = await hubRpc<Extract<HubServerMessage, { type: "agy_session_list_result" }>>(
                  { type: "agy_session_list", id },
                  id,
                  3_000,
                );
                return res.sessions;
              } catch {
                return [];
              }
            },
          };
    hubLink.onDisconnect = () => {
      state.paneControlHubEpoch = (state.paneControlHubEpoch ?? 0) + 1;
      hubCreatesCodexThreads = null;
      const session = activeChatSession.name;
      if (session !== null && (confirmedPermissionsSession === session || metadataStore?.get(session)?.agent === "codex")) {
        writeCodexConfirmedPermissions({ type: "codex_confirmed_permissions", v: PROTOCOL_V1, session, state: "disconnected" });
      }
      taskQueueSupported = false;
      taskReviewCardsSupported = undefined;
      taskExclusiveTagsSupported = undefined;
      taskAutomationSupported = undefined;
      taskNames.clear();
      taskConversationIds.clear();
      taskCodexSandboxScopes.clear();
      writePendingMessageState({ type: "pending_message_state_reset", v: state.negotiatedVersion, available: false });
    };
    hubLink.onReconnect = ({
      bootId, disconnectedAtMs, processingSessions: processingSnapshot, processingSinceMsBySession,
      pendingQuestions, resumeHint, codexThreadStart,
      taskQueue, supportsExclusiveTags, supportsTaskReviewCards, taskCommand,
    }) => {
      hubCreatesCodexThreads = codexThreadStart === true;
      taskQueueSupported = taskQueue === true;
      taskReviewCardsSupported = supportsTaskReviewCards === true;
      taskExclusiveTagsSupported = supportsExclusiveTags === true;
      taskAutomationSupported = taskCommand === true;
      // 初回 hello より先に届いた照会も、Hub が使えるようになった時点でやり直してもらう。
      writePendingMessageState({ type: "pending_message_state_reset", v: state.negotiatedVersion, available: true });
      if (disconnectedAtMs !== null) {
        const failures = [...rpcDisconnectFailures.values()];
        rpcDisconnectFailures.clear();
        for (const fail of failures) fail();
      }
      // 一覧の「回答待ち」ピルを Hub の設問で揃え直す（pending-question-snapshot）。設問の片付けは接続中の
      // engine にしか流れないので、アプリの切断中（この engine の起動前）や Hub との切断中に片付いた設問の
      // ピルは、ここで送り直さないと残り続ける。hello と同じ流れの中で書くので、以後の設問イベントと
      // 順序が入れ替わらない。旧 Hub（snapshot 無し）には何も送らない（アプリは従来どおりの扱い）。
      if (pendingQuestions !== undefined) {
        pendingQuestionReads.clear();
        try {
          writer.write(remotePendingQuestionSnapshot(pendingQuestions, state.negotiatedVersion));
        } catch (error) {
          process.stderr.write(`[tailii-host engine] remote_pending_snapshot 書込失敗: ${String(error)}\n`);
        }
        // 一覧の snapshot には非同期設問が載らない。接続中に表示した設問は前面側も揃え直す。
        const foreground = pendingQuestions.find((pending) => pending.session === activeChatSession.name);
        const restoredIds = new Map(pendingQuestions.map(({ session, id }) => [session, id]));
        for (const [session, id] of shownForegroundQuestions) {
          if (restoredIds.get(session) === id) continue;
          // 前面に次の設問を提示すれば表示が置き換わる。まず閉じると非同期設問の下書きを失う。
          if (foreground?.session === session) continue;
          dismissQuestion(session, id);
        }
        if (foreground !== undefined && shownForegroundQuestions.get(foreground.session) !== foreground.id) {
          handleQuestionEvent({ type: "question_event", session: foreground.session, event: "prompt",
            id: foreground.id, questions: foreground.questions });
        }
      }
      const restarted = hubBootId !== null && hubBootId !== bootId;
      hubBootId = bootId;
      hubAcceptsResumeHint = resumeHint === true;
      const requiresFullBackfill = restarted ? new Set(historyBackfillSessions) : new Set<string>();
      if (restarted) {
        // serverSeq は Hub 世代ローカル。現在未購読の会話も含め旧 checkpoint を全破棄し、
        // 後日 open した会話が新世代の同じ数値を誤って afterSeq として使わないようにする。
        lastServerSeq.clear();
        backgroundReplayFloors.clear();
        historyBackfillSessions.clear();
      }
      // 再接続の購読ループ（下）が前面会話も張り直すので、retire 起因の張り直し予約は世代の変化に
      // 関わらず不要になる（残すと hook の active で二重に購読する）。
      pendingForegroundResubscribe.clear();
      // hello snapshot を権威状態として扱う。切断中に完了した会話をローカル Map に
      // active のまま残すと、一覧の処理中表示と背景購読が永久に残ってしまう。ただし
      // processingSessions を送らない旧 Hub は「空」ではなく「snapshot 非対応」なので、
      // その場合は既知状態を維持してローリング更新中の誤った inactive 化を避ける。
      if (processingSnapshot !== undefined) {
        const snapshotSet = new Set(processingSnapshot);
        for (const session of [...processingSessions.keys()]) {
          if (snapshotSet.has(session)) continue;
          processingSessions.delete(session);
          finishWatchingBackgroundSession(session);
          writer.write({
            type: "session_processing_state",
            v: state.negotiatedVersion,
            session,
            active: false,
          });
        }
        for (const processingSession of processingSnapshot) {
          processingSessions.set(processingSession, Math.floor(Date.now() / 1_000));
          // この直後の sessions loop が再接続境界を揃えて一度だけ subscribe する。
          watchBackgroundSession(
            processingSession,
            restarted ? disconnectedAtMs ?? undefined : undefined,
            false,
          );
          const startedAtMs = processingSinceMsBySession?.[processingSession];
          writer.write({
            type: "session_processing_state",
            v: state.negotiatedVersion,
            session: processingSession,
            active: true,
            ...(typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0 ? { startedAtMs } : {}),
          });
        }
      }
      // 在席の申告も hub 側の接続状態なので、再接続（hub 再起動含む）ごとに送り直す（push v1 §6）。
      if (state.pushPresence !== undefined) {
        hubLink.send({ type: "client_presence", ...state.pushPresence });
      }
      // 一覧 watch は hub 側 client 状態なので、再接続（hub 再起動含む）ごとに再送する。
      if (listPreviewWatch.enabled && state.pushPresence?.state !== "background") {
        hubLink.send({ type: "session_preview_watch", enabled: true });
      }
      if (taskWatch && state.clientKind !== "cli") {
        hubLink.send({ type: "task_queue_watch", enabled: true });
        try { writer.write({ type: "task_changed", v: state.negotiatedVersion }); }
        catch (error) { process.stderr.write(`[tailii-host engine] task_changed 書込失敗: ${String(error)}\n`); }
      }
      for (const { message } of codexBootstrapWatches.values()) hubLink.send(message);
      const sessions = new Set(backgroundChatSessions);
      if (activeChatSession.name !== null) sessions.add(activeChatSession.name);
      for (const session of sessions) {
        const preview = session === activeChatSession.name;
        // ヒント待ちで保留中の背景購読はまだ Hub へ送っていない（転送もしていない）。世代が変わっても
        // 切断時刻の巻き戻しで購読せず、ヒントが届いてから（無ければ全履歴で）1 回だけ購読する。
        if (!preview && deferredBackgroundSubscribes.has(session)) continue;
        if (restarted) {
          // serverSeq は Hub プロセス内の採番なので世代を越えて比較できない。切断時刻以降だけを
          // transcript から backfill し、既表示本文の全履歴再送と停止中の追記欠落をともに避ける。
          // socket close は最後に engine channel へ配送できた event より大幅に遅れて観測され
          // うる。session ごとの最終成功時刻を権威境界にし、tail の書込→転送遅延ぶんだけ5秒
          // 重ねる。まだ一度も配送していない会話だけ close 時刻の1分 rewindへ fallbackする。
          const forwardedAtMs = lastForwardedAtMs.get(session);
          const backfillBoundary = requiresFullBackfill.has(session)
            ? undefined
            : forwardedAtMs !== undefined
              ? Math.max(0, forwardedAtMs - 5_000)
              : disconnectedAtMs !== null ? Math.max(0, disconnectedAtMs - 60_000) : undefined;
          hubLink.send({ type: "conversation_subscribe", session,
            ...(backfillBoundary !== undefined ? { newerThanMs: backfillBoundary } : {}), preview,
            ...(taskQueueSupported && preview && state.clientKind !== "cli" ? { taskForeground: true } : {}) });
        } else {
          // 同じ Hub 世代でも、この接続が唯一の購読者だった会話は切断で Hub の tail が止まり、
          // afterSeq を渡しても transcript を頭から再生し直す（巨大な会話では数MB）。届け終えた
          // 範囲を取り直さなくて済むよう、afterSeq に「再開のヒント」として最終転送時刻（− 5 秒）を
          // 添える。境界を使ってよいか（tail が再生を完走し、afterSeq 以降が replay buffer に揃って
          // いるか）は Hub だけが判定できるので、Hub が確かめられないときは afterSeq だけで扱われる。
          // 境界は afterSeq と対でだけ送る（単独の newerThanMs は開き直しの差分取得の意味になる）。
          // こちらでも全履歴の再生が完走していない会話には添えない。ヒントを解釈できない旧 Hub
          // （hub_hello_ack.resumeHint なし）は両方付きを無条件に境界として使うので送らない。
          const afterSeq = lastServerSeq.get(session);
          const forwardedAtMs = resumeHint !== true || afterSeq === undefined || historyBackfillSessions.has(session)
            ? undefined : lastForwardedAtMs.get(session);
          const boundary = {
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(forwardedAtMs !== undefined ? { newerThanMs: Math.max(0, forwardedAtMs - 5_000) } : {}),
          };
          // 背景購読で境界が何も無い（新しい engine の初回）ときは iOS のヒントを待って使う。
          if (!preview) sendBackgroundSubscribe(session, boundary);
          else hubLink.send({ type: "conversation_subscribe", session, ...boundary, preview,
            ...(taskQueueSupported && state.clientKind !== "cli" ? { taskForeground: true } : {}) });
        }
      }
    };
    const requestHubState = async (
      session: string,
      emitQuestion = false,
    ): Promise<{ id: string; questions: QuestionPromptQuestion[] } | null> => {
      const id = randomUUID();
      const questionRead = Symbol();
      pendingQuestionReads.set(session, questionRead);
      let questionCurrent = false;
      let response: Extract<HubServerMessage, { type: "hub_state_response" }>;
      try {
        response = await hubRpc<Extract<HubServerMessage, { type: "hub_state_response" }>>(
          { type: "hub_state_request", id, session }, id, 3_000,
        );
      } catch (error) {
        // Hub 不達で会話操作を止めない。この await は read loop の中にあり、settle しないと
        // 以後 iOS からの全メッセージを読まなくなる（会話も一覧も更新されず新規セッションも
        // 始められない実障害）。設問再掲と処理中表示は次の push で追いつくので fail-open する。
        process.stderr.write(`[tailii-host engine] hub_state_request 失敗: ${String(error)}\n`);
        return null;
      } finally {
        questionCurrent = pendingQuestionReads.get(session) === questionRead;
        if (questionCurrent) pendingQuestionReads.delete(session);
      }
      if (response.processing) {
        processingSessions.set(session, Math.floor(Date.now() / 1000));
        watchBackgroundSession(session);
      } else {
        processingSessions.delete(session);
        finishWatchingBackgroundSession(session);
      }
      const startedAtMs = response.processing && typeof response.processingSinceMs === "number"
        && Number.isFinite(response.processingSinceMs) && response.processingSinceMs > 0
        ? response.processingSinceMs : undefined;
      writer.write({
        type: "session_processing_state",
        v: state.negotiatedVersion,
        session,
        active: response.processing,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      });
      if (!questionCurrent) return null;
      if (emitQuestion && session === activeChatSession.name && response.pendingQuestion !== null) {
        handleQuestionEvent({ type: "question_event", session, event: "prompt", ...response.pendingQuestion });
      }
      return response.pendingQuestion;
    };
    // remoteQuestionMonitor は起動しない（question-hook-relay で陳腐化）。transcript には
    // 回答済みの設問しか現れなくなったため、monitor が出せるのは「回答直後の
    // remote_pending→cleared の一瞬のバッジ明滅」だけで有害無益。別会話の未回答設問の
    // バッジは hook relay の question_event（handleQuestionEvent）が正しく賄う。

    // ---- 1.6 会話出力 tail を開始し chat_output を engine チャネルへ逐次送出 ----
    if (transcriptTailer !== null && transcriptPath !== null) {
      background.push(
        (async () => {
          for await (const message of transcriptTailer.streamTranscript(
            transcriptPath,
            lifecycleAbort.signal,
          )) {
            if (lifecycleAbort.signal.aborted) break;
            if (message.type === "chat_output" &&
              ((message.streamId === MODEL_FALLBACK_STREAM_ID && state.modelFallback !== true) ||
               (message.streamId === AUTO_COMPACT_WINDOW_STREAM_ID && state.autoCompactWindow !== true) ||
               (message.streamId === CLAUDE_CONTEXT_WINDOW_STREAM_ID && state.claudeContextWindow !== true))) continue;
            try {
              writer.write(message);
            } catch (error) {
              process.stderr.write(
                `[tailii-host engine] chat_output 書込失敗: ${String(error)}\n`,
              );
              break;
            }
          }
        })(),
      );
    }

    // Web プレビュー: HTML ファイル配信用の loopback 静的サーバー（lazy、open まで待受なし）。
    previewServer = new PreviewServer(path.join(homeDir, ".tailii", "review-cards"));
    // 統一アカウント・MCP OAuth 認証マネージャ（独立子プロセスで実行、切断時に自動停止）。
    authFlowManager = new AuthFlowManager({
      onEvent: (flow) => {
        try { writer.write({ type: "auth_flow_event", v: state.negotiatedVersion, flow }); }
        catch { /* 既に閉じた接続への通知は不要。 */ }
      },
    });

    // ---- 2. 行読み取りループ ----
    engineDiag(`engine readLoop 開始 pid=${process.pid}`);
    // readline は U+2028 / U+2029 でも行を割るので使わない（JSON の文字列の中の生の U+2028 で要求が壊れる）。
    for await (const line of readStreamLfLines(options.input)) {
      const didProcessMessage = await handleLine(line, {
        writer,
        state,
        sessionManager: effectiveSessionManager,
        backendKind,
        backendWriter,
        herdrSessionName,
        herdrSessionWriter,
        herdrInstalledProbe,
        ...(peerProbe !== undefined ? { peerProbe } : {}),
        imageService,
        launcher,
        codexLauncher,
        codexReasoningSummaryHubState,
        ...(hubCreatesCodexThreads || injectedHubLink === undefined ? {
          startCodexThread: async (options, session, recoverThreadId) => {
            // 接続直後の session_start では、作成元 WebSocket を引き継げる Hub かを hello で確かめる。
            if (await codexReasoningSummaryHubState() !== "supported") {
              if (options.reasoningSummary !== undefined) throw new Error("思考の要約の設定を適用できるホストに接続できません。");
              return null;
            }
            const id = randomUUID();
            const result = await hubRpc<Extract<HubServerMessage, { type: "codex_thread_start_result" }>>(
              recoverThreadId === undefined
                ? { type: "codex_thread_start", id, options, session }
                : { type: "codex_thread_start_recover", id, session, threadId: recoverThreadId },
              id, recoverThreadId === undefined ? CODEX_HUB_THREAD_START_TIMEOUT_MS : 5_000,
            ).catch((error: unknown) => {
              throw new CodexThreadStartUncertainError(String(error), { cause: error });
            });
            if ("error" in result) {
              if (result.rejected !== true) throw new CodexThreadStartUncertainError(result.error);
              throw new Error(result.error);
            }
            return result.threadId;
          },
        } : {}),
        agyLauncher,
        sessionListService,
        metadataStore,
        prewarmStore,
        hubLink,
        requestHubState,
        hubRpc,
        taskExecutionBotToken: options.taskExecutionBotToken,
        setTaskWatch: (enabled) => { taskWatch = enabled; },
        startHostNotices,
        taskLifecycleSupported: () => taskQueueSupported,
        taskReviewCardsSupported: () => taskReviewCardsSupported,
        taskExclusiveTagsSupported: () => taskExclusiveTagsSupported,
        taskAutomationSupported: () => taskAutomationSupported,
        hasTaskSessions: () => taskNames.size > 0 || taskConversationIds.size > 0,
        taskIdFor: ({ name, conversationId }) => conversationId !== undefined
          ? taskConversationIds.get(conversationId) : name === undefined ? undefined : taskNames.get(name),
        taskCodexSandboxScopeFor: (conversationId) => taskCodexSandboxScopes.get(conversationId),
        codexHubRpcTimeoutMs,
        codexTurnHubRpcTimeoutMs,
        heartbeatDir: resolvedHeartbeatDir,
        resumeLauncher,
        codexResumeLauncher,
        agyResumeLauncher,
        claudeSessionStore,
        codexSessionStore,
        agySessionStore,
        planUsage,
        claudeModelList,
        codexAccountUsage,
        agyAccountUsage,
        agyDraftModels,
        hostVersions,
        accountIdentity,
        homeDir,
        clientBuildRecordPath,
        modeTiming: resolvedModeTiming,
        transcriptPathFor,
        defaultAgent: agent,
        activeChatSession,
        foregroundRequest,
        pendingCodexStarts,
        watchCodexBootstrapPermissions,
        listPreviewWatch,
        processingSessions,
        backgroundChatSessions,
        watchBackgroundSession,
        applyBackgroundSyncHints,
        consumeBackgroundSyncHint,
        lastServerSeq,
        codexAppServer,
        codexTurnController,
        officialApps,
        previewServer,
        authFlowManager,
        paneControlSignal: lifecycleAbort.signal,
        trackBackground: (task) => {
          background.push(task);
          // 終わったものは外す（読み取り専用 RPC は数秒おきに来るので、溜めると増え続ける）。
          const remove = (): void => {
            const index = background.indexOf(task);
            if (index >= 0) background.splice(index, 1);
          };
          task.then(remove, remove);
        },
      });
      if (didProcessMessage && isStaleDist(staleDistGuard)) {
        process.stderr.write("[tailii-host engine] stale dist を検出、再起動のため終了\n");
        onStaleDist?.();
        break;
      }
    }
    engineDiag(`engine readLoop EOF（入力終了）pid=${process.pid}`);
  } finally {
    // ---- 3. 入力終了・切断で chat_output tail / reaper を確実に停止する（全経路） ----
    for (const { remove } of codexBootstrapWatches.values()) remove();
    codexBootstrapWatches.clear();
    lifecycleAbort.abort();
    clearInterval(hostNoticeTimer);
    clearInterval(codexArchiveWatchRetry);
    clearTimeout(codexArchiveNotification);
    codexArchiveWatcher?.close();
    state.sessionSearchAbort?.abort();
    for (const abort of state.apiDelegates?.values() ?? []) abort.abort();
    for (const timer of backgroundUnwatchTimers.values()) clearTimeout(timer);
    backgroundUnwatchTimers.clear();
    if (backgroundSyncHintsTimer !== null) clearTimeout(backgroundSyncHintsTimer);
    backgroundSyncHintsTimer = null;
    // 認証子プロセス・リレーは background 待ちより先に停止・回収して孤児化を防ぐ。
    await authFlowManager?.dispose();
    // 切り離した処理（conversation-delete の kill→削除）は Hub へ session_retire 等を送るので、
    // Hub 接続を閉じる前に終わらせる（閉じた後の送信は届かず、Hub に旧 actor / queue が残る）。
    await Promise.allSettled(background);
    hubLink.close();
    codexTurnController?.close();
    await previewServer?.closeAll();
  }
}

// MARK: - 1 行の処理

/**
 * 完了を待たずに並行で処理してよい要求（engine-concurrent-rpc）。載せてよい条件:
 * - 読み取り専用で、engine の共有状態を書き換えない（読むのはハンドラ冒頭の同期部分で、受信時点の値になる）
 * - 応答は要求 id で相関され、届く順序に意味が無い（iOS が「後から届いた古い応答」で状態を巻き戻さない）
 * - 直列の書き込み系とロックを取り合わない（git は --no-optional-locks で読む）
 * 開いている会話の状態に順序で効く要求は従来どおり直列。タスク管理の操作順は hub が管理する。
 */
export const CONCURRENT_MESSAGE_TYPES: ReadonlySet<ControlMessage["type"]> = new Set<ControlMessage["type"]>([
  // 開く前の問い合わせ（peer-takeover）。ps と herdr を数本待つので、読み取りループを塞がない。
  "session_peer_check",
  // API 委譲中も通常会話・キャンセルを受理する。要求の重複と同時実行は handler が抑止する。
  "api_delegate_request",
  "api_delegate_job_request",
  // 環境キーの確認・Models APIのGET（最大12秒）が画像取得や会話操作を待たせない。
  "api_delegate_options_request",
  "api_federation_check_request",
  "claude_session_list_request",
  "codex_archive_capability",
  "codex_archive_list",
  "codex_archive_state",
  "codex_archive_history",
  "conversation_delete_prepare",
  // session_list_request は載せない: iOS は応答を届いた順に一覧へ反映し、終了済みの印（tombstone）も
  // 外す。並行にすると、終了より前に要求した古い一覧が後から届いて終了した会話を生き返らせる。
  "session_search_request",
  "serve_list_request",
  "git_status_request",
  "git_merge_check_request",
  "git_diff_request",
  "git_log_request",
  "git_branch_list_request",
  // worktree の作成（checkout は最大 120 秒）と一覧（孤児掃除を含む）は read loop を塞がない。
  // 同じリポジトリの作成・掃除は gitService の列で直列化され、作成→session_start の順序は
  // アプリが作成の応答を待ってから session_start を送ることで保たれる（worktree-janitor）。
  "git_worktree_create_request",
  "git_worktree_list_request",
  "file_list_request",
  "file_read_request",
  "file_search_request",
  "usage_request",
  "account_usage_request",
  "codex_update_request",
  "claude_update_request",
  "claude_model_list_request",
  "codex_model_list_request",
  "agy_model_list_request",
  // `agy models` は数秒かかる。会話を作らずに一覧を取るだけなので read loop を塞がない。
  "agy_draft_models_request",
  "official_app_status_request",
  "subagent_transcript_request",
  // 統一アカウント・MCP 認証（MCP 一覧取得や認証プロセスは read loop を塞がない）。
  "auth_status_request",
  "auth_flow_start_request",
  "auth_flow_submit_request",
  "auth_flow_cancel_request",
  "auth_mcp_logout_request",
  // 履歴ページは transcript 全体を読むことがあり時間がかかる。読み取り専用で応答は id 相関。
  "history_page_request",
  // 受信順に hub へ送れば、作業先の解決や保存を待つ間も会話の入力を読める。
  "task_list_request",
  "task_detail_request",
  "task_lookup_request",
  "task_merge_request",
  "task_put",
  "task_schedule_put",
  "task_schedule_remove",
  "task_action",
  "task_reorder",
  "task_settings_set",
  // 新規会話の先行起動と取り消し（session-prewarm）は応答を返さず、同じ会話名どうしは handler 内の
  // `withLaunchLock` で直列化する。並べると Claude の起動（pane 作成・数百 ms）の間、別の会話への送信が
  // read loop で待たされる。続く session_start は、先行起動が先にロックを取ってから並ぶ（handler は
  // 次の行を読むより前のマイクロタスクで始まり、ロック登録までは同期で進む）。
  "session_prewarm",
  "session_prewarm_cancel",
]);

const AGY_WRAPPED_BACKEND = Symbol.for("tailii.engine.agyWrappedBackend");

function mergeOpenAgySessions(
  baseSessions: readonly SessionInfo[],
  openAgy: readonly AgyOpenSessionSnapshot[],
): SessionInfo[] {
  if (openAgy.length === 0) return [...baseSessions];
  const byName = new Map(openAgy.map((item) => [item.name, item] as const));
  const seen = new Set<string>();
  const merged = baseSessions.map((info) => {
    const open = byName.get(info.name);
    if (open === undefined) return info;
    seen.add(info.name);
    const { backend: _dropBackend, executionRoute: _dropRoute, ...rest } = info;
    return {
      ...rest,
      cwd: open.cwd.length > 0 ? open.cwd : info.cwd,
      alive: true,
      agent: "agy" as const,
      ...(open.providerSessionId !== undefined
        ? { providerSessionId: open.providerSessionId }
        : {}),
      ...(open.title !== undefined ? { displayTitle: open.title } : {}),
      ...(open.updatedAt !== undefined ? { updatedAt: open.updatedAt } : {}),
    };
  });
  for (const open of openAgy) {
    if (seen.has(open.name)) continue;
    merged.push({
      name: open.name,
      cwd: open.cwd,
      alive: true,
      agent: "agy",
      ...(open.providerSessionId !== undefined ? { providerSessionId: open.providerSessionId } : {}),
      ...(open.title !== undefined ? { displayTitle: open.title } : {}),
      ...(open.updatedAt !== undefined ? { updatedAt: open.updatedAt } : {}),
    });
  }
  return merged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

type OpenAgySessionsStatus = {
  sessions: AgyOpenSessionSnapshot[];
  available: boolean;
};

type FetchOpenAgySessionsStatus = (waitForHub?: boolean) => Promise<OpenAgySessionsStatus>;

function wrapSessionBackendWithAgy(
  base: SessionBackend,
  fetchOpenAgySessionsStatus: FetchOpenAgySessionsStatus,
): SessionBackend {
  if (Reflect.get(base, AGY_WRAPPED_BACKEND) === true) return base;
  const safeOpenAgyStatus = (waitForHub: boolean): Promise<OpenAgySessionsStatus> =>
    fetchOpenAgySessionsStatus(waitForHub).catch(() => ({ sessions: [], available: false }));

  const proxy = new Proxy(base, {
    get(target, prop) {
      if (prop === AGY_WRAPPED_BACKEND) return true;
      if (prop === "list") {
        return async () => {
          const [sessions, openAgy] = await Promise.all([target.list(), safeOpenAgyStatus(false)]);
          if (!openAgy.available) {
            return sessions.filter((info) => info.agent !== "agy");
          }
          return mergeOpenAgySessions(sessions, openAgy.sessions);
        };
      }
      if (prop === "listStrict") {
        return async () => {
          const baseList = target.listStrict !== undefined ? target.listStrict() : target.list();
          const [sessions, openAgy] = await Promise.all([baseList, safeOpenAgyStatus(true)]);
          if (!openAgy.available) {
            throw new AgySessionsUnavailableError();
          }
          return mergeOpenAgySessions(sessions, openAgy.sessions);
        };
      }
      if (prop === "listAvailable" && target.listAvailable !== undefined) {
        return async () => {
          const [available, openAgy] = await Promise.all([target.listAvailable!(), safeOpenAgyStatus(true)]);
          if (!openAgy.available) {
            return {
              sessions: available.sessions.filter((info) => info.agent !== "agy"),
              unavailable: available.unavailable,
              agyUnavailable: true,
            };
          }
          return {
            sessions: mergeOpenAgySessions(available.sessions, openAgy.sessions),
            unavailable: available.unavailable,
          };
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return proxy;
}

/** 1行（改行なし）をデコードし、type に対応するドメインハンドラへ dispatch する。decode 失敗は破棄。 */
async function handleLine(rawLine: string, ctx: HandlerContext): Promise<boolean> {
  const trimmed = rawLine.replaceAll("\r", "");
  if (!trimmed) return false;

  let message: ControlMessage;
  try {
    message = decodeControlMessage(trimmed);
  } catch (error) {
    // 破棄（不正 JSON / 未知 type / 非対応版 / 必須欠落）。承認文脈でないので無視。
    const category = error instanceof ProtocolDecodeError ? error.reason : "invalid-message";
    engineDiag(`engine decode 失敗（行破棄）: ${category} bytes=${Buffer.byteLength(trimmed)}`);
    process.stderr.write(`[tailii-host engine] decode 失敗、行破棄: ${category}\n`);
    const failure = undecodableTaskRequestFailure(trimmed, ctx.state.negotiatedVersion);
    if (failure !== undefined) {
      try { ctx.writer.write(failure); }
      catch (writeError) { process.stderr.write(`[tailii-host engine] ${failure.type} 書込失敗: ${String(writeError)}\n`); }
    }
    return false;
  }
  engineDiag(`engine 受信 type=${message.type}`);

  // 承認2型・画像・chat_output など registry 外の type は engine 制御では処理しない（破棄）。
  const handler = ENGINE_HANDLERS[message.type] as
    | ((m: ControlMessage, c: HandlerContext) => void | Promise<void>)
    | undefined;
  if (handler === undefined) return true;
  const freshCodex = message.type === "session_start" && message.resumeSessionId === undefined &&
    message.executionRoute !== "api" && (message.agentType ?? ctx.defaultAgent) === "codex";
  const foreground = ctx.foregroundRequest;
  if (foreground !== undefined) {
    if (message.type === "session_reattach" || (message.type === "session_start" && !message.deferSubscribe)) {
      foreground.revision++;
      foreground.session = message.name;
    } else if ((message.type === "session_idle_hint" || message.type === "session_kill") && message.name === foreground.session) {
      foreground.revision++;
      foreground.session = undefined;
    }
  }
  if (CONCURRENT_MESSAGE_TYPES.has(message.type) || freshCodex) {
    const revision = foreground?.revision;
    const launchContext = freshCodex && foreground !== undefined ? {
      ...ctx, isLaunchForegroundCurrent: () => foreground.revision === revision,
    } : ctx;
    // hub 側で操作順を管理するタスク管理と、読み取り専用で応答を id で返す要求は、完了を待たずに次の行へ進む。
    // tmux 一覧・git 状態・外部プロセス確認など数秒かかる要求が read loop を塞ぎ、後ろに並んだ
    // ファイル取り出し・画像取得・送信まで待たされていた。順序が意味を持つ要求（開始・送信・
    // モード・削除など）は従来どおり 1 件ずつ await する。
    const task = Promise.resolve()
      .then(() => handler(message, launchContext))
      .catch((error: unknown) => {
        process.stderr.write(`[tailii-host engine] ${message.type} 処理失敗: ${String(error)}\n`);
        if (freshCodex && message.type === "session_start") writeError(ctx.writer, ctx.state.negotiatedVersion, message.id, "internal_error", HANDLER_FAILED_MESSAGE);
      });
    if (freshCodex && message.type === "session_start" && ctx.pendingCodexStarts !== undefined) {
      const { name } = message;
      const pending = ctx.pendingCodexStarts;
      const previous = pending.get(name);
      const started = previous === undefined ? task : Promise.allSettled([previous, task]).then(() => {});
      pending.set(name, started);
      const cleanup = (): void => { if (pending.get(name) === started) pending.delete(name); };
      void started.then(cleanup, cleanup);
    }
    ctx.trackBackground(task);
    return true;
  }
  try {
    await handler(message, ctx);
  } catch (error) {
    // 1 件の要求の失敗で engine（= アプリとの接続）を落とさない。以前は順番に処理する要求（会話の開始など）が
    // 投げると読み取りループごと終わり、接続が切れていた（独立検証 2026-10-26: tmux の socket ファイルが無いときの
    // 会話の開き直し）。id のある要求にはエラーで答える（アプリは待ちを失敗として終え、理由を出す）。
    process.stderr.write(`[tailii-host engine] ${message.type} 処理失敗: ${String(error)}\n`);
    const id = "id" in message && typeof message.id === "string" ? message.id : undefined;
    writeError(ctx.writer, ctx.state.negotiatedVersion, id, "internal_error", HANDLER_FAILED_MESSAGE);
  }
  return true;
}
