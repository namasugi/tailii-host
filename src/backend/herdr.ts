import { ENTER_TO_CONFIRM, ENTER_TO_SELECT } from "../shared/claudeDialogFooter.js";
import { normalizeForTextMatch } from "../shared/invisibleText.js";
import { opsTerminalPromptSafe, OPS_LITERAL_REQUIRED, OPS_PERMISSION_CHANGED } from "../ops/chatSafety.js";
// herdr.ts
// tailii (TS host) — herdr backend のセッション操作（list / reattach / kill / send / read）。
// TmuxSessionManager と同じ面（SessionBackend）を herdr CLI（socket API のフロント）で実装する。
//
// 実測済みの herdr 0.7.5 挙動（0.9.3 / 0.9.5 でも CLI 面・JSON 形状は同一。設計正本は docs/herdr-backend.md）:
// - 全 pane は専用 named session `tailii` に収容（全コマンドに `--session tailii` 前置）。
//   起動は `tab create --cwd --env --no-focus`（root_pane.pane_id が新 pane）→ `pane rename`
//   → `pane run <id> "exec env -u HERDR_ENV /bin/zsh -lc '<cmd>'"`（長いときは一時スクリプト経由。zsh が無ければ bash）。
//   0.7.5 で `agent start` から pane 生成/cwd/env 指定が廃止されたため（旧: agent start 一発で pane 起動）。
//   `pane run` はタイプ注入で argv のクォートを保持しない → コマンドは単一文字列で渡す。
//   exec 前置によりコマンド終了と同時に pane が閉じる（旧 agent start と同義・stale shell なし）。
// - `pane read --source recent-unwrapped --lines N` は tmux `capture-pane -J -S -N` 相当。
//   ただし出力リングが空の新規 pane では空文字を返すため visible へフォールバックする。
//   `--source visible` は viewport 全行を返し `--lines` を無視する（自前で末尾を切る）。
// - `pane send-keys` は Escape/Up/Down/Left/Right/Tab/Space/C-x 系のみ実用。
//   Enter は claude TUI(Ink) が submit と認識しないため生 CR を `send-text` で送る。
//   BTab（Shift+Tab）は不可 → 生シーケンス ESC [ Z を `pane send-text` で送る（cat -v 検証済み）。
// - `pane process-info` の foreground_processes のシェル以外が tmux `#{pane_current_command}` 相当。

import { execFileActive } from "../shared/execActive.js";
import { conversationPath, findCommand } from "../shared/executablePath.js";
import * as os from "node:os";
import * as path from "node:path";
import { matchingHerdrCursor, observeHerdrCursor, type HerdrObservedCursor } from "./herdrPaneCursor.js";
import { sendHerdrPaneControlInput, socketHerdrCommandRunner } from "./herdrSocket.js";
import {
  PANE_CONTROL_COMMAND_TIMEOUT_MS, UnsupportedPaneControlKeyError, encodePaneControlKey, isExtendedPaneControlKey, paneControlAgent, paneControlForeground,
  paneControlMetadataIdentity, type PaneControlCapture,
} from "./paneControl.js";
import { PROTOCOL_V1, validPaneControlInput, type ControlMessage, type SessionInfo } from "../protocol.js";
import { scrollBottomKeyIsDefault } from "../shared/claudeKeybindings.js";
import { screenShowsHeldMessageDialog } from "../shared/heldPeerMessage.js";
import { claudeAccountDialogVisible } from "../shared/claudeAccountDialog.js";
import {
  HERDR_PANE_ID_PATTERN,
  HERDR_SESSION_NAME_PATTERN,
  HERDR_TERMINAL_ID_PATTERN,
  SessionMetadataStore,
  type SessionMeta,
  validateSessionName,
} from "../sessions/sessionMetadataStore.js";
import {
  captureClaudeInputPreview,
  cancelChoiceDialog,
  CHAT_BLOCKED_BY_LOGIN_PROMPT,
  CHAT_BLOCKED_BY_DIALOG,
  CHAT_BLOCKED_AFTER_CHOICE_CANCELLED,
  CHAT_BLOCKED_BY_STUCK_CHOICE,
  CHAT_BLOCKED_BY_UNREADABLE_CHOICE,
  CHAT_BLOCKED_BY_SCROLLED_AWAY,
  CHAT_BLOCKED_BY_UNCLEARABLE_RESIDUE,
  CHAT_BLOCKED_BY_UNSENT_OWN_TEXT,
  CHOICE_CANCEL_MAX_POLLS,
  CHOICE_CANCEL_POLL_MS,
  claudeComposerBarVisible,
  claudeStartupComposerVisible,
  CLAUDE_STARTUP_READY_TIMEOUT_MS,
  requireClaudeStartupComposer,
  waitForClaudeStartupComposer,
  opsComposerModeMatches,
  opsComposerHasPrompt,
  opsOwnInputText,
  deferIfStopping,
  claudeInputBoxRendered,
  extractClaudeInputBox,
  inputBoxHasRealPendingText,
  inputBoxRealText,
  inputBoxIsShellMode,
  inputBoxShowsTextBeingSent,
  inputBoxTextMatchesRecordedPrompt,
  JUMP_TO_LATEST_SEQUENCE,
  JUMP_SETTLE_MS,
  JUMP_SETTLE_READS,
  revealHiddenBottom,
  screenScrolledAwayHidingBottom,
  screenShowsCancellableChoice,
  screenShowsConfirmDialogFooter,
  rejectRemoteControlStartup,
  planApprovalDialogVisible,
  confirmDialogAppeared,
  LoginCodeError,
  OwnUnsubmittedInput,
  paneCommandLooksLikeAgent,
  screenInLoginFlow,
  inputBoxTextIncludesProbe,
  typedTextProbe,
  typedTextWouldBreak,
  textIsPasteSafe,
  pasteTextInline,
  clearTypedInput,
  discardUnreflectedText,
  INJECT_VERIFY_BUDGET_MS,
  CLEAR_UNKNOWN_INPUT_BOUND,
  BRACKETED_PASTE_START,
  BRACKETED_PASTE_END,
  PASTED_TEXT_POLL_MS,
  PASTED_TEXT_TIMEOUT_MS,
  TYPED_TEXT_CLEAR_SETTLE_MS,
  CHAT_BLOCKED_BY_DRAFT,
  ChatInjectionDeferredError,
  ChatInjectionRejectedError,
  classifySubmitFrame,
  rejectClaudeAccountDialog,
  rejectDraftBlockedChat,
  screenShowsStashedDraft,
  pollUntilTrue,
  settleSubmitVerdict,
  SEND_NOW_MAX_POLLS,
  SEND_NOW_POLL_MS,
  sendQueuedNow,
  settleFrameAfterChoiceCancel,
  SUBMIT_ATTEMPT_LIMIT,
  submitLoginCode,
  type SendQueuedNowOutcome,
  type SubmitOutcome,
  type CapturePaneOptions,
  type ClaudeInputBox,
  type ClaudeInputPreview,
  type ReattachResult,
  type SendTextSubmitOptions,
} from "./tmux.js";

/**
 * 入力欄が上限まで待っても見えなかったときの拒否文言（boot-gate）。本文は 1 キーも打っていない。
 * 起動中の TUI と、入力欄の枠が見えない画面（未知のダイアログ等）の両方がここへ来る。
 */
export const CHAT_BLOCKED_BY_INPUT_BOX_TIMEOUT =
  "ホスト側の入力欄が表示されなかったため、メッセージを送信しませんでした（何も打っていません。少し待ってから送り直してください）";

/** herdr コマンド 1 回分の実行結果。 */
export interface HerdrCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** herdr コマンド実行の注入可能な抽象（テストはモックを注入する）。 */
export type HerdrCommandRunner = (args: string[]) => Promise<HerdrCommandResult>;

type PaneIoRunner = (command: string, payload: string[]) => Promise<string>;

interface PaneListing {
  panes: HerdrPane[] | null;
  mismatch?: HerdrFailedError;
}

/** 公式の導入スクリプトが herdr を入れる場所。 */
const officialHerdrDir = (): string => path.join(os.homedir(), ".local", "bin");

/** herdr を探す。公式の導入先を先に見て、無ければ `searchPath` を見る。入っていなければ null。 */
export function findHerdr(searchPath: string = conversationPath()): string | null {
  return findCommand("herdr", `${officialHerdrDir()}:${searchPath}`);
}

/** 起動する herdr。入っていなければ公式の導入先を返す（起動は ENOENT で失敗する）。 */
export function defaultHerdrPath(): string {
  return findHerdr() ?? path.join(officialHerdrDir(), "herdr");
}

/**
 * Tailii セッション pane を収容する herdr named session。
 * ユーザーの default セッション（普段使いの herdr）を汚さないよう、Tailii は専用の
 * named session（別サーバー・別ソケット `~/.config/herdr/sessions/tailii/`）に全 pane を
 * 収容する。CLI は全操作に `--session tailii` を前置する（runner レベルで一元付与）。
 * まとめて消すときは `herdr session stop tailii` → `herdr session delete tailii`。
 */
export const HERDR_TAILII_SESSION = "tailii";

/**
 * herdr の既定セッション（`herdr` を引数なしで開いたときのセッション。`--session default` で指せる）。
 * 新しい会話の収容先の既定値（herdr-session-setting, 2026-11-14。アプリの設定 / `~/.tailii/herdr-session` で変える）。
 */
export const HERDR_DEFAULT_SESSION = "default";

/** 収容先の herdr セッション名として受け付ける形か（`HERDR_SESSION_NAME_PATTERN`）。 */
export function isValidHerdrSessionName(name: string): boolean {
  return HERDR_SESSION_NAME_PATTERN.test(name);
}

/**
 * 会話を収容している herdr セッション名。メタの `herdrSession`。未記録は、全会話を専用セッションに
 * 入れていた頃に起動した会話なので `tailii`。
 */
export function herdrSessionOfMeta(meta: Pick<SessionMeta, "herdrSession"> | null | undefined): string {
  return meta?.herdrSession ?? HERDR_TAILII_SESSION;
}

/** herdr の会話のメタを、収容している herdr セッション名ごとに分ける（herdr 以外は除く）。 */
export function herdrMetasBySession(metas: readonly SessionMeta[]): Map<string, SessionMeta[]> {
  const groups = new Map<string, SessionMeta[]>();
  for (const meta of metas) {
    if (meta.backend !== "herdr") continue;
    const herdrSession = herdrSessionOfMeta(meta);
    const group = groups.get(herdrSession) ?? [];
    group.push(meta);
    groups.set(herdrSession, group);
  }
  return groups;
}

function sortSessionInfos(infos: SessionInfo[]): SessionInfo[] {
  return infos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** herdr が導入済みか（backend_get の可用性表示・backend_set の検証に使う）。 */
export const herdrInstalled = (): boolean => findHerdr() !== null;

/** herdr コマンドの上限。無期限待ちが read loop / tick ループを止めるのを防ぐ。 */
export const HERDR_TIMEOUT_MS = 15_000;

/**
 * 起動直後の生存判定猶予（秒）。`tab create` → pane の初期シェル → 起動用のシェル → claude
 * の間は `pane process-info` の前面がシェル名に見える。この窓で「シェルだけ＝死亡」と判定すると、
 * 直後の reattach（iOS は prepare ack の約 0.5〜1 秒後に送る）が生きた pane を閉じて resume
 * 再起動し、二重起動と backend 欄無しの応答（iOS で herdr 会話が tmux 表示）を招く
 * （2026-09-06 実機で発症）。窓内のシェル前面は「起動中」として生存扱いにする。
 */
export const HERDR_LAUNCH_GRACE_SECONDS = 20;

/**
 * 入力欄が既に描かれていた（起動直後でない）TUI で、本文を打ち終えてから Enter を撃つまでの間隔 ms
 * （submit-fast-verify）。実測（2026-07-22）でアイドル時は 300ms 以上空ければ CR が成立する。
 * 起動直後（入力欄の描画を待った）は従来どおり submitDelayMs（600ms）空ける。
 */
const IDLE_SUBMIT_GAP_MS = 300;

/** ライブビューや入力確認の連続操作で、直近の pane 一覧を再利用する上限。 */
const PANE_LIST_TTL_MS = 300;

/**
 * TMUX / TMUX_PANE を除いた環境。herdr server は最初に `herdr` を叩いたプロセスの環境を引き継ぎ、
 * その配下の Claude は TMUX があると外側の tmux pane 名を状態ファイルの `tmux` 欄に書く
 * （reaper の照合を取り違える）。tmux 内の hook / CLI から起動されても持ち込まないよう外す。
 */
export function envWithoutTmux(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...rest } = env;
  return rest;
}

/**
 * 実 herdr を起動する既定ランナー。herdr 非0 exit は throw せず結果で表現する。
 * `sessionName`（既定 tailii）を `--session` として全コマンドに前置する。
 * `herdrPath` を省くと、コマンドのたびに探す（hub を動かしたまま入れた herdr も使う）。
 */
