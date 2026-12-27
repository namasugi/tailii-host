import type { CodexConfirmedPermissions } from "./codexConfirmedPermissions.js";
import type { OpsApprovalRequest, OpsApprovalResponse } from "../ops/approvalWire.js";
import type { TailiiBotRequest, TailiiBotResult } from "../tailiiBot/types.js";
// protocol/messages.ts
// ワイヤー仕様の型定義: プロトコル版数・支援型・ControlMessage（タグ付き union）。
// 正本は root protocol/control-channel.md + golden フィクスチャ（goldenSync で同期検知）。
import type { HostNotice } from "../shared/hostNotices.js";
import type { ClaudeApiDelegateRequest, ClaudeApiDelegateResult } from "../services/claudeApiDelegate.js";
import type { ApiFederationSelection, ApiFederationOptions, ApiFederationStatus, ApiFederationConfiguration, ApiFederationProfile } from "../services/claudeApiFederation.js";
import type { ApiDelegateHostKeys } from "../services/apiDelegateHostKeys.js";
import type { ApiClaudeModelsSelection, ApiClaudeModelsResult } from "../services/claudeApiModels.js";
import type { ReviewCardsMessage } from "./reviewCardsMessages.js";
import type { TaskQueueMessage } from "./taskMessages.js";
import type { CodexReasoningSummary } from "../codex/codexReasoningSummarySettings.js";

export const PANE_CONTROL_LEGACY_KEYS = ["Up", "Down", "Left", "Right", "Tab", "Space", "Enter", "Escape", "Backspace"] as const;
export const PANE_CONTROL_KEYS = [
  ...PANE_CONTROL_LEGACY_KEYS, "Home", "End", "PageUp", "PageDown", "Delete", "Insert",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
] as const;
export function validPaneControlModifiers(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 7;
}
export function validPaneControlRepeat(key: string | undefined, modifiers: number | undefined, count: unknown): count is number {
  // 長い矢印列を一度に渡すと、Claude が分割されたエスケープ列を入力欄の文字として読む場合がある。
  return (key === "Left" || key === "Right") && modifiers === undefined &&
    typeof count === "number" && Number.isSafeInteger(count) && count >= 2 && count <= 128;
}
export function validPaneControlModifiedCharacter(value: string): boolean {
  return value.length === 1 && /^[ -~]$/u.test(value);
}
export type PaneControlKey = (typeof PANE_CONTROL_KEYS)[number];
export type PaneControlCursor = { x: number; y: number; on: boolean };
export function validPaneControlInput(text: string): boolean {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes >= 1 && bytes <= 4096 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
}

export type { TaskAttentionCount, TaskDetail, TaskPutFields, TaskQueueMessage, TaskSummary } from "./taskMessages.js";

export const PROTOCOL_LEGACY = 0;
export const PROTOCOL_V1 = 1;
export const PROTOCOL_V2 = 2;
export const PROTOCOL_MAX_SUPPORTED = 2;

// MARK: - 支援型

/** 承認要求に含まれる編集差分の構造化表現。 */
export interface ToolDiff {
  kind: "create" | "edit";
  path: string;
  newText?: string;
  oldString?: string;
  newString?: string;
}

export interface CodexReasoningSummaryItem {
  id: string;
  turnId: string;
  paragraphs: string[];
  state: "receiving" | "complete" | "paused" | "remove";
  beforeStreamId?: string;
}

/** tool_activity の差分詳細（キャップ済み old/new と切り詰めフラグ）。 */
export interface ToolActivityDiff {
  oldString?: string;
  newString?: string;
  oldStringTruncated: boolean;
  newStringTruncated: boolean;
}

/** TodoWrite の 1 項目。 */
export interface ToolActivityTodo {
  content: string;
  status: string;
}

/**
 * ツール呼び出しが実行されなかった / 最後まで走らなかった理由（Claude Code transcript の
 * tool_result 行に付く `toolDenialKind` の値そのまま, tool-denial）。
 * - `user-rejected`: 利用者が承認ダイアログで断った。
 * - `permission-rule`: 許可ルール / hook が拒否した。
 * - `automode-blocked`: auto mode の判定が危険とみなした。
 * - `automode-unavailable`: auto mode の判定が得られなかった（公式 CLI は薄い「Not run」行, 2.1.296）。
 * - `automode-parsing-error`: auto mode の判定を読み取れなかった。
 * - `interrupted` / `cancelled`: 実行中の中断 / 取り消し。
 * - `auto-review`: Codex の自動レビューが止めた（詳しくは `autoReview`, codex-auto-review）。
 */
export const TOOL_DENIAL_KINDS = [
  "user-rejected", "permission-rule", "automode-blocked", "automode-unavailable",
  "automode-parsing-error", "interrupted", "cancelled", "auto-review",
] as const;
export type ToolDenialKind = (typeof TOOL_DENIAL_KINDS)[number];

export function isToolDenialKind(value: unknown): value is ToolDenialKind {
  return typeof value === "string" && (TOOL_DENIAL_KINDS as readonly string[]).includes(value);
}

/** Codex の自動レビュー（承認の要る操作を別のモデルが審査する）の結果（codex-auto-review）。 */
export interface ToolAutoReview {
  /** `failed` は判定を読み取れなかったもの。`timed_out` と同じく、危険と判断されたわけではない。 */
  status: "approved" | "denied" | "timed_out" | "failed";
  risk?: "low" | "medium" | "high" | "critical";
  /** 審査のモデルが書いた理由。 */
  reason?: string;
}

/** Claude Code transcript の tool_use を chat timeline に表示するための構造化通知。 */
export interface ToolActivity {
  id: string;
  name: string;
  label: string;
  file?: string;
  addedLines?: number;
  removedLines?: number;
  diff?: ToolActivityDiff;
  command?: string;
  commandTruncated: boolean;
  description?: string;
  descriptionTruncated: boolean;
  todos?: ToolActivityTodo[];
  /** SendUserFile が渡したファイルか、コネクタから保存したファイル（ConnectorFiles）の絶対パス一覧（他は省略, additive, file-download）。 */
  files?: string[];
  /** Artifact ツールが公開したページの URL（tool_result から後付け, additive, artifact-card）。 */
  url?: string;
  /** 実行されなかった / 中断された理由（tool_result から後付け, additive, tool-denial）。成功時は省略。 */
  denial?: ToolDenialKind;
  /** Codex の自動レビューの結果（additive, codex-auto-review）。審査されなかった操作は省略。 */
  autoReview?: ToolAutoReview;
  /** MCP 操作の結果（additive）。接続失敗と操作失敗・結果未確認を区別する。 */
  outcome?: "completed" | "unverified" | "failed" | "connection_failed";
  /** ページ化された Codex 履歴に MCP の入力がない（元から引数なしの場合も含む）。 */
  mcpArgumentsMissingFromHistory?: boolean;
  /** Codex 履歴の MCP エラー本文が中略され、先頭と末尾が含まれる。 */
  mcpErrorMiddleTruncated?: boolean;
  /** 同じ Codex MCP エラーの履歴・ライブを突き合わせる SHA-256。 */
  mcpErrorFingerprint?: string;
  /** ID reported by a successful tailii-host review put in this Bash call. */
  reviewDeckId?: string;
}

export type SubagentNodeStatus = "running" | "completed" | "error";

/** サブエージェント（workflow）進捗ツリーのノード状態通知。 */
export interface SubagentNode {
  nodeId: string;
  toolUseId: string;
  parentNodeId?: string | null;
  agentType: string;
  label: string;
  depth: number;
  status: SubagentNodeStatus;
  currentActivity?: string | null;
  ts: number;
  /**
   * "command" = バックグラウンドコマンド（Bash run_in_background）/ "codex_exec" = Claude の Bash が `codex exec` で
   * 起動した Codex の 1 回の実行（additive, codex-exec-delegation）。省略時はエージェント。
   */
  kind?: "command" | "codex_exec";
  /**
   * 実行モデルの slug（Claude: サブエージェント transcript の assistant 行 `message.model` /
   * Codex: 子 thread の `model`、無ければ spawnAgent の `model`）。判明するまで省略。
   */
  model?: string | null;
  /**
   * 実行時の工数（Claude: サブエージェント transcript の assistant 行 `effort` / Codex 0.162+:
   * `subAgentActivity.reasoningEffort`。値は CLI のものそのまま, additive, subagent-effort）。判明するまで省略。
   */
  effort?: string | null;
  /** バックグラウンドコマンドの command 全文（上限 4000 字, additive, background-task-detail）。エージェントは省略。 */
  command?: string;
  /** バックグラウンドコマンドの終了コード（完了通知の `exit code N`, additive）。不明・実行中・利用者停止は省略。 */
  exitCode?: number;
  /** 開始時刻 epoch ms（additive）。`ts` は終端後に終了時刻へ変わるため所要時間の計算用に別に持つ。 */
  startTs?: number;
}

/** セッション一覧応答の 1 要素。 */
/** Git 画面のワークツリー一覧の 1 件（git_worktree_list_response）。 */
export interface GitWorktreeListItem {
  path: string;
  /** ブランチ名（detached は null）。 */
  branch: string | null;
  /** 未保存の変更か未マージのコミットがある（判定できないときも true）。 */
  hasChanges: boolean;
  /** 稼働中のセッションか会話一覧の会話が使っている（判定できないときも true）。 */
  inUse: boolean;
  /** 登録は残っているがフォルダが見つからない（省略 = 見つかる）。 */
  missing?: boolean;
  uncommittedCount?: number;
  unmergedCommitCount?: number;
}

export interface SessionInfo {
  name: string;
  cwd: string;
  alive: boolean;
  updatedAt?: number;
  /** Claude の会話 JSONL 名に対応する session-id。既知の live session 再利用に使う。 */
  claudeSessionId?: string;
  /** 会話 provider。未指定は後方互換で claude 相当。 */
  agent?: "claude" | "codex" | "agy";
  /** provider 共通の論理会話 ID。live runtime の再利用キー。 */
  providerSessionId?: string;
  /** セッションを収容する端末バックエンド。未指定は後方互換で tmux 相当（session-backend）。 */
  backend?: TerminalBackendKind;
  /**
   * 端末側の表示タイトル（session-title 逆方向同期）。herdr のタブラベルがセッション名と
   * 異なるとき（アプリ/Mac どちらかでの命名済み）だけ載る。tmux は常に未指定。
   */
  displayTitle?: string;
  /** 実行経路（api-agent）。`api` = 端末なしで API 作業として動いている。未指定は端末（従来）。 */
  executionRoute?: "api";
  /** タスク管理の一覧に残っているタスクから始まった会話にだけ載る。 */
  taskId?: string;
  taskCodexSandboxScope?: "work" | "review";
  tailiiBotId?: string;
  tailiiBotProjectPath?: string;
}

export type CodexArchiveCapability = "unknown" | "supported" | "unsupported";
export type CodexArchiveState = "active" | "archived" | "unknown";
export type CodexArchiveChangeResult = "changed" | "confirm_related" | "busy" | "open" | "unknown" | "failed";
export interface CodexContentCheckpoint {
  id: string;
  timestamp: number;
}