export function processHerdrCommandRunner(
  herdrPath?: string,
  sessionName: string = HERDR_TAILII_SESSION,
  timeoutMs: number = HERDR_TIMEOUT_MS,
): HerdrCommandRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFileActive(
        herdrPath ?? defaultHerdrPath(),
        ["--session", sessionName, ...args],
        // 発行するのは pane list / pane get / tab list など即応するコマンドだけ。無期限に
        // 待つと engine の read loop と hub の tick ループが同時に止まるため上限を切る
        // （tmux ランナー・`gitService` と同じ規約）。
        { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, env: envWithoutTmux() },
        (error, stdout, stderr) => {
          if (error && typeof (error as NodeJS.ErrnoException).code === "string") {
            // 実行ファイル起動自体の失敗（ENOENT 等）のみ throw（tmux ランナーと同じ境界）。
            reject(error);
            return;
          }
          resolve({ exitCode: herdrExitCode(error), stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
}

/** 時間切れの印の終了コード（`timeout(1)` と同じ）。呼び出し側が「止まっている」と取り違えないための目印。 */
export const HERDR_TIMEOUT_EXIT_CODE = 124;

/**
 * execFile の結果の終了コード。上限時間で打ち切られた（`killed` / シグナルで終わった）ときは 124 にする
 * （`error.code` は null になり、従来は 1 = 通常の失敗と見分けられなかった。3 周目レビュー 4）。
 */
export function herdrExitCode(error: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null): number {
  if (error === null) return 0;
  if (typeof error.code === "number") return error.code;
  if (error.killed === true || (typeof error.signal === "string" && error.signal.length > 0)) return HERDR_TIMEOUT_EXIT_CODE;
  return 1;
}

/**
 * 既定は CLI。TAILII_HERDR_TRANSPORT=socket の明示時だけ socket を試し、未対応・不通時は CLI へ戻す。
 * herdr 0.9.5 と Node の接続後の書き込みでは最大 250 ms の待ちが頻発し、送信が最大約 11 秒かかった。
 * CLI は起動込み約 4 ms/操作。偽 runner の注入は通さない。
 */
export function defaultHerdrCommandRunner(
  herdrPath?: string,
  sessionName: string = HERDR_TAILII_SESSION,
  timeoutMs: number = HERDR_TIMEOUT_MS,
): HerdrCommandRunner {
  return socketHerdrCommandRunner(
    (args, remainingMs) => processHerdrCommandRunner(herdrPath, sessionName, remainingMs)(args),
    { sessionName, timeoutMs },
  );
}

/**
 * herdr CLI のエラー JSON（`{"error":{"code":"…"}}`、stderr に出る）から code を取り出す。
 * 判定不能は null。
 */
export function herdrErrorCode(output: string): string | null {
  const text = output.trim();
  if (text.length === 0) return null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : null;
  } catch {
    return null;
  }
}

/**
 * 旧サーバーを止めて新しい版へ移る手順。`delete` まで行うのは、旧版の pane が herdr の
 * claude 連携へ会話 id を申告済みで、新しいサーバー（≥0.8）が保存状態から復元するときに
 * Tailii のフック抜きの `claude --resume` で自動再開してしまうため（実測 2026-09-30,
 * 0.7.5 の保存状態 → 0.9.3 サーバー）。保存状態を消せば会話は開き直したときに Tailii が
 * 自前の起動で resume する。0.7.5 の `pane release-agent` は申告を消さない（実測）。
 */
export function herdrRestartCommand(herdrSession: string = HERDR_TAILII_SESSION): string {
  // 保存状態の削除（delete）は専用セッションだけ。既定セッション・利用者が名前を付けたセッションの
  // 保存状態は利用者自身の作業も含むので消させない。
  return herdrSession === HERDR_TAILII_SESSION
    ? "herdr session stop tailii && herdr session delete tailii"
    : `herdr session stop ${herdrSession}`;
}

export const HERDR_RESTART_COMMAND = herdrRestartCommand();

/**
 * herdr を更新した後、tailii セッションのサーバーが旧版のまま動いている（`protocol_mismatch`）
 * ときの案内。0.9.x の CLI は 0.7.5 のサーバーへ全コマンドを拒否するため、サーバーを
 * 止めるまで Tailii の herdr 操作は全て失敗する（実測 2026-09-30, 0.9.3 CLI × 0.7.5 server）。
 * 止めると pane のプロセス（実行中の会話）は終了するので、自動では止めず利用者に委ねる。
 */
export function herdrRestartNeededMessage(herdrSession: string = HERDR_TAILII_SESSION): string {
  return `herdr が更新されましたが、herdr サーバー（セッション ${herdrSession}）は古い版のまま動いています。` +
    `ホストで \`${herdrRestartCommand(herdrSession)}\` を実行してから会話を開き直してください` +
    "（実行中の会話は一度終了し、開き直すと続きから再開します）。";
}

export const HERDR_RESTART_NEEDED_MESSAGE = herdrRestartNeededMessage();

/** HerdrSessionManager が投げる型付きエラー。 */
export class HerdrFailedError extends Error {
  constructor(
    public readonly args: string[],
    public readonly exitCode: number,
    public readonly stderr: string,
    herdrSession: string = HERDR_TAILII_SESSION,
  ) {
    super(
      herdrErrorCode(stderr) === "protocol_mismatch"
        ? herdrRestartNeededMessage(herdrSession)
        : `herdr ${args.join(" ")} failed (exit ${exitCode}): ${stderr}`,
    );
    this.name = "HerdrFailedError";
  }
}

/** `pane send-keys` が受理する tmux 互換キー名（実測）。それ以外はテキスト送出へ写像する。 */
const HERDR_KEY_NAMES = new Set([
  "Enter",
  "Escape",
  "Up",
  "Down",
  "Left",
  "Right",
  "Tab",
  "Space",
  // シェルモード離脱（空入力の `!` を消す）に使う。テキスト送出へ落ちると
  // 「Backspace」の 9 文字がそのまま入力欄へ打ち込まれるので必ずキー名で送る。
  "Backspace",
]);

/** Shift+Tab の生シーケンス（herdr send-keys は BTab を受理しないため send-text で送る）。 */
const SHIFT_TAB_SEQUENCE = "\u001b[Z";

/**
 * Enter の生シーケンス（CR）。herdr の `send-keys Enter` は zsh 等の行編集では確定として
 * 効くが、claude TUI(Ink) は submit と認識しない（実測 2026-07-22: 注入本文が入力欄に
 * 残ったまま新規会話が始まらない）。Ink の return 判定は CR そのものを要求するため
 * `send-text` で生 `\r` を送る。
 */
const ENTER_SEQUENCE = "\r";
/**
 * Ctrl-U（kill-line）の生制御文字。herdr の send-keys は `C-u` をキー名として
 * 受け付けない（実測: unsupported key）ため、Enter(CR) と同じく send-text で流す。
 * claude TUI では「行末尾のテキスト → その改行」の順に消える（実測 2.1.220:
 * `AAA\nBBB\nCCC` へ C-u 連打で CCC→改行→BBB→…と 2N-1 回で必ず空になる。
 * 空 composer への C-u は完全に no-op で、処理中の agent にも干渉しない）。
 */
const KILL_LINE_SEQUENCE = "\u0015";
/**
 * `chat:sendNow` の chord（Ctrl-X Ctrl-S）の生制御文字（chat-send-now）。herdr の send-keys は
 * キーごとに別プロセスで送るため、2 打の間が空くと chord が成立しない恐れがある。
 * **1 回の send-text で続けて送る**（実測 herdr 0.7.5 + Claude Code 2.1.283 で成立）。
 */
const SEND_NOW_SEQUENCE = "\u0018\u0013";

/**
 * 画面に選択ダイアログのフッター行があるか。チャット本文が「Enter to select」を
 * 引用しただけの偽陽性（誤 Esc・再送スキップの実害）を避けるため、substring では
 * なく trim 後にフッター文言で始まる行だけをダイアログとみなす。
 */
export function screenHasSelectionFooter(screen: string): boolean {
  return screen
    .split("\n")
    // ANSI 付きキャプチャを渡されても行頭一致が死なないよう CSI を落とす（`stripSgr` と同じ理由。
    // false になると注入前の Esc が飛ばず、開いたままのダイアログに本文が食われる）。
    .some((line) => stripAnsiForMatch(line).trim().toLowerCase().startsWith(ENTER_TO_SELECT))
    || screenShowsCancellableChoice(screen);
}

/**
 * 画面に確認系ダイアログのフッター行（Dialog 部品の既定 `Enter to confirm · Esc to cancel`）があるか。
 * Computer Use の権限案内・対象アプリの許可・フォルダ信頼確認・`/model` 等がこの形で、hook の
 * 承認モーダルを通らないため iOS が ❯ メニューとして転写する。**開き直しで転写カードを出す
 * （hub の初回フレーム送出）判定専用**: `screenHasSelectionFooter` と違い、送信前に Esc で閉じる
 * 判定には使わない（フォルダ信頼確認の Esc は Claude を終了させる）。
 */
export function screenHasConfirmFooter(screen: string): boolean {
  return screen
    .split("\n")
    .some((line) => stripAnsiForMatch(line).trim().toLowerCase().startsWith(ENTER_TO_CONFIRM));
}

/** 行頭一致の前に CSI エスケープを落とす（backend/tmux.ts の stripSgr と同値）。 */
function stripAnsiForMatch(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "");
}

// 反映検証の probe は tmux backend と共有する（long-text-paste）。従来の import 元を保つ。
export { inputBoxTextIncludesProbe, typedTextProbe } from "./tmux.js";

/** herdr CLI の JSON stdout から `result` を取り出す。JSON でない/エラー封筒は null。 */
export function parseHerdrResult(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const result = (parsed as Record<string, unknown>)["result"];
    if (typeof result !== "object" || result === null) return null;
    return result as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `pane list` の 1 pane 分。 */
export interface HerdrPane {
  paneId: string;
  label: string | null;
  /** pane を収容するタブ ID（タブラベル書換=session-title に使う。旧形式は null）。 */
  tabId: string | null;
  /** pane を収容するワークスペース ID（作業フォルダごとのワークスペース分け。旧形式は null）。 */
  workspaceId: string | null;
  /**
   * pane の端末の ID（`term_…`）。pane ID はワークスペースごとの連番で振り直され得るが、これは pane ごとに別。
   * 記録 pane ID の取り違え防止に使う（herdr-session-setting）。旧形式は null。
   */
  terminalId: string | null;
  /** pane の今の作業フォルダ（herdr が実パスで返す。利用者の pane のワークスペースへの合流に使う）。旧形式は null。 */
  cwd: string | null;
}

/** `pane list` stdout をパースする（形式不明は空配列）。 */
export function parseHerdrPaneList(stdout: string): HerdrPane[] {
  const result = parseHerdrResult(stdout);
  const panes = result?.["panes"];
  if (!Array.isArray(panes)) return [];
  return panes.map(herdrPaneOf).filter((pane) => pane !== null);
}

/** `pane get` stdout の pane（形式不明は null）。 */
export function parseHerdrPane(stdout: string): HerdrPane | null {
  return herdrPaneOf(parseHerdrResult(stdout)?.["pane"]);
}

function herdrPaneOf(raw: unknown): HerdrPane | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj["pane_id"] !== "string") return null;
  return {
    paneId: obj["pane_id"],
    label: typeof obj["label"] === "string" ? obj["label"] : null,
    tabId: typeof obj["tab_id"] === "string" ? obj["tab_id"] : null,
    workspaceId: typeof obj["workspace_id"] === "string" ? obj["workspace_id"] : null,
    terminalId: typeof obj["terminal_id"] === "string" ? obj["terminal_id"] : null,
    cwd: typeof obj["cwd"] === "string" ? obj["cwd"] : null,
  };
}

/**
 * herdr 0.7.5 の `tab create` が自動付与する既定タブラベル（連番文字列 "1"/"2"…）か。
 * 既定ラベルは「未命名」として扱う: hub tick の自動タイトルは上書きしてよく、
 * 逆方向同期（displayTitle）は人為リネームと誤認して会話タイトルへ取り込んではならない。
 */
export function isDefaultHerdrTabLabel(label: string): boolean {
  return /^\d+$/.test(label);
}

/** `tab list` stdout を tab_id → label のマップにパースする（形式不明は空マップ）。 */
export function parseHerdrTabLabels(stdout: string): Map<string, string> {
  const result = parseHerdrResult(stdout);
  const tabs = result?.["tabs"];
  const out = new Map<string, string>();
  if (!Array.isArray(tabs)) return out;
  for (const raw of tabs) {
    if (typeof raw !== "object" || raw === null) continue;
    const obj = raw as Record<string, unknown>;
    if (typeof obj["tab_id"] === "string" && typeof obj["label"] === "string") {
      out.set(obj["tab_id"], obj["label"]);
    }
  }
  return out;
}

/** `workspace list` から label 一致の workspace_id を探す（不在は null）。 */
export function parseHerdrWorkspaceId(stdout: string, label: string): string | null {
  const result = parseHerdrResult(stdout);
  const workspaces = result?.["workspaces"];
  if (!Array.isArray(workspaces)) return null;
  for (const raw of workspaces) {
    if (typeof raw !== "object" || raw === null) continue;
    const obj = raw as Record<string, unknown>;
    if (obj["label"] === label && typeof obj["workspace_id"] === "string") {
      return obj["workspace_id"];
    }
  }
  return null;
}

/** `workspace create` stdout から workspace_id を取り出す（失敗は null）。 */
export function parseHerdrCreatedWorkspaceId(stdout: string): string | null {
  const result = parseHerdrResult(stdout);
  const workspace = result?.["workspace"];
  if (typeof workspace !== "object" || workspace === null) return null;
  const id = (workspace as Record<string, unknown>)["workspace_id"];
  return typeof id === "string" ? id : null;
}

/** `agent start` stdout から pane_id を取り出す（失敗は null）。 */
export function parseHerdrStartedPaneId(stdout: string): string | null {
  const result = parseHerdrResult(stdout);
  const agent = result?.["agent"];
  if (typeof agent !== "object" || agent === null) return null;
  const id = (agent as Record<string, unknown>)["pane_id"];
  return typeof id === "string" && HERDR_PANE_ID_PATTERN.test(id) ? id : null;
}

/** `tab create` stdout から root pane の pane_id を取り出す（失敗は null）。 */
export function parseHerdrCreatedTabPaneId(stdout: string): string | null {
  const result = parseHerdrResult(stdout);
  const rootPane = result?.["root_pane"];
  if (typeof rootPane !== "object" || rootPane === null) return null;
  const id = (rootPane as Record<string, unknown>)["pane_id"];
  return typeof id === "string" && HERDR_PANE_ID_PATTERN.test(id) ? id : null;
}

/** `tab create` / `workspace create` stdout から root pane の terminal_id を取り出す（無ければ null）。 */
export function parseHerdrCreatedTerminalId(stdout: string): string | null {
  const result = parseHerdrResult(stdout);
  const rootPane = result?.["root_pane"];
  if (typeof rootPane !== "object" || rootPane === null) return null;
  const id = (rootPane as Record<string, unknown>)["terminal_id"];
  return typeof id === "string" && HERDR_TERMINAL_ID_PATTERN.test(id) ? id : null;
}

/**
 * `pane get` stdout から agent_status を取り出す（判定不能は null）。
 * 0.7.5 では `agent get <name>` が使えない（agent レジストリは herdr の自動検出のみで
 * Tailii のセッション名を知らず agent_not_found になる）ため、pane 単位の status を読む。
 */
export function parseHerdrPaneAgentStatus(stdout: string): string | null {
  const result = parseHerdrResult(stdout);
  const pane = result?.["pane"];
  if (typeof pane !== "object" || pane === null) return null;
  const status = (pane as Record<string, unknown>)["agent_status"];
  return typeof status === "string" ? status : null;
}

/**
 * `pane process-info` stdout から前面プロセス名を取り出す（判定不能は空文字）。一時スクリプト経由の起動ではシェルが親に
 * 残り、一覧の並びは OS で違う（macOS は新しい順、Linux は pid の小さい順でシェルが先頭）。シェル以外が居ればそれを返す。
 */
export function parseHerdrForegroundCommand(stdout: string): string {
  const result = parseHerdrResult(stdout);
  const info = result?.["process_info"];
  if (typeof info !== "object" || info === null) return "";
  const list = (info as Record<string, unknown>)["foreground_processes"];
  if (!Array.isArray(list)) return "";
  const names = list.map((process: unknown) => {
    const name = typeof process === "object" && process !== null ? (process as Record<string, unknown>)["name"] : null;
    return typeof name === "string" ? name : "";
  });
  return names.find(paneCommandLooksLikeAgent) ?? names[0] ?? "";
}