/** マシン内会話 1 件（claude=jsonl / codex=rollout）。 */
export interface ClaudeSessionInfo {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt?: number;
  /** 会話を駆動するエージェント（claude=既定 / codex / agy, agent-tag）。未指定は claude 相当。 */
  agent?: "claude" | "codex" | "agy";
  /**
   * provider の正式タイトルが設定済みか（Codex=App Server の thread.name、
   * Claude=transcript の custom-title/ai-title）。旧 host では未指定（＝不明）。
   */
  hasProviderTitle?: boolean;
  archiveEligible?: boolean;
  contentCheckpoint?: CodexContentCheckpoint;
  /** 最終 user/assistant メッセージの 1 行スニペット（一覧プレビュー, list-preview）。 */
  lastMessage?: string;
  /**
   * この会話を収容している生存セッション名（live-pill）。生存セッションが在るときのみ載る。
   * `liveSessionsResolved` が true の応答では **不在 = 停止中の確定** を意味する。
   * 複数 pane が同じ会話を掴んでいる場合の選択規則は docs/resilient-chat-sync.md §7.4。
   */
  liveSessionName?: string;
  /** `liveSessionName` を収容する端末バックエンド（live-pill）。liveSessionName と同時にのみ載る。 */
  liveSessionBackend?: TerminalBackendKind;
  /**
   * Tailii 管理外の生存 CLI インスタンス（Mac の端末 / `claude remote-control` が同じ会話を掴んでいる）
   * のセッション名（`~/.claude/sessions` の登録簿, peer-live）。Tailii の pane が無い行にだけ載る。
   * 開くと第 2 インスタンスが並走するため、iOS は確認を挟む。
   */
  peerSessionName?: string;
  /** `peerSessionName` の CLI が Remote Control（公式アプリ / claude.ai）にも繋がっているか。 */
  peerBridged?: boolean;
  /**
   * API 作業の会話（api-agent）。生存セッションがあればその実行経路、無ければ最後の実行経路が API の会話に載る。
   * iOS は開き直し（停止中の再開）を API 作業で行う。旧 host は省略（= 端末）。
   */
  executionRoute?: "api";
  /** タスク管理の一覧に残っているタスクから始まった会話にだけ載る。 */
  taskId?: string;
  taskCodexSandboxScope?: "work" | "review";
  tailiiBotId?: string;
  tailiiBotProjectPath?: string;
}

/** session_search_response の 1 検索結果。 */
export interface SessionSearchResult {
  /** 対応ホストでは省略を端末と確定できる。端末側で正規化した terminal も受理する。 */
  executionRoute?: "api" | "terminal";
  /** 一覧に未取得の会話を正しい CLI で開くための種別（旧 host は省略）。 */
  agent?: string;
  sessionId: string;
  title: string;
  cwd: string;
  snippet: string;
  updatedAt?: number;
}

/** serve_list_response の 1 サーバー（Mac 上で LISTEN 中の開発サーバー, serve-list）。 */
export interface ServeProcessInfo {
  pid: number;
  port: number;
  /** プロセス名（lsof の COMMAND 列）。 */
  command: string;
  /** フルコマンドライン（表示用。長いものは切り詰め済み）。 */
  commandLine?: string;
  /** プロセスの作業ディレクトリ（会話 workdir とのグルーピング判定に使う）。 */
  cwd?: string;
  /** 配信中ページの HTML `<title>`（host が HTTP GET で取得。HTML でない/応答なしは省略）。 */
  title?: string;
}

/** peer_session_list_response の 1 件（同じマシンで生きている Claude Code セッション, peer-sessions）。 */
export interface PeerSessionInfo {
  /** cross-session messaging の宛先名（`@名前` / SendMessage の `to`）。 */
  name: string;
  cwd: string;
  /** Claude の会話 id（iOS は開いている会話自身を候補から除く）。 */
  sessionId: string;
  /** `busy` | `idle`（不明は省略）。 */
  status?: string;
  /** Remote Control（公式アプリ / claude.ai）にも繋がっているか。 */
  bridged?: boolean;
}

/** slash_list_response の 1 コマンド候補。 */
export interface SlashCommandInfo {
  name: string;
  summary: string;
}

/** file_list_response の 1 エントリ。 */
export interface FileEntry {
  name: string;
  kind: "dir" | "file" | "symlink";
  size: number;
  mtimeMs: number;
  gitStatus?: string;
}

/** file_read_response のサービス内部表現。 */
export interface FileReadResult {
  path: string;
  kind: "text" | "image" | "binary" | "tooLarge" | "error";
  size: number;
  mtimeMs: number;
  content?: string;
  truncated?: boolean;
  imageBase64?: string;
  imageFormat?: string;
  error?: string;
}

/** file_fetch_response の 1 チャンク（サービス内部表現）。 */
export interface FileFetchChunk {
  seq: number;
  data: string;
  eof: boolean;
  /** 原本の MIME（推定）。error 時は省略。 */
  mime?: string;
  /** 原本のファイル名（保存名の既定）。error 時は省略。 */
  name?: string;
  /** 原本の総バイト数（進捗表示用）。error 時は省略。 */
  size?: number;
  /** 取得失敗の理由。付くときは eof:true・data 空。 */
  error?: string;
  /**
   * 途中から読む取り出し（`file_fetch_request.offset`）の開始位置。各チャンクに付ける。
   * iPhone はこれが無いと「古い host が頭から送っている」とみなして中止する。
   */
  offset?: number;
}

export type GitMergeCheckResult = { error: string; targetOperation?: { path: string; name?: string } } | {
  branch: string;
  target: string;
  targetSource: "recorded" | "default" | "requested";
  sourceHead: string;
  sourcePath: string;
  targetHead: string;
  repoRoot: string;
  mainBranch?: string;
  aheadCount: number;
  commits: Array<{ hash: string; subject: string }>;
  diffAdditions: number;
  diffDeletions: number;
  fileCount: number;
  uncommittedCount: number;
  targetLocation: {
    kind: "main" | "worktree" | "none";
    path?: string;
    name?: string;
    dirtyCount?: number;
    stagedCount?: number;
    stagedPaths?: string[];
    overlapPaths?: string[];
  };
  conflictPaths?: string[];
  busy?: string;
  canQueue?: boolean;
  mergeState?: "queued" | "running";
};

/** git_status_response の変更ファイル 1 件。 */
export interface GitStatusFile {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  renamedFrom: string | null;
}

/** git_log_response のコミット 1 件。 */
export interface GitCommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  authorName: string;
  dateMs: number;
}

/** git_branch_list_response のローカルブランチ 1 件。 */
export interface GitBranchInfo {
  name: string;
  subject: string;
  dateMs: number;
  isCurrent: boolean;
  ahead: number;
  behind: number;
}

/** Codex App Server `model/list` を iOS のモデル選択へ渡すための 1 要素。 */
export interface CodexModelInfo {
  id: string;
  displayName: string;
  description: string;
  /** Codex が会話へ割り当てる実効コンテキスト窓。取得不能時は省略。 */
  contextWindow?: number;
  /** モデル既定の reasoning effort。 */
  defaultReasoningEffort?: string;
  /** モデルが受理する reasoning effort（速い→高性能の順）。 */
  supportedReasoningEfforts?: string[];
  isDefault: boolean;
}

/**
 * Codex の collaboration mode（App Server `turn/start.collaborationMode` の `mode`）。
 * `plan` はプランモード（変更せず `<proposed_plan>` を出す）、`default` は通常実行（codex-plan-mode）。
 */
export type CodexCollaborationMode = "plan" | "default";

/**
 * Codex thread の目標（App Server `thread/goal/*` の `ThreadGoal`, codex-goal）。
 * 状態は `active` | `paused` | `blocked` | `usageLimited` | `budgetLimited` | `complete`。
 * 時刻は Unix 秒。`tokenBudget` は未設定なら省略。
 */