/**
 * `pane process-info` の前面プロセス群の pid（前面プロセスグループ id を含む）。
 * Claude Code の `~/.claude/sessions/<pid>.json` と照合する（tmux 欄の無い herdr 用, 実測で一致）。
 */
export function parseHerdrForegroundPids(stdout: string): number[] {
  const result = parseHerdrResult(stdout);
  const info = result?.["process_info"];
  if (typeof info !== "object" || info === null) return [];
  const raw = info as Record<string, unknown>;
  const pids = new Set<number>();
  const group = raw["foreground_process_group_id"];
  if (typeof group === "number" && Number.isInteger(group) && group > 0) pids.add(group);
  const list = raw["foreground_processes"];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const pid = (item as Record<string, unknown>)["pid"];
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * セッション名に対応する pane を選ぶ。
 * 0. 記録済み pane ID の pane は、端末 ID（`terminal_id`）も記録と一致するときだけ候補にする
 *    （`recorded.terminalId` が無い旧記録は、専用セッション `tailii` に限り従来どおり pane ID だけで見る）。
 *    pane ID はワークスペースごとの連番で振り直されるので、利用者も pane を作る `default` などでは、
 *    古い記録 ID が利用者の pane を指し得る（取り違えると利用者の pane を閉じる・別の会話へ送る。
 *    herdr-session-setting / Fable レビュー B-1）。
 * 1. 記録済み pane ID の pane が同じ label（または label なし）ならそれ。
 * 2. 無ければ label（= セッション名）一致の pane。
 * 3. それも無ければ、記録 ID の pane の label が**他の Tailii セッション名でない**限りそれ
 *    （利用者が herdr 上で pane 名を変えた会話も見失わない。`keys.rename_pane` で変えられる）。
 * 記録 ID の pane が別の Tailii セッション名を持つときだけ採用しない: pane ID はサーバーの状態を
 * 消したとき（`herdr session delete tailii` 後の初回起動など）に w1:p1 から振り直されるため、
 * 古い記録 ID が別の会話の pane を指し得る（取り違えると別会話へ送信・stale 掃除で別会話を閉じる）。
 * @param isTailiiName label がメタに記録された Tailii セッション名か（取り違えの判定用）。
 *   3. に入ったときだけ呼ぶ（メタ全件の読み込みは重いので、通常の 1. / 2. では読まない）。
 */
export function resolveHerdrSessionPane(
  panes: HerdrPane[],
  name: string,
  recordedPaneId: string | undefined,
  isTailiiName: (label: string) => boolean,
  recorded: { terminalId?: string | undefined; herdrSession?: string | undefined } = {},
): HerdrPane | null {
  const candidate =
    recordedPaneId !== undefined ? panes.find((pane) => pane.paneId === recordedPaneId) : undefined;
  const herdrSession = recorded.herdrSession ?? HERDR_TAILII_SESSION;
  const byId =
    candidate === undefined
      ? undefined
      : recorded.terminalId !== undefined
        ? (candidate.terminalId === recorded.terminalId ? candidate : undefined)
        : herdrSession === HERDR_TAILII_SESSION
          ? candidate
          : undefined;
  if (byId !== undefined && (byId.label === null || byId.label === name)) return byId;
  // 利用者も使うセッション（`tailii` 以外）では、端末 ID を記録していれば label が一致しても端末が違う pane は採らない:
  // herdr の再起動で利用者のワークスペースに素のシェルとして復元された Tailii のタブを、利用者が使い始めた後に
  // 自分の pane と取り違えて閉じない（レビュー指摘 3）。
  const labelOk = (pane: HerdrPane): boolean =>
    herdrSession === HERDR_TAILII_SESSION || recorded.terminalId === undefined || pane.terminalId === null ||
    pane.terminalId === recorded.terminalId;
  const byLabel = panes.find((pane) => pane.label === name && labelOk(pane));
  if (byLabel !== undefined) return byLabel;
  if (byId !== undefined && byId.label !== null && !isTailiiName(byId.label)) return byId;
  return null;
}

/** herdr backend のセッション list / reattach / kill / send / read とメタデータ統合。 */
export class HerdrSessionManager {
  /**
   * herdr セッション名 → そのセッションへ向けた runner（herdr-session-setting）。会話ごとの収容先は
   * メタの `herdrSession`（未記録は `tailii`）で決まる。pane ID はセッションごとに振られるので、
   * 会話の操作は必ずその会話のセッションの runner で行う。
   */
  private readonly runnerFor: (herdrSession: string) => HerdrCommandRunner;
  private readonly paneCursorObserver?: (session: string, terminalId: string) => Promise<HerdrObservedCursor | undefined>;
  private readonly paneControlRunnerFor: (herdrSession: string) => HerdrCommandRunner;
  private readonly pendingPaneLists = new Map<string, Promise<PaneListing>>();
  private readonly paneSnapshots = new Map<string, { panes: HerdrPane[]; expiresAt: number }>();
  readonly store: SessionMetadataStore;
  private readonly captureLines: number;
  private readonly protocolVersion: number;
  /** sendTextSubmit の本文→CR 間隔 ms（実測 300ms 未満で CR が飲まれる。テスト注入用）。 */
  private readonly submitDelayMs: number;
  /** sendTextSubmit の CR→残留確認 間隔 ms（テスト注入用）。 */
  private readonly submitVerifyDelayMs: number;
  /** 選択ダイアログを Esc で閉じた後の消滅確認の間隔 ms（テスト注入用）。 */
  private readonly choiceCancelPollMs: number;
  /** 「今すぐ送信」の chord 後、ヒント行の消滅確認の間隔 ms（テスト注入用）。 */
  private readonly sendNowPollMs: number;
  /** 貼り付けた本文が入力欄に入るのを確かめる間隔と上限 ms（テスト注入用）。 */
  private readonly pastedTextPollMs: number;
  private readonly pastedTextTimeoutMs: number;
  private readonly clearSettleMs: number;
  /** 打った本文が入力欄へ反映されるまで待つ上限 ms。本文は打ち直さない。 */
  private readonly inputVerifyTimeoutMs: number;
  /** clearInputBox の C-u 1回ごとの反映待ち ms（実測レイテンシ 9〜27ms。テスト注入用）。 */
  private readonly clearKeyDelayMs: number;
  /** 注入前の claude 検出待ちの上限/間隔 ms（テスト注入用）。 */
  private readonly readyTimeoutMs: number;
  private readonly readyPollMs: number;
  /** 注入前の入力欄描画待ちの上限 ms（起動直後の TUI へ打たない, boot-gate。テスト注入用）。 */
  private readonly inputBoxReadyTimeoutMs: number;
  private readonly jumpSettleMs: number;
  private readonly scrollBottomKeyAvailable: () => boolean;
  /** 会話ごとの、打ったが送信を確かめられていない本文（residue-clear で自分の本文を消さないため）。 */
  private readonly ownUnsubmittedText = new Map<string, OwnUnsubmittedInput>();
  private readonly readyClaudeLaunches = new Map<string, string>();
  /** login-code 送出後にコード欄の消滅を待つポーリング間隔 / 上限 ms（テスト注入用）。 */
  private readonly loginPollMs: number;
  private readonly loginSettleMs: number;
  /** 現在時刻（Unix 秒）。起動直後の猶予判定に使う（テスト注入用）。 */
  private readonly now: () => number;

  constructor(options: {
    /** 全セッション共通の runner（テスト用。`--session` の前置は runner の側の責務）。 */
    runner?: HerdrCommandRunner;
    /** herdr セッション名ごとの runner（テスト用。既定は `defaultHerdrCommandRunner` をセッションごとに作って使い回す）。 */
    runnerFor?: (herdrSession: string) => HerdrCommandRunner;
    paneCursorObserver?: (session: string, terminalId: string) => Promise<HerdrObservedCursor | undefined>;
    store?: SessionMetadataStore;
    captureLines?: number;
    protocolVersion?: number;
    submitDelayMs?: number;
    submitVerifyDelayMs?: number;
    choiceCancelPollMs?: number;
    sendNowPollMs?: number;
    pastedTextPollMs?: number;
    pastedTextTimeoutMs?: number;
    /** C-u をまとめて打った後、入力欄が変わるのを待つ上限（テスト用に短くできる）。 */
    clearSettleMs?: number;
    inputVerifyTimeoutMs?: number;
    clearKeyDelayMs?: number;
    readyTimeoutMs?: number;
    readyPollMs?: number;
    inputBoxReadyTimeoutMs?: number;
    /** 最新位置へ戻すキー・Esc の後に画面を読み直すまでの猶予（テストで 0 にする）。 */
    jumpSettleMs?: number;
    /** 「一番下へ戻る」が既定の ctrl+End のままか（既定は keybindings.json を読む。テストで差し替える）。 */
    scrollBottomKeyAvailable?: () => boolean;
    loginPollMs?: number;
    loginSettleMs?: number;
    now?: () => number;
  } = {}) {
    const fixedRunner = options.runner;
    if (options.paneCursorObserver !== undefined) this.paneCursorObserver = options.paneCursorObserver;
    else if (options.runnerFor === undefined && fixedRunner === undefined) {
      this.paneCursorObserver = (session, terminalId) => observeHerdrCursor(defaultHerdrPath(), envWithoutTmux(), session, terminalId);
    }
    this.paneControlRunnerFor = options.runnerFor ?? (fixedRunner !== undefined ? () => fixedRunner
      : (herdrSession) => processHerdrCommandRunner(undefined, herdrSession, PANE_CONTROL_COMMAND_TIMEOUT_MS));
    const runners = new Map<string, HerdrCommandRunner>();
    this.runnerFor =
      options.runnerFor ??
      (fixedRunner !== undefined
        ? () => fixedRunner
        : (herdrSession) => {
            let runner = runners.get(herdrSession);
            if (runner === undefined) {
              runner = defaultHerdrCommandRunner(undefined, herdrSession);
              runners.set(herdrSession, runner);
            }
            return runner;
          });
    this.store = options.store ?? new SessionMetadataStore();
    this.captureLines = options.captureLines ?? 50;
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_V1;
    this.submitDelayMs = options.submitDelayMs ?? 600;
    this.submitVerifyDelayMs = options.submitVerifyDelayMs ?? 700;
    this.choiceCancelPollMs = options.choiceCancelPollMs ?? CHOICE_CANCEL_POLL_MS;
    this.sendNowPollMs = options.sendNowPollMs ?? SEND_NOW_POLL_MS;
    this.pastedTextPollMs = options.pastedTextPollMs ?? PASTED_TEXT_POLL_MS;
    this.pastedTextTimeoutMs = options.pastedTextTimeoutMs ?? PASTED_TEXT_TIMEOUT_MS;
    this.clearSettleMs = options.clearSettleMs ?? TYPED_TEXT_CLEAR_SETTLE_MS;
    this.inputVerifyTimeoutMs = options.inputVerifyTimeoutMs ?? INJECT_VERIFY_BUDGET_MS;
    this.clearKeyDelayMs = options.clearKeyDelayMs ?? 150;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 10_000;
    this.readyPollMs = options.readyPollMs ?? 300;
    // 起動直後の TUI（Node 起動〜入力欄描画）は host 負荷で 10 秒を超えることがある（実測
    // 2026-09-07: load average 200 超で新規会話の初回送信が起動中の pane へ打たれた）。
    // 上限はアプリの chat_send ACK 予算（18s）より長くてよい: 超過分はアプリの明示再送が
    // hub の同一 clientMessageId 待ちへ合流し、二重注入にはならない。
    this.inputBoxReadyTimeoutMs = options.inputBoxReadyTimeoutMs ?? 20_000;
    this.jumpSettleMs = options.jumpSettleMs ?? JUMP_SETTLE_MS;
    this.scrollBottomKeyAvailable = options.scrollBottomKeyAvailable ?? (() => scrollBottomKeyIsDefault());
    this.loginPollMs = options.loginPollMs ?? 250;
    this.loginSettleMs = options.loginSettleMs ?? 5_000;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * herdr 担当（メタの backend=herdr）のセッションを name/cwd/alive で列挙する（name 昇順）。
   * tmux 側と異なり herdr pane は名前で自己申告しないため、メタデータが列挙の権威。
   * 生存は「記録済み pane ID が現存」または「pane label が session 名に一致」。
   */
  async list(): Promise<SessionInfo[]> {
    // herdr メタが皆無なら CLI を呼ばない（常時 Composite 構成でも純 tmux 環境に副作用ゼロ）。
    const metas = await this.store.allAsync();
    const groups = herdrMetasBySession(metas);
    if (groups.size === 0) return [];
    const names = new Set(metas.map((meta) => meta.name));
    const lists = await Promise.all(
      [...groups].map(async ([herdrSession, group]) =>
        this.listFromPanes(herdrSession, (await this.livePanesOrNull(herdrSession)) ?? [], group, names),
      ),
    );
    return sortSessionInfos(lists.flat());
  }

  /**
   * reaper 用の列挙。pane 一覧を**取得できなかった**場合は null を返し、「herdr セッション
   * 0 件」と区別する。両者を混同すると、CLI の一時的な失敗（タイムアウト・server 再起動中）
   * で生存中のセッションを「消滅」と誤判定し、heartbeat を回収して会話を retire してしまう
   * （`ReaperTickOptions.listLocalServers` の「null=検出不能」と同じ規約）。
   */
  async listLive(): Promise<SessionInfo[] | null> {
    const metas = await this.store.allAsync();
    const groups = herdrMetasBySession(metas);
    if (groups.size === 0) return [];
    const names = new Set(metas.map((meta) => meta.name));
    const paneLists = await Promise.all(
      [...groups.keys()].map(async (herdrSession) => [herdrSession, await this.livePanesOrNull(herdrSession)] as const),
    );
    // どれか 1 つのセッションでも取れなければ「取得不能」（会話を消滅と誤判定しない）。
    if (paneLists.some(([, panes]) => panes === null)) return null;
    const lists = await Promise.all(
      paneLists.map(([herdrSession, panes]) =>
        this.listFromPanes(herdrSession, panes ?? [], groups.get(herdrSession) ?? [], names),
      ),
    );
    return sortSessionInfos(lists.flat());
  }

  private async listFromPanes(
    herdrSession: string,
    panes: HerdrPane[],
    metas: SessionMeta[],
    tailiiNames: ReadonlySet<string>,
  ): Promise<SessionInfo[]> {
    // タブラベル（Mac 側リネーム含む会話タイトル表示）を name→label で引けるようにする
    // （session-title 逆方向同期: セッション名と異なるラベルを displayTitle として載せる）。
    const tabLabels = await this.tabLabels(herdrSession);

    const infos: SessionInfo[] = [];
    for (const meta of metas) {
      if (meta.backend !== "herdr") continue;
      const agent = meta.agent ?? "claude";
      const providerSessionId =
        meta.providerSessionId ?? (agent === "claude" ? meta.claudeSessionId : undefined);
      const pane = resolveHerdrSessionPane(
        panes,
        meta.name,
        meta.herdrPaneId,
        (label) => tailiiNames.has(label),
        { terminalId: meta.herdrTerminalId, herdrSession },
      );
      const alive = pane !== null;
      const tabLabel = pane?.tabId != null ? tabLabels.get(pane.tabId) : undefined;
      // 自動適用ラベル（hub tick が書いた値 = meta.autoTabTitle）と既定連番は人為リネーム
      // ではないため displayTitle に載せない（iOS が override として誤取り込みしないため）。
      const displayTitle =
        alive && tabLabel !== undefined && tabLabel !== meta.name && tabLabel.length > 0 &&
        !isDefaultHerdrTabLabel(tabLabel) && tabLabel !== meta.autoTabTitle
          ? tabLabel
          : undefined;
      infos.push({
        name: meta.name,
        cwd: meta.cwd,
        alive,
        backend: "herdr",
        ...(meta.claudeSessionId !== undefined ? { claudeSessionId: meta.claudeSessionId } : {}),
        ...(meta.agent !== undefined ? { agent: meta.agent } : {}),
        ...(providerSessionId !== undefined ? { providerSessionId } : {}),
        ...(displayTitle !== undefined ? { displayTitle } : {}),
      });
    }
    return infos;
  }

  /**
   * 生存 pane の session 名 → { tabId, tabLabel } を返す（session-title の自動タイトル同期用）。
   * pane label（= セッション解決の権威）が無い pane・タブ不明の pane は含めない。
   * 会話が使っている herdr セッションを全部見る。同じ label は、その会話を収容しているセッションの pane を採る。
   */
  async tabInfoByName(): Promise<Map<string, { tabId: string; label: string | null }>> {
    const metas = await this.store.allAsync();
    const groups = herdrMetasBySession(metas);
    const out = new Map<string, { tabId: string; label: string | null }>();
    for (const [herdrSession, group] of groups) {
      const own = new Set(group.map((meta) => meta.name));
      const panes = await this.livePanes(herdrSession);
      if (panes.length === 0) continue;
      const tabs = await this.tabLabels(herdrSession);
      for (const pane of panes) {
        if (pane.label === null || pane.tabId === null) continue;
        if (out.has(pane.label) && !own.has(pane.label)) continue;
        out.set(pane.label, { tabId: pane.tabId, label: tabs.get(pane.tabId) ?? null });
      }
    }
    return out;
  }

  /** `tab list` を tab_id → label で読む（失敗は空マップ = displayTitle 無しに倒す）。 */
  private async tabLabels(herdrSession: string): Promise<Map<string, string>> {
    try {
      const result = await this.runnerFor(herdrSession)(["tab", "list"]);
      if (result.exitCode !== 0) return new Map();
      return parseHerdrTabLabels(result.stdout);
    } catch {
      return new Map();
    }
  }

  /** 既存セッションへ reattach（生存: attached / 不在: session_not_found エラー封筒）。 */
  async reattach(name: string): Promise<ReattachResult> {
    validateSessionName(name);
    const pane = await this.findPane(name);
    if (pane === null) {
      return {
        kind: "notFound",
        error: {
          type: "error",
          v: this.protocolVersion,
          code: "session_not_found",
          message: `セッション '${name}' は存在しません。新規に起動できます。`,
        },
      };
    }
    // Claude が終了してシェルだけ残った pane は入力先として無効（tmux backend と同じ判定）。
    // herdr 起動は claude の終了と同時に pane が閉じるため通常は起きないが、
    // 想定外にシェルへ戻った pane を生存扱いすると --resume が起動しないため安全側で消す。
    if ((this.store.get(name)?.agent ?? "claude") === "claude" && !(await this.agentProcessAlive(name))) {
      await this.kill(name);
      return {
        kind: "notFound",
        error: {
          type: "error",
          v: this.protocolVersion,
          code: "session_not_found",
          message: `セッション '${name}' のエージェントを再起動します。`,
        },
      };
    }
    const cwd = this.store.get(name)?.cwd ?? "";
    const recent = await this.capturePane(name);
    return { kind: "attached", info: { name, cwd, alive: true, backend: "herdr" }, recentOutput: recent };
  }

  /** pane 内のエージェント生存判定。herdr エラーや空出力は二重起動を避けて true に倒す。 */
  async agentProcessAlive(name: string): Promise<boolean> {
    validateSessionName(name);
    const target = await this.paneTarget(name);
    if (target === null) return true;
    try {
      const result = await this.runnerOf(name)(["pane", "process-info", "--pane", target]);
      if (result.exitCode !== 0) return true;
      const command = parseHerdrForegroundCommand(result.stdout);
      // 空/シェル名のみ死亡候補（空は判定不能なので安全側 true）。
      if (paneCommandLooksLikeAgent(command)) return true;
      // 起動用のシェルが動いている間は前面がシェルに見える。launch 直後の猶予窓では「起動中」とみなし、
      // 生きた pane を閉じて再起動する誤判定を防ぐ（HERDR_LAUNCH_GRACE_SECONDS）。
      return this.launchedWithinGrace(name);
    } catch {
      return true;
    }
  }

  /** pane の前面プロセスの pid 群。取得できなければ null（reaper の Claude 状態照合用）。 */
  async agentProcessIds(name: string): Promise<number[] | null> {
    validateSessionName(name);
    const target = await this.paneTarget(name);
    if (target === null) return null;
    try {
      const result = await this.runnerOf(name)(["pane", "process-info", "--pane", target]);
      if (result.exitCode !== 0) return null;
      // 空は「前面プロセスが無い」ではなく形式変更・一時失敗の疑い → 取得不能として扱う。
      const pids = parseHerdrForegroundPids(result.stdout);
      return pids.length > 0 ? pids : null;
    } catch {
      return null;
    }
  }

  /** pane の起動プロセス。背景サーバーも含む親子関係の根として使う。 */
  async paneProcessId(name: string): Promise<number | null> {
    validateSessionName(name);
    const target = await this.paneTarget(name);
    if (target === null) return null;
    try {
      const result = await this.runnerOf(name)(["pane", "process-info", "--pane", target]);
      if (result.exitCode !== 0) return null;
      const info = parseHerdrResult(result.stdout)?.["process_info"];
      if (typeof info !== "object" || info === null) return null;
      const pid = (info as Record<string, unknown>)["shell_pid"];
      return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  /**
   * メタの createdAt（launch 時刻。launcher は pane 再利用時に更新しない）が猶予窓内か。
   * 未記録は窓外（従来どおりの判定）。時計の巻き戻りで経過が負になった場合も窓外に倒し、
   * 猶予が恒久化しないようにする。
   */
  private launchedWithinGrace(name: string): boolean {
    const createdAt = this.store.get(name)?.createdAt;
    if (createdAt === undefined) return false;
    const elapsed = this.now() - createdAt;
    return elapsed >= 0 && elapsed < HERDR_LAUNCH_GRACE_SECONDS;
  }

  /**
   * 会話カスタムタイトルの端末表示追随（session-title）: pane を収容するタブのラベルを
   * 書き換える（`tab rename`）。pane の label はセッション解決の権威（findPane の
   * fallback / list の生存判定）なので触らない。title 空/null は解除=セッション名へ戻す
   * （未命名扱いになり hub tick の自動タイトルが再適用される）。
   */
  async setDisplayTitle(name: string, title: string | null): Promise<void> {
    validateSessionName(name);
    const pane = await this.findPane(name);
    if (pane === null) {
      throw await this.missingPaneError(name, ["tab", "rename", name]);
    }
    if (pane.tabId === null) {
      throw new HerdrFailedError(["tab", "rename", name], 1, "tab id unavailable");
    }
    const trimmed = title?.trim() ?? "";
    const label = trimmed.length > 0 ? trimmed : name;
    const args = ["tab", "rename", pane.tabId, label];
    const result = await this.runnerOf(name)(args);
    if (result.exitCode !== 0) {
      throw new HerdrFailedError(args, result.exitCode, result.stderr, this.herdrSessionOf(name));
    }
  }

  /** 指定セッションの pane のみを閉じる（herdr pane close）。 */
  async kill(name: string): Promise<void> {
    validateSessionName(name);
    const meta = this.store.get(name);
    const herdrSession = herdrSessionOfMeta(meta);
    const target = (await this.findPane(name, meta))?.paneId ?? null;
    if (target === null) {
      throw await this.missingPaneError(name, ["pane", "close", name]);
    }
    const args = ["pane", "close", target];
    try {
      const result = await this.runnerFor(herdrSession)(args);
      if (result.exitCode !== 0) {
        throw new HerdrFailedError(args, result.exitCode, result.stderr, herdrSession);
      }
    } finally {
      this.invalidatePaneListing(herdrSession);
    }
    this.forgetOwnUnsubmittedInput(name);
  }

  /**
   * 本文入力と送信確定を 1 操作で行う（chat 注入・kick 用, SessionBackend 共通面）。
   * 実測（2026-07-22, jsonl を ground truth に検証）:
   * - 本文+CR の単一 send-text は不成立（ペースト末尾の改行として除去され本文が残る）
   * - 分割送信でも claude TUI ブート直後は 600ms 間隔の CR すら飲まれる
   *   （アイドル時は 300ms 以上で成立。遅れて送る単発 CR は常に成立）
   * よって「本文 → CR → 入力欄を読んで残留確認 → 残っていれば CR 再送」の確認つき
   * リトライで確定させる。submit 済みの空入力への Enter は no-op なので二重送信は起きない。
   */
  async sendTextSubmit(name: string, text: string, options: SendTextSubmitOptions = {}): Promise<void> {
    const startedAtMs = Date.now();
    // hub が終了の準備に入っていたら、打ち始める前に見送る（起動待ち・描画待ちの間も確かめる）。
    deferIfStopping(options);
    // ブート直後の注入は本文ごと TUI 初期化に破棄され得る（実測: 入力欄にも jsonl にも
    // 残らない）。herdr の claude 検出（agent_status が unknown を抜けるまで）を注入の
    // 準備完了ゲートにする。working（処理中の queue 入力）も注入可。判定不能は fail-open。
    const launchId = this.store.get(name)?.claudeLaunchId;
    const starting = launchId !== undefined && this.readyClaudeLaunches.get(name) !== launchId;
    if (starting) {
      const timeout = Math.min(this.inputBoxReadyTimeoutMs, CLAUDE_STARTUP_READY_TIMEOUT_MS);
      await waitForClaudeStartupComposer(
        () => this.captureVisibleScreenAnsiOrNull(name), options, startedAtMs + timeout,
      );
    } else {
      await this.waitForAgentReady(name, options);
    }
    // 入力欄が描画されるまで 1 キーも打たない（boot-gate）。起動中の TUI に打った本文は
    // 反映検証では見えない（偽陰性）のに TUI 側には保持され、入力欄が現れた時点で残留する。
    // 旧実装はここで throw → アプリの明示再送 → 冒頭の残留 flush（Enter）が残留分を独立送信
    // → 本文を再注入、で同一本文が 2 ターン届いていた（2026-09-07 実機: 新規会話の初回送信が
    // 「⚠️ 送信失敗」表示のうえ二重）。上限まで現れなければ何も打たずに「打つ前の拒否」で断り、
    // 利用者の送り直し（=fresh な注入）に倒す（配送不明にはしない。後ろの送信を止めない）。
    const inputBox = starting ? { state: "ready", hiddenDialogCancelled: false, waited: true } :
      await this.waitForInputBoxRendered(name, options.cancelChoiceDialog === true, options);
    // 上へスクロールされたまま戻らなかった。本文は 1 キーも打っていないので「打つ前の拒否」として
    // 返し、後続の送信を止めない（配送不明扱いにすると以降の送信が全部詰まる）。
    // 隠れたダイアログを Esc で閉じたことは、この後どう失敗しても先に伝える（hub が設問を片付ける。
    // 伝え漏れると、閉じた設問を再提示して答えさせ、回答が「設問が出ていなかった」で捨てられる）。
    if (inputBox.hiddenDialogCancelled) {
      options.onChoiceDialogCancelled?.();
      // Esc は送ったが、その後の入力欄を確かめられなかった。閉じた扱いにして本文は打たない。
      if (inputBox.state !== "ready") throw new ChatInjectionRejectedError(CHAT_BLOCKED_AFTER_CHOICE_CANCELLED);
    }
    if (inputBox.state === "scrolled") throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_SCROLLED_AWAY);
    // 1 キーも打っていないので「打つ前の拒否」として返す（配送不明にすると、利用者が再送か削除を選ぶまで
    // 残り続ける。実機 2026-12-03: 承認の確認が端末に残った間の送信がこの形で失敗し、配送不明のまま残った）。
    if (inputBox.state === "timeout") throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_INPUT_BOX_TIMEOUT);
    await options.beforeTyping?.();
    // `/login` のコード入力待ち中は通常の入力欄が無く、以降の入力欄検証・C-u クリアが
    // コード欄を壊す（フォールバックの `❯ /login` 行を未送信テキストと誤認して Enter、
    // 反映検証に失敗して C-u 連打 → throw）。明示エラーで chat_send を失敗させ、コードは
    // login_code_send、中断は pane_key_send Escape の専用経路に任せる。
    // 選択ダイアログ判定と同じ 1 回のキャプチャで判定する（事前確認の read 回数を増やさない）。
    const dialogWindow = await this.captureDialogWindow(name);
    rejectClaudeAccountDialog(dialogWindow);
    rejectDraftBlockedChat(dialogWindow);
    if (starting) requireClaudeStartupComposer(dialogWindow);
    rejectRemoteControlStartup(dialogWindow);
    // `/login` フロー中（方式選択 / コード入力待ち / retry）は本文が選択リストやコード欄へ入る。
    if (dialogWindow !== null && screenInLoginFlow(dialogWindow)) {
      throw new LoginCodeError(CHAT_BLOCKED_BY_LOGIN_PROMPT);
    }
    // 選択ダイアログ（/remote-control 等）が開いたままだと本文がダイアログに食われる。
    // 注入前に Esc で閉じてから入力欄へ流す（Mac 側で手動 Esc するのと同じ操作）。
    // herdr は `cancelChoiceDialog` 指定の有無に関わらず閉じる（従来からの挙動。設問は hub が
    // 保留で守るので、ここへ来るのは利用者が答えずに送ると決めた送信か ❯ メニューだけ）。
    // Esc は 1 回だけ打ち、消えたのを確かめてから進む（chat-cancel-choice）。旧実装は 300ms
    // 待つだけで確認せず、閉じ切る前に本文を打ってダイアログへ落とし得た。
    // ボトムバーが見えているフレームでは撃たない: Esc は処理中の Claude を中断するキーでもあり、
    // 30 行窓は会話本文（閉じたダイアログの転写や引用）を含むため。
    let choiceStuck = false;
    let choiceCancelled = inputBox.hiddenDialogCancelled;
    if (dialogWindow !== null) {
      const outcome = await cancelChoiceDialog({
        screen: dialogWindow,
        capture: () => this.captureDialogWindow(name),
        sendEscape: async () => {
          const currentScreen = await this.captureVisibleScreenAnsiOrNull(name);
          rejectDraftBlockedChat(currentScreen);
          rejectClaudeAccountDialog(currentScreen);
          await this.sendKeys(name, ["Escape"]);
        },
        detect: (window) => !claudeAccountDialogVisible(window) &&
          screenHasSelectionFooter(window) && !claudeComposerBarVisible(window),
        pollMs: this.choiceCancelPollMs,
        maxPolls: CHOICE_CANCEL_MAX_POLLS,
      });
      // 閉じたかどうかの最終判断は下のフレーム判定に任せる（30 行窓は会話本文を含むので、
      // 本文に残った文言で「閉じていない」と見誤っても、ダイアログでなければ従来どおり送る）。
      choiceStuck = outcome === "stuck";
      // 隠れていたダイアログを先に閉じた事実（inputBox.hiddenDialogCancelled）を上書きしない。
      if (outcome === "cancelled") {
        choiceCancelled = true;
        options.onChoiceDialogCancelled?.();
      }
    }
    // 中断（停止）直後の入力欄に残存テキストがあるまま注入すると、今回の本文がその後ろへ
    // 連結され 1 メッセージとして送信される（実機FB 2026-07-29: 停止→送信で「前回本文+今回
    // 本文」の連結バブルが二重表示）。残存の身元で扱いを分ける（restored-prompt-discard）:
    // - transcript の直近の発話と同文 = 出力が始まる前の中断で claude 2.1.263 が書き戻した
    //   「配送済み・表示済みの発話」（実測 2026-09-08 sandbox: queued 発話がある中断は書き戻さず
    //   自動送信するので、書き戻しは常にこの 1 種）→ 破棄（C-u）。Enter で送り直すと同じ発話が
    //   二重に届く（実機 2026-09-08: 中断→別文を送信で中断前の発話が重複投稿）。
    // - いまから打つ本文そのもの（同じ発話の前の試行が打ったまま途切れた分。hub の再起動が注入の途中に
    //   重なった等）→ 知らせずに消して打ち直す（届くのはこの 1 通だけ。`inputBoxShowsTextBeingSent`）。
    // - それ以外（設問の回答キーの取り残し「1」・Mac 側の打ちかけ等）→ 送らずに消し、消した内容を
    //   `onResidueDiscarded` で知らせる（residue-clear。渡していない呼び出しは、触れずに断る）。以前は Enter で
    //   独立送信していたが、取り残しや打ちかけが Claude へ勝手に届いていた（2026-10-22 利用者提案で変更）。
    //
    // 残存の有無は **composer フレームでだけ** 意味を持つ。ダイアログ表示中の
    // `inputBoxRealText` はカーソル行（`1. Yes` 等）を返すので、これを残存と信じて Enter を
    // 撃つと選択肢を誤確定する（実測 2.1.278: 承認ダイアログのフッターは `Enter to select`
    // ではないので上の Esc では閉じられない）。ここまで来てバーが見えないなら、本文を
    // 1 キーも打たずに諦める。
    // 見逃し側（未知フレーム）は従来どおり注入へ進む＝送信が丸ごと不能にはならない。
    // 閉じた直後は描画途中でボトムバーが欠けることがある。設問を閉じる指定の送信だけ、
    // 入力欄が描画されるまで短く撮り直す（指定の無い送信は read 回数を増やさない）。
    const { frame: injectFrame, screen: injectScreen } = await settleFrameAfterChoiceCancel({
      capture: () => this.captureVisibleScreenAnsiOrNull(name),
      pollMs: this.choiceCancelPollMs,
      maxPolls: choiceCancelled && options.cancelChoiceDialog === true ? CHOICE_CANCEL_MAX_POLLS : 0,
    });
    if (starting) requireClaudeStartupComposer(injectScreen);
    // 確認系ダイアログ（`Enter to confirm`）の表示中は 1 キーも打たない（tmux と同じ, session-workdir-change）。
    // プランの承認（plan-approval-wait）も同じ: Enter が「Yes, and use auto mode」を確定する。Esc（却下）も打たない。
    rejectDraftBlockedChat(injectScreen);
    rejectClaudeAccountDialog(injectScreen);
    if (injectScreen !== null && (screenShowsConfirmDialogFooter(injectScreen) || planApprovalDialogVisible(injectScreen))) {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
    }
    if (choiceCancelled && options.cancelChoiceDialog === true && injectFrame === "unknown") {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_AFTER_CHOICE_CANCELLED);
    }
    if (options.cancelChoiceDialog === true && injectFrame === "unknown") {
      // 設問がある前提の送信は fail-closed: 入力欄（ボトムバー）が見えたときだけ打つ。
      // 指定の無い送信は従来どおり（未知フレームで送信が丸ごと不能にならないよう fail-open）。
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNREADABLE_CHOICE);
    }
    if (injectFrame === "dialog") {
      // Esc は打ったが閉じない。ここで本文を打つとダイアログへ落ちるので、何も打たずに諦める。
      if (choiceStuck) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_STUCK_CHOICE);
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
    }
    // ここから入力欄を触る（残り物を消す / 送り出す・シェルモードを抜ける・本文を打つ）。hub が終了の準備に
    // 入っていたら、1 キーも打たずに見送る（次の hub が届ける）。ダイアログを閉じた事実は上で伝え済み。
    deferIfStopping(options);
    if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined)) {
      if (options.opsNormalTurn === true && !opsTerminalPromptSafe(text)) throw new ChatInjectionRejectedError(OPS_LITERAL_REQUIRED);
      if (!opsComposerModeMatches(injectScreen, options.opsExpectedPermissionMode)) throw new ChatInjectionRejectedError(OPS_PERMISSION_CHANGED);
    }
    const pending = injectFrame === "pending" ? await this.inputBoxPendingText(name) : "";
    if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined) && pending.length > 0) {
      const previous = options.recordedPromptText?.();
      if (previous == null || !inputBoxTextMatchesRecordedPrompt(pending, previous)) throw new ChatInjectionRejectedError("ops_pending_input");
    }
    if (options.isSessionCurrent?.() === false) throw new ChatInjectionDeferredError();
    if (pending.length > 0) {
      // 判定の順序が肝心: 中断で書き戻された直前の発話（配送済み）は、Tailii が打って送信を確かめられ
      // なかった本文と同文でもありうる（届いていたが確認できなかった → Mac 側で中断 → 書き戻し）。
      // 自分の本文として送り出すと同じ発話が二重に届く（2026-09-08 の重複投稿と同型）ので、先に書き戻しを見る。
      const recorded = options.recordedPromptText?.() ?? null;
      const restored = recorded !== null && inputBoxTextMatchesRecordedPrompt(pending, recorded);
      const own = this.ownUnsubmittedText.get(name);
      const ownText = own !== undefined && inputBoxTextMatchesRecordedPrompt(pending, own.text);
      if (restored) {
        this.ownUnsubmittedText.delete(name);
        // 空にできないまま本文を打つと、今回の本文が残存の後ろへ連結されて 1 メッセージになる。
        if (!(await this.clearInputBox(name))) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNCLEARABLE_RESIDUE);
      } else if (!ownText && own !== undefined && inputBoxShowsTextBeingSent(pending, own.text)) {
        // 途中までの一致だけでは、前の本文の一部か、別の下書きか、また全文が入ったかを確かめられない。
        // 消すと ACK 済みの本文を失い、Enter では別の下書きや本文の一部を送り得る。入力欄に触れずに止める。
        throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNSENT_OWN_TEXT);
      } else if (!ownText && inputBoxShowsTextBeingSent(pending, text)) {
        // いまから打つ本文そのもの（同じ発話の前の試行が打ったまま途切れた分）。送り出すと、続けて打つ
        // 本文と二重に届く。消したことを知らせると、届く発話を消したと読める（実機 2026-10-26）ので、
        // 黙って消して打ち直す。自分の本文の覚えと同文のときは下の「送り出す」を優先する（別の発話として
        // 同じ本文を 2 回送った = 2 回届けるのが正しい）。
        if (!(await this.clearInputBox(name))) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNCLEARABLE_RESIDUE);
        options.onSameTextResidueCleared?.(pending);
      } else if (ownText) {
        // Tailii 自身が前に打って送信を確かめられなかった本文（CLI が止まっていた・貼り付けが後から
        // 入った等。アプリでは送信済み／配送不明として見えている）は、消すと送ったはずの発話が失われる
        // ので送り出す。2.1.277+ は不可視文字入りを 1 回の Enter で流さないので、送信確定ループで流す。
        // 流し切れなければ本文を打たずに失敗させる（連結送信の防止）。
        if ((await this.submitTypedText(name, {}, pending)) !== "submitted") {
          throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNSENT_OWN_TEXT);
        }
        if (this.ownUnsubmittedText.get(name) === own) this.ownUnsubmittedText.delete(name);
      } else if (options.onResidueDiscarded === undefined) {
        // 消したことを知らせられない呼び出し（公式アプリ連携など）。消すと黙って失われ、送り出すと書きかけが
        // 発話として届くので、触れずに断る。
        throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DRAFT);
      } else {
        // それ以外（設問の回答キーの取り残し「1」・ホスト側の打ちかけ等）は送らずに消し、知らせる。
        if (!(await this.clearInputBox(name))) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNCLEARABLE_RESIDUE);
        options.onResidueDiscarded(pending);
      }
    }

    // 前回の注入が途中で終わった等でシェルモード（プロンプト `!`）に入ったままの入力欄へ
    // 注入すると、本文がそのままシェルコマンドとして実行される。空入力の Backspace で
    // モード記号を消して通常入力へ戻してから注入する（`!` 始まりの本文は注入時に自分で
    // シェルモードへ入るので、常に通常モードから始めるのが決定的で安全）。
    await this.exitShellMode(name);
    const beforeTyping = await this.captureVisibleScreenAnsiOrNull(name);
    rejectDraftBlockedChat(beforeTyping);
    rejectClaudeAccountDialog(beforeTyping);
    rejectRemoteControlStartup(beforeTyping);
    if (starting) {
      requireClaudeStartupComposer(beforeTyping);
      deferIfStopping(options);
      if (this.store.get(name)?.claudeLaunchId !== launchId) throw new ChatInjectionDeferredError();
    }
    if (options.isSessionCurrent?.() === false) throw new ChatInjectionDeferredError();
    // Remote Control 切断直後の limbo では typed 入力が入力欄に一切入らず破棄される
    // （実測 2026-07-28: 通常メッセージが本文ごと消失し、旧実装は「入力欄に残っていない
    // = 送信成立」と誤判定して配送済みレシートを発行 → silent loss）。本文が入力欄へ
    // 反映されたことを検証する。CLI の読み取り・描画が止まっていると、画面は空のままでも
    // PTY に本文が残っている。「空だから消せた」として打ち直すと、後から全部が連結して入る
    // （2026-11-16 実機: 17 字の本文が 3 回ぶんの 51 字として残った）。本文は 1 回だけ打ち、
    // 注入全体の検証予算内で反映を待つ。回復しなければ throw して明示再送へ倒す。
    // ここから本文を打つ。送信を確かめられるまでは「自分が打った本文」として覚えておく（確かめられないまま
    // 戻ったら、次の送信で入力欄に残っていても消さずに送り出す。例外で抜けたら覚えを消す）。
    const ownInput = new OwnUnsubmittedInput(text);
    this.ownUnsubmittedText.set(name, ownInput);
    try {
      const probe = typedTextProbe(text);
      let typed = probe === null;
      // 本文を打ち終えた時刻（Enter を撃つまでの間隔の起点, submit-fast-verify）。
      let typedAtMs = Date.now();
      if (!typed && typedTextWouldBreak(text) && textIsPasteSafe(text)) {
        // 1 回で打つと壊れる本文は、小分けの括弧付き貼り付けで渡す（long-text-paste）。1 回で打つと
        // CLI が読み取りの境界ごとに貼り付けとして取り込み、入力欄が `[Pasted text #N]` になって
        // 下の反映検証が必ず失敗する（実測 2.1.283: 983 字の送信が 3 回打ち直した末に失敗）。
        const target = await this.paneTarget(name);
        if (target === null) {
          throw await this.missingPaneError(name, ["pane", "send-text", name]);
        }
        const sendRaw = async (payload: string): Promise<void> => {
          const args = ["pane", "send-text", target, payload];
          const result = await this.runnerOf(name)(args);
          if (result.exitCode !== 0) throw new HerdrFailedError(args, result.exitCode, result.stderr, this.herdrSessionOf(name));
        };
        const outcome = await pasteTextInline(text, {
          // 1 つずつ書き込む。まとめて書き込むと、CLI が読み進めるのを待たされる（実測: 8KB を
          // 1 回で書くと入り切るまで 4〜7 秒、20KB は 10 秒でも入り切らない。1 つずつなら 1 秒）。
          paste: async (pieces) => {
            for (const piece of pieces) await sendRaw(`${BRACKETED_PASTE_START}${piece}${BRACKETED_PASTE_END}`);
          },
          capture: () => this.captureVisibleScreenAnsiOrNull(name),
          sendKills: (count) => sendRaw(KILL_LINE_SEQUENCE.repeat(count)),
          pollMs: this.pastedTextPollMs,
          timeoutMs: this.pastedTextTimeoutMs,
          clearDelayMs: this.clearKeyDelayMs,
          clearSettleMs: this.clearSettleMs,
          verifyDeadlineMs: startedAtMs + INJECT_VERIFY_BUDGET_MS,
        });
        if (outcome !== "arrived") {
          // 打つ場合の反映検証と同じ扱い: 残骸を best-effort で掃除してから失敗として返す。
          // 貼り直しはしない（CLI が止まっていただけなら、貼り直した分だけ後から重なって入る）。
          // 後から入る分も消えるよう、画面に映っていなくても C-u を並べておく（アプリの送り直しと連結させない）。
          await this.discardUnreflected(name, text);
          await this.clearInputBox(name);
          throw new HerdrFailedError(
            ["pane", "send-text", name],
            1,
            "pasted text did not reach the input box (RC limbo / ダイアログ表示中 / 入力欄不可視 / CLI の停止のいずれか)",
          );
        }
        typed = true;
        typedAtMs = Date.now();
      }
      if (!typed) {
        await this.sendKeys(name, [text], true);
        typedAtMs = Date.now();
        // 通常は最初の照合で進む。遅れた場合も、本文や C-u を重ねずに読み取りだけを続ける。
        // 起動待ちや本文送出で使った時間を差し引き、送信確定の時間も残す。ただし起動待ちだけで
        // 予算を使い切っても、打ち終えた本文の描画には従来の 1.3 秒を残す（boot-gate は最大 20 秒）。
        typed = await pollUntilTrue(() => this.inputBoxContainsText(name, probe as string), {
          windowMs: Math.min(this.inputVerifyTimeoutMs, Math.max(
            this.submitDelayMs + this.submitVerifyDelayMs,
            startedAtMs + INJECT_VERIFY_BUDGET_MS - Date.now(),
          )),
        });
      }
      if (!typed) {
        // 残骸（自分の投入分）を残したまま throw すると、アプリの明示再送時に冒頭の
        // Enter flush が残骸を独立メッセージとして送ってしまう（幽霊バブル）。
        // best-effort で掃除してから throw する（掃除できない場合もそのまま throw）。
        // 画面に映っていない（CLI の描画が遅れている）本文は、画面を読んで消す `clearInputBox` では消えず、
        // 後から入って送り直しの本文と連結する。先に、映っていなくても消えるよう C-u を並べておく。
        await this.discardUnreflected(name, text);
        await this.clearInputBox(name);
        throw new HerdrFailedError(
          ["pane", "send-text", name],
          1,
          "typed text did not reach the input box (CLI の応答・描画の遅延 / RC limbo / ダイアログ表示中 / 入力欄不可視のいずれか)",
        );
      }
      // 起動直後の TUI は CR を飲みやすいので従来どおり長めに空ける。入力欄の描画を待った場合のほか、
      // 起動から間もない pane（先行起動 session-prewarm した Claude は、入力欄が出た直後に打たれうる）も含める。
      const firstEnterGapMs = inputBox.waited || this.launchedRecently(name)
        ? this.submitDelayMs
        : Math.min(this.submitDelayMs, IDLE_SUBMIT_GAP_MS);
      const submitted = await this.submitTypedText(name, { typedAtMs, firstEnterGapMs }, text, options, ownInput, starting);
      if (submitted !== "submitted") {
        ownInput.injecting = false;
        options.onUnconfirmedSubmit?.();
      } else if (this.ownUnsubmittedText.get(name) === ownInput) {
        this.ownUnsubmittedText.delete(name);
        if (starting && this.store.get(name)?.claudeLaunchId === launchId) this.readyClaudeLaunches.set(name, launchId);
      }
    } catch (error) {
      // 本文を打った後に例外で抜けた（配送不明。herdr CLI の失敗・タイムアウト等）。覚えを残すと、アプリの
      // 明示再送で残りを「自分の本文」として送り出し、続けて打ち直す本文と同じ発話が 2 回届く。覚えを消し、
      // 残りは「今回の本文そのもの」（明示再送）か「それ以外」（別の発話）として扱わせる。
      if (this.ownUnsubmittedText.get(name) === ownInput) this.ownUnsubmittedText.delete(name);
      throw error;
    }
  }

  /** pane を起動してから猶予窓（HERDR_LAUNCH_GRACE_SECONDS）の内か（メタの createdAt 起点。不明は false）。 */
  private launchedRecently(name: string): boolean {
    const createdAt = this.store.get(name)?.createdAt;
    if (createdAt === undefined) return false;
    const elapsed = this.now() - createdAt;
    return elapsed >= 0 && elapsed < HERDR_LAUNCH_GRACE_SECONDS;
  }

  /** CLI のキューに溜まっている発話を今すぐ届ける（chat-send-now, SessionBackend 共通面）。 */
  async sendQueuedNow(name: string, onSent?: () => void): Promise<SendQueuedNowOutcome> {
    return sendQueuedNow({
      capture: () => this.captureVisibleScreenAnsiOrNull(name),
      sendChord: () => this.sendKeys(name, [SEND_NOW_SEQUENCE], true).then(onSent),
      pollMs: this.sendNowPollMs,
      maxPolls: SEND_NOW_MAX_POLLS,
    });
  }

  /**
   * 入力済みの本文を Enter で送信し、成立を確認するまで上限つきで撃ち直す（tmux 側と同型）。
   *
   * 1 回の Enter では送信が成立しない既知の経路:
   * - Ink の再描画中に CR が飲まれる（実測 2026-07-22）。
   * - **不可視文字の確認待ち（2.1.277+）**: 本文にゼロ幅文字などが含まれていると、最初の
   *   Enter は送信せず除去だけ行い「Removed N invisible characters · review and press Enter
   *   to send」を出して入力欄に本文を残す（2.1.278 実測）。
   *
   * @returns 送信成立を確認できたら true。上限まで撃っても確認できなければ false。
   */
  private async submitTypedText(
    name: string,
    timing: { typedAtMs?: number; firstEnterGapMs?: number } = {},
    typedText: string | null = null,
    options: SendTextSubmitOptions = {},
    ownInput?: OwnUnsubmittedInput,
    starting = false,
  ): Promise<SubmitOutcome> {
    const verdicts: string[] = [];
    const report = (outcome: SubmitOutcome): SubmitOutcome => {
      if (verdicts.length > 1 || outcome !== "submitted") options.onSubmitVerdicts?.(verdicts);
      return outcome;
    };
    let stashWasPresent = false;
    for (let attempt = 0; attempt < SUBMIT_ATTEMPT_LIMIT; attempt += 1) {
      // 呼び出し側が成立を確かめた（`/cd` の完了行など）。それ以上 Enter を撃たない（tmux と同じ）。
      if (attempt > 0 && options.confirmSubmitted?.() === true) return report("submitted");
      // **撃つ前に必ずフレームを見る**。ダイアログ表示中・判定不能のまま Enter を撃つと
      // 選択肢を誤操作する（承認ダイアログならファイル書き込みを勝手に承認する）。
      // 「撃つ前に入力欄が空」は送信成立の証拠にならない（本文を打った直後にこれなら、
      // 打鍵が入力欄へ届いていない＝ RC limbo 等）。打ち切らずに Enter は必ず 1 回撃つ
      // （空 composer への Enter は no-op。薄字の提案は実テキストに数えないので送らない）。
      // 最初の Enter は「打ち終えてから」の間隔で待つ（反映の確認に使った時間を二重に待たない,
      // submit-fast-verify）。撃ち直しは従来どおり submitDelayMs 空ける。
      const gapMs = attempt === 0 && timing.typedAtMs !== undefined
        ? Math.max(0, timing.typedAtMs + (timing.firstEnterGapMs ?? this.submitDelayMs) - Date.now())
        : this.submitDelayMs;
      await new Promise((resolve) => setTimeout(resolve, gapMs));
      const beforeScreen = await this.captureVisibleScreenAnsiOrNull(name);
      ownInput?.noteVisible(beforeScreen);
      const before = classifySubmitFrame(beforeScreen);
      const stashed = screenShowsStashedDraft(beforeScreen);
      if (stashWasPresent && before === "pending" && !stashed) return report("unconfirmed");
      stashWasPresent ||= stashed;
      if (before === "dialog") return report("blocked");
      // 打った後に新しく出た確認系ダイアログへも Enter を撃たない（tmux と同じ, session-workdir-change）。
      if (beforeScreen !== null && confirmDialogAppeared(beforeScreen, typedText)) return report("blocked");
      if (starting && !claudeStartupComposerVisible(beforeScreen)) return report("unconfirmed");
      if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined)) {
        const screen = await this.captureVisibleScreenAnsiOrNull(name);
        if (options.isSessionCurrent?.() === false || !opsComposerHasPrompt(screen, typedText, options.opsExpectedPermissionMode)) {
          if (attempt === 0) {
            const owned = typedText === null ? undefined : opsOwnInputText(screen, typedText);
            if (owned !== undefined && options.isSessionCurrent?.() !== false) await this.clearInputBox(name, owned, options.isSessionCurrent);
            throw new ChatInjectionRejectedError(OPS_PERMISSION_CHANGED);
          }
          return report("unconfirmed");
        }
      }
      if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined)) {
        try {
          await this.sendKeys(name, ["Enter"], false, () => {
            if (options.isSessionCurrent?.() === false || options.opsApprovedModelChange?.() === false) return false;
            if (attempt === 0) options.opsBeforeSubmit?.();
            return true;
          });
        } catch (error) {
          if (options.opsApprovedModelChange !== undefined && error instanceof ChatInjectionDeferredError &&
              typedText !== null && options.isSessionCurrent?.() !== false) {
            await this.clearInputBox(name, typedText, options.isSessionCurrent);
          }
          throw error;
        }
      } else if (options.beforeFirstSubmit !== undefined) {
        let confirmedBeforeRetry = false;
        try {
          await this.sendKeys(name, ["Enter"], false, () => {
            if (attempt === 0) options.beforeFirstSubmit?.();
            else confirmedBeforeRetry = options.confirmSubmitted?.() === true;
            return !confirmedBeforeRetry;
          });
        } catch (error) {
          if (confirmedBeforeRetry && error instanceof ChatInjectionDeferredError) return report("submitted");
          throw error;
        }
      } else await this.sendKeys(name, ["Enter"]);
      const after = await settleSubmitVerdict({
        stashWasPresent,
        capture: () => this.captureVisibleScreenAnsiOrNull(name),
        windowMs: this.submitVerifyDelayMs,
        ...(options.confirmSubmitted !== undefined ? { confirmed: options.confirmSubmitted } : {}),
      });
      verdicts.push(after);
      if (after === "submitted") return report("submitted");
      // 撃った**後**にバーが消えたのは、本文が送られてダイアログが開いた場合
      // （RC active 中の `/remote-control` など。実障害 2026-07-28 の誤 Continue はここ）。
      // 送信は成立しているので打ち切る。capture 不能は配送を主張しない。
      if (after === "dialog") return report("submitted");
      if (options.opsApprovedModelChange !== undefined) {
        if (typedText !== null && options.isSessionCurrent?.() !== false) {
          await this.clearInputBox(name, typedText, options.isSessionCurrent);
        }
        return report("unconfirmed");
      }
      // 未知のフレームでは撃ち続けない（従来どおり Enter 1 発で止め、未確定として報告する）。
      if (before === "unknown" || after === "unknown") return report("unconfirmed");
    }
    return report("unconfirmed");
  }

  /**
   * `/login` の OAuth コードをコード入力欄へ渡して確定する（login_code_send）。
   * コード入力待ちの画面（`Paste code here if prompted >`）でなければ何も送らず throw する
   * （通常入力欄へコードが本文として流れるのを防ぐ）。本文→CR は sendTextSubmit と同じ
   * 間隔で送り、CR が飲まれてコード欄が残っていれば 1 回だけ CR を再送する
   * （成功=入力欄復帰・失敗=`Press Enter to retry` のどちらでもコード欄は消える）。
   */
  async sendLoginCode(name: string, code: string): Promise<void> {
    // 判定窓は chat 側の門番（captureDialogWindow）と揃える（同じ画面で片方だけ拒否しない）。
    await submitLoginCode(code, {
      capture: () => this.captureDialogWindow(name),
      sendLiteral: (text) => this.sendKeys(name, [text], true),
      sendEnter: () => this.sendKeys(name, ["Enter"]),
      sendClear: () => this.sendKeys(name, [KILL_LINE_SEQUENCE], true),
      delayMs: this.submitDelayMs,
      pollMs: this.loginPollMs,
      settleMs: this.loginSettleMs,
    });
  }

  /**
   * 入力欄に probe テキストが反映されているか。
   * ペイン履歴の同文エコー（同一メッセージの再送時など）を誤って「入力済み」と
   * 判定しないよう、走査範囲を入力欄（末尾の罫線に挟まれた領域）に限定する。
   * 判定不能は false。
   */
  private async inputBoxContainsText(name: string, probe: string): Promise<boolean> {
    try {
      // ANSI で取り、薄字プロンプト提案/プレースホルダーを実テキストと数えない
      // （提案が probe を含むと偽陽性で「反映済み」→ 空入力+提案への Enter で提案を
      //   送信していた, prompt-suggestion-chip / 2026-09-04 レビュー指摘）。
      const realText = inputBoxRealText(await this.captureVisibleScreenAnsi(name));
      return realText !== null && inputBoxTextIncludesProbe(realText, probe);
    } catch {
      return false;
    }
  }

  /** 打ったのに入力欄に映らなかった本文を、後から入っても消えるようにする（`discardUnreflectedText`）。失敗は無視する。 */
  private async discardUnreflected(name: string, text: string): Promise<void> {
    try {
      await discardUnreflectedText(text, {
        capture: () => this.captureVisibleScreenAnsiOrNull(name),
        sendKills: (count) => this.sendKeys(name, [KILL_LINE_SEQUENCE.repeat(count)], true),
      });
    } catch {
      // best-effort（続く clearInputBox と throw に任せる）
    }
  }

  /**
   * 入力欄を空にする（新しい送信前の残存の始末／throw 前の残骸掃除）。
   * C-u(kill-line) のみを繰り返す（実測: 2N-1 回で必ず空になる。Backspace は本文の
   * 実文字を削るため使わない）。空にできたら true。次の場合は false を返し、呼び出し側は
   * 新しい本文を打つのを諦める:
   * - 選択/承認ダイアログ表示中（本文側の罫線を入力欄と誤認して C-u を撃ち込むと
   *   既存の誤 Esc/誤 Continue と同型の実害になるため、書き込み自体をしない）
   * - 入力欄が見えない（罫線が窓外・描画崩れ・capture 失敗）
   * - 上限回数で空にならない（1回150ms×15回=2.25s。iOS の chat_send ACK 予算 18s の
   *   内側で速やかに諦めて明示再送へ倒す）
   *
   * トレードオフ（意図的な設計判断）: 中断直後に claude が本文を composer へ書き戻す
   * タイミングと重なると、そのテキストも C-u で消える（receipt なしの破棄）。
   * 新しい送信前のクリアを省くと「本文連結」という別のデータ破損になるため、注入経路では
   * 「重複より欠落」を選ぶ（残存の主経路は sendTextSubmit 冒頭の身元判定 — 記録済みの
   * 発話は破棄 / それ以外は Enter flush — が先に守る。restored-prompt-discard）。
   */
  async clearInputBox(name: string, owned?: string, isCurrent?: () => boolean): Promise<boolean> {
    try {
      const captureText = async (): Promise<string | null> => {
        const screen = await this.captureVisibleScreenAnsi(name);
        // 反映を待つ間や、先の選択フッター確認の直後に承認・確認画面へ切り替わりうる。
        // 実際に消す文字を読むのと同じ画面で判定する（選択フッターだけではツール承認や
        // `Enter to confirm` / 複数 MCP の承認を拾えず、選択肢へ C-u を連打していた）。
        if (classifySubmitFrame(screen) === "dialog" || screenShowsConfirmDialogFooter(screen) ||
          planApprovalDialogVisible(screen)) return null;
        return inputBoxRealText(screen);
      };
      let first: string | null = null;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        // ダイアログ判定は selectionDialogVisible（末尾30行窓）に揃える。全画面を
        // 走査すると、チャット本文に残る閉じたダイアログの転写（「Enter to select」行）を
        // 誤検出して、クリアできる場面でも常に諦めてしまう（08-03 の窓設計と同じ理由）。
        if (await this.selectionDialogVisible(name)) return false;
        // 薄字プロンプト提案は「実テキスト無し」= 空扱い（C-u で消えないのに非空判定して
        // 15 回撃ち込み失敗へ退化するのを塞ぐ, prompt-suggestion-chip）。null = 入力欄不明。
        const realText = await captureText();
        if (realText === null || isCurrent?.() === false ||
          (owned !== undefined && !owned.startsWith(normalizeForTextMatch(realText)))) return false;
        if (realText.replace(/\s+/g, "").length === 0) return true;
        first ??= realText;
        await this.sendKeys(name, [KILL_LINE_SEQUENCE], true, isCurrent);
        await new Promise((resolve) => setTimeout(resolve, this.clearKeyDelayMs));
      }
      // 上限到達時も最後の C-u の結果は未観測なので、最終状態を見てから判定する。
      const realText = await captureText();
      if (realText === null) return false;
      if (realText.replace(/\s+/g, "").length === 0) return true;
      // 消えてはいるが行が多い（9 行以上の本文は 15 回では消し切れない）。進んでいる限り続ける。
      // 1 字も消えていない残存（C-u の効かない中身）には、これ以上打たない。
      // ダイアログが出ていたら `clearTypedInput` が 1 キーも打たない（フレームを確かめてから打つ）。
      if (realText === first) return false;
      return await clearTypedInput(CLEAR_UNKNOWN_INPUT_BOUND, {
        capture: () => this.captureVisibleScreenAnsiOrNull(name),
        sendKills: (count) => this.sendKeys(name, [KILL_LINE_SEQUENCE.repeat(count)], true),
        clearDelayMs: this.clearKeyDelayMs,
        clearSettleMs: this.clearSettleMs,
      });
    } catch {
      return false;
    }
  }

  /**
   * 入力欄がシェルモード（プロンプト `!`）なら Backspace でモード記号を消し、通常入力へ戻す。
   * 本文が残っている状態では呼ばない（呼び出し元が Enter で送信し切ってから使う）。
   *
   * 判定不能・herdr エラーは no-op（fail-open）。pane 不在などの実エラーはここで throw せず、
   * 続く本文注入の `send-text` 失敗として顕在化させる（この補助操作のエラーを表に出すと
   * 「送信できない」原因が Backspace 送出の失敗に見えてしまう）。
   */
  private async exitShellMode(name: string): Promise<void> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const box = extractClaudeInputBox(await this.captureVisibleScreen(name));
        if (!inputBoxIsShellMode(box) || (box?.text.length ?? 0) > 0) return;
        await this.sendKeys(name, ["Backspace"]);
        await new Promise((resolve) => setTimeout(resolve, this.submitVerifyDelayMs));
      }
    } catch {
      // no-op（fail-open）
    }
  }

  /**
   * claude TUI の選択ダイアログ（`Enter to select` フッター）が表示中か。判定不能は false。
   *
   * 窓は入力欄判定より狭い 30 行に据え置く（ダイアログのフッターは画面最下部にあるので
   * 広げる必要が無い一方、閉じたダイアログの転写が viewport に残っていると誤検出し、
   * 不要な Esc で入力欄の打ちかけを「送信されないまま」消してしまう）。
   */
  private async selectionDialogVisible(name: string): Promise<boolean> {
    const window = await this.captureDialogWindow(name);
    return window !== null && screenHasSelectionFooter(window);
  }

  /** ダイアログ判定用の末尾 30 行窓（capture 失敗=判定不能は null）。 */
  private async captureDialogWindow(name: string): Promise<string | null> {
    try {
      return await this.capturePane(name, { lines: 30 });
    } catch {
      return null;
    }
  }

  /**
   * claude TUI の入力準備完了（herdr の agent 検出が unknown を抜ける）を待つ。
   * 0.7.5 で `agent get <name>` は常に agent_not_found（レジストリが herdr 自動検出のみで
   * セッション名を知らない）になり、旧実装は毎送信 10s のタイムアウト空回りになっていた
   * （実機FB 2026-07-30: 送信後の pending / ライブビュー点灯が遅い）。pane を解決して
   * `pane get` の agent_status を読む。pane 不在は即 fail-open（後続 sendKeys が
   * pane not found で正しく失敗する）。
   */
  private async waitForAgentReady(name: string, options: SendTextSubmitOptions = {}): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    for (;;) {
      // 待っている間に hub が終了の準備に入ったら、1 キーも打たずに見送る（最大 10 秒待たない）。
      deferIfStopping(options);
      try {
        const target = await this.paneTarget(name);
        if (target === null) return;
        const result = await this.runnerOf(name)(["pane", "get", target]);
        if (result.exitCode === 0) {
          const status = parseHerdrPaneAgentStatus(result.stdout);
          if (status !== null && status !== "unknown") return;
        }
      } catch {
        return; // herdr 不在等は fail-open（呼び出し側の送出エラーで顕在化させる）
      }
      if (Date.now() > deadline) return; // タイムアウトも fail-open
      await new Promise((resolve) => setTimeout(resolve, this.readyPollMs));
    }
  }

  /**
   * claude TUI の入力欄（composer）が描画されるまで待つ（boot-gate）。
   * `waitForAgentReady` は claude プロセスの起動（herdr の agent 検出）を見るだけで、TUI が
   * 入力欄を描くまでの窓（起動バナー／初期シェルのエコーだけの画面）は通過してしまう。
   * 入力欄の罫線が見えるか、後続の門番が扱う画面（`/login` フロー・選択ダイアログ）に
   * なったら true。capture 不能は fail-open（後続の判定・送出エラーで顕在化させる）。
   * 上限まで現れなければ "timeout"（呼び出し側は 1 キーも打たずに throw する）。
   * fullscreen 表示で上へスクロールされて入力欄・ダイアログが画面外にあるだけなら、最新位置へ
   * 戻すキーを送って待ち続ける（実機 2026-10-21: 設問を出したまま上へスクロールされた会話への送信が
   * 20 秒待って「入力欄不可視」で失敗した）。戻すキーは入力欄の下書きも選択肢も動かさない。
   */
  private async waitForInputBoxRendered(
    name: string, cancelHiddenDialog: boolean, options: SendTextSubmitOptions = {},
  ): Promise<{
    state: "ready" | "timeout" | "scrolled" | "escaped-unconfirmed";
    hiddenDialogCancelled: boolean;
    /** 入力欄が現れるのを待った（=起動直後の TUI。Enter を撃つ間隔を長めに取る, submit-fast-verify）。 */
    waited: boolean;
  }> {
    const deadline = Date.now() + this.inputBoxReadyTimeoutMs;
    let revealTried = false;
    let hiddenDialogCancelled = false;
    let waited = false;
    for (;;) {
      // 待っている間に hub が終了の準備に入ったら見送る（最大 20 秒待たない）。隠れたダイアログを閉じた
      // 後なら、その事実を先に伝える（伝え漏れると hub が閉じた設問を再提示する）。
      if (options.mayStartTyping?.() === false) {
        if (hiddenDialogCancelled) options.onChoiceDialogCancelled?.();
        throw new ChatInjectionDeferredError();
      }
      const window = await this.captureDialogWindow(name);
      // 読めなければ従来どおり進める（fail-open）。ただし隠れた画面へキーを送った後は、何が起きたか
      // 確かめられないので打たない（隠れた設問ダイアログへ本文が入ると選択肢が動く）。
      if (window === null) return { state: revealTried ? "scrolled" : "ready", hiddenDialogCancelled, waited };
      rejectDraftBlockedChat(window);
      // スクロールで隠れた画面は、本文に罫線だけの行（図・区切り線）があると入力欄の罫線と取り違える。
      // 隠れている間は入力欄が見えたと扱わない。最新位置へ戻すか、答えずに送る送信なら隠れた
      // ダイアログを Esc で閉じる（1 回だけ試す。どちらもできなければ打たずに失敗）。
      if (claudeAccountDialogVisible(window)) return { state: "ready", hiddenDialogCancelled, waited };
      if (screenScrolledAwayHidingBottom(window)) {
        if (revealTried) return { state: "scrolled", hiddenDialogCancelled, waited };
        revealTried = true;
        const revealed = await revealHiddenBottom({
          capture: () => this.captureDialogWindow(name),
          sendJump: () => this.sendKeys(name, [JUMP_TO_LATEST_SEQUENCE], true),
          sendEscape: () => this.sendKeys(name, ["Escape"]),
          jumpAllowed: this.scrollBottomKeyAvailable(),
          cancelHiddenDialog,
          settleMs: this.jumpSettleMs,
          maxReads: JUMP_SETTLE_READS,
        });
        if (revealed.outcome === "stuck") return { state: "scrolled", hiddenDialogCancelled, waited };
        if (revealed.outcome === "escaped-unconfirmed") return { state: "escaped-unconfirmed", hiddenDialogCancelled: true, waited };
        if (revealed.outcome === "dialog-cancelled") hiddenDialogCancelled = true;
        continue;
      }
      if (claudeInputBoxRendered(window)) return { state: "ready", hiddenDialogCancelled, waited };
      // 確認系ダイアログ（`Enter to confirm`）も入力欄を待たずに次の判定へ進め、本文を打たずに断る（tmux と同じ扱い,
      // session-workdir-change。待つと 20 秒後に「入力欄が出ない」で失敗し、その間ほかの送信も詰まる）。
      // 承認の確認（`Esc to cancel · Tab to amend`。番号を隠した `❯ No / Yes` の本人だけが答えられる確認も同じ。
      // 実機 2026-12-03: hook の許可を受け付けずに端末へ残り、確認が出ている間の送信がどれも 20 秒待ってから
      // 「入力欄不可視」で失敗した）と、ほかの会話からのメッセージの保留の確認も、送信前のフレーム判定
      // （`classifySubmitFrame` の dialog）に任せる。そこで本文を 1 キーも打たずに断る。
      if (screenInLoginFlow(window) || screenHasSelectionFooter(window) || screenShowsConfirmDialogFooter(window) ||
        planApprovalDialogVisible(window) || screenShowsHeldMessageDialog(window) ||
        classifySubmitFrame(window) === "dialog") {
        return { state: "ready", hiddenDialogCancelled, waited };
      }
      if (Date.now() >= deadline) return { state: "timeout", hiddenDialogCancelled, waited };
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, this.readyPollMs));
    }
  }


  /**
   * 入力欄の未送信「実テキスト」（faint の提案/プレースホルダーを除く）。判定不能は ""
   * （= 残存なし扱い。inputBoxHasPendingText と同じ fail-open）。
   */
  private async inputBoxPendingText(name: string): Promise<string> {
    try {
      const ansiScreen = await this.captureVisibleScreenAnsi(name);
      if (!inputBoxHasRealPendingText(ansiScreen)) return "";
      return inputBoxRealText(ansiScreen) ?? "";
    } catch {
      return "";
    }
  }

  /** 入力欄判定用に viewport 全体を ANSI 付きで取る（faint 属性で提案/プレースホルダーを見分ける）。 */
  private async captureVisibleScreenAnsi(name: string): Promise<string> {
    validateSessionName(name);
    return this.withPaneIo(name, "read", true, (run) =>
      this.readPane(run, ["--source", "visible", "--format", "ansi"]),
    );
  }

  /** 判定不能（capture 失敗）を null で返す ANSI キャプチャ（送信確定ループ用）。 */
  private async captureVisibleScreenAnsiOrNull(name: string): Promise<string | null> {
    try {
      return await this.captureVisibleScreenAnsi(name);
    } catch {
      return null;
    }
  }

  /** SessionBackend: プロンプト提案抽出用の viewport ANSI キャプチャ。 */
  captureVisibleAnsi(name: string): Promise<string> {
    return this.captureVisibleScreenAnsi(name);
  }

  async capturePaneControl(name: string): Promise<PaneControlCapture | null> {
    const meta = this.store.get(name);
    const agent = paneControlAgent(meta, name);
    if (meta === null || agent === null || meta.backend !== "herdr") return null;
    const herdrSession = herdrSessionOfMeta(meta);
    const run = this.paneControlRunnerFor(herdrSession);
    const result = await run(["pane", "list"]);
    if (result.exitCode !== 0) return null;
    const panes = parseHerdrPaneList(result.stdout);
    const owned = panes.filter((pane) => meta.herdrTerminalId !== undefined ? pane.terminalId === meta.herdrTerminalId
      : pane.label === name && (meta.herdrPaneId === undefined || pane.paneId === meta.herdrPaneId));
    const [target] = owned;
    if (owned.length !== 1 || target === undefined || !HERDR_PANE_ID_PATTERN.test(target.paneId) ||
      target.terminalId === null || !HERDR_TERMINAL_ID_PATTERN.test(target.terminalId)) return null;
    // herdr の入出力先は pane ID。移動やサーバー再起動で振り直され得るため、read の後にも端末 ID を確認する。
    const pane = target.paneId;
    const readForeground = async () => {
      const foreground = await run(["pane", "process-info", "--pane", pane]);
      if (foreground.exitCode !== 0) return null;
      const info = parseHerdrResult(foreground.stdout)?.["process_info"] as Record<string, unknown> | undefined;
      if (info == null || !Array.isArray(info["foreground_processes"]) || typeof info["shell_pid"] !== "number") return null;
      const agents = info["foreground_processes"].flatMap((item: unknown) => {
        if (typeof item !== "object" || item === null) return [];
        const { pid, name, argv0 } = item as Record<string, unknown>;
        if (typeof pid !== "number" || typeof name !== "string") return [];
        return [{ pid, program: /^\d+(\.\d+)+/.test(name) && typeof argv0 === "string" ? argv0 : name }];
      });
      const foregroundPid = paneControlForeground(agents, agent);
      return foregroundPid === null ? null : { shellPid: info["shell_pid"], foregroundPid };
    };
    const observed = this.paneCursorObserver?.(herdrSession, target.terminalId).catch(() => undefined);
    const foreground = await readForeground();
    if (foreground === null) return null;
    const capture = await run(["pane", "read", pane, "--source", "visible", "--format", "ansi"]);
    if (capture.exitCode !== 0) return null;

    const listed = await run(["pane", "get", pane]);
    const confirmed = listed.exitCode === 0 ? parseHerdrResult(listed.stdout)?.["pane"] as Record<string, unknown> | undefined : undefined;
    if (confirmed == null || confirmed["pane_id"] !== pane || confirmed["terminal_id"] !== target.terminalId ||
      (meta.herdrTerminalId === undefined && confirmed["label"] !== name)) return null;
    const scroll = confirmed["scroll"] as Record<string, unknown> | undefined;
    if (scroll?.["offset_from_bottom"] !== 0 || typeof scroll["viewport_rows"] !== "number") return null;
    const cursor = matchingHerdrCursor(await observed, capture.stdout, scroll["viewport_rows"]);
    const metadata = paneControlMetadataIdentity(meta);
    const terminalId = target.terminalId;
    const unchanged = () => {
      const current = this.store.get(name);
      return current !== null && paneControlMetadataIdentity(current) === metadata;
    };
    if (!unchanged()) return null;
    return {
      identity: JSON.stringify(["herdr", metadata, herdrSession, pane, terminalId, foreground.shellPid, foreground.foregroundPid]),
      screenState: String(scroll["viewport_rows"]),
      ansi: capture.stdout,
      ...(cursor === undefined ? {} : { cursor }),
      send: async (key, active = unchanged, modifiers = 0, repeatCount) => {
        if (!active() || !unchanged()) return false;
        if (repeatCount !== undefined || isExtendedPaneControlKey(key, modifiers)) {
          const input = encodePaneControlKey("herdr", key, modifiers, false, repeatCount);
          if (input === null) throw new UnsupportedPaneControlKeyError();
          const latest = await readForeground();
          if (latest?.shellPid !== foreground.shellPid || latest.foregroundPid !== foreground.foregroundPid) return false;
          return sendHerdrPaneControlInput(run, herdrSession, pane, terminalId, input,
            () => active() && unchanged(), PANE_CONTROL_COMMAND_TIMEOUT_MS);
        }
        // Ink の Enter は CR として送る。pane の引き直しも打鍵の再試行も行わない。
        const response = await run(key === "Enter" ? ["pane", "send-text", pane, ENTER_SEQUENCE]
          : ["pane", "send-keys", pane, key]);
        return response.exitCode === 0;
      },
      input: (text, active) => validPaneControlInput(text)
        ? sendHerdrPaneControlInput(run, herdrSession, pane, terminalId, { text }, () => active() && unchanged(), PANE_CONTROL_COMMAND_TIMEOUT_MS)
        : Promise.resolve(false),
    };
  }

  captureInputPreview(name: string): Promise<ClaudeInputPreview> {
    return captureClaudeInputPreview(name, () => this.captureVisibleAnsi(name), this.ownUnsubmittedText);
  }

  forgetOwnUnsubmittedInput(name: string): void {
    this.readyClaudeLaunches.delete(name);
    this.ownUnsubmittedText.delete(name);
  }

  /**
   * 指定セッションの pane へキー/テキストを送出する。
   * literal はテキスト送出。非 literal は herdr が受理するキー名のみ send-keys、
   * BTab は生 Shift+Tab シーケンス、その他（数字キー等）はテキストとして送る。
   */
  async sendKeys(name: string, keys: string[], literal = false, beforeSend?: () => boolean): Promise<void> {
    validateSessionName(name);
    if (keys.length === 0) return;
    let sent = false;
    await this.withPaneIo(name, "send-keys", false, async (run) => {
      for (const key of keys) {
        let command = "send-text";
        let payload = key;
        if (!literal) {
          // Ink(claude TUI) の submit は CR 必須（send-keys Enter は不認識。上記実測）。
          if (key === "Enter") payload = ENTER_SEQUENCE;
          else if (key === "BTab") payload = SHIFT_TAB_SEQUENCE;
          else if (HERDR_KEY_NAMES.has(key) || /^C-[a-z]$/.test(key)) command = "send-keys";
        }
        if (beforeSend?.() === false) throw new ChatInjectionDeferredError();
        await run(command, [payload]);
        sent = true;
      }
    }, () => !sent);
  }

  /**
   * pane 末尾 N 行を返す（tmux capture-pane 相当。末尾空行は削る）。
   * joinWrappedLines は herdr の recent-unwrapped（折返し結合済み出力リング）を使い、
   * リング未充填の新規 pane では visible（viewport 全行）へフォールバックする。
   */
  async capturePane(name: string, options: CapturePaneOptions = {}): Promise<string> {
    validateSessionName(name);
    const lines = options.lines ?? this.captureLines;
    return this.withPaneIo(name, "read", true, async (run) => {
      if (options.joinWrappedLines ?? false) {
        const joined = await this.readPane(run, ["--source", "recent-unwrapped", "--lines", `${lines}`]);
        // fullscreen の所属確認は viewport 上で描き替わり、recent-unwrapped には前の選択肢が残る。
        // カードの表示と打鍵前の照合は、現在の画面を使う。閉じた直後も古い確認を再表示しない。
        if (joined.length > 0 && !claudeAccountDialogVisible(joined)) return joined;
      }
      const visible = await this.readPane(run, ["--source", "visible"]);
      const all = visible.split("\n");
      return all.slice(Math.max(0, all.length - lines)).join("\n");
    });
  }

  /**
   * 入力欄判定用に **viewport 全体**を取る（末尾 N 行で切らない）。
   *
   * claude TUI の入力欄の最大高さは端末サイズにほぼ比例する（実測 2.1.220:
   * 63 行端末で 26 行 / 120 行端末で 55 行）。固定行数の窓では大きな端末で上罫線が
   * 窓外に出て入力欄を見失い、本文を 3 回重ね打ちして送信失敗する。窓を広く取っても
   * `extractClaudeInputBox` は罫線で入力欄を切り出すので過検出にはならない。
   * `--source visible` は viewport 全行を返す（`--lines` は無視される）。
   */
  private async captureVisibleScreen(name: string): Promise<string> {
    validateSessionName(name);
    return this.withPaneIo(name, "read", true, (run) => this.readPane(run, ["--source", "visible"]));
  }

  private async readPane(run: PaneIoRunner, sourceArgs: string[]): Promise<string> {
    const lines = (await run("read", sourceArgs)).split("\n");
    while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  /**
   * 専用セッション `tailii` の server を pane ゼロのときだけ停止する（reaper の空サーバー回収）。
   * tmux server の「セッションゼロで自動終了」に対応する挙動。launch 側に ensure（不在なら
   * detached 起動）があるため、停止しても次のセッション起動で自動復帰する。
   * ユーザーが tailii セッション内に手動 pane を作っていた場合は停止しない（pane 総数で判定）。
   * herdr の既定セッションや利用者が名前を付けたセッションは利用者自身も使うので止めない
   * （herdr-session-setting）。
   */
  async stopServerIfEmpty(): Promise<void> {
    const runner = this.runnerFor(HERDR_TAILII_SESSION);
    try {
      const result = await runner(["pane", "list"]);
      if (result.exitCode !== 0) return; // server 不在/不通 = 何もしない
      if (parseHerdrPaneList(result.stdout).length > 0) return;
      await runner(["server", "stop"]);
      this.invalidatePaneListing(HERDR_TAILII_SESSION);
    } catch {
      // ENOENT 等（未導入環境）は無視。
    }
  }

  /**
   * 入出力先の pane が見つからなかったときのエラー。`pane list` 自体が旧サーバーとの非互換
   * （`protocol_mismatch`）で失敗していたなら、「pane が無い」ではなく更新の案内を返す
   * （livePanes は失敗を空集合として握るため、そのままだと送信失敗が `pane not found` に化ける）。
   * 見つからなかった後だけ 1 回追加で問い合わせるので、正常時の経路は増えない。
   */
  private async missingPaneError(name: string, args: string[]): Promise<HerdrFailedError> {
    const herdrSession = this.herdrSessionOf(name);
    const { mismatch } = await this.paneListing(herdrSession);
    return mismatch ?? new HerdrFailedError(args, 1, "pane not found");
  }

  /**
   * 生存 pane の一覧。取得できなかった場合は null（「0 件」と区別する）。
   * server が動いていない（`server_not_running`）のは「0 件」と確定できる: 会話ごとに herdr セッションが
   * 分かれたので、使わなくなった `tailii` の server が止まっているだけで全体を取得不能にしない。
   */
  private async livePanesOrNull(herdrSession: string): Promise<HerdrPane[] | null> {
    return (await this.paneListing(herdrSession)).panes;
  }

  private invalidatePaneListing(herdrSession: string): void {
    this.paneSnapshots.delete(herdrSession);
    // 無効化前に始まった問い合わせが戻ってきても、古い pane 一覧を控え直さない。
    this.pendingPaneLists.delete(herdrSession);
  }

  private paneListing(herdrSession: string, { allowCache = true } = {}): Promise<PaneListing> {
    const pending = this.pendingPaneLists.get(herdrSession);
    // キー送信は、操作前に始まった問い合わせの結果も使わない。
    if (allowCache && pending !== undefined) return pending;

    this.paneSnapshots.delete(herdrSession);
    const expiresAt = performance.now() + PANE_LIST_TTL_MS;
    const request = this.requestPaneList(herdrSession).then((listing) => {
      if (this.pendingPaneLists.get(herdrSession) === request) {
        this.pendingPaneLists.delete(herdrSession);
        if (listing.panes?.length && performance.now() < expiresAt) {
          this.paneSnapshots.set(herdrSession, { panes: listing.panes, expiresAt });
        }
      }
      return listing;
    });
    this.pendingPaneLists.set(herdrSession, request);
    return request;
  }

  private async requestPaneList(herdrSession: string): Promise<PaneListing> {
    const args = ["pane", "list"];
    try {
      const result = await this.runnerFor(herdrSession)(args);
      if (result.exitCode !== 0) {
        const code = herdrErrorCode(result.stderr) ?? herdrErrorCode(result.stdout);
        if (code === "protocol_mismatch") {
          const output = herdrErrorCode(result.stderr) === code ? result.stderr : result.stdout;
          return { panes: null, mismatch: new HerdrFailedError(args, result.exitCode, output, herdrSession) };
        }
        return { panes: code === "server_not_running" ? [] : null };
      }
      return { panes: parseHerdrPaneList(result.stdout) };
    } catch {
      return { panes: null };
    }
  }

  /** 生存 pane の一覧。herdr server 未起動などの失敗は空集合として扱う（tmux `ls` と同じ流儀）。 */
  private async livePanes(herdrSession: string): Promise<HerdrPane[]> {
    return (await this.livePanesOrNull(herdrSession)) ?? [];
  }

  /** 会話を収容している herdr セッション名（メタの `herdrSession`。未記録は `tailii`）。 */
  private herdrSessionOf(name: string): string {
    return herdrSessionOfMeta(this.store.get(name));
  }

  /** 会話を収容している herdr セッションへ向けた runner。 */
  private runnerOf(name: string): HerdrCommandRunner {
    return this.runnerFor(this.herdrSessionOf(name));
  }

  /** セッション名の現存 pane を解決する（記録済み pane ID 優先、無ければ label 一致）。 */
  private async findPane(name: string, meta = this.store.get(name)): Promise<HerdrPane | null> {
    const herdrSession = herdrSessionOfMeta(meta);
    return this.resolvePane(await this.livePanes(herdrSession), name, meta);
  }

  private resolvePane(panes: HerdrPane[], name: string, meta: SessionMeta | null): HerdrPane | null {
    return resolveHerdrSessionPane(
      panes,
      name,
      meta?.herdrPaneId,
      // 3. の判定でだけ該当 1 件を読む（ライブビュー更新で 250ms ごとに呼ばれるので
      // メタ全件は読まない）。名前の一致まで見るのは、大文字小文字を区別しない FS で
      // `S-B` が `s-b.json` を読んでも別名扱いにし、listFromPanes（中身の名前で判定）と揃えるため。
      (label) => this.store.get(label)?.name === label,
      { terminalId: meta?.herdrTerminalId, herdrSession: herdrSessionOfMeta(meta) },
    );
  }

  /**
   * 入出力先はメタの所属セッション内で、端末 ID とラベルを確かめてから使う。
   * pane が消えていたと確定した場合だけ引き直す。送信済みのキーを含む操作は打ち直さない。
   */
  private async withPaneIo<T>(
    name: string,
    command: string,
    useCachedListing: boolean,
    operation: (run: PaneIoRunner) => Promise<T>,
    canRetry: () => boolean = () => true,
  ): Promise<T> {
    const meta = this.store.get(name);
    const herdrSession = herdrSessionOfMeta(meta);
    const missing = () => new HerdrFailedError(["pane", command, name], 1, "pane not found");
    const runner = this.runnerFor(herdrSession);
    const runOn = (paneId: string): Promise<T> => operation(async (subcommand, payload) => {
      const args = ["pane", subcommand, paneId, ...payload];
      const result = await runner(args);
      if (result.exitCode !== 0) {
        const output = result.stderr.trim() === "" && herdrErrorCode(result.stdout) !== null
          ? result.stdout : result.stderr;
        const code = herdrErrorCode(output);
        if (code === "pane_not_found" || code === "server_not_running" || code === "protocol_mismatch") {
          this.invalidatePaneListing(herdrSession);
        }
        throw new HerdrFailedError(args, result.exitCode, output, herdrSession);
      }
      return result.stdout;
    });
    const resolveLive = async (): Promise<HerdrPane> => {
      const { panes, mismatch } = await this.paneListing(herdrSession, { allowCache: useCachedListing });
      const current = this.store.get(name);
      if (herdrSessionOfMeta(current) !== herdrSession) throw missing();
      const pane = this.resolvePane(panes ?? [], name, current);
      if (pane === null) throw mismatch ?? missing();
      return pane;
    };

    const snapshot = useCachedListing ? this.paneSnapshots.get(herdrSession) : undefined;
    // pane ID は再利用され得るため、記録 ID を単独で使わず、直近の一覧に対して毎回照合する。
    // 期限内に移動・再起動があれば一覧が古くなり得る。キー送信は常に現時点の一覧を取り直す。
    const cached = meta?.herdrPaneId !== undefined && snapshot !== undefined && performance.now() < snapshot.expiresAt
      ? this.resolvePane(snapshot.panes, name, meta) : null;
    // ID が動いた pane は、名前だけの一致を控えた一覧から使わず、端末 ID も一致する場合に限り再利用する。
    const target = cached !== null &&
      (cached.paneId === meta?.herdrPaneId || cached.terminalId === meta?.herdrTerminalId)
      ? cached : await resolveLive();
    try {
      return await runOn(target.paneId);
    } catch (error) {
      if (!(error instanceof HerdrFailedError) || error.exitCode !== 1 ||
        herdrErrorCode(error.stderr) !== "pane_not_found") throw error;
      if (!canRetry()) throw error;
      // label で解決できても端末の持ち主が変わったとは限らない。メタは書き換えず、一覧だけ更新する。
      const refreshed = await resolveLive();
      if (refreshed.paneId === target.paneId) throw error;
      return runOn(refreshed.paneId);
    }
  }

  /** 入出力 target の pane ID（現存しなければ null）。 */
  private async paneTarget(name: string): Promise<string | null> {
    return (await this.findPane(name))?.paneId ?? null;
  }
}