export interface CodexGoalInfo {
  threadId: string;
  objective: string;
  status: string;
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

/** `codex_goal_request` の操作種別。`set` は objective / status / tokenBudget の指定分だけを更新する。 */
export type CodexGoalAction = "get" | "set" | "clear";

/** Anthropic Models API `/v1/models` を iOS のモデル選択へ渡すための 1 要素。 */
export interface ClaudeModelInfo {
  /** `/model <id>` / `--model` に渡す値（例: claude-sonnet-5）。 */
  id: string;
  /** API の display_name（例: "Claude Sonnet 5"。表示整形は iOS 側）。 */
  displayName: string;
  /**
   * `ANTHROPIC_DEFAULT_MODEL`（環境変数 / ~/.claude/settings.json の env）が指す「model を渡さずに
   * 起動したとき実際に使われるモデル」なら true（additive, default-model）。設定が無ければ省略。
   */
  isDefault?: boolean;
}

/** agy（Antigravity CLI）のモデル選択へ渡すための 1 要素。 */
export interface AgyModelInfo {
  modelId: string;
  name: string;
  /** モデルが受理する工数（thought_level。速い→賢いの順）。未対応モデル（例: Orchestrator）や旧 host では省略。 */
  supportedEfforts?: string[];
}

/** agy（Antigravity CLI）のモード選択へ渡すための 1 要素。 */
export interface AgyModeInfo {
  modeId: string;
  name: string;
}

/** agy_turn_start に添付する画像 1 枚。 */
export interface AgyTurnImage {
  data: string;
  mimeType: string;
}

/** AskUserQuestion の選択肢。 */
export interface QuestionOption {
  label: string;
  description: string;
  /**
   * 選択肢のプレビュー本文（AskUserQuestion の `option.preview`）。
   * これを持つ単一選択の設問は TUI が preview レイアウトで描く（Other 行が無く、
   * 自由記述は Notes 欄が受ける）ので、iOS 側の「その他」も同じ意味へ寄せる。
   */
  preview?: string;
}

/** AskUserQuestion の質問 1 件。 */
export interface QuestionPromptQuestion {
  /** 非同期質問の下書きを、設問の差し替え後も同じ質問へ結びつける ID。 */
  questionKey?: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/** AskUserQuestion の回答 1 件。 */
export interface QuestionAnswer {
  /** 非同期質問 1 件を回答せずに閉じる。 */
  skip?: boolean;
  questionIndex: number;
  selectedOptionIndexes: number[];
  otherText?: string;
  /** 対象質問が multiSelect か（TUI 注入方式の選択に使う。旧形式欠落は false）。 */
  multiSelect: boolean;
}

// MARK: - ControlMessage（タグ付き union）

export type ChatRole = "assistant" | "user" | "system";
export type SubagentTranscriptRole = "assistant" | "user" | "tool";
export type SubagentTranscriptKind = "tool_use" | "tool_result";
export interface SubagentTranscriptEntry {
  role: SubagentTranscriptRole;
  text: string;
  ts?: number;
  kind?: SubagentTranscriptKind;
  /** 起動先ノードとの照合に使う呼び出し ID（tool_use のみ。旧 host は省略）。 */
  toolUseId?: string;
}
export type Decision = "allow" | "deny";
export type RemotePendingKind = "approval" | "question";

/**
 * host_update_response.status:
 *   started     — updater を起動した(完了は再接続後の channel_hello.serverVersion で確認する)
 *   already     — 既に目標版(冪等成功)
 *   in_progress — 別の更新が進行中(冪等成功扱い)
 *   unsupported — 自動更新の対象外(dev インストール / 手動管理シム)
 *   error       — 起動前検証で拒否(ダウングレード等。詳細は error)
 */
export type HostUpdateStatus = "started" | "already" | "in_progress" | "unsupported" | "error";

/** Codex CLI の更新。会話の実行状態とは独立し、使用中の daemon を停止しない。 */
export interface CodexUpdateInfo {
  status: "current" | "available" | "updating" | "updated" | "failed" | "unsupported" | "unavailable";
  canUpdate: boolean;
  currentVersion?: string;
  latestVersion?: string;
  error?: string;
  blockedByPolicy?: boolean;
  deferredByPolicyCheck?: boolean;
}

/** 背景同期の境界ヒント 1 件（`background_sync_hints`）。`newerThanMs` は host 時刻の epoch ms。 */
export interface BackgroundSyncHint {
  session: string;
  newerThanMs: number;
}

/** `background_sync_hints.sessions` の上限（iOS の上限と同じ）。超えた分は decode で捨てる。 */
export const BACKGROUND_SYNC_HINTS_MAX = 256;

export interface SandboxRetryApproval {
  sandboxRetry?: true;
  reason?: string;
}

/** 一覧の「待ち」ピルの snapshot 1 件（`remote_pending_snapshot.items`）。`remote_pending` の kind 以外の中身。 */
export interface RemotePendingSnapshotItem extends SandboxRetryApproval {
  id: string;
  session: string;
  tool?: string;
  summary: string;
}

/** `remote_pending_snapshot.items` の上限（iOS の上限と同じ）。超えた分は decode で捨てる。 */
export const REMOTE_PENDING_SNAPSHOT_MAX = 256;

/**
 * background_command_stop_response.status（バックグラウンドタスク一覧からの背景コマンドの停止）:
 *   stopped     — 出力ファイルを書いていたプロセス（グループ）を止めた
 *   not_running — もう動いていなかった（書き込み元がいない）
 *   not_found   — その会話の背景コマンドとして見つからない（出力ファイル不明・Codex 会話等）
 *   failed      — 調べられない／止まらなかった（詳細は error）
 */
export type BackgroundCommandStopStatus = "stopped" | "not_running" | "not_found" | "failed";

/**
 * subagent_control_request.action（subagent-control, バックグラウンドタスクからのエージェント操作）:
 *   stop_all — 会話の背景エージェントを全部止める（Claude: TUI の `chat:killAgents` = Ctrl+X Ctrl+K を 2 回 /
 *              Codex: 実行中の子 thread の turn を全部 interrupt）
 *   stop     — 1 体止める（Codex のみ。Claude は iOS が会話本体へ TaskStop を頼む）
 *   message  — 1 体へ追加の指示（Codex のみ。Claude は iOS が会話本体へ SendMessage を頼む）
 */
export type SubagentControlAction = "stop_all" | "stop" | "message";
/** ok / not_running（止める相手がいない）/ unsupported（この会話では host で扱わない）/ failed（詳細は error）。 */
export type SubagentControlStatus = "ok" | "not_running" | "unsupported" | "failed";

export function isSubagentControlAction(value: unknown): value is SubagentControlAction {
  return value === "stop_all" || value === "stop" || value === "message";
}

export function isSubagentControlStatus(value: unknown): value is SubagentControlStatus {
  return value === "ok" || value === "not_running" || value === "unsupported" || value === "failed";
}

export function isBackgroundCommandStopStatus(value: unknown): value is BackgroundCommandStopStatus {
  return value === "stopped" || value === "not_running" || value === "not_found" || value === "failed";
}
export type OfficialAppProvider = "claude" | "codex";
export type OfficialAppAction = "open" | "repair" | "stop";
export type OfficialAppState = "active" | "inactive" | "unavailable";
export type OfficialAppOutcome = "open" | "pair" | "stopped" | "unavailable";

export interface OfficialAppStatus {
  provider: OfficialAppProvider;
  version?: string;
  state: OfficialAppState;
  canOpen: boolean;
  canStart: boolean;
  launchUrl?: string;
  unavailableReason?: string;
}

export interface OfficialAppActionResult {
  provider: OfficialAppProvider;
  outcome: OfficialAppOutcome;
  launchUrl?: string;
  manualPairingCode?: string;
  expiresAt?: number;
  unavailableReason?: string;
}

/** Claude が返す請求期間の追加利用額。金額は通貨の最小単位のまま運ぶ。 */
export interface ClaudeExtraUsage {
  isEnabled?: boolean;
  usedCredits?: string;
  monthlyLimit?: string;
  currency?: string;
  decimalPlaces?: number;
}

/**
 * アカウント全体の使用枠・追加利用額の Claude 側。欠落は不明、0 ではない。
 * `premium*` は上位モデルの週次枠、`*ResetsAt` は ISO 8601。
 * `plan` / `rateLimitTier` は認証情報の生値で、現行名への写像は表示側が持つ。
 */
export interface ClaudeAccountUsage {
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  sevenDayPercent?: number;
  sevenDayResetsAt?: string;
  premiumPercent?: number;
  premiumResetsAt?: string;
  extraUsage?: ClaudeExtraUsage;
  /** 契約種別の生値（"max" / "pro" 等。credentials の `subscriptionType`）。 */
  plan?: string;
  /** レート制限ティアの生値（"default_claude_max_20x" 等）。旧識別子から現行名を導く。 */
  rateLimitTier?: string;
  /**
   * ログイン中アカウントの**マスク済み**表示（"a***@example.com"）。
   * 生 email は host 内で捨て、ワイヤーへはマスク済み文字列しか載せない。
   */
  account?: string;
  /**
   * 付与済みの利用枠リセット権（Claude Code の `/limit-reset` で使う）。
   * 欠落は不明（取得不可・対象外）、空配列は「使えるリセット権なし」。
   */
  limitResets?: ClaudeLimitReset[];
  /** 最新を取れず前回値を載せているときだけ付く（1 時間以内に取れた値に限る）。 */
  stale?: ClaudeUsageStale;
}

/** 前回値を載せている理由と、その値の取得時刻（ISO 8601）。 */
export interface ClaudeUsageStale {
  /** "rate_limited"（問い合わせ過多）| "unavailable"（通信断・API 異常）。未知の値もそのまま運ぶ。 */
  reason: string;
  fetchedAt: string;
  /** 問い合わせを再開する予定時刻（429 のときだけ）。 */
  retryAt?: string;
}

/** 利用枠リセット権 1 件（使用量 API の `cedar_ember.grants[]` 由来）。 */
export interface ClaudeLimitReset {
  /** 種類の生値: "fable" | "session" | "weekly" | "full"（未知の値も運び、表示側が汎用表示する）。 */
  kind: string;
  /** 残り回数（1 以上）。 */
  remaining: number;
  /** 付与回数。 */
  total?: number;
  /** 使用期限（ISO 8601）。 */
  expiresAt?: string;
  /** 今すぐ使えるか（一時停止中・他の枠で塞がれている間は false）。 */
  usableNow?: boolean;
}

/** Codex の追加クレジット。API Platform の無料・購入済み API 残高とは別枠。 */
export interface CodexCredits {
  hasCredits?: boolean;
  unlimited?: boolean;
  /** 単位はクレジット。小数精度を保持し、USD と解釈しない。 */
  balance?: string;
}

/** 登録済み管理キーの組織全体の API 利用額。無料枠の消費内訳・残高とは別。 */
export interface OpenAIApiUsage {
  month: string;
  cost: string;
  currency: string;
  fetchedAt: string;
}

/** キーの取得元。新クライアントはパス・環境変数名だけを送る。 */
export interface ApiUsageCredential {
  mode: "automatic" | "custom" | "disabled" | "file" | "environment";
  apiKey?: string;
  path?: string;
  environmentVariable?: string;
  workspaceId?: string;
}
/**
 * API 作業（Claude Agent SDK で 1 ターンずつ実行する Claude 会話, api-agent）。端末は作らず、
 * Console の API キーで host が実行する。会話 id・履歴ファイルは通常の Claude 会話と同じ。
 * auto は SDK の分類器で判断し、判断できないときは承認カードへ。bypassPermissions は受け付けない。
 */
export type ApiAgentPermissionMode = "default" | "acceptEdits" | "plan" | "dontAsk" | "auto";
export interface ApiAgentBudget {
  /** 1 ターン（1 回の送信）の概算上限（USD）。0 は上限なし。SDK の maxBudgetUsd。超過は直後のモデル呼び出し 1 回分ありうる。 */
  turnUsd: number;
  /** この会話の累計の概算上限（USD）。0 は上限なし。到達後は上限を上げるまで新しいターンを始めない。 */
  conversationUsd: number;
  /** 1 ターン内のモデル往復の上限（SDK の maxTurns）。0 は上限なし。 */
  maxTurns: number;
}
export interface ApiAgentConfig {
  model: string;
  permissionMode: ApiAgentPermissionMode;
  budget: ApiAgentBudget;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** API 実行用のキーの取得元（automatic / file / environment）。キー本体は送らない。 */
  keySource?: ApiUsageCredential;
}
export type ApiAgentState = "idle" | "running" | "stopping";
/** 端末のない API 会話のライブ表示。本文・思考・ツール引数は含めない。 */
export interface ApiAgentProgress {
  phase: "starting" | "thinking" | "responding" | "tool" | "approval" | "question";
  toolName?: string;
}
/** ターンの終わり方。 */
export type ApiAgentTurnOutcome =
  | "success" | "turn_budget_reached" | "max_turns_reached" | "interrupted" | "failed" | "result_unknown";
/** 止めた理由（固定値。API のエラー本文・キーは返さない）。 */
/**
 * 作業フォルダの変更の失敗理由（session-workdir-change）。`not_found` = 会話が無い / `invalid_cwd` = 絶対パスでない・
 * 存在しない・フォルダでない・会話を始められない場所 / `busy` = ターンの実行中・設問や承認の待ち / `unsupported` =
 * この会話の種類や版では変えられない / `failed` = それ以外。
 */
export const SESSION_WORKDIR_CHANGE_ERRORS = ["not_found", "invalid_cwd", "busy", "unsupported", "failed"] as const;
export type SessionWorkdirChangeError = (typeof SESSION_WORKDIR_CHANGE_ERRORS)[number];

export type ApiAgentErrorCode =
  | "no_api_key" | "unsupported_key_source" | "unexpected_auth" | "budget_exhausted"
  | "conversation_in_use" | "sdk_unavailable" | "sdk_version_mismatch" | "worker_failed" | "auto_mode_unchecked" | "account_switch_required" | "not_open" | "invalid_config"
  // 引き継ぎ / 元へ戻す（api-agent-handoff）
  | "terminal_busy" | "held_externally" | "terminal_stop_failed" | "turn_running" | "provider_consent_required";
export interface ApiAgentUsage {
  /** 結果を受け取れたターンの概算額の合計（USD）。 */
  totalUsd: number;
  turns: number;
  /** 結果を受け取れなかったターンの数（利用額未確認。合計には推測で足さない）。 */
  unconfirmedTurns: number;
  lastTurnUsd?: number;
}

export const ACCOUNT_USAGE_SCOPES = ["claude", "codex", "agy", "host", "api"] as const;
export type AccountUsageScope = (typeof ACCOUNT_USAGE_SCOPES)[number];

export interface ApiUsageCredentials {
  openai?: ApiUsageCredential;
  claude?: ApiUsageCredential;
  openaiExecution?: ApiUsageCredential;
  claudeExecution?: ApiUsageCredential;
}

/** 月内の Codex 追加クレジット消費（符号付き調整を含む）。UTC の暦月。 */
export interface CodexMonthlyCredits {
  month: string;
  credits: string;
  fetchedAt: string;
}

/**
 * アカウント全体の使用枠・残高（`account_usage_response`）の Codex 側。
 * App Server `account/rateLimits/read` 由来。`planType` は生値のまま運ぶ。
 */
export interface CodexAccountUsage {
  planType?: string;
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  weeklyPercent?: number;
  weeklyResetsAt?: string;
  credits?: CodexCredits;
  monthlyCredits?: CodexMonthlyCredits;
  monthlyCreditsError?: string;
  /** 獲得した利用枠リセットの残り回数。金額や無料 API クレジットではない。 */
  rateLimitResetCreditsAvailable?: number;
  /** 取得できた使用可能なリセットの有効期限（ISO 8601、null は期限なし）。 */
  rateLimitResetCreditExpiries?: (string | null)[];
  /** ログイン中アカウントの**マスク済み**表示（`ClaudeAccountUsage.account` と同じ規約）。 */
  account?: string;
}

/** Antigravity のモデルグループ別の使用率（残量ではなく使用済みの割合）。 */
export interface AgyUsageGroup {
  id: string;
  name: string;
  models?: string;
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  weeklyPercent?: number;
  weeklyResetsAt?: string;
}

export interface AgyAccountUsage {
  groups: AgyUsageGroup[];
  /** 直近の ACP 会話応答で観測したプランの表示名。 */
  plan?: string;
  /** 同じプランの ACP 上の識別子。 */
  planId?: string;
}

/** ホスト上で実行した `tailii doctor` 相当の 1 項目。 */
export interface HostDiagnosticCheck {
  /** 表示名と独立した安定識別子。 */
  id: string;
  label: string;
  ok: boolean;
  /** false の失敗は任意機能の未導入など、情報提供として扱う。 */
  required: boolean;
  detail: string;
  /** ホスト側で行う対処（実行コマンド、または設定画面の経路）。 */
  remediation?: string;
}

/**
 * ホスト環境の情報（`account_usage_response.host`, account-usage）。
 *
 * 全フィールド optional — 取得できたものだけ載せる。旧 host は `diagnostics` を送らないため、
 * iOS はバージョン行だけでも表示できる後方互換形を維持する。
 */
export interface HostVersions {
  /** tailii host（package.json version）。 */
  hostVersion?: string;
  /** `claude --version` 由来。 */
  claudeCliVersion?: string;
  /** `codex --version` 由来。 */
  codexCliVersion?: string;
  /** `tailii doctor` 相当の診断結果。 */
  diagnostics?: HostDiagnosticCheck[];
}

export type ApiDelegateJobRequest = { type: "api_delegate_job_request"; v: number; id: string; jobId: string;
  acceptsEmptyMaxTokensResult?: boolean } & (
  | { action: "start"; request: ClaudeApiDelegateRequest }
  | { action: "status" | "cancel" }
);

export type ApiDelegateJobOutcome =
  | { state: "running" }
  | { state: "succeeded"; result: ClaudeApiDelegateResult }
  | { state: "failed" | "cancelled" | "unknown"; error?: string };

export type ApiDelegateJobResponse = { type: "api_delegate_job_response"; v: number; id: string; jobId: string } & ApiDelegateJobOutcome;

export type ControlMessage =
  | ReviewCardsMessage
  | OpsApprovalRequest | OpsApprovalResponse
  /**
   * チャネル確立直後のバージョン交換。iOS→host は `clientVersion`(CFBundleShortVersionString) /
   * `clientBuild`(CFBundleVersion) を名乗り、host→iOS は `serverVersion` / `hostName` / `managed` /
   * `updateError` に加え、このホストへ接続した最も新しいアプリビルド `latestClientBuild` を広告する
   * （アプリ側の「より新しいビルドがある」判定に使う, host-auto-update）。
   */
  | { type: "channel_hello"; v: number; maxVersion: number; serverVersion?: string; hostName?: string; managed?: boolean; updateError?: string; clientVersion?: string; clientBuild?: string; latestClientBuild?: string; push?: number;
      /**
       * アプリが `pc:cwd` マーカーと `session_workdir_change` を理解する（session-workdir-change。今は 1）。アプリ → host
       * だけに載る。名乗らない（古い）アプリは知らない `pc:*` を通常の行として表示するので、host は `pc:cwd` を送らない。
       */
      workdirChange?: number;
      /** アプリ → host: pc:model-fallback の現在値を処理できる（今は 1）。 */
      modelFallback?: number;
      /** host ↔ アプリ: 会話購読の確定権限表示を扱える（今は 1）。 */
      codexConfirmedPermissions?: number;
      paneApprovalTitleGuard?: number;
      /** アプリ → host: pc:auto-compact-window（1）と pc:claude-context-window（2）を処理できる。 */
      autoCompactWindow?: number;
      /** host → iOS: Codex 更新の確認・開始を受けられる。 */
      codexUpdate?: number;
      /** host → iOS: 思考の要約の配信と設定の問い合わせに対応。 */
      codexReasoningSummary?: boolean;
      claudeUpdate?: number;
      /** host → iOS: タスク管理の契約版。 */
      taskQueue?: number;
      taskNotifications?: number; reviewCards?: number;
      /** host → クライアント: 確認カードを自動で出すスイッチ（`review_cards_auto_set` ほか, review-cards 15.5 節）に対応。 */
      reviewCardsAuto?: number;
      /** host → Web クライアント: `tailii-host terminal`（web-terminal-v1）を使える。 */
      terminal?: number;
      /** host → クライアント: 会話内の端末スナップショットと打鍵（pane-control-v1）。 */
      paneControl?: number;
      tailiiBots?: boolean;
      opsApprovals?: number;
      /** iOS → host: ホストのお知らせを受信できる。 */
      hostNotices?: boolean;
      /** host → iOS: 送信待ちの削除可否を通知できる。 */
      pendingMessageState?: number;
      /** host → iOS: Antigravity CLI（agy）がホストで利用可能か。 */
      agyAvailable?: boolean;
      /** host → iOS: 利用可能な agy の版（例: "1.5.16"）。 */
      agyVersion?: string;
      /** 相手の種類（tailii-chat-cli）。"cli" は `tailii-host chat` で、会話の購読・在席の申告をしない。省略はアプリ。 */
      clientKind?: "cli" }
  | ({ type: "codex_confirmed_permissions"; v: number; session: string } & CodexConfirmedPermissions)
  | TaskQueueMessage
  | TailiiBotRequest
  | TailiiBotResult
  | { type: "host_notices"; v: number; entries: HostNotice[] }
  | { type: "codex_update_request"; v: number; id: string; action: "check" | "install" }
  | { type: "codex_update_response"; v: number; id: string; update: CodexUpdateInfo }
  | { type: "claude_update_request"; v: number; id: string; action: "check" | "install" }
  | { type: "claude_update_response"; v: number; id: string; update: CodexUpdateInfo }
  | { type: "host_update_request"; v: number; id: string; version: string; integrity?: string }
  | { type: "host_update_response"; v: number; id: string; status: HostUpdateStatus; error?: string | null }
  /**
   * `agentId` / `agentType`（additive, subagent-control）: サブエージェントが求めた承認なら、その id（Claude は hook の
   * `agent_id`、Codex は子 thread の id = subagent_node の nodeId）と種類。会話本体の承認は省略。
   */
  | { type: "approval_request"; v: number; id: string; tool: string; summary: string; cwd: string; diff?: ToolDiff; agentId?: string; agentType?: string; sandboxRetry?: true; reason?: string }
  | { type: "approval_decision"; v: number; id: string; decision: Decision; reason?: string }
  /**
   * 決定の反映結果（hook → iOS。承認チャネル, push v1.1 §6）。`applied` = この決定で承認が確定した。
   * `stale` = その id の承認を待っていない（契約上の値。hook は現状 applied だけを返す。理由は decisionResult.ts）。
   */
  | { type: "approval_decision_result"; v: number; id: string; status: "applied" | "stale" }
  | { type: "remote_pending"; v: number; id: string; session: string; kind: RemotePendingKind; tool?: string; summary: string; sandboxRetry?: true; reason?: string }
  | { type: "remote_pending_cleared"; v: number; id: string; session: string; kind: RemotePendingKind }
  /**
   * 一覧の「待ち」ピルの snapshot（Mac→iOS, pending-question-snapshot）。engine が接続・Hub への再接続の
   * たびに、その kind で今待っている会話を全部送る。iOS はその kind のピルを丸ごと置き換える（載っていない
   * 会話のピルは消す）。待ちの解除（`remote_pending_cleared` / `question_dismiss`）は接続中にしか届かず、
   * 切断中に片付いた分のピルが残り続けるため、これで揃え直す。旧アプリは未知 type として捨てる。
   */
  | { type: "remote_pending_snapshot"; v: number; kind: RemotePendingKind; items: RemotePendingSnapshotItem[] }
  | { type: "session_list_request"; v: number; id: string; limit?: number; cursor?: string }
  | { type: "session_list_response"; v: number; id: string; sessions: SessionInfo[]; nextCursor?: string; adoptedName?: string; worktreePath?: string; worktreeRemoved?: boolean; worktreeDirty?: boolean; worktreeUncommittedCount?: number; worktreeUnmergedCommitCount?: number }
  | { type: "session_start"; v: number; id: string; cwd: string; name: string; baseDir?: string; resumeSessionId?: string; title?: string; agentType?: "claude" | "codex" | "agy"; model?: string; agyMode?: string; agyEffort?: string; permissionMode?: "default" | "acceptEdits" | "plan" | "auto"; effort?: "low" | "medium" | "high" | "xhigh" | "max"; codexModel?: string; codexSandbox?: "read-only" | "workspace-write" | "danger-full-access"; codexReasoningSummary?: CodexReasoningSummary; codexStartId?: string; codexRecoverThreadId?: string; deferSubscribe?: boolean; outputStyle?: string; worktree?: string; todoTools?: boolean; executionRoute?: "api"; apiAgent?: ApiAgentConfig;
      tailiiBotId?: string; tailiiBotTaskId?: string; tailiiBotMissionId?: string; tailiiBotConsultation?: boolean;
      confirmTailiiBotProvider?: boolean;
      /**
       * 既存の会話を開く前に、他所で動いている同じ会話を host が確かめる（peer-takeover）。旧アプリは省略
       * （確かめずに起動 = 従来の並走）。動いていれば起動せず `session_peer_conflict` を返す。
       */
      peerCheck?: boolean;
      /** 確認の結果「開き直す」: `session_peer_conflict.token` をそのまま返す。処理中を中断してよいなら interrupt。 */
      takeOver?: { token: string; interrupt?: boolean };
      /** 確認の結果「それでも開く」（終了させずに並走させる。従来の挙動）。 */
      allowParallel?: boolean;
      /**
       * 起動先の明示（`tailii-host chat new --backend / --herdr-session`。tailii-chat-cli 第 2 段）。省略はアプリの設定。
       * 明示したときは振り替えない（herdr セッションが動いていなければ `tailii` へ入れずに起動失敗を返す）。アプリは使わない。
       */
      backend?: "tmux" | "herdr";
      herdrSession?: string }
  /**
   * 既存の会話を開こうとしたが、他所で同じ会話が動いていた（host→iOS, peer-takeover）。`session_start` の応答として
   * 同じ id で返し、起動はしていない。`canTakeOver` なら `token` を付けて送り直すと、相手を終了させて Tailii で開き直す。
   * そうでなければ開かないか、`allowParallel` で並走させる。
   */
  /**
   * 会話を開く前の問い合わせ（iOS→host, peer-takeover）。起動はしない。一覧で会話をタップした時点で確認を出すために使う。
   * `name` は開こうとしている会話名（その名前の Tailii のセッションが掴んでいるなら確認は要らない）。
   */
  | { type: "session_peer_check"; v: number; id: string; conversationId: string; name?: string }
  /**
   * `session_peer_check` の応答。`clear` なら他所では動いていない。そうでなければ `session_peer_conflict` と同じ欄を載せる。
   */
  | {
      type: "session_peer_check_response";
      v: number;
      id: string;
      conversationId: string;
      clear: boolean;
      holder?: "herdr" | "terminal" | "remote" | "tailii" | "other" | "unknown";
      holderName?: string;
      busy?: boolean;
      canTakeOver?: boolean;
      reason?: string;
      token?: string;
      herdrSession?: string;
    }
  | {
      type: "session_peer_conflict";
      v: number;
      id: string;
      conversationId: string;
      /** 相手の場所: herdr のタブ / 普通のターミナル / 公式アプリ / Tailii の別の会話の中 / その他 / 判別不能。 */
      holder: "herdr" | "terminal" | "remote" | "tailii" | "other" | "unknown";
      /** 相手の Claude Code のセッション名（表示用）。 */
      holderName?: string;
      /** 相手が処理中か。 */
      busy: boolean;
      canTakeOver: boolean;
      /** 開き直せない・確かめ直しが要る理由（利用者向けの文）。 */
      reason?: string;
      token?: string;
      /** 相手が herdr のタブなら、その herdr セッション名。 */
      herdrSession?: string;
    }
  /**
   * API 作業の状態（host→iOS, api-agent）。会話のストリームに載る（後から開いた端末にも最新値が届く）。
   * `restoredTexts` は中断で送らなかった処理中の発話（入力欄へ戻す）。旧アプリは未知 type として捨てる。
   */
  | { type: "api_agent_status"; v: number; session: string; state: ApiAgentState; model: string; budget: ApiAgentBudget; usage: ApiAgentUsage; queued: number; outcome?: ApiAgentTurnOutcome; error?: ApiAgentErrorCode; restoredTexts?: string[]; permissionMode?: ApiAgentPermissionMode; effort?: ApiAgentConfig["effort"]; progress?: ApiAgentProgress; sendNowAvailable?: boolean }
  /** API 作業の設定変更（モデル・権限モード・予算・キーの取得元）。処理中は次のターンから効く。 */
  | { type: "api_agent_configure"; v: number; id: string; session: string; config: ApiAgentConfig; expectedApiConversationId?: string }
  | { type: "api_agent_configure_result"; v: number; id: string; session: string; ok: boolean; error?: ApiAgentErrorCode }
  /**
   * 既存の会話を API 作業へ引き継ぐ前の見積もり（api-agent-handoff）。`contextTokens` は最後の応答の文脈の大きさ、
   * `estimatedUsd` は初回の概算（履歴全体を入力として数える多めの見積もり。料金不明のモデルは省略）。
   * `blocked` は今は引き継げない理由（処理中・Tailii 外で実行中）。
   */
  | { type: "api_agent_handoff_estimate_request"; v: number; id: string; conversationId: string; cwd: string; model: string; verifyRouteGuard?: true }
  | { type: "api_agent_handoff_estimate_response"; v: number; id: string; ok: boolean; contextTokens?: number; estimatedUsd?: number; suggestedPermissionMode?: ApiAgentPermissionMode; blocked?: ApiAgentErrorCode; error?: ApiAgentErrorCode; supportsRouteGuard?: true }
  /**
   * 既存の会話を API 作業へ引き継ぐ（同じ会話 id を resume で続ける）。端末側を終えて（作業フォルダは消さない）、
   * claude の終了を確かめてから API 作業を開く。成功時の `session` は API 作業の会話名（開き直しはこの名前で）。
   * 失敗時は何も変えないか、端末で今までどおり開き直せる状態に留める。
   */
  | { type: "api_agent_handoff"; v: number; id: string; conversationId: string; cwd: string; name: string; config: ApiAgentConfig; confirmTailiiBotProvider?: boolean; webRouteGuard?: true }
  | { type: "api_agent_handoff_result"; v: number; id: string; ok: boolean; session?: string; error?: ApiAgentErrorCode; message?: string }
  /**
   * API 作業の準備（Agent SDK の導入、api-agent-sdk-prepare）。アプリが API 作業を始める前に送る。host は必要なら導入を
   * 始めて今の状態をすぐ返し、アプリは `installing` の間これを聞き直す（導入は 1 分程度かかり得るので会話開始の応答に
   * 入れない）。`start: false` は失敗の後に入れ直さない聞き直し。`error` は固定の理由、`message` は利用者向けの文言。
   */
  | { type: "api_agent_prepare_request"; v: number; id: string; start: boolean }
  | { type: "api_agent_prepare_response"; v: number; id: string; state: "ready" | "installing" | "failed"; phase?: string; version?: string; startedAtMs?: number; error?: string; message?: string }
  /** API 作業を閉じて、Subscription（端末）へ戻す。実行中のターンがあれば turn_running で断る。 */
  | { type: "api_agent_return"; v: number; id: string; session?: string; expectedConversationId?: string }
  | { type: "api_agent_return_result"; v: number; id: string; ok: boolean; error?: ApiAgentErrorCode }
  /**
   * 開いている会話の作業フォルダを途中で変える（session-workdir-change, アプリ→host）。`cwd` は絶対パス。
   * 結果の `cwd` は実際に有効になった絶対パス（実体パス）。`error` は SessionWorkdirChangeError、`message` は任意の
   * 日本語の補足。変わった作業フォルダは購読者へ `pc:cwd` マーカー（chat_output, text = 絶対パス）で配る。
   */
  | { type: "session_workdir_change"; v: number; id: string; session: string; cwd: string;
    expectedCwd?: string; expectedConversationId?: string }
  | { type: "session_workdir_change_result"; v: number; id: string; ok: boolean; cwd?: string; error?: SessionWorkdirChangeError; message?: string }
  /**
   * 会話の開き直し（iOS→host）。`newerThanMs` はキャッシュ済みログが追いついていた時刻（epoch ms,
   * reattach-since）。指定時は全履歴を頭から再送せず、この時刻より後の行だけを送る（古い順）。
   */
  | { type: "session_reattach"; v: number; id: string; name: string; newerThanMs?: number; webExecutionRoute?: "api"; webConversationId?: string }
  | { type: "session_kill"; v: number; id: string; name: string }
  /**
   * 新規会話（Claude）の先行起動（session-prewarm）。ドラフトで打ち始めた時点で、送信時の session_start と
   * 同じ起動パラメータで Claude を裏で起動しておく。後の session_start が同じパラメータなら起動済みの
   * Claude をそのまま採用する。応答は無い（旧 host は未知 type を捨てる）。
   */
  | { type: "session_prewarm"; v: number; id: string; cwd: string; name: string; baseDir?: string; title?: string; model?: string; permissionMode?: "default" | "acceptEdits" | "plan" | "auto"; effort?: "low" | "medium" | "high" | "xhigh" | "max"; outputStyle?: string; todoTools?: boolean }
  /** 先行起動の取り消し（送らずにドラフトを離れた）。先行起動のまま使われていないものだけ閉じる。応答は無い。 */
  | { type: "session_prewarm_cancel"; v: number; id: string; name: string }
  | { type: "session_idle_hint"; v: number; id: string; name: string }
  | { type: "codex_model_list_request"; v: number; id: string }
  | { type: "codex_model_list_response"; v: number; id: string; models: CodexModelInfo[] }
  | { type: "codex_model_set_request"; v: number; id: string; session: string; model: string }
  | { type: "codex_model_set_response"; v: number; id: string; model: string; status: "updated" | "failed"; error?: string }
  | { type: "codex_reasoning_summary_get"; v: number; id: string; session?: string }
  | { type: "codex_reasoning_summary_set"; v: number; id: string; session: string; summary: CodexReasoningSummary }
  | { type: "codex_reasoning_summary_result"; v: number; id: string; status: "ok" | "unsupported" | "failed"; summary?: CodexReasoningSummary }
  | { type: "claude_model_list_request"; v: number; id: string }
  | { type: "claude_model_list_response"; v: number; id: string; models: ClaudeModelInfo[] }
  | { type: "agy_model_list_request"; v: number; id?: string; session: string }
  /**
   * 新しい会話（下書き）で選べる agy のモデル一覧（会話を作らずに `agy models` で取る）。
   * `error` があれば一覧は空。旧 host は未知 type として error を返す。
   */
  | { type: "agy_draft_models_request"; v: number; id: string }
  | {
      type: "agy_draft_models_response"; v: number; id: string; models: AgyModelInfo[];
      /** 新しい会話の既定のモデル・工数・モード（Antigravity の設定のもの）と、モードの一覧。 */
      currentModelId?: string; currentEffort?: string; modes?: AgyModeInfo[]; currentModeId?: string; error?: string;
    }
  | {
      type: "agy_model_list_response"; v: number; id?: string; session: string;
      models: AgyModelInfo[]; currentModelId?: string;
      efforts?: string[]; currentEffort?: string;
      modes?: AgyModeInfo[]; currentModeId?: string;
      commands?: SlashCommandInfo[];
    }
  | { type: "agy_model_set_request"; v: number; id?: string; session: string; modelId: string }
  | { type: "agy_model_set_response"; v: number; id?: string; session: string; ok: boolean; error?: string }
  | { type: "agy_mode_set_request"; v: number; id?: string; session: string; modeId: string }
  | { type: "agy_mode_set_response"; v: number; id?: string; session: string; ok: boolean; error?: string }
  | { type: "agy_effort_set_request"; v: number; id?: string; session: string; effort: string }
  | { type: "agy_effort_set_response"; v: number; id?: string; session: string; ok: boolean; error?: string }
  | { type: "agy_commands_update"; v: number; session: string; commands: SlashCommandInfo[] }
  | { type: "official_app_status_request"; v: number; id: string; session: string; provider: OfficialAppProvider }
  | ({ type: "official_app_status_response"; v: number; id: string } & OfficialAppStatus)
  | {
      type: "official_app_action_request"; v: number; id: string; session: string;
      provider: OfficialAppProvider; action: OfficialAppAction; automaticEnable: boolean; paired: boolean;
    }
  | ({ type: "official_app_action_response"; v: number; id: string } & OfficialAppActionResult)
  | { type: "codex_turn_start"; v: number; id: string; session: string; text: string; clientUserMessageId?: string; opsNormalTurn?: true; reviewFeedback?: boolean; effort?: string; approvalPolicy?: "untrusted" | "on-request" | "never"; sandbox?: "read-only" | "workspace-write" | "danger-full-access"; taskSandboxOverride?: boolean; explicitRetry?: boolean; collaborationMode?: CodexCollaborationMode;
    expectedConversationId?: string; expectedCwd?: string }
  | { type: "codex_turn_start_result"; v: number; id: string; status: "started" | "duplicate" | "failed"; error?: string; mergeQueued?: boolean }
  | { type: "codex_turn_interrupt"; v: number; id: string; session: string }
  | { type: "agy_turn_start"; v: number; id?: string; session: string; text: string; clientUserMessageId?: string; images?: AgyTurnImage[] }
  | { type: "agy_turn_start_result"; v: number; id?: string; session: string; clientUserMessageId?: string; status: "started" | "duplicate" | "failed"; error?: string }
  | { type: "agy_turn_interrupt"; v: number; id?: string; session: string }
  /**
   * Codex thread の目標を読む / 設定する / 解除する（iOS→Mac, codex-goal）。App Server の
   * `thread/goal/get|set|clear` へ写像する。`set` は指定したフィールドだけを更新する
   * （objective 省略で status だけの一時停止 / 再開、tokenBudget はトークン予算）。
   */
  | { type: "codex_goal_request"; v: number; id: string; session: string; action: CodexGoalAction; objective?: string; status?: string; tokenBudget?: number }
  /** `codex_goal_request` の結果（Mac→iOS）。`goal` は get / set 後の現在値（無ければ省略）。 */
  | { type: "codex_goal_response"; v: number; id: string; status: "ok" | "failed"; goal?: CodexGoalInfo; cleared?: boolean; error?: string }
  /**
   * 目標の現在値（Mac→iOS, 会話 stream に載る）。App Server の `thread/goal/updated` / `cleared`
   * と会話オープン時の読み取りから配る。`goal` 省略 = 目標なし。
   */
  | { type: "codex_goal_state"; v: number; session: string; goal?: CodexGoalInfo }
  | { type: "session_processing_state"; v: number; session: string; active: boolean; startedAtMs?: number }
  | {
      type: "chat_send"; v: number; id: string; session: string; clientMessageId: string; text: string; opsNormalTurn?: true; opsExpectedPermissionMode?: string;
      expectedConversationId?: string;
      expectedExecutionRoute?: "api" | "terminal";
      expectedCwd?: string;
      reviewFeedback?: boolean;
      explicitRetry?: boolean;
      /** バックグラウンドからの初回送信（host で前面会話購読の自己修復を行わない）。 */
      background?: boolean;
      /**
       * この設問（`question_prompt` の id）に答えずに送る（chat-cancel-choice）。host は未回答の設問が
       * この id のときだけ、設問を Esc で閉じてから本文を送る。省略 / 別の設問 = 従来どおり回答まで保留。
       */
      cancelQuestionId?: string;
    }
  | { type: "chat_send_result"; v: number; id: string; status: "accepted" | "duplicate" | "failed"; error?: string; mergeQueued?: boolean }
  | { type: "pending_message_delete"; v: number; id: string; session: string; clientMessageId: string; kind: "chat" | "codex" }
  | { type: "pending_message_delete_result"; v: number; id: string; status: "deleted" | "not_found" | "processing" | "failed"; error?: string }
  | { type: "pending_message_state"; v: number; session: string; clientMessageId: string; kind: "chat" | "codex";
    state: "held" | "started" | "finished" }
  | { type: "pending_message_state_reset"; v: number; available: boolean }
  /**
   * Claude 発話・Codex turn の受理記録を照会する。未知の ID を新規として注入しない。
   * watchPendingMessage を指定すると、現存する待ち行の状態とその変化も同じ接続へ通知する。
   */
  | { type: "chat_receipt_query"; v: number; id: string; session: string; clientMessageId: string; watchPendingMessage?: boolean }
  | { type: "chat_receipt_query_result"; v: number; id: string; status: "delivered" | "deleted" | "uncertain" | "pending" | "unknown";
    /**
     * pending のとき、送信順の先頭に「届いたか分からない」別の送信が残っていて、それが解けるまで流れない（任意。CLI の
     * `tailii-host chat` が人に回す判断に使う。iOS は読まない）。
     */
    blocked?: boolean; }
  /**
   * 処理中の Claude が CLI 側のキューに溜めている発話を、今すぐ届ける（iOS→host, chat-send-now）。
   * CLI の `chat:sendNow`（ctrl+enter / ctrl+x ctrl+s）と同じ操作。実行中のツールは背景へ回り、
   * 応答の生成中ならそのターンを打ち切って、キュー済みの発話が届く。
   */
  | { type: "chat_send_now"; v: number; id: string; session: string; expectedApiConversationId?: string }
  /**
   * `chat_send_now` の結果（host→iOS）。
   * - `sent`: キーを送り、キューの表示が消えたのを確かめた。
   * - `nothing_queued`: キュー済みの発話が画面に無い（1 キーも送っていない）。
   * - `blocked`: いまは送れない（ダイアログの表示中・入力欄に下書きがある等。1 キーも送っていない）。
   * - `failed`: キーは送ったが、届いたことを確かめられなかった / 送出に失敗した。
   */
  | { type: "chat_send_now_result"; v: number; id: string; status: "sent" | "nothing_queued" | "blocked" | "failed"; error?: string }
  | { type: "error"; v: number; id?: string; code: string; message: string; conversationId?: string }
  | { type: "image_available"; v: number; id: string; path: string; mime: string; thumbnail: string; width: number; height: number; relatedApprovalId?: string }
  /**
   * 画像原本の取得要求（iOS→host）。`maxPixelSize` は全画面表示に要る長辺の上限（px, image-fetch-display）。
   * 指定があれば host は長辺をそこまで縮めた HEIC を返す（縮めても軽くならないときは原本）。
   * 省略時・旧クライアントは従来どおり原本をそのまま返す。
   */
  | { type: "image_fetch_request"; v: number; id: string; maxPixelSize?: number }
  | { type: "image_fetch_response"; v: number; id: string; seq: number; data: string; eof: boolean; mime: string }
  /**
   * `before`（additive, agent-conversation-paging）: この位置（全件の通し番号）より前の 200 件を返す。
   * 省略時は最新の 200 件。応答の `omitted` は返した先頭の通し番号（= それより前の件数）。
   */
  | { type: "subagent_transcript_request"; v: number; id: string; nodeId: string; before?: number; session?: string }
  /**
   * 会話履歴のページ取得（iOS→host, history-page）。`beforeStreamId` / `beforeToolId` の行より前の
   * 最後の `limit` 行ぶんを返す（どちらも無ければ最新のページ）。キャッシュの無い会話の初回表示と、
   * キャッシュより古い過去を遡るときに使う。
   */
  | { type: "history_page_request"; v: number; id: string; name: string; beforeStreamId?: string; beforeToolId?: string; limit: number; maxBytes?: number; allowOmitOversized?: boolean }
  /**
   * 履歴ページ（host→iOS）。`lines` は全履歴の再送と同じ ControlMessage の wire 行（古い順）。
   * `hostNowMs` は読み始めた host の時刻（初回表示はここから少し巻き戻した `session_reattach.newerThanMs`
   * で続きを購読する）。
   */
  | { type: "history_page_response"; v: number; id: string; lines: string[]; hasMore: boolean; hostNowMs: number; anchorMissing?: boolean }
  | { type: "subagent_transcript_response"; v: number; id: string; nodeId: string; entries: SubagentTranscriptEntry[]; omitted: number }
  /** 同一 chat item の履歴/live stream ID 対応。直後の chat_output より先に配送する。 */
  | ({ type: "codex_reasoning_summary"; v: number } & CodexReasoningSummaryItem)
  | ({ type: "session_codex_reasoning_summary"; v: number; session: string; serverSeq: number } & CodexReasoningSummaryItem)
  | { type: "chat_stream_alias"; v: number; streamId: string; aliasStreamIds: string[] }
  | { type: "chat_output"; v: number; streamId: string; role: ChatRole; text: string; eof: boolean }
  | { type: "tool_activity"; v: number; activity: ToolActivity }
  | { type: "session_chat_stream_alias"; v: number; session: string; serverSeq: number; streamId: string; aliasStreamIds: string[] }
  | { type: "session_chat_output"; v: number; session: string; serverSeq: number; streamId: string; role: ChatRole; text: string; eof: boolean }
  | { type: "session_tool_activity"; v: number; session: string; serverSeq: number; activity: ToolActivity }
  | { type: "subagent_node"; v: number; node: SubagentNode }
  | {
      type: "pane_preview"; v: number; session: string; seq: number; active: boolean; text: string;
      /** 省略時は従来の Claude ステータス表示。Codex のみ terminal capture を指定する。 */
      mode?: "codex_terminal";
    }
  /**
   * claude TUI のプロンプト提案（空入力に薄字で出る次の一手）を前面会話へ配信する（host→iOS,
   * prompt-suggestion-chip）。`text` 空文字は提案なし（チップを隠す）。foreground 購読者にだけ届く。
   */
  | { type: "input_suggestion"; v: number; session: string; text: string }
  /**
   * 会話が待機中なのに claude TUI の入力欄へ未送信の文字（薄字の提案・プレースホルダーではない実テキスト）が
   * 残ったまま静止している（host→iOS, input-residue）。設問の回答キーが入力欄へ落ちた・端末で打ちかけた等で
   * 会話が止まって見えるのを、アプリで気づけるようにする。`text` 空文字は解消（表示を消す）。
   */
  | { type: "input_residue"; v: number; session: string; text: string }
  /**
   * 入力欄に残った文字（input_residue）の始末（iOS→host）。`submit` = Enter で送る / `clear` = 消す。
   * `text` はアプリが見た残留文字で、host はいまの入力欄が同じときだけ操作する（打ち足された・既に
   * 送られた入力を巻き込まない）。
   */
  | { type: "input_residue_action"; v: number; id: string; session: string; action: "submit" | "clear" | "stash"; text: string; dialogWaiting?: boolean }
  | { type: "input_residue_action_result"; v: number; id: string; ok: boolean; error: string | null }
  /** 一覧 Mission Control: 有効な間、処理中会話すべての pane_preview を配信する（iOS→host）。 */
  | { type: "session_preview_watch"; v: number; enabled: boolean }
  /**
   * セッションの死亡通知（host→iOS, live-pill Phase 2）。一覧 watch 有効中のクライアントにだけ
   * 送る「一覧を取り直せ」の合図。誕生イベントは出さない（`alive` は常に false）。
   */
  | { type: "session_liveness_event"; v: number; session: string; alive: boolean }
  | { type: "claude_session_copied"; v: number; session: string; previousId: string; sessionId: string }
  | { type: "pane_choice_send"; v: number; id: string; session: string; key: string }
  | { type: "pane_choice_send_result"; v: number; id: string; ok: boolean; error: string | null }
  | { type: "pane_key_send"; v: number; id: string; session: string; key: string; dialogReady?: boolean; dialogSelected?: string; expectedApiConversationId?: string }
  | { type: "pane_key_send_result"; v: number; id: string; ok: boolean; error: string | null }
  | { type: "pane_control"; v: number; id: string; session: string; key?: PaneControlKey; frameId?: string;
      agySessionId?: string; openAgy?: true; closeAgy?: true; input?: string; typed?: true; modifiers?: number; returnFrame?: true;
      repeatCount?: number }
  | { type: "pane_control_result"; v: number; id: string; session: string; ok: boolean;
      text?: string; ansi?: string; cursor?: PaneControlCursor; paneControlKeys?: number; paneControlMove?: number;
      frameId?: string; error?: string | null }
  /**
   * 中断（pane_key_send C-c / Escape）で claude が入力欄へ書き戻した「配送済みだが未処理の発話」を
   * host が検出・破棄したことの通知（host→iOS, prompt-cancelled）。`text` は transcript に記録済みの
   * 発話本文（iOS は同文の直近 user バブルを「中断で未処理」+ 再送に切り替える）。
   */
  | { type: "chat_prompt_cancelled"; v: number; session: string; text: string }
  /**
   * `/login` の OAuth コード送出要求（iOS→host, login-code）。転写カードのコード欄から、
   * 通常の chat 注入（入力欄検証・C-u クリアつき）を通さず、コード入力待ちの画面へ
   * literal + Enter で渡す。host はコード入力待ちでなければ ok=false で拒否する。
   */
  | { type: "login_code_send"; v: number; id: string; session: string; code: string }
  | { type: "login_code_send_result"; v: number; id: string; ok: boolean; error: string | null }
  /** 会話カスタムタイトルの端末表示追随（iOS→host, session-title）。空 title は解除=セッション名へ戻す。 */
  | { type: "session_title_set"; v: number; id: string; session: string; title: string }
  | { type: "session_title_set_result"; v: number; id: string; ok: boolean; error: string | null }
  /** Codex App Server の正式な thread.name を設定する。空 title はApp Serverが拒否する。 */
  | { type: "codex_thread_title_set"; v: number; id: string; threadId: string; title: string }
  | { type: "codex_thread_title_set_result"; v: number; id: string; ok: boolean; error: string | null }
  /**
   * 会話をホストから完全に削除する（iOS→host, conversation-delete）。host は会話を収容中の
   * Tailii セッションを終了し、Claude は会話記録ファイル、Codex は App Server `thread/delete` で消す。
   * Tailii 外（Mac の端末など）で実行中なら ok=false で拒否する。対象が既に無いのは ok=true。
   */
  | { type: "codex_archive_capability"; v: number; id: string; start?: boolean }
  | { type: "codex_archive_capability_result"; v: number; id: string; capability: CodexArchiveCapability }
  | { type: "codex_archive_list"; v: number; id: string; cwd?: string; query?: string; cursor?: string; limit?: number }
  | { type: "codex_archive_list_result"; v: number; id: string; conversations: ClaudeSessionInfo[]; nextCursor?: string }
  | { type: "codex_archive_state"; v: number; id: string; conversationId: string; operationId?: string }
  | { type: "codex_archive_state_result"; v: number; id: string; archiveState: CodexArchiveState; conversation?: ClaudeSessionInfo; operationId?: string; result?: CodexArchiveChangeResult }
  | { type: "codex_archive_history"; v: number; id: string; conversationId: string; offset?: number; limit?: number }
  | { type: "codex_archive_history_result"; v: number; id: string; lines: string[]; contentCheckpoint?: CodexContentCheckpoint; nextOffset?: number }
  | { type: "codex_archive_change"; v: number; id: string; conversationId: string; archived: boolean; confirmRelated?: boolean }
  | { type: "codex_archive_change_result"; v: number; id: string; archiveState: CodexArchiveState; result: CodexArchiveChangeResult }
  | { type: "codex_archive_changed"; v: number; conversationId?: string }
  | { type: "conversation_delete_prepare"; v: number; id: string; sessionId: string; agent: "codex" }
  | { type: "conversation_delete_prepare_result"; v: number; id: string; ok: boolean; archiveDeleteToken?: string; error?: string }
  | { type: "conversation_delete"; v: number; id: string; sessionId: string; agent: "claude" | "codex"; archiveDeleteToken?: string }
  | { type: "conversation_delete_result"; v: number; id: string; ok: boolean; archiveDeleteAborted?: boolean; error: string | null; worktreePath?: string; worktreeRemoved?: boolean; worktreeDirty?: boolean; worktreeUncommittedCount?: number; worktreeUnmergedCommitCount?: number }
  | { type: "question_prompt"; v: number; id: string; questions: QuestionPromptQuestion[] }
  | { type: "question_answer"; v: number; id: string; session: string; answers: QuestionAnswer[] }
  /**
   * 会話がいま待っている設問を hub に聞く（`tailii-host chat` の status / answer。tailii-chat-cli 第 2 段）。アプリは使わない。
   * `question` は未回答の設問（無ければ省略）、`processing` は hub の処理中の判定。
   */
  | { type: "chat_pending_query"; v: number; id: string; session: string }
  /**
   * Tailii の会話名がいま動いているか（`tailii-host chat` の打ち直しの判断。アプリは使わない）。`alive` 省略は、答えられない
   * 端末の置き場があって分からない。一覧（session_list_request）は止まった会話の記録まで全部たどるので使わない。
   */
  | { type: "session_alive_query"; v: number; id: string; name: string }
  | { type: "session_alive_query_result"; v: number; id: string; name: string; alive?: boolean }
  | { type: "chat_pending_query_result"; v: number; id: string; session: string; processing: boolean;
      question?: { id: string; questions: QuestionPromptQuestion[] } }
  | { type: "question_dismiss"; v: number; id: string }
  | {
      type: "usage_request"; v: number; id: string;
      /** ドラフト等、active session が無い画面の取得先。欠落は host が現行 session から解決する。 */
      agentType?: "claude" | "codex" | "agy";
    }
  | {
      type: "usage_response"; v: number; id: string;
      inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; turns: number;
      fiveHourUtilization?: number; fiveHourResetsAt?: string;
      sevenDayUtilization?: number; sevenDayResetsAt?: string;
      sevenDayFableUtilization?: number; sevenDayFableResetsAt?: string;
    }
  /** アカウント使用量の要求（iOS→Mac, account-usage）。session 非依存 — 一覧からも呼べる。 */
  | { type: "api_usage_options_request"; v: number; id: string }
  | { type: "api_usage_options_response"; v: number; id: string; supported: boolean }
  | { type: "api_delegate_options_request"; v: number; id: string; keySources?: ApiUsageCredentials; claudeModels?: ApiClaudeModelsSelection; includeJobs?: true }
  | { type: "api_delegate_key_register_request"; v: number; id: string; provider: "claude" | "openai"; apiKey: string }
  | { type: "api_delegate_key_register_response"; v: number; id: string; success: boolean; error?: string }
  | { type: "api_delegate_options_response"; v: number; id: string; supported: boolean; supportsAttachments?: boolean; supportsHistory?: boolean; supportsOpenAI?: boolean; supportsJobs?: true; jobHostApiKeys?: ApiDelegateHostKeys; federation?: ApiFederationOptions; hostApiKeys?: ApiDelegateHostKeys; claudeModels?: ApiClaudeModelsResult }
  | { type: "api_federation_check_request"; v: number; id: string; selection: ApiFederationSelection }
  | { type: "api_federation_check_response"; v: number; id: string; status: ApiFederationStatus }
  | { type: "api_federation_create_request"; v: number; id: string; configuration: ApiFederationConfiguration }
  | { type: "api_federation_create_response"; v: number; id: string; profile?: ApiFederationProfile; error?: string }
  | { type: "api_delegate_request"; v: number; id: string; request: ClaudeApiDelegateRequest }
  | { type: "api_delegate_response"; v: number; id: string; result?: ClaudeApiDelegateResult; error?: string }
  | { type: "api_delegate_cancel"; v: number; id: string }
  | ApiDelegateJobRequest
  | ApiDelegateJobResponse
  | { type: "account_usage_request"; v: number; id: string; scope?: AccountUsageScope; partial?: boolean; apiCredentials?: ApiUsageCredentials }
  /**
   * アカウント使用量の応答（Mac→iOS, account-usage）。
   *
   * agent ごとに独立: 取得できた側だけ `claude`/`codex` を載せ、失敗した側は
   * オブジェクトを省略して `claudeError`/`codexError` に理由文を入れる（片側失敗でも
   * もう片側は表示できる）。`fetchedAt` は載せた値のうち最も古い取得時刻（ISO 8601）。
   * `host` は agent と独立したホスト環境のバージョン情報（取れなければ省略）。
   */
  | {
      type: "account_usage_response"; v: number; id: string;
      scope?: AccountUsageScope; pending?: AccountUsageScope[];
      claude?: ClaudeAccountUsage; codex?: CodexAccountUsage;
      agy?: AgyAccountUsage; agyError?: string;
      claudeError?: string; codexError?: string;
      openaiApi?: OpenAIApiUsage; openaiApiError?: string;
      claudeApi?: OpenAIApiUsage; claudeApiError?: string;
      host?: HostVersions;
      fetchedAt?: string;
    }
  | { type: "mode_get"; v: number; id: string; session: string }
  | { type: "mode_set"; v: number; id: string; session: string; mode: string }
  | { type: "mode_set_response"; v: number; id: string; mode: string }
  | { type: "slash_list_request"; v: number; id: string; cwd?: string; session?: string }
  | { type: "slash_list_response"; v: number; id: string; commands: SlashCommandInfo[] }
  | { type: "peer_session_list_request"; v: number; id: string }
  | { type: "peer_session_list_response"; v: number; id: string; peers: PeerSessionInfo[] }
  | { type: "dir_list_request"; v: number; id: string; baseDir: string; partial: string }
  | { type: "dir_list_response"; v: number; id: string; entries: string[] }
  | { type: "browse_request"; v: number; id: string; path: string }
  | { type: "browse_response"; v: number; id: string; path: string; entries: string[]; canCreateDirectory?: boolean }
  | { type: "file_list_request"; v: number; id: string; path: string }
  | { type: "file_list_response"; v: number; id: string; path: string; entries: FileEntry[]; truncated: boolean }
  | { type: "file_read_request"; v: number; id: string; path: string }
  | ({ type: "file_read_response"; v: number; id: string } & FileReadResult)
  /** 名前検索（iOS→Mac, file-search）。`path` は検索起点の絶対ディレクトリ。`limit` は省略可（既定 200）。 */
  | { type: "file_search_request"; v: number; id: string; path: string; query: string; limit?: number }
  /** 名前検索応答（Mac→iOS）。`entries[].name` は `path` からの相対パス。 */
  | { type: "file_search_response"; v: number; id: string; path: string; query: string; entries: FileEntry[]; truncated: boolean }
  /** ファイル原本のダウンロード要求（iOS→Mac, file-download）。`path` は絶対パス。 */
  /** `offset` を付けると原本のその位置から末尾までを配る（受信しながらの再生で末尾の索引を先に取り寄せる）。 */
  | { type: "file_fetch_request"; v: number; id: string; path: string; offset?: number }
  /** ダウンロードの中止（iOS→Mac）。以降のチャンク配信を打ち切る。 */
  | { type: "file_fetch_cancel"; v: number; id: string }
  /** 原本の分割配信（Mac→iOS）。`seq` 昇順・最終チャンクで `eof:true`。失敗は `error` 付き単一チャンク。 */
  | ({ type: "file_fetch_response"; v: number; id: string } & FileFetchChunk)
  | { type: "git_status_request"; v: number; id: string; path: string }
  | { type: "git_status_response"; v: number; id: string; isRepo: boolean; branch: string; upstream: string | null; ahead: number; behind: number; files: GitStatusFile[]; repoRoot?: string; diffAdditions?: number; diffDeletions?: number; mergeTarget?: string; mergeAheadCount?: number; mergeBusy?: string; mergeCanQueue?: boolean; mergeState?: "queued" | "running" }
  | { type: "git_merge_check_request"; v: number; id: string; path: string; target?: string }
  | ({ type: "git_merge_check_response"; v: number; id: string } & GitMergeCheckResult)
  | { type: "git_diff_request"; v: number; id: string; path: string; file?: string; staged?: boolean; commit?: string | null }
  | { type: "git_diff_response"; v: number; id: string; isRepo: boolean; diff: string; truncated: boolean }
  | { type: "git_log_request"; v: number; id: string; path: string; limit?: number }
  | { type: "git_log_response"; v: number; id: string; isRepo: boolean; commits: GitCommitInfo[] }
  | { type: "git_branch_list_request"; v: number; id: string; path: string }
  | { type: "git_branch_list_response"; v: number; id: string; isRepo: boolean; branches: GitBranchInfo[] }
  | { type: "git_checkout_request"; v: number; id: string; path: string; branch: string; create: boolean }
  | { type: "git_checkout_response"; v: number; id: string; ok: boolean; branch: string; error: string | null }
  | { type: "git_discard_request"; v: number; id: string; path: string; files: string[] }
  | { type: "git_discard_response"; v: number; id: string; ok: boolean; error: string | null }
  | { type: "git_init_request"; v: number; id: string; path: string }
  | { type: "git_init_response"; v: number; id: string; ok: boolean; error: string | null }
  | { type: "git_worktree_create_request"; v: number; id: string; path: string; baseBranch: string }
  | { type: "git_worktree_create_response"; v: number; id: string; ok: boolean; branch: string; worktreePath: string; error: string | null }
  | { type: "git_worktree_remove_request"; v: number; id: string; path: string; force: boolean }
  | { type: "git_worktree_remove_response"; v: number; id: string; ok: boolean; error: string | null }
  | { type: "git_worktree_list_request"; v: number; id: string; path: string }
  | { type: "git_worktree_list_response"; v: number; id: string; isRepo: boolean; worktrees: GitWorktreeListItem[]; removedPaths?: string[] }
  | { type: "claude_session_list_request"; v: number; id: string }
  | {
      type: "claude_session_list_response"; v: number; id: string; claudeSessions: ClaudeSessionInfo[]; codexArchiveCapability?: CodexArchiveCapability; codexArchiveUncertainIDs?: string[];
      /**
       * 生存セッションの join 済みを表す新旧判別マーカー（live-pill, additive）。
       * 新 host は join できたときだけ常に true を載せ、旧 host は載せない。
       * true のとき各行の `liveSessionName` 不在は「停止中の確定」を意味し、
       * 不在のとき iOS は従来の `session_list_request` との join へフォールバックする。
       */
      liveSessionsResolved?: boolean;
      /**
       * この host は既存の会話を開くとき（session_start の peerCheck）に他所で動いている同じ会話を確かめる（peer-takeover）。
       * true ならアプリは一覧の注記による開く前の確認を出さない（確認が二重になる）。旧 host は載せない。
       */
      peerCheckOnOpen?: boolean;
    }
  | { type: "dir_create_request"; v: number; id: string; baseDir: string; relative: string }
  | { type: "dir_create_response"; v: number; id: string; path: string; ok: boolean; error?: string }
  /** agents省略は全種別、[]は0件。cwdは完全一致＋worktreeのrepo正規化。いずれもlimitより前に適用。 */
  | { type: "session_search_request"; v: number; id: string; query: string; limit?: number; agents?: ("claude" | "codex")[]; cwd?: string; executionRoute?: "api" | "terminal" }
  /** complete:false は累積の途中結果。省略/true は完了。agents/cwdはsupportsFilters、実行経路はsupportsExecutionRouteFilterで絞込後limitを保証する。 */
  | { type: "session_search_response"; v: number; id: string; results: SessionSearchResult[]; complete?: boolean; supportsFilters?: boolean; supportsExecutionRouteFilter?: boolean }
  | { type: "preview_open"; v: number; id: string; target: string }
  | { type: "preview_ready"; v: number; id: string; url: string }
  | { type: "preview_error"; v: number; id: string; message: string }
  | { type: "preview_close"; v: number; id: string }
  | { type: "serve_list_request"; v: number; id: string }
  | { type: "serve_list_response"; v: number; id: string; servers: ServeProcessInfo[] }
  | { type: "serve_stop_request"; v: number; id: string; pid: number; port: number }
  | { type: "serve_stop_response"; v: number; id: string; ok: boolean; error: string | null }
  /**
   * 背景同期の境界ヒント（iOS→Mac, background-sync-hints）。engine を張り直した直後に iOS が
   * 手元の会話ログごとに「この時刻以降だけ送ればよい」を伝える。応答は無い。
   */
  | { type: "background_sync_hints"; v: number; sessions: BackgroundSyncHint[] }
  /**
   * 会話ごとの動いているエージェント数（Mac→iOS, session-agent-count）。会話一覧の「エージェント N」。
   * `replace: true` は接続直後の全件（載っていない会話は 0）。旧アプリは未知 type として捨てる。
   */
  | { type: "session_agent_counts"; v: number; items: { session: string; running: number }[]; replace?: boolean }
  /** バックグラウンドタスクからのエージェント操作（前面の会話, subagent-control）。 */
  | { type: "subagent_control_request"; v: number; id: string; action: SubagentControlAction; nodeId?: string; text?: string; session?: string }
  | { type: "subagent_control_response"; v: number; id: string; status: SubagentControlStatus; error?: string }
  /** バックグラウンドタスク一覧から背景コマンドを止める（前面の会話。nodeId = taskId）。 */
  | { type: "background_command_stop_request"; v: number; id: string; nodeId: string; session?: string }
  | {
      type: "background_command_stop_response";
      v: number;
      id: string;
      nodeId: string;
      status: BackgroundCommandStopStatus;
      error?: string;
    }
  | { type: "backend_get_request"; v: number; id: string }
  | {
      type: "backend_get_response";
      v: number;
      id: string;
      backend: TerminalBackendKind;
      /** herdr バイナリが host に導入済みか（切替 UI の可用性表示）。 */
      herdrInstalled: boolean;
      /** 新しい会話を入れる herdr セッション名（herdr-session-setting。既定 `default`。旧 host は省略）。 */
      herdrSession?: string;
    }
  | {
      type: "backend_set_request";
      v: number;
      id: string;
      backend: TerminalBackendKind;
      /** 変えるときだけ載せる herdr セッション名（herdr-session-setting）。省略は変えない。 */
      herdrSession?: string;
    }
  | {
      type: "backend_set_response";
      v: number;
      id: string;
      ok: boolean;
      backend: TerminalBackendKind;
      error: string | null;
      /** 応答時点の herdr セッション名の設定（herdr-session-setting。旧 host は省略）。 */
      herdrSession?: string;
    }
  // ---- プッシュ通知（push v1。契約の正本は protocol/push-v1.md §1。名前・形は変えない）----
  /** 端末登録（iOS→host）。接続が成立するたびに送られる（host は冪等に上書き）。 */
  | {
      type: "push_register";
      v: number;
      id: string;
      deviceId: string;
      deviceName: string;
      deviceToken: string;
      environment: "production" | "sandbox";
      bundleId: string;
      pushKey: string;
      relay?: PushRegisterRelay;
      /** タスク固有の通知を受けてタスクの導線を出せる端末（省略は未対応）。 */
      taskNotifications?: 1;
      /** 無いキーは true 扱い（解決は host 側）。 */
      prefs: Partial<Record<PushPrefKey, boolean>>;
    }
  | {
      type: "push_register_result";
      v: number;
      id: string;
      status: "ok" | "failed";
      transport: "relay" | "direct" | "none";
      capabilityInvalid?: boolean;
      error?: string;
    }
  | { type: "push_unregister"; v: number; id: string; deviceId: string }
  | { type: "push_unregister_result"; v: number; id: string; status: "ok" | "failed" }
  /** 在席の申告（iOS→host。応答なし）。 */
  | { type: "client_presence"; v: number; deviceId: string; state: "foreground" | "background" }
  /** 送る直前の生存確認（host→iOS）と応答（iOS→host）。 */
  | { type: "presence_ping"; v: number; id: string }
  | { type: "presence_pong"; v: number; id: string }
  // ---- 統一アカウント・MCP 認証（auth-flow v1。TUI 非依存の公式 CLI 認証）----
  | { type: "auth_status_request"; v: number; id: string; includeMcp?: boolean }
  | {
      type: "auth_status_response";
      v: number;
      id: string;
      providers: AuthProviderStatus[];
      mcpServers: AuthMcpServerInfo[];
      mcpErrors?: Partial<Record<AuthMcpHost, string>>;
      activeFlow?: AuthFlowSnapshot;
      fetchedAt: string;
    }
  | { type: "auth_flow_start_request"; v: number; id: string; target: AuthFlowTarget }
  | { type: "auth_flow_start_response"; v: number; id: string; ok: boolean; flow?: AuthFlowSnapshot; error?: string }
  | { type: "auth_flow_event"; v: number; flow: AuthFlowSnapshot }
  | { type: "auth_flow_submit_request"; v: number; id: string; flowId: string; input: string }
  | { type: "auth_flow_submit_response"; v: number; id: string; ok: boolean; error?: string }
  | { type: "auth_flow_cancel_request"; v: number; id: string; flowId: string }
  | { type: "auth_flow_cancel_response"; v: number; id: string; ok: boolean; error?: string }
  | { type: "auth_mcp_logout_request"; v: number; id: string; host: AuthMcpHost; serverName: string }
  | { type: "auth_mcp_logout_response"; v: number; id: string; ok: boolean; error?: string };

export type AuthProviderId = "claude" | "codex" | "agy";
export type AuthMcpHost = "claude" | "codex";

export interface AuthProviderStatus {
  provider: AuthProviderId;
  available: boolean;
  loggedIn: boolean;
  account?: string;
  method?: string;
  plan?: string;
  expiresAt?: string;
  error?: string;
}

export type AuthMcpStatus =
  | "connected"
  | "needs_auth"
  | "unsupported"
  | "failed"
  | "pending_approval"
  | "unknown";

export interface AuthMcpServerInfo {
  host: AuthMcpHost;
  name: string;
  status: AuthMcpStatus;
  canLogin: boolean;
  transport?: string;
  url?: string;
  detail?: string;
}

export type AuthFlowTarget =
  | { kind: "provider"; provider: AuthProviderId; mode?: "claudeai" | "console" }
  | { kind: "mcp"; host: AuthMcpHost; serverName: string };

export type AuthFlowPhase =
  | "starting"
  | "awaiting_user"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled";

export type AuthFlowInputKind = "none" | "device_code" | "code" | "callback_url";

export interface AuthFlowSnapshot {
  flowId: string;
  /** 同一フロー内の状態更新順序を表す単調増加カウンタ（古いイベント排除用）。 */
  seq?: number;
  target: AuthFlowTarget;
  phase: AuthFlowPhase;
  inputKind: AuthFlowInputKind;
  authUrl?: string;
  userCode?: string;
  message?: string;
  error?: string;
}

/** push_register の relay 欄（capability は不透明な秘密）。 */
export interface PushRegisterRelay {
  url: string;
  capability: string;
  /** epoch 秒。 */
  expiresAt: number;
}

/** push_register の prefs キー。 */
export type PushPrefKey = "turnDone" | "question" | "approval" | "usageLimit" | "turnError" | "showBody"
  | "taskSummary" | "botNotice";

/** セッションを収容する端末バックエンド種別（backend_get/set, session-backend）。 */
export type TerminalBackendKind = "tmux" | "herdr";

export type ControlMessageType = ControlMessage["type"];
