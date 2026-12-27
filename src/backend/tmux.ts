import { parsePermissionMode } from "../shared/permissionMode.js";
import { isOpsNormalPermissionMode, opsTerminalPromptSafe, OPS_ANY_PERMISSION_MODE, OPS_LITERAL_REQUIRED, OPS_PERMISSION_CHANGED } from "../ops/chatSafety.js";
// tmux.ts
// tailii (TS host) — tmux セッションの list / reattach / kill / send-keys / capture-pane
// Swift 版 TmuxSessionManager.swift の移植。
// 生存集合は `tmux ls -F '#{session_name}'`、cwd は SessionMetadataStore を権威とする。

import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { execFileActive } from "../shared/execActive.js";
import { conversationPath, findCommand } from "../shared/executablePath.js";
import { defaultCodexAppServerProcessControl } from "../codex/codexAppServerProcess.js";
import { PROTOCOL_V1, validPaneControlInput, type ControlMessage, type SessionInfo } from "../protocol.js";
import { SessionMetadataStore, validateSessionName } from "../sessions/sessionMetadataStore.js";
import { normalizeForTextMatch, stripInvisibleForComparison } from "../shared/invisibleText.js";
import { unwrapPastedContent } from "../shared/pastedContent.js";
import { scrollBottomKeyIsDefault } from "../shared/claudeKeybindings.js";
import { screenShowsHeldMessageDialog } from "../shared/heldPeerMessage.js";
import { claudeAccountDialogVisible } from "../shared/claudeAccountDialog.js";
import { parseQuestionAskFrame } from "../shared/questionAskFrame.js";
import {
  ENTER_TO_CONFIRM, ENTER_TO_SELECT, ESC_TO_CANCEL, isClaudeApprovalFooterLine, isClaudeSelectionFooterLine,
} from "../shared/claudeDialogFooter.js";
import { parseUsageLimitWait } from "../shared/usageLimitWait.js";
import { isTerminalShellName } from "../terminal/terminalShellName.js";
import { exactTmuxSession } from "../terminal/tmuxControl.js";
import { readTtyForegroundProcesses } from "../terminal/tmuxTerminal.js";
import { parseTmuxStatus, reportedTmuxCursor, TMUX_STATUS_FORMAT } from "../terminal/tmuxScreen.js";
import {
  PANE_CONTROL_COMMAND_TIMEOUT_MS, UnsupportedPaneControlKeyError, isExtendedPaneControlKey, paneControlAgent, paneControlForeground, paneControlMetadataIdentity,
  paneControlTmuxKeyCommand, type PaneControlCapture,
} from "./paneControl.js";

/** tmux コマンド 1 回分の実行結果。 */
export interface TmuxCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** tmux コマンド実行の注入可能な抽象（テストはモックを注入する）。 */
export type TmuxCommandRunner = (args: string[], input?: string) => Promise<TmuxCommandResult>;

/** tmux が入っているか。 */
export const tmuxInstalled = (): boolean => findCommand("tmux", conversationPath()) !== null;

/** 起動する tmux。入っていなければ名前だけを返す（起動は ENOENT で失敗する）。 */
export function defaultTmuxPath(searchPath: string = conversationPath()): string {
  return findCommand("tmux", searchPath) ?? "tmux";
}

/** ふだんの呼び出しがつなぐサーバーの socket（tmux の中で動いていれば、その tmux）。 */
export function tmuxSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["TMUX"]?.split(",")[0] || path.join(env["TMUX_TMPDIR"] || "/tmp", `tmux-${process.getuid?.() ?? 0}`, "default");
}

/** pane_current_command がこの集合なら、Claude 本体は終了してシェルだけが残っている。 */
const SHELL_COMMANDS = new Set(["zsh", "bash", "sh", "dash", "fish", "tcsh", "csh", "ksh", "login"]);

/** tmux の pane_current_command がエージェント実行中に見えるか。空文字は判定不能なので安全側。 */
export function paneCommandLooksLikeAgent(command: string): boolean {
  const normalized = command.trim().toLowerCase();
  return normalized.length === 0 || !SHELL_COMMANDS.has(normalized);
}

export interface CapturePaneOptions {
  /** 取得する末尾行数。未指定なら manager 既定値。 */
  lines?: number;
  /** 折り返し行を結合する（tmux capture-pane -J）。 */
  joinWrappedLines?: boolean;
}

/**
 * claude TUI 入力欄の先頭に付くモード記号。
 * - `❯`(276F) / `›`(203A): 通常入力
 * - `!`: シェルモード（空入力の先頭 `!` が記号として吸われ、本文には残らない）
 *
 * 実測 2.1.220: `#` はモード記号ではなく本文の一部（`❯ #メモ` と描画される）。
 */
const INPUT_PROMPT_SIGILS = ["❯", "›", "!"] as const;

/** claude TUI 入力欄の状態（プロンプト記号と未送信本文）。 */
export interface ClaudeInputBox {
  /** 先頭のモード記号。記号なしで本文だけの行なら空文字。 */
  prompt: string;
  /** 未送信本文（記号と前後空白を除いたもの）。空なら入力欄は空。 */
  text: string;
}

/** 入力欄がシェルモード（プロンプトが `!`）か。 */
export function inputBoxIsShellMode(box: ClaudeInputBox | null): boolean {
  return box?.prompt === "!";
}

/**
 * 行（trim 済み）が水平罫線（`────…`）か。タイトルの埋まった罫線は、行末にも罫線が 2 個以上
 * 続くものだけを認める（以前の版の形 `──── <タイトル> ──`）。**変更前から同じ規則。広げない**:
 * 行末の罫線 1 個を認めると、入力欄の下に出る statusLine の行（`  ───── haiku │ main ─`）を
 * 枠と読む。
 */
function isInputBoxRuleLine(line: string): boolean {
  const scalars = [...line];
  if (scalars.length < 3) return false;
  let leading = 0;
  for (const ch of scalars) {
    if (ch === "─" || ch === "━") leading += 1;
    else break;
  }
  if (leading === scalars.length) return true;
  if (leading < 3) return false;
  let trailing = 0;
  for (const ch of [...scalars].reverse()) {
    if (ch === "─" || ch === "━") trailing += 1;
    else break;
  }
  return trailing >= 2;
}

/** 行が、行頭（0 桁目）から行末まで罫線だけか（入力欄の下の枠）。 */
function isPureFrameLine(rawLine: string): boolean {
  return /^[─━]{3,}\s*$/u.test(rawLine);
}

/**
 * 入力欄の枠（上下 2 本の水平罫線）の位置。`lines` は trim していない行（SGR は除去済み）。
 *
 * 探す順:
 * 1. 下の枠からプロンプトの行まで辿り、そのすぐ上の行を上の枠にする（`findFrameAbovePrompt`）。
 *    入力欄の形そのものを辿るので、入力欄の中の罫線だけの行・履歴の罫線・上の枠に埋まった
 *    タイトルに左右されない
 * 2. 1 で辿れない画面（tmux の画面が崩れて下の枠が消えた・字下げされた写しなど）は、
 *    **変更前と同じ規則**: trim した行を `isInputBoxRuleLine` で探し、末尾側の 2 本を枠にする
 *
 * 1 と 2 の間に「行頭から罫線が 3 個以上続く行 2 本」を探す段を置いていたが、取り除いた。
 * 履歴に見えている行頭からの罫線を枠と取り違える（スラッシュコマンドの控えは、折り返した
 * 続きの行が字下げされない。実測 2.1.285: `/rename <長い名前> ─────── tail` の控えの 2 行目が
 * `─────── tail`）。タイトルの長い会話と、画面が崩れて下の枠が消えた tmux の pane で、空の
 * 入力欄を「履歴が残っている」と読み、その行が画面の外へ流れるまで送信がすべて拒否された
 * （どちらも変更前は届いていた）。1 で辿れない画面の読み方は、変更前から変えない。
 */
function findInputBoxFrame(lines: string[]): { top: number; bottom: number } | null {
  const framed = findFrameAbovePrompt(lines);
  if (framed !== null) return framed;
  let bottom = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isInputBoxRuleLine((lines[index] ?? "").trim())) {
      bottom = index;
      break;
    }
  }
  for (let index = bottom - 1; index >= 0; index -= 1) {
    if (isInputBoxRuleLine((lines[index] ?? "").trim())) return { top: index, bottom };
  }
  return null;
}

/**
 * 行が、スクロールした入力欄の上の枠か（`─── ↑ 31 more ───── 会話のタイトル ─`。2.1.326 以降）。タイトルの後ろの罫線は 1 個だけ
 * なので `isInputBoxRuleLine` では枠と読めない。読めないと、打った本文が入力欄に入っているのに「届いていない」と判定して送信が
 * 失敗する。タイトルが長いと `more` の直後に罫線が入らない（`─── ↑ 31 more  長いタイトル… ─`）ので、行末の罫線だけを見る。
 */
function isScrolledInputTopRule(rawLine: string): boolean {
  return /^[─━]{3,} ↑ \d+ more /u.test(rawLine) && /[─━]\s*$/u.test(rawLine);
}

/** 行が、下に隠れた行がある入力欄の下の枠か（`─── ↓ 3 more ─────`。カーソルが本文の途中にあるとき）。 */
function isScrolledInputBottomRule(rawLine: string): boolean {
  return /^[─━]{3,} ↓ \d+ more [─━]+\s*$/u.test(rawLine);
}

/** 行（trim していない）が、入力欄の 1 行目の形（行頭がプロンプト記号）か。 */
function startsWithInputPrompt(rawLine: string): boolean {
  return INPUT_PROMPT_SIGILS.some((sigil) => rawLine.startsWith(sigil));
}

/**
 * 下の枠から辿って見つける入力欄の枠。下の枠（行頭から行末まで罫線だけの、最後の行）から上へ、
 * 入力欄の本文の続きの行（字下げ・空行）を辿り、プロンプト記号で始まる行（入力欄の 1 行目）の
 * **すぐ上の行**を上の枠とする。その行が罫線で終わっていなければ、入力欄とは見なさない。
 *
 * 入力欄の形を最後まで確かめられたときだけ枠を返す。確かめられない画面は null を返し、呼び出し
 * 側が変更前と同じ規則で読む。
 *
 * 上の枠の行頭の形を問わないので、タイトルが長い名前付きの会話でも読める。タイトルの表示幅が
 * 「pane の幅 − 5」以上になると、上の罫線は行頭の罫線が 3 個に届かない（`── <タイトル> ─` /
 * `─ <タイトル> ─` / ` <タイトル>… ─`。実測 2.1.284）。
 */
function findFrameAbovePrompt(lines: string[]): { top: number; bottom: number } | null {
  let bottom = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isPureFrameLine(lines[index] ?? "") || isScrolledInputBottomRule(lines[index] ?? "")) {
      bottom = index;
      break;
    }
  }
  // 下の枠のすぐ下は、ボトムバーか statusLine（字下げ）か空行。プロンプト記号で始まる行が
  // 続くなら、見つけた罫線は下の枠ではない（tmux の画面が崩れて下の枠が消え、上の枠を拾った）。
  if (startsWithInputPrompt(lines[bottom + 1] ?? "")) return null;
  let index = bottom - 1;
  while (index >= 0 && /^(?: {2}|\s*$)/u.test(lines[index] ?? "")) index -= 1;
  if (index < 0) return null;
  const first = lines[index] ?? "";
  // 本文が入力欄の高さを超えると 1 行目（プロンプト記号の行）は窓の外へ出て、上の枠に `↑ 31 more` が入る（実測 2.1.327）。
  if (isScrolledInputTopRule(first)) return { top: index, bottom };
  if (index < 1 || !startsWithInputPrompt(first)) return null;
  return /[─━]\s*$/u.test(lines[index - 1] ?? "") ? { top: index - 1, bottom } : null;
}

/**
 * 画面から claude TUI の入力欄を取り出す（TESTABLE）。
 *
 * 入力欄は上下 2 本の水平罫線に挟まれた領域（枠の探し方は `findInputBoxFrame`）。`❯` 行だけを探す旧実装は
 * シェルモード（プロンプトが `!` になる）で入力欄を見失い、注入検証が必ず失敗
 * → 本文を 3 回重ね打ちして入力欄を壊し、送信失敗として throw していた
 * （実障害 2026-08-03: `!` 始まりの送信が HerdrFailedError）。
 * 罫線が見つからない画面は最後の `❯` 行 **1 行だけ**へフォールバックする
 * （旧 `inputBoxHasPendingText` と同じ判定なので退行しない）。
 * 判定不能は null（呼び出し側は fail-open 材料として扱う）。
 *
 * **前提**: ダイアログ表示中は本文側の罫線ペア（`──── Planning: … ────` 等）を入力欄と
 * 誤認しうる（実測 2.1.278: 承認ダイアログで `"1. Yes"`、設問ダイアログで選択肢全文を返す）。
 * ダイアログかどうかの判定はこの関数の責務ではない。書き込む側が
 * `claudeComposerBarVisible`（バーが見えている時だけ入力欄として信じる）で門番すること。
 * herdr は加えて注入前に `selectionDialogVisible` → Esc でダイアログを閉じる。
 */
export function extractClaudeInputBox(screen: string): ClaudeInputBox | null {
  const raw = screen.split("\n").map((line) => line.replace(/\r$/, ""));
  const lines = raw.map((line) => line.trim());
  const frame = findInputBoxFrame(raw);
  if (frame !== null) return splitInputPrompt(lines.slice(frame.top + 1, frame.bottom));
  // 罫線が無い画面は最後の `❯` 行 1 行だけを入力欄とみなす（下の行まで含めると
  // フッターを未送信テキストと誤認して送信確定ループが終わらない）。
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if ((lines[index] ?? "").startsWith("❯")) return splitInputPrompt([lines[index] ?? ""]);
  }
  return null;
}

/**
 * claude TUI の入力欄（composer）が描画済みか（起動中の pane との区別, boot-gate）。
 *
 * claude プロセスは起動していても、TUI が入力欄を描くまでには（host 負荷次第で）数秒〜
 * 10 秒超の窓がある。その間の画面は初期シェルのプロンプト／`exec zsh -lc …` のエコー／
 * 起動バナー（`╭…╮` の角付き枠）だけで、入力欄の罫線（`─` の連続行）は 1 本も無い。
 * 罫線が 1 本でも見えれば TUI は描画済み（composer は本文の罫線と同じフレームで描かれ、
 * スクロールで上側の罫線が窓外に出ても下側は残る）。`❯` だけの画面はシェルプロンプトの
 * 可能性があるため描画済みとみなさない（`extractClaudeInputBox` の ❯ フォールバックは
 * 描画済み前提の判定にだけ使う）。
 */
export function claudeInputBoxRendered(screen: string): boolean {
  return screen.split("\n").some((line) => isInputBoxRuleLine(stripSgr(line).trim()));
}

/**
 * 入力が空のとき claude TUI が入力欄へ薄字で出すプレースホルダ（実測 2.1.220）。
 * 未送信テキストと誤認すると、シェルモード離脱（空入力の Backspace）に入れず
 * 通常メッセージがシェルコマンドとして実行される（実機フレーム 2026-08-03）。
 *
 * 割り切り: 薄字かどうかは capture では判別できないため文言一致で判定する。
 * ユーザーが偶然この文言だけを打つと「空」と誤判定するが、その場合の実害は
 * 残留 flush の Enter が飛ばないこと（次の注入で本文が連結される）に留まる。
 */
function isInputPlaceholder(text: string): boolean {
  if (text === "Press up to edit queued messages") return true;
  if (text.startsWith('Try "') && text.endsWith('"')) return true;
  return text.startsWith("Message @") && text.endsWith("…");
}

/**
 * CSI エスケープ（`ESC[…`）を除いた素のテキスト。
 * **SGR（`ESC[…m`）だけを落とすと不十分**: カーソル可視制御（`ESC[?25l`）や消去、コロン区切りの
 * 真カラー（`ESC[38:2:255:0:0m`）が 1 つ混ざるだけで行頭一致が全滅し、門番が黙って外れる
 * （2026-09-24 のセルフレビュー 2 周目で実測）。iOS `stripANSI` と同じ範囲に揃える（同値実装）。
 * 実測 2.8µs/call（60 行フレーム）で、250ms 周期の pane preview でも無視できる。
 */
export function stripSgr(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "");
}

/**
 * claude TUI の「プロンプト提案」（2.1.25x 頃〜。空の入力欄に薄字で次の一手を提示し、
 * → / Tab で採用、Enter で即送信される）と空入力プレースホルダーは、いずれも通常の
 * 未送信テキストと**同じ入力欄位置**に描画される。`--format text`（SGR 除去済み）では
 * 本文と区別できないため、注入の残留 flush 判定・送信確定ループがこれらを実テキストと
 * 誤認し、Enter で提案をそのまま送信してしまう（実障害 2026-09-03: iPhone 送信のたびに
 * AI の提案文が勝手に送られ、送信が壊れる）。
 *
 * 決定的シグナル: 提案もプレースホルダーも本文が SGR 2（faint/薄字）で描画される。
 * 利用者入力・中断時の queued 書き戻しは faint ではない（実測 herdr `pane read --format
 * ansi` 2026-09-03: 提案は 本文が ESC[2m 包み、実テキストは faint 無し）。
 *
 * ANSI 画面から入力欄本文を切り出し、本文の可視文字がすべて faint なら「実テキスト無し」
 * とみなす（＝提案/プレースホルダー）。faint でない可視文字が 1 つでもあれば実テキスト有り。
 * 判定不能（罫線が見つからない・本文空）は false。
 */
export function inputBoxHasRealPendingText(ansiScreen: string): boolean {
  const analysis = analyzeInputBox(ansiScreen);
  return analysis !== null && analysis.text.length > 0 && !analysis.faintOnly;
}

/**
 * 入力欄の「実テキスト」（薄字プロンプト提案・プレースホルダーを除いた未送信本文）を返す。
 * `null` = 入力欄が見つからない（罫線が窓外・描画崩れ）、`""` = 空 or 提案/プレースホルダー、
 * それ以外 = 実テキスト。text capture の box.text を使う判定（clearInputBox の空判定・
 * inputBoxContainsText の probe 照合）が提案を実テキストと誤認するのを塞ぐため、ANSI から
 * faint を見て実テキストだけを取り出す（prompt-suggestion-chip）。
 */
export function inputBoxRealText(ansiScreen: string): string | null {
  const analysis = analyzeInputBox(ansiScreen);
  if (analysis === null) return null;
  return analysis.faintOnly ? "" : analysis.text;
}

/**
 * 入力欄に残っている未送信の文字（input-residue。アプリへ知らせて送信 / 消去を選ばせる対象）。
 * `inputBoxRealText` に加えて、入力欄の先頭行がプロンプト記号（`❯` / シェルモードの `!` 等）で
 * 始まることを要求する。罫線で挟まれた選択ダイアログ（AskUserQuestion の設問・ツール承認・❯ メニュー）は
 * 入力欄と同じ位置に描かれ、その本文を実テキストと読んでしまうため（実測フィクスチャ question-dialog /
 * approval-dialog）。加えて画面下部にボトムバーが見えている（＝入力欄を見ている）ことを要求する。
 * シェルモード・長い本文で入力欄の先頭が画面外に出た形も "" になる（知らせない側へ倒す）。
 * "" = 残っていない / 判定できない。
 */
export function inputBoxResidueText(ansiScreen: string): string {
  const analysis = analyzeInputBox(ansiScreen);
  // シェルモード（`!`）は知らせない: 本文だけを見せて［送信］させると、会話への発話のつもりで
  // シェルコマンドを実行させてしまう。
  if (analysis === null || analysis.faintOnly || analysis.prompt === "" || analysis.prompt === "!") return "";
  // 入力欄だと積極的に言える画面だけを信じる（fail-closed）。ダイアログのフッターを列挙する方式は
  // 取りこぼす（`Enter to confirm` のフォルダ信頼確認・`/model` のピッカー等。承認は選択カーソルも
  // `❯` なので記号でも外れない）。ダイアログ表示中の viewport にボトムバーは出ない（実測 2.1.278）。
  if (!claudeComposerBarVisible(ansiScreen) && !screenShowsDraftBlockedDialog(ansiScreen)) return "";
  return analysis.text;
}

/**
 * 残留文字の抜粋（input-residue）。コードポイント単位で切る（UTF-16 単位で切るとサロゲートペアを割り、
 * iOS で別の文字に化けて照合が永久に外れる）。pump の配信と engine の照合で同じ関数を使う。
 */
export function inputResidueExcerpt(text: string, maxCodePoints = 2000): string {
  const trimmed = text.trim();
  const points = Array.from(trimmed);
  return points.length <= maxCodePoints ? trimmed : points.slice(0, maxCodePoints).join("");
}

/**
 * chat 注入（sendTextSubmit）の呼び出し側が渡す補助情報。
 */
export interface SendTextSubmitOptions {
  opsNormalTurn?: true;
  /** Hub が承認と実行先を検証したモデル変更だけに使う。 */
  opsApprovedModelChange?: () => boolean;
  opsExpectedPermissionMode?: string;
  opsBeforeSubmit?: () => void;
  /**
   * transcript に記録済みの直近の発話本文（遅延評価。入力欄に残存テキストが無ければ呼ばれない）。
   * 残存テキストがこれと同文なら「出力前に中断されて書き戻された発話」= 既に配送・表示済みなので、
   * Enter で送り直さず破棄する（restored-prompt-discard）。null = 不明（書き戻しとは見なさない）。
   */
  recordedPromptText?: () => string | null;
  /**
   * 送信確定ループが上限まで撃っても成立を確認できなかったときに 1 回だけ呼ばれる。
   * 呼び出し側（hub）は監査ログへ残す。throw にしないのは、実際には送信済みかもしれない
   * 本文を明示再送へ倒すと二重送信になり得るため（「配送済み扱い + 可観測化」を選ぶ）。
   */
  onUnconfirmedSubmit?: () => void;
  /**
   * 選択ダイアログ（AskUserQuestion の設問 / ❯ メニュー）が開いていたら、Esc で閉じてから本文を送る
   * （chat-cancel-choice）。利用者が「選択肢に答えずにメッセージを送る」と決めた送信にだけ付く。
   * 付いていない送信は従来どおり 1 キーも打たずに拒否する（tmux）。
   * 承認ダイアログと `/login` フローは対象外（どちらも専用の操作経路があり、Esc の意味が重い）。
   */
  cancelChoiceDialog?: boolean;
  /** 選択ダイアログを実際に Esc で閉じたときに 1 回だけ呼ばれる（hub が監査ログへ残す）。 */
  onChoiceDialogCancelled?: () => void;
  /**
   * 入力欄に残っていた文字（設問の回答キーの取り残し・ホスト側の打ちかけ等）を、送らずに消したときに
   * 1 回だけ呼ばれる（residue-clear）。hub は消した内容を会話内に出す（黙って消さない）。
   * 渡さない呼び出しでは、残っていた文字に触れず `CHAT_BLOCKED_BY_DRAFT` で断る。
   */
  onResidueDiscarded?: (text: string) => void;
  /**
   * 入力欄に残っていたのが、いまから打つ本文そのもの（同じ発話の前の試行が打ったまま途切れた分）
   * だったので、知らせずに消して打ち直すときに 1 回だけ呼ばれる（`inputBoxShowsTextBeingSent`）。
   * 会話内には出さない。hub は監査ログへ残す（事後解析用）。
   */
  onSameTextResidueCleared?: (text: string) => void;
  /**
   * 本文を打ち始めてよいか（graceful shutdown）。false なら、打ち始める前（claude の起動待ち・入力欄の
   * 描画待ちの間と、入力欄の残り物を扱う直前）に `ChatInjectionDeferredError` で抜ける。打ち始めた後は
   * 最後まで送る。hub が終了の準備に入ったときに false を返す（待っても守るもの = 打った本文が無いので、
   * 終了を遅らせない）。
   */
  mayStartTyping?: () => boolean;
  /** 注入の準備中にペインが退役したら、同名で開き直したペインに本文を打たない。 */
  isSessionCurrent?: () => boolean;
  /**
   * 入力欄に触る直前（起動待ち・入力欄の描画待ちの後）に 1 回だけ呼ばれ、終わるまで待つ。画面はその後に読む。
   * hub が、Web クライアントのターミナルで打っている利用者の手を止め、書きかけの文が無いことを確かめる
   * （web-terminal 8.7）。1 キーも打たずに見送るときは `ChatInjectionDeferredError` を投げる。
   */
  beforeTyping?: () => Promise<void>;
  /** 通常の発話で、最初の Enter を送る直前に照合の起点を控える。 */
  beforeFirstSubmit?: () => void;
  /**
   * 呼び出し側が送信の成立を自分で確かめられるとき（作業フォルダの変更の `/cd`: 会話ログに移動や失敗の行が書かれた,
   * session-workdir-change）。送信確定ループは、これが真になったら画面の判定を待たずに成立として抜け、それ以上
   * Enter を撃たない。偽の間は画面で確かめ、取りこぼしは撃ち直す。
   */
  confirmSubmitted?: () => boolean;
  /**
   * 送信確定ループで Enter を 2 回以上撃った・確定できなかったときに、各 Enter の後の画面の判定を知らせる
   * （事後解析用。hub は `chat-submit-verdicts` として 1 行残す）。
   */
  onSubmitVerdicts?: (verdicts: readonly string[]) => void;
}

/**
 * CLI が 1 回に読み取る入力の上限（バイト）。macOS の pty は 1022（実測 2.1.284: tmux / herdr とも）。
 * Linux の pty は 1 回で約 4095 バイトまで返しうる（未実測。広い側に倒す）。
 */
export const PASTE_READ_BYTES = process.platform === "darwin" ? 1022 : 4095;
/**
 * 1 回の読み取りがこの字数に達する本文は、貼り付けとして渡す。CLI が貼り付けと判定する境界
 * （実測: 800 字はそのまま、801 字で貼り付け）より手前に取る。
 */
const PASTE_RISK_CHARS = 700;

/**
 * 1 回で打つと壊れる本文か（long-text-paste, TESTABLE）。真なら小分けの貼り付けで渡す。
 *
 * CLI（実測 2.1.284）は **1 回の読み取りで 800 字を超える入力**を、打鍵ではなく貼り付けとして
 * 扱う。数えるのは文字数で、1 回の読み取りは 1022 バイトで頭打ちになる（macOS）。だから日本語
 * （1 字 3 バイト = 約 340 字）は何千字でも貼り付けにならず、英数字中心の本文だけがなる。意図しない
 * 貼り付けは、本文が読み取りの境界で分かれて届く:
 * - 入力欄が `[Pasted text #2][Pasted text #3]残り` になり、包み（`<pasted_content>`）が本文の
 *   途中に入る
 * - 直前の貼り付けの案内が出ている間は、先頭の読み取り分（1022 字）が入力欄に入らない
 *   （1500 字を送って記録されたのは末尾 478 字）
 * - herdr の反映検証は `[Pasted text #N]` を「打鍵が届いていない」と判定して送信を失敗させる
 *
 * もう 1 つ、**タブを含む本文**。打ったタブは入力欄に入らない（実測: `"X1\tA\tB"` → `X1AB`。
 * 字下げが消える）。複数回の読み取りに分かれると、次の読み取り分が前の分の途中へ挿入される。
 * 貼り付けたタブは空白 4 個になって残る。
 *
 * 同じく、**打つとキー操作として効く文字**: CR は Enter になり、本文がそこで送信されて 2 通に
 * 分かれる。DEL は Backspace になり、直前の 1 字が消える（実測 2.1.284。変更前からの挙動）。
 * 貼り付けなら、CR / U+2028 は改行になり、制御文字は落ちる（`normalizeTextForPaste`）。
 *
 * どれでもない本文（短い本文 / 日本語中心でタブの無い長文）は、従来どおり打つ。
 */
/** 打つとキー操作として効く文字（タブ・CR・DEL・その他の制御文字。LF と ESC は除く）と U+2028 / U+2029。 */
const TYPED_AS_KEYS = /[\u0000-\u0009\u000b-\u001a\u001c-\u001f\u007f-\u009f\u2028\u2029]/;
export function typedTextWouldBreak(text: string, readBytes: number = PASTE_READ_BYTES): boolean {
  if (TYPED_AS_KEYS.test(text)) return true;
  let start = 0;
  let windowBytes = 0;
  let windowChars = 0;
  const bytes: number[] = [];
  const chars: number[] = [];
  for (const point of text) {
    const size = Buffer.byteLength(point);
    bytes.push(size);
    chars.push(point.length);
    windowBytes += size;
    windowChars += point.length;
    while (windowBytes > readBytes) {
      windowBytes -= bytes[start] ?? 0;
      windowChars -= chars[start] ?? 0;
      start += 1;
    }
    if (windowChars >= PASTE_RISK_CHARS) return true;
  }
  return false;
}

/** tmux の引数で渡せる本文の上限（バイト）。約 16KB で `command too long` になる手前に取る。 */
const TMUX_TYPED_MAX_BYTES = 12_000;

/** tmux で 1 回で打つと壊れる本文か（TESTABLE）。引数の上限を超える本文も貼り付けで渡す。 */
export function tmuxTypedTextWouldBreak(text: string): boolean {
  return typedTextWouldBreak(text) || Buffer.byteLength(text) > TMUX_TYPED_MAX_BYTES;
}

/** 括弧付き貼り付けの開始・終了（端末の bracketed paste）。 */
export const BRACKETED_PASTE_START = "\u001b[200~";
export const BRACKETED_PASTE_END = "\u001b[201~";

/**
 * 貼り付けとして渡せる本文か。ESC を含む本文は、途中の `ESC[201~` で貼り付けが終わり、残りが
 * 打鍵として解釈されうるので渡さない（従来どおり打つ）。
 */
export function textIsPasteSafe(text: string): boolean {
  return !text.includes("\u001b");
}

/**
 * 入力反映検証に使う probe（本文の**末尾側**）。検証不能な本文（空など）は null。
 *
 * 末尾側なのは composer の表示特性のため: 入力が表示高を超えると composer は下へ
 * スクロールし**先頭行が窓外へ消える**（実測 2.1.220: 10行ペーストで先頭4行が
 * capture から消失）。カーソルは常に末尾にあるので、末尾側の probe だけが
 * 「見えている範囲」との照合を保証できる（先頭24字の旧 probe は多行/長文で
 * 構造的に偽陰性 → 再投入 → 本文二重化の温床だった）。
 *
 * 先頭 `!`（シェルモード）は claude TUI がモード記号として吸い上げ、入力欄本文には
 * 残らない（`!ls -la` は `! ls -la` と描画される）。単一行本文では照合キーからも
 * 落とさないと末尾24字に `!` が含まれるとき反映検証が失敗する。
 */
export function typedTextProbe(text: string): string | null {
  // 不可視文字は端末のセルに載らない（capture に出ない）ため、probe に混ざると反映検証が
  // 構造的に偽陰性になる。probe は不可視文字を除いた可視本文から取る
  // （照合側 `inputBoxTextIncludesProbe` も両辺から落とすので規則は一致する）。
  const lines = stripInvisibleForComparison(text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastLine = lines.at(-1);
  if (lastLine === undefined) return null;
  const body =
    lines.length === 1 && lastLine.startsWith("!") ? lastLine.slice(1).trim() : lastLine;
  if (body.length === 0) return null;
  return body.slice(-24);
}

/**
 * 入力欄テキストに probe が反映されているか（折り返し非依存）。
 * extractClaudeInputBox は表示行を trim + "\n" 連結で返すため、probe が入力欄の
 * 行折り返しをまたぐと生の includes は絶対に一致しない（全角24字=48桁 > 内幅で必発）。
 * この偽陰性が「反映済み本文の再投入 = 初回送信の本文二重化」の根因だった（実機5件）。
 * 空白類（折り返しの改行・trim 痕・全角空白含む）と不可視文字を両辺から除去して照合する。
 *
 * 結合文字は両辺を NFC にそろえる。端末には合成済みの形で映るので（`e` + U+0301 → `é`、
 * `か` + U+3099 → `が`）、分解形（macOS 由来の文字列に多い）のままの probe は一致しない
 * （独立検証が実測: 結合文字を含む本文の反映検証が必ず失敗した）。
 */
export function inputBoxTextIncludesProbe(boxText: string, probe: string): boolean {
  const needle = normalizeForTextMatch(probe.normalize("NFC"));
  if (needle.length === 0) return false;
  return normalizeForTextMatch(boxText.normalize("NFC")).includes(needle);
}

/**
 * 1 つの貼り付けに入れる本文の上限（TESTABLE）。CLI（実測 2.1.284）は、1 つの貼り付けが
 * **800 字以下で改行 2 個以下**なら、畳まずに本文のまま入力欄へ入れる（801 字・改行 3 個から
 * `[Pasted text #N +M lines]` に畳む。字数は UTF-16 の単位で数える）。境界より手前に取る。
 */
export const INLINE_PASTE_MAX_CHARS = 500;
export const INLINE_PASTE_MAX_NEWLINES = 1;
/**
 * 1 つの貼り付けのバイト数の上限。括弧（12 バイト）を足しても、CLI の 1 回の読み取り（1022 バイト）と
 * pty の入力の待ち行列に収まる大きさにする。まとめて書き込むと、CLI が読み進めるのを待たされる
 * （実測 herdr: 8KB を 1 回で書くと、入り切るまで 4〜7 秒。1 つずつなら 0.3 秒）。
 */
export const INLINE_PASTE_MAX_BYTES = 900;

/**
 * 貼り付ける前に、CLI が記録するときの形へそろえる（TESTABLE）。CLI（実測 2.1.284）は貼り付けの
 * CR / CRLF / U+2028 を LF にし、制御文字（DEL・U+009B など）を落とす。先にそろえておくと、
 * 入力欄に映る本文と照合できる（そろえないと、これらを含む本文は毎回「入らなかった」と判定される）。
 * タブと LF は残す。ESC を含む本文は貼り付けない（`textIsPasteSafe`）。
 */
export function normalizeTextForPaste(text: string): string {
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/**
 * 拡張子の「.」の直後（`shot-1.` | `png`）。後ろが拡張子らしい語（英数字 2〜5 字で、語の終わり）の
 * 「.」だけを拾う。
 */
const EXTENSION_DOT = /\.(?=[0-9A-Za-z]{2,5}(?:["'\s]|$))/g;

/**
 * 本文を、畳まれずに入力欄へ入る大きさの貼り付けに分ける（long-text-paste, TESTABLE）。
 * つなげると元の本文に戻る。
 *
 * - 1 つは `INLINE_PASTE_MAX_CHARS` 字・`INLINE_PASTE_MAX_BYTES` バイト・改行
 *   `INLINE_PASTE_MAX_NEWLINES` 個まで
 * - 書記素の途中では分けない（結合文字・ZWJ でつないだ絵文字・サロゲートの対）
 * - **拡張子の付いた語を、1 つの貼り付けの中に丸ごと入れない**。CLI は、貼り付けの中の実在する
 *   画像のパスを `[Image #N]` の添付に置き換える（実測 2.1.284: 貼り付けの全体がパスのとき。
 *   パスが 2 つ以上並ぶときは、後ろに本文が続いていても置き換わり、語の順序まで変わる）。
 *   アプリは添付のパスを本文の前に空白区切りで並べる（`p1 p2 本文`）。拡張子の「.」の直後で
 *   分けると、前半は拡張子が無く、後半はパスの形をしていない
 */
export function splitForInlinePaste(text: string): string[] {
  const pieces: string[] = [];
  let current = "";
  let bytes = 0;
  let newlines = 0;
  const flush = (): void => {
    if (current === "") return;
    let start = 0;
    for (const match of current.matchAll(EXTENSION_DOT)) {
      pieces.push(current.slice(start, match.index + 1));
      start = match.index + 1;
    }
    if (start < current.length) pieces.push(current.slice(start));
    current = "";
    bytes = 0;
    newlines = 0;
  };
  for (const { segment } of GRAPHEMES.segment(text)) {
    const breaks = segment === "\n" ? 1 : 0;
    const size = Buffer.byteLength(segment);
    if (
      current.length + segment.length > INLINE_PASTE_MAX_CHARS ||
      bytes + size > INLINE_PASTE_MAX_BYTES ||
      newlines + breaks > INLINE_PASTE_MAX_NEWLINES
    ) {
      flush();
    }
    current += segment;
    bytes += size;
    newlines += breaks;
    // 改行で終わる形にそろえる（行の途中から始まる貼り付けを作らない）。
    if (newlines >= INLINE_PASTE_MAX_NEWLINES) flush();
  }
  flush();
  return pieces;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** ボトムバーの位置に `paste again to expand` が出ているか（常駐 TUI 行は読み飛ばす, TESTABLE）。 */
export function screenShowsPasteHint(screen: string): boolean {
  const lines = screen
    .split("\n")
    .map((line) => stripSgr(line).trim())
    .filter((line) => line !== "");
  let index = lines.length - 1;
  while (index >= 0 && isTrailingTuiLine(lines[index] ?? "")) index -= 1;
  return lines[index] === PASTE_EXPAND_HINT;
}

/** 照合用にそろえる: 結合文字は合成済み、空白類・不可視文字・制御文字は落とす。 */
function normalizePastedForMatch(value: string): string {
  return normalizeForTextMatch(value.normalize("NFC")).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * 入力欄が長い本文の中ほどを置き換えて映す表示（実測 2.1.284）。入力欄の本文が約 10000 字を
 * 超えると、CLI は「先頭約 500 字 + `[...Truncated text #N +M lines...]` + 末尾」の形で映す
 * （表示だけ。送信される本文は全文）。語の途中でも置き換わる。
 */
const TRUNCATED_DISPLAY = /\[\.\.\.Truncated text #\d+(?: \+\d+ lines)?\.\.\.\]/g;

/**
 * 入力欄に映っている本文が、`text` の一部として順に現れるか（TESTABLE）。
 * 置き換えの表示（`TRUNCATED_DISPLAY`）で区切られた各部分が、`text` の中にこの順で現れることを
 * 確かめる。`anchoredAtEnd` なら、最後の部分は `text` の末尾と同文でなければならない。
 * 一致した字数を返す（一致しなければ -1）。照合は空白類・不可視文字を落とした形で行う。
 */
export function matchInputBoxAgainstText(boxText: string, text: string, anchoredAtEnd: boolean): number {
  const body = normalizePastedForMatch(text);
  // 本文そのものが置き換えの表示と同じ文言を含むことがある。先に、そのままの形で照合する。
  const whole = normalizePastedForMatch(boxText);
  if (whole.length > 0 && (anchoredAtEnd ? body.endsWith(whole) : body.includes(whole))) return whole.length;
  const parts = boxText.split(TRUNCATED_DISPLAY).map(normalizePastedForMatch);
  let cursor = 0;
  let matched = 0;
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1;
    if (part.length === 0) {
      // 置き換えの表示で終わる入力欄は、末尾を確かめられない。
      if (last && anchoredAtEnd && parts.length > 1) return -1;
      continue;
    }
    if (last && anchoredAtEnd) {
      if (!body.endsWith(part) || body.length - part.length < cursor) return -1;
    } else {
      const at = body.indexOf(part, cursor);
      if (at === -1) return -1;
      cursor = at + part.length;
    }
    matched += part.length;
  }
  return matched === 0 ? -1 : matched;
}

/**
 * 貼り付けた本文が入力欄に入ったか（TESTABLE）。**入力欄に映っている全体が、本文の末尾と同文**
 * であることで確かめる（入力欄は長い本文の末尾側だけを映す）。pty は先入れ先出しなので、最後の
 * 貼り付けが入っていれば、その前の貼り付けも CLI が読み終えている。
 * 約 10000 字を超える本文は、中ほどが置き換えの表示になる（`matchInputBoxAgainstText`）。
 *
 * 末尾の数十字だけを探す照合にはしない。各行の終わりが同じ文言の本文（表・ログ）だと、途中まで
 * 入った時点で一致してしまう。CLI の処理が止まっている最中にそうなると、続けて打つ Enter が
 * 貼り付けの残りと一緒に読まれて改行として本文に入り、送信されないまま入力欄に残る（実測
 * 2.1.284: 30 行の本文を 11 行まで入った時点で止めた）。
 */
export function pastedTextArrived(boxText: string, text: string): boolean {
  const matched = matchInputBoxAgainstText(boxText, text, true);
  // 先頭の `!`（シェルモード）は CLI がモード記号として吸い上げ、入力欄の本文には残らない。
  return matched >= Math.min(24, normalizePastedForMatch(text).replace(/^!/, "").length) && matched > 0;
}

/**
 * 入力欄に映っているのが、貼り付けた本文の一部か（TESTABLE）。貼り付けが途中まで入った形
 * （CLI がまだ読んでいる / 処理が止まっている）を、別の中身と見分ける。
 */
export function pastedTextPartlyArrived(boxText: string, text: string): boolean {
  return matchInputBoxAgainstText(boxText, text, false) > 0;
}

/** 本文を小分けの貼り付けで渡すための入出力（tmux / herdr が与える）。 */
export interface PastedTextIo {
  /** 小分けにした本文を、1 つずつ括弧付き貼り付けとして、順に渡す。 */
  paste: (pieces: string[]) => Promise<void>;
  /** viewport を ANSI 付きで撮る（撮れなければ null）。 */
  capture: () => Promise<string | null>;
  /** C-u（kill-line）を `count` 回、続けて打つ。 */
  sendKills: (count: number) => Promise<void>;
  /** 入力欄に入ったのを確かめる間隔と上限（ms）。 */
  pollMs: number;
  timeoutMs: number;
  /** C-u をまとめて打った後、画面を撮り直すまでの間隔（ms）。 */
  clearDelayMs: number;
  /** C-u をまとめて打った後、入力欄が変わるのを待つ上限（ms。既定 `TYPED_TEXT_CLEAR_SETTLE_MS`）。 */
  clearSettleMs?: number;
  /** 貼り付けが入るのを待つのを、遅くともこの時刻（epoch ms）で打ち切る。 */
  verifyDeadlineMs?: number;
}

/** 貼り付けが入力欄に入るのを待つ上限と、確かめる間隔の既定（ms）。実測は 0.3 秒以内に入る。 */
export const PASTED_TEXT_TIMEOUT_MS = 3_000;
/**
 * tmux で待つ上限の既定（ms）。tmux は確かめられなくても送信確定へ進むので、長く待つ意味が薄い
 * （画面が崩れて読めない間は、貼り付けで渡す送信のたびにこの時間がかかる）。入っている途中なら延ばす。
 */
export const PASTED_TEXT_TIMEOUT_TMUX_MS = 1_500;
/**
 * 入っている途中なら待つ時間を延ばす。その上限（`timeoutMs` の何倍まで。既定で 9 秒）。
 * 注入の全体（前後の確認 約 1 秒・貼り付けの送出 約 1 秒・送信確定 最大 3.4 秒を含む）を、
 * アプリが応答を待つ 18 秒の内側に収める。herdr は、まれに入り切るまで数秒かかる（実測:
 * 10000 字が 7.5 秒で入り切らなかった回が 40 回に 1 回）。
 */
const PASTED_TEXT_MAX_EXTENSIONS = 3;
export const PASTED_TEXT_POLL_MS = 100;

/** C-u を 1 回にまとめて打つ数（貼り付けと判定される大きさには遠く届かない）。 */
const TYPED_TEXT_KILL_BATCH = 40;
/**
 * C-u をまとめて打った後、入力欄が変わるのを待つ上限（ms）。長い本文は、1 回消すたびに入力欄の
 * 描き直しがかかり、40 回ぶんの反映に 1 秒以上かかる（実測 herdr: 10000 字の本文。150ms おきに
 * 3 回見て変わらなければ諦める作りでは、消している途中で諦め、先頭の 468 字が残った）。
 */
export const TYPED_TEXT_CLEAR_SETTLE_MS = 1_500;
/** まとめて打った後、入力欄を撮り直す間隔の上限（ms）。 */
const CLEAR_POLL_MS = 50;
/** まとめて打っても入力欄が変わらない回が続いたら諦める回数。 */
const TYPED_TEXT_CLEAR_IDLE_LIMIT = 2;

/**
 * 入れかけの長い本文を入力欄から消す（TESTABLE）。空にできたら true。
 *
 * C-u（kill-line）は 1 回で 1 行ぶんしか消えない: 多行の本文は末尾行 → その改行の順に消え、
 * N 行なら 2N-1 回かかる（実測 2.1.220）。回数を固定（`clearInputBox` は 15 回）にすると
 * 9 行以上の本文は途中までしか消えない。40 回ずつまとめて打ち、**入力欄が空になるまで、
 * 進んでいる限り続ける**（上限は本文の大きさから決める）。まとめて打った後は、入力欄が変わるのを
 * `clearSettleMs` まで待つ。2 回続けて変わらなければ諦める（同じ行が並ぶ本文は、消えていても
 * 映っている範囲が同じに見えるので、1 回では諦めない）。空の入力欄への C-u は何もしない。
 * 入力欄のフレームと確かめられないとき（ダイアログ・判別不能）は 1 キーも打たない。
 */
export async function clearTypedInput(
  text: string,
  io: Pick<PastedTextIo, "capture" | "sendKills" | "clearDelayMs" | "clearSettleMs">,
): Promise<boolean> {
  const maxKills = killsToClearText(text) + TYPED_TEXT_KILL_BATCH;
  const settleMs = io.clearSettleMs ?? TYPED_TEXT_CLEAR_SETTLE_MS;
  let screen = await io.capture();
  let idle = 0;
  for (let sent = 0; ; sent += TYPED_TEXT_KILL_BATCH) {
    const frame = classifySubmitFrame(screen);
    if (frame === "submitted") return true;
    if (screen === null || frame !== "pending" || sent >= maxKills) return false;
    const before = inputBoxRealText(screen);
    await io.sendKills(TYPED_TEXT_KILL_BATCH);
    // 打った分が効き終わるのを待つ: 入力欄が変わり始め、その後 3 回続けて同じになるまで。
    // 効いている途中で次を打つと、上限の回数を先に使い切る（消し切る前に諦める）。
    const deadline = Date.now() + settleMs;
    let changed = false;
    let previous = before;
    let quiet = 0;
    for (let polls = 0; quiet < 3 && (changed || polls < 3 || Date.now() < deadline); polls += 1) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(io.clearDelayMs, CLEAR_POLL_MS)));
      screen = await io.capture();
      if (classifySubmitFrame(screen) !== "pending") {
        changed = true;
        break;
      }
      const now = inputBoxRealText(screen ?? "");
      if (now !== before) changed = true;
      quiet = changed && now === previous ? quiet + 1 : 0;
      previous = now;
    }
    idle = changed ? 0 : idle + 1;
    if (idle >= TYPED_TEXT_CLEAR_IDLE_LIMIT) return false;
  }
}

/**
 * 行数の分からない残存を消すときの上限（`clearTypedInput` の本文の代わりに渡す）。
 * 400 行ぶん（C-u 約 800 回）まで。
 */
export const CLEAR_UNKNOWN_INPUT_BOUND = "\n".repeat(400);

/**
 * 本文を入力欄から消すのに足りる C-u の数（TESTABLE）。N 行の本文は 2N-1 回で消える（`clearTypedInput`）。
 * 折り返しで見た目の行が増える分を、20 字ごとに 1 回足して見込む。
 */
export function killsToClearText(text: string): number {
  return 2 * text.split("\n").length + Math.ceil(Array.from(text).length / 20);
}

/**
 * 打った（貼った）のに入力欄に映らなかった本文を、後から入っても消えるようにする（注入の失敗時の後始末, TESTABLE）。
 *
 * CLI の読み取り・描画が遅れていると、画面の入力欄は空のままでも、打った本文は端末の入力に残っていて後から入る。
 * 画面を読んで消す作り（`clearInputBox`）は、空に見える入力欄には 1 キーも打たない。その本文が残ったまま
 * アプリが同じ発話を送り直すと、後から入った前回の本文の後ろへ今回の本文が連結され、1 通で届いた
 * （2026-12-01 実機: 負荷の高い中で起動した新規会話の初回送信が、同じ本文 2 回ぶんになった）。
 * 本文の後ろへ、本文を消すのに足りる数の C-u を並べておく。端末の入力は順に読まれるので、本文が後から入っても
 * その後で消える。空の入力欄への C-u は何もしない。入力欄のフレームと確かめられないとき（ダイアログ・確認画面・
 * 判別不能）は 1 キーも打たない。
 */
export async function discardUnreflectedText(
  text: string,
  io: Pick<PastedTextIo, "capture" | "sendKills">,
): Promise<void> {
  const screen = await io.capture();
  const frame = classifySubmitFrame(screen);
  if (screen === null || (frame !== "submitted" && frame !== "pending")) return;
  if (screenShowsConfirmDialogFooter(screen) || planApprovalDialogVisible(screen)) return;
  for (let remaining = killsToClearText(text); remaining > 0; remaining -= TYPED_TEXT_KILL_BATCH) {
    await io.sendKills(Math.min(remaining, TYPED_TEXT_KILL_BATCH));
  }
}

/** 貼り付けの送出が途中で失敗し、入った分を入力欄から消した（= 非配達が確定）ときの拒否文言。 */
export const CHAT_BLOCKED_BY_UNTYPED_TEXT =
  "長いメッセージを入力欄へ正しく入力できなかったため、送信しませんでした（もう一度送ってください）";

/**
 * 注入を始めてから、貼り付けが入ったのを確かめ終えるまでに使ってよい時間（ms）。アプリは応答を
 * 18 秒待つ。この後の送信確定（最大で tmux 3.4 秒 / herdr 5.2 秒）を引いた残りに収める。
 */
export const INJECT_VERIFY_BUDGET_MS = 12_000;

/** 貼り付けた本文が入力欄に入ったのを、確かめられたか。 */
export type PasteOutcome = "arrived" | "unverified";

/**
 * 本文を、小分けの括弧付き貼り付けで入力欄へ入れる（tmux / herdr 共通, long-text-paste）。
 *
 * ```
 * 小分けにして順に貼り付ける（splitForInlinePaste）
 * 100ms ごとに最大 3 秒、入力欄に入ったのを確かめる（pastedTextArrived）→ `arrived`
 *   （入っている途中で、進んでいる間は延ばす。最大 9 秒。注入を始めてから 12 秒まで）
 * 確かめられなかった → `unverified`（1 キーも打たない。どう扱うかは backend が決める）
 * 貼り付けの送出が途中で失敗した:
 *   入った分が入力欄に映っている → 消す（clearTypedInput）。空にできたら
 *                                    ChatInjectionRejectedError（非配達が確定）
 *   それ以外                     → 送出のエラーをそのまま返す
 * ```
 *
 * 貼り付けは打鍵と違い、読み取りの境界・タブ・結合文字で壊れない。1 つが 800 字以下・改行 2 個
 * 以下なら CLI は畳まずに本文のまま入力欄へ入れるので、**打った場合と同じ本文が記録される**
 * （`<pasted_content>` の包みが付かない）。
 *
 * **確かめられなかったときの扱いは、本文を打つ場合（変更前からの経路）と同じにする**:
 * - tmux: そのまま送信確定へ進む（Enter を押し、成立を確認できなければ `onUnconfirmedSubmit`）。
 *   画面を読めないだけのことがある（実測: 肌色付きの ✌🏽 などを含む発話の後、tmux の画面が
 *   崩れて入力欄が 1 行ずれる）。Enter は貼り付けの後ろに並ぶので、途中までの本文が送信される
 *   ことは無い
 * - herdr: 失敗として返す（打つ場合の反映検証と同じ。Remote Control 切断直後は入力が捨てられ、
 *   確かめずに進むと「送信成立」と誤判定する）
 *
 * 採らなかった方式:
 * - **小分けにして打つ**: タブのカーソルずれ・処理の停止・結合文字で、順序の崩れた本文や先頭が
 *   重複した本文が黙って届いた（独立検証が実 claude で再現）。
 * - **全文を 1 つの貼り付けで渡す**: 入力欄は `[Pasted text #N +M lines]` になり、本文は包まれて
 *   記録される。確かめる根拠が改行の数しか無く、同じ行数の別の貼り付け（Mac 側の下書き）と
 *   見分けられない。包みは Claude に「利用者が書いたとは限らない内容」と伝えるためのもので、
 *   利用者の指示の全体をその扱いにしてしまう。会話の一覧・タイトル・検索にも包みが出る。
 * - **確かめられなかった本文を控えて、後から入った分を消す**（控え・確認用の印）: CLI が止まった
 *   ときの「ちょうど 1 通」は守れるが、画面の読み取りに頼る判定が増え、それ自体が誤配送と
 *   送信不能の源になった（独立検証 5 周: 印が発話として届く・下書きを削る・画面が崩れると
 *   以後の送信がすべて拒否される）。
 */
export async function pasteTextInline(text: string, io: PastedTextIo): Promise<PasteOutcome> {
  const body = normalizeTextForPaste(text);
  try {
    await io.paste(splitForInlinePaste(body));
  } catch (error) {
    // 途中まで入った本文を残すと、次の送信の冒頭で断片が独立した発話として送られる。
    const screen = await io.capture();
    const box = screen === null ? null : inputBoxRealText(screen);
    if (classifySubmitFrame(screen) === "pending" && box !== null && pastedTextPartlyArrived(box, body) &&
      (await clearTypedInput(body, io))) {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNTYPED_TEXT);
    }
    throw error;
  }
  const started = Date.now();
  const hardDeadline = Math.min(
    started + io.timeoutMs * PASTED_TEXT_MAX_EXTENSIONS,
    io.verifyDeadlineMs ?? Number.POSITIVE_INFINITY,
  );
  let deadline = Math.min(started + io.timeoutMs, hardDeadline);
  let previous: string | null = null;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, io.pollMs));
    const screen = await io.capture();
    const box = screen === null ? null : inputBoxRealText(screen);
    if (box !== null && pastedTextArrived(box, body)) return "arrived";
    // 入っている途中（入力欄が本文の一部で、前回から進んだ）なら、待つ時間を延ばす。CLI は
    // 続けて届いた貼り付けを、1 つずつ時間をかけて取り込むことがある。
    if (box !== null && box !== previous && previous !== null && pastedTextPartlyArrived(box, body)) {
      deadline = Math.min(Date.now() + io.timeoutMs, hardDeadline);
    }
    previous = box;
    if (Date.now() >= deadline) return "unverified";
  }
}

/**
 * 入力欄の残存テキストが、transcript に記録済みの発話本文と同文か（restored-prompt-discard）。
 *
 * 入力欄の描画は折り返し（trim + 改行連結）・composer スクロールで先頭行が窓外に出る・シェルモード
 * 記号 `!` の吸い上げがあるため、生の等値比較は使えない。空白類を両辺から除去し、先頭の `!` を
 * 落としたうえで「同一」または「残存が記録本文の末尾（可視領域は常に末尾側）」なら同文とみなす。
 * 末尾一致は短い断片の偶然一致（Mac 側で打ちかけた下書きが記録本文の語尾と重なる等）を避けるため
 * 24 字以上に限る（typedTextProbe と同じ長さ）。
 *
 * 不可視文字は両辺から落とす（`normalizeForTextMatch`）。2.1.277+ の claude は送信時に
 * 不可視文字を除去するため、記録本文（除去後）と入力欄（除去前後どちらもありうる）を
 * 生で比べると、貼り付け由来のゼロ幅文字 1 つで照合が外れる。
 */
export function inputBoxTextMatchesRecordedPrompt(boxText: string, recordedPrompt: string): boolean {
  // Mac 側で貼り付けて送った発話は、中断で `[Pasted text #N]` として書き戻される。表示からは
  // 本文が分からない（同じ行数の別の貼り付けと見分けられない）ので、同文とは判定しない。
  const normalize = (value: string): string =>
    normalizeForTextMatch(value.normalize("NFC")).replace(/^!/, "");
  // 約 10000 字を超える発話は、中ほどが置き換えの表示になって書き戻される。
  if (boxText.search(TRUNCATED_DISPLAY) !== -1) {
    return matchInputBoxAgainstText(boxText, unwrapPastedContent(recordedPrompt), true) >= 24;
  }
  const pending = normalize(boxText);
  const recorded = normalize(unwrapPastedContent(recordedPrompt));
  if (pending.length === 0 || recorded.length === 0) return false;
  if (pending === recorded) return true;
  return pending.length >= 24 && recorded.endsWith(pending);
}

/**
 * 入力欄の残存テキストが、いまから打つ本文そのもの（またはその途中まで）か（residue-clear, TESTABLE）。
 *
 * 同じ発話の前の試行が本文を打ったまま、送信の前に途切れた形に当たる。hub の再起動（自動更新・
 * デプロイ）が注入の途中に重なると、アプリは配送不明になった同じ発話を明示再送する（実機 2026-10-26:
 * 処理中に送った発話に「ホスト側の入力欄に残っていた「…」は送らずに消しました」と出た。実際には
 * 消した直後に同じ本文を打ち直し、1 回だけ届いていた）。自分の本文の覚え（`ownUnsubmittedText`）は
 * メモリにしか無く hub の再起動で消えるので、いまから打つ本文と照らす。消して打ち直しても届くのは
 * この 1 通だけで何も失われないので、消したことを知らせない（知らせると、届いた発話を消したと読める）。
 *
 * 照合は `inputBoxTextMatchesRecordedPrompt` と同じ（同文 / 長い本文は見えている末尾 24 字以上 /
 * 置き換えの表示）に、小分けの貼り付けが途中まで入った形（本文の連続した一部で 24 字以上）を足す。
 * 24 字に満たない残りは同文に限る（取り残しの「1」が本文のどこかに現れるだけで、消したことを
 * 知らせなくならないように）。
 */
export function inputBoxShowsTextBeingSent(boxText: string, text: string): boolean {
  return inputBoxTextMatchesRecordedPrompt(boxText, text) || matchInputBoxAgainstText(boxText, text, false) >= 24;
}

/** 送信確定までの本文と、残留通知が入力欄での消失を確認するための状態。 */
export class OwnUnsubmittedInput {
  injecting = true;
  seen = false;
  emptyCaptures = 0;

  constructor(readonly text: string) {}

  noteVisible(screen: string | null): void {
    if (this.seen || screen === null) return;
    const text = inputBoxResidueText(screen);
    this.seen = text !== "" && inputBoxShowsTextBeingSent(text, this.text);
  }
}

export interface ClaudeInputPreview {
  ansi: string;
  residueText: string;
}

/** 提案と残留は同じ viewport を使い、注入元が未確定とした本文は残留通知から除く。 */
export async function captureClaudeInputPreview(
  name: string, capture: () => Promise<string>, ownInputs?: Map<string, OwnUnsubmittedInput>,
): Promise<ClaudeInputPreview> {
  const previous = ownInputs?.get(name);
  const canObserve = previous !== undefined && !previous.injecting;
  let ansi: string;
  try {
    ansi = await capture();
  } catch (error) {
    if (canObserve) previous.emptyCaptures = 0;
    throw error;
  }
  const text = inputBoxResidueText(ansi);
  if (screenShowsDraftBlockedDialog(ansi)) return { ansi, residueText: text };
  const own = ownInputs?.get(name);
  const matches = own !== undefined && text !== "" && inputBoxShowsTextBeingSent(text, own.text);
  // capture の開始後に記録された本文を、古い空フレームで消さない。
  if (canObserve && previous === own) {
    if (matches) own.seen = true;
    // 読めない画面や一瞬の空描画では忘れない。まだ表示を確かめていない貼り付けは、空でも遅れて届く。
    if (own.seen && text === "" && inputBoxIsCertainlyEmpty(ansi)) {
      own.emptyCaptures += 1;
      if (own.emptyCaptures >= 2) ownInputs?.delete(name);
    } else {
      own.emptyCaptures = 0;
    }
  }
  return { ansi, residueText: matches ? "" : text };
}

function inputBoxIsCertainlyEmpty(ansi: string): boolean {
  if (!claudeComposerBarVisible(ansi) || screenShowsDialogFooter(ansi)) return false;
  const lines = ansi.split("\n").map((line) => stripSgr(line).replace(/\r$/, ""));
  const frame = findFrameAbovePrompt(lines);
  if (frame === null || !isPureFrameLine(lines[frame.bottom] ?? "")) return false;
  const prompt = lines[frame.top + 1] ?? "";
  // 枠内の通常プロンプトを要求する。`extractClaudeInputBox` の 1 行フォールバックは使わない。
  return startsWithInputPrompt(prompt) && !prompt.startsWith("!") && inputBoxRealText(ansi) === "";
}

/**
 * claude TUI のプロンプト提案文を取り出す（提案チップ表示用）。
 * 入力欄本文が薄字(faint)のみ かつ 既知プレースホルダーでない非空テキストのときだけ、その
 * 本文を返す（＝提案）。空・実テキスト（利用者入力/中断書き戻し）・プレースホルダーは null。
 * inputBoxHasRealPendingText と同じ解析(analyzeInputBox)を共有し、判定を一貫させる。
 */
export function extractInputBoxSuggestion(ansiScreen: string): string | null {
  const analysis = analyzeInputBox(ansiScreen);
  if (analysis === null || analysis.text.length === 0) return null;
  return analysis.faintOnly ? analysis.text : null;
}

/**
 * ANSI 画面から入力欄本文の可視テキスト（既知プレースホルダーは "" へ、extractClaudeInputBox
 * 準拠）と「本文がすべて薄字(faint)か」を返す。罫線ペア or 末尾 `❯` 行で領域を特定する
 * （extractClaudeInputBox と同型）。入力欄が見つからなければ null。
 */
function analyzeInputBox(ansiScreen: string): { text: string; faintOnly: boolean; prompt: string } | null {
  const rawLines = ansiScreen.split("\n").map((line) => line.replace(/\r$/, ""));
  const plain = rawLines.map((line) => stripSgr(line));
  const stripped = plain.map((line) => line.trim());

  // 罫線ペアで入力欄領域を特定する（extractClaudeInputBox と同じ規則を SGR 除去後の行へ）。
  const frame = findInputBoxFrame(plain);
  let bodyRaw: string[];
  if (frame !== null) {
    bodyRaw = rawLines.slice(frame.top + 1, frame.bottom);
  } else {
    // 罫線が無い画面は最後の `❯` 行 1 行だけを入力欄とみなす（extractClaudeInputBox と同型）。
    let sigilIndex = -1;
    for (let index = stripped.length - 1; index >= 0; index -= 1) {
      if ((stripped[index] ?? "").startsWith("❯")) {
        sigilIndex = index;
        break;
      }
    }
    if (sigilIndex < 0) return null;
    bodyRaw = [rawLines[sigilIndex] ?? ""];
  }

  // プレースホルダー（文言一致）は "" 扱い（extractClaudeInputBox が担保・後方互換）。
  // 字下げを残した行を渡す（trim した行を渡すと、入力欄の中の罫線だけの行を枠と取り違える）。
  const box = extractClaudeInputBox(plain.join("\n"));
  if (box === null) return null;
  return { text: box.text, faintOnly: bodyIsFaintOnly(bodyRaw), prompt: box.prompt };
}

/**
 * 入力欄本文（ANSI 付き raw 行）の可視文字がすべて faint（SGR 2）か。
 * SGR 状態を文字送りで追い（0 = 全リセット / 2 = faint on / 22 = faint off）、
 * 空白・モード記号（`❯ › !`）以外の可視文字だけを評価する。可視文字が 1 つも無ければ false。
 */
function bodyIsFaintOnly(bodyRaw: string[]): boolean {
  const ESC = "\u001b";
  const NBSP = " ";
  let faint = false;
  let sawPrintable = false;
  let allFaint = true;
  for (const line of bodyRaw) {
    let index = 0;
    while (index < line.length) {
      if (line[index] === ESC && line[index + 1] === "[") {
        // eslint-disable-next-line no-control-regex
        const match = /^\u001b\[([0-9;]*)m/.exec(line.slice(index));
        if (match) {
          const params = match[1] ?? "";
          const codes = params === "" ? [0] : params.split(";").map((code) => Number(code));
          // SGR を左から評価する。38/48（前景/背景色）は 2;r;g;b または 5;n の
          // サブパラメータを従えるため、その分を読み飛ばす（`38;2;255;255;255` の `2` を
          // faint(SGR 2) と誤認しない — この取り違えが色付き実テキストの誤判定原因だった）。
          for (let cursor = 0; cursor < codes.length; cursor += 1) {
            const code = codes[cursor];
            if (code === 38 || code === 48) {
              const mode = codes[cursor + 1];
              cursor += mode === 2 ? 4 : mode === 5 ? 2 : 1;
              continue;
            }
            if (code === 0 || code === 22) faint = false;
            else if (code === 2) faint = true;
          }
          index += match[0].length;
          continue;
        }
      }
      const ch = line[index] ?? "";
      // 空白・NBSP・モード記号は本文の可視性判定から除外する（記号の色は faint とは限らない）。
      if (
        ch !== " " &&
        ch !== NBSP &&
        ch !== "\t" &&
        ch !== "❯" &&
        ch !== "›" &&
        ch !== "!"
      ) {
        sawPrintable = true;
        if (!faint) allFaint = false;
      }
      index += 1;
    }
  }
  return sawPrintable && allFaint;
}

/**
 * `/login` の OAuth コード入力待ち行（実測 claude 2.1.241: `Paste code here if prompted >`）。
 * ブラウザで取得したコードを貼る唯一の入力面で、通常の入力欄（罫線ペア）は描画されない。
 */
export const LOGIN_CODE_PROMPT_MARKER = "Paste code here if prompted";

/**
 * `/login` でコード送信が失敗した後の再試行待ち行（実測 2.1.241:
 * `OAuth error: Request failed with status code 400` の下に `Press Enter to retry.`）。
 */
export const LOGIN_RETRY_MARKER = "Press Enter to retry";

/** `/login` 方式選択（`Select login method:`）のタイトル行（実測 2.1.241。フッターは `Esc to cancel` のみ）。 */
export const LOGIN_METHOD_MARKER = "Select login method";

/**
 * 成功後の継続待ち画面（CLI 2.1.241 の文字列 `Login successful. Press Enter to continue…`。
 * 入力欄は無く、Enter / Esc で閉じて通常の入力欄へ戻る）。
 * 2026-08-25 実障害: この画面を知らず「交換中」として 10s 待って失敗を返し、利用者がキャンセル
 * （Esc）すると閉じてログイン済みになる、という逆転が起きた。
 */
export const LOGIN_CONTINUE_MARKER = "to continue";

/** ダイアログ行が pane 末尾（最後の非空行）からこの行数以内にあるときだけ「生きている」とみなす。 */
const LOGIN_TAIL_WINDOW = 12;

/**
 * ダイアログ行の直下、`Esc to cancel` フッターを探す行数。
 * 実測は 2.1.241 / 2.1.281 とも **2 行**（間に空行 1 本）だが、**CLI が案内行を 1 本挿すだけで
 * `/login` 検出が丸ごと落ちる**（= chat 注入の門番が外れてコード欄へ本文を打つ / login_code_send が
 * 「入力待ちではありません」で拒否して詰む）ので余裕を持たせる。狭さで刺されたのが
 * 2026-09-24 の実障害（iOS 側の URL 抽出。窓は 1 行しか余裕が無かった）。
 * 広げた分の誤判定は `hasLoginDialogAnchor`（/login 固有の陽性根拠）で抑える。
 */
const LOGIN_FOOTER_REACH = 6;
/** 2.1.330 のコード欄は枠の中で折り返すため、枠があるときはフッターまで広めに探す。 */
const LOGIN_CODE_BOX_FOOTER_REACH = 24;

function isLoginCodeBoxTop(line: string | undefined): boolean {
  return line?.trimStart().startsWith("╭─") ?? false;
}

/** `/login` ダイアログのタイトル行（実測 2.1.241 / 2.1.281 とも単独行の `Login`）。 */
const LOGIN_TITLE_LINE = "login";

/**
 * タイトル行を marker から上へ探す窓。狭い pane では URL 断片が増えてタイトルが遠のくため広めに取る。
 */
const LOGIN_TITLE_REACH = 24;

/** `/login` のコード入力画面にある URL 案内行（陽性根拠の 1 つ）。 */
const LOGIN_URL_HINT_MARKER = "use the url below to sign in";

/**
 * `/login` の画面だという**独立した 3 つの陽性根拠**のどれか（iOS `hasLoginAnchor` と同値実装）。
 * marker の上 LOGIN_TITLE_REACH 行以内に、
 * ① 単独行の `Login` タイトル ② `Use the url below to sign in` を含む行
 * ③ `https://` と `/oauth/` を両方含む行（サインイン URL）、のいずれかがあること。
 *
 * OR にするのは、CLI が 1 つを変えても検出が落ちないようにするため（AND だと片方の変更で全滅
 * = 2026-09-24 に直した破損の再来）。逆にフッター（`Esc to cancel`）は根拠に使わない:
 * **Ink の汎用キャンセルフッター**なので `/login` の証拠にならない。根拠が無いと、Ink の折り返しで
 * 行頭に来た本文（`Paste code here if prompted` / `Select login method` / `Press Enter to retry`）と
 * 別ダイアログのフッターが噛み合って `/login` フロー中と誤判定し、chat 注入が
 * 「Claude が /login の途中です」と理由を偽って止まる（`· Tab to amend` 付きの承認ダイアログ、
 * 素の `Esc to cancel` を持つ `Select model` 等、どちらも実測で再現した）。
 *
 * 誤判定の向きについて: ここが厳しすぎて偽陰性になっても、`sendTextSubmit` は続けて
 * `classifySubmitFrame` を見る。フッターを持つ 3 面（方式選択 / コード入力待ち / retry）は
 * `screenShowsDialogFooter` の判定で注入前に止まる。フッターを持たない継続待ち画面も止めるため、
 * `screenShowsDialogFooter` 側に継続待ちの文言を足して穴を塞いでいる（2 周目の実測指摘）。
 * 「バーが無ければ dialog」ではない点に注意 — バー非検出は `unknown` で、注入は通る。
 */
function hasLoginDialogAnchor(lines: string[], markerIndex: number): boolean {
  const start = Math.max(0, markerIndex - LOGIN_TITLE_REACH);
  for (let index = markerIndex - 1; index >= start; index -= 1) {
    const text = (lines[index] ?? "").trim();
    if (text.toLowerCase() === LOGIN_TITLE_LINE) return true;
    if (text.toLowerCase().includes(LOGIN_URL_HINT_MARKER)) return true;
    if (text.includes("https://") && text.includes("/oauth/")) return true;
  }
  return false;
}

/**
 * `marker` で始まる行が、生きたダイアログとして画面にあるか（TESTABLE 内部）。
 * 会話本文が同じ文言を行頭に含むだけ（Ink の折り返し・/login の説明文）で発火しないよう、
 * (a) 末尾 LOGIN_TAIL_WINDOW 行以内 (b) 直下 `footerReach` 行以内に `Esc to cancel` フッター
 * (c) `/login` の陽性根拠（`hasLoginDialogAnchor`）、の 3 条件を課す
 * （iOS 側 ClaudeLoginPromptParser.isLiveDialogLine と同じ規則）。
 */
function liveDialogLineIndex(rawLines: string[], marker: string, footerReach: number): number | null {
  // **必ず SGR を落としてから**行頭一致を見る。ANSI 付きキャプチャ（`capture-pane -e` /
  // herdr `--format ansi`）を渡されると行頭がエスケープ列になり、全条件が黙って false になる
  // （= 門番が外れてコード欄へ本文を打つ。呼び出し側の capture 種別に依存しない）。
  const lines = rawLines.map((line) => stripSgr(line));
  let lastContent = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if ((lines[index] ?? "").trim().length > 0) {
      lastContent = index;
      break;
    }
  }
  if (lastContent < 0) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? "").trim();
    const matchesMarker = marker === LOGIN_RETRY_MARKER
      ? line.toLowerCase().startsWith(marker.toLowerCase())
      : line.startsWith(marker);
    if (!matchesMarker) continue;
    const hasCodeBox = line === LOGIN_CODE_PROMPT_MARKER && isLoginCodeBoxTop(lines[index + 1]);
    const reach = hasCodeBox ? LOGIN_CODE_BOX_FOOTER_REACH : footerReach;
    if (lastContent - index > Math.max(LOGIN_TAIL_WINDOW, reach)) return null;
    const end = Math.min(lines.length, index + 1 + reach);
    for (let below = index + 1; below < end; below += 1) {
      if (!(lines[below] ?? "").trim().toLowerCase().startsWith(ESC_TO_CANCEL)) continue;
      return hasLoginDialogAnchor(lines, index) ? index : null;
    }
    return null;
  }
  return null;
}

/** 画面が `/login` のコード入力待ちか（TESTABLE）。chat 注入の門番と login_code_send の前提確認に使う。 */
export function screenHasLoginCodePrompt(screen: string): boolean {
  return liveDialogLineIndex(screen.split("\n"), LOGIN_CODE_PROMPT_MARKER, LOGIN_FOOTER_REACH) !== null;
}

function screenHasLoginRetry(screen: string): boolean {
  return liveDialogLineIndex(screen.split("\n"), LOGIN_RETRY_MARKER, LOGIN_FOOTER_REACH) !== null;
}

function screenHasLoginMethodSelect(screen: string): boolean {
  // 2.1.330 の幅 40 桁では 3 つの選択肢が折り返し、フッターまで 10 行になる。
  return liveDialogLineIndex(screen.split("\n"), LOGIN_METHOD_MARKER, LOGIN_TAIL_WINDOW) !== null;
}

/** 成功後の継続待ち（`Login successful. Press Enter to continue…`）が pane 末尾付近にあるか。 */
export function screenHasLoginContinue(screen: string): boolean {
  const lines = screen.split("\n").map((line) => stripSgr(line));
  let lastContent = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if ((lines[index] ?? "").trim().length > 0) {
      lastContent = index;
      break;
    }
  }
  if (lastContent < 0) return false;
  for (let index = lastContent; index >= Math.max(0, lastContent - LOGIN_TAIL_WINDOW); index -= 1) {
    const text = (lines[index] ?? "").trim().toLowerCase();
    if (text.includes("login successful") && text.includes(LOGIN_CONTINUE_MARKER)) return true;
    // `Press Enter to continue` 単独は他の CLI / 本文でも出るので、`Login` タイトルを陽性根拠に要求する
    // （これが無いと本文の 1 行で chat 注入が「/login の途中」として恒久ブロックされる。実測で再現）。
    if (text.startsWith("press enter to continue") && hasLoginDialogAnchor(lines, index)) return true;
  }
  return false;
}

/**
 * 画面が `/login` フローのどこか（方式選択 / コード入力待ち / 失敗後の再試行待ち）にいるか（TESTABLE）。
 * chat 注入の門番用。コード欄以外の 2 画面も、通常本文 + Enter が選択リストや retry を
 * 押してしまうため同じく拒否する。
 */
export function screenInLoginFlow(screen: string): boolean {
  return screenHasLoginCodePrompt(screen) || screenHasLoginRetry(screen)
    || screenHasLoginMethodSelect(screen) || screenHasLoginContinue(screen);
}

/**
 * コード送出後の画面の判定:
 * - `prompt`: コード欄がまだある（CR 取りこぼし or 交換前）
 * - `retry`: OAuth 拒否（`Press Enter to retry`）
 * - `method`: 方式選択へ戻った（Esc / retry を押した等。受理ではない）
 * - `continue`: 成功後の継続待ち（`Login successful. Press Enter to continue…`）— ログインは完了
 * - `accepted`: **陽性証拠**あり — 通常入力欄（罫線ペア）の復帰
 * - `pending`: どれでもない（交換中）。「コード欄が無い」だけでは受理にしない。
 */
export type LoginCodeScreenState = "prompt" | "retry" | "method" | "continue" | "accepted" | "pending";

export function loginCodeScreenState(screen: string): LoginCodeScreenState {
  if (screenHasLoginCodePrompt(screen)) return "prompt";
  if (screenHasLoginRetry(screen)) return "retry";
  if (screenHasLoginMethodSelect(screen)) return "method";
  if (screenHasLoginContinue(screen)) return "continue";
  const lines = screen.split("\n").map((line) => stripSgr(line));
  const tail = lines.slice(-LOGIN_TAIL_WINDOW - 8);
  const rules = tail.filter((line) => isInputBoxRuleLine(line.trim())).length;
  if (rules >= 2) return "accepted";
  // 名前付きの会話は、上の罫線にタイトルが埋まって罫線に数えられない。入力欄の形で読む。
  if (findFrameAbovePrompt(tail) !== null) return "accepted";
  return "pending";
}

/**
 * `/login` でブラウザのサインインは済んだが、ログイン情報を保存できなかった画面（2.1.288+ の
 * `storage_failed`。キーチェーンがロックされた SSH 越しなどで起きる）の種別。
 * - `session_only`: 今回の起動中だけログイン済み（`Logged in for now, but …`。下に `Press Enter to continue…`）
 * - `previous_kept`: 以前のログインのまま（`… a previous login's credentials are still in place …`。`Press Enter to retry.`）
 * - `not_logged_in`: ログインできていない（`… you are not logged in.`。`Press Enter to retry.`）
 */
export type LoginStorageFailure = "session_only" | "previous_kept" | "not_logged_in";

/**
 * 保存失敗の文言を探す範囲の上限: Enter 行から `Login` タイトルまでの行数。状態行（最大 2 文）と対処案内
 * 3 行が狭い pane で折り返しても届く幅（iOS `ClaudeLoginPromptParser.storageTitleReach` と同値）。
 */
const LOGIN_STORAGE_TITLE_REACH = 48;

/**
 * 画面が `/login` の保存失敗画面か（TESTABLE。iOS `ClaudeLoginPromptParser.storageFailure` と同値）。
 * 読むのは**生きたダイアログの中だけ** = 最後の Enter 行（`Press Enter to retry` / `Press Enter to continue` /
 * `Login successful. Press Enter to continue…`）
 * から上へ、最も近い `Login` タイトル行までの間。ダイアログの上に見えている会話本文（保存失敗の文言を
 * 利用者が貼って相談した引用など）を読むと、正常なログインや OAuth の失敗を保存失敗と取り違える。
 * Ink は端末幅で折り返すので、範囲の行を空白 1 つで繋いでから文言を探す。
 * 2.1.289 の文言（バイナリ実読。`<保存先>` は `the macOS Keychain` / `the credentials file` 等）:
 * - `Logged in for now, but your new credentials could not be saved to <保存先>.`
 * - `Logged in for now, but Claude Code couldn't confirm your new credentials were saved to <保存先>.`
 * - `Sign-in completed in the browser, but your new credentials could not be saved to <保存先> — a previous login's credentials are still in place and will be used instead.`
 * - `Sign-in completed in the browser, but your credentials could not be saved to <保存先> — you are not logged in.`
 * 呼び出し側は retry / continue の画面と判定済みのときだけ使う。
 */
export function loginStorageFailure(screen: string): LoginStorageFailure | null {
  const lines = screen.split("\n").map((line) => stripSgr(line).trim());
  let marker = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = lines[index]!.toLowerCase();
    // 成功画面の `Login successful. Press Enter to continue…` も Enter 行（iOS `isContinueLine` と同値）。
    // これを落とすと、本文に貼られたダイアログの Enter 行を拾って引用内の `Login` から読んでしまう。
    if (text.startsWith("press enter to retry") || text.startsWith("press enter to continue")
      || (text.includes("login successful") && text.includes(LOGIN_CONTINUE_MARKER))) {
      marker = index;
      break;
    }
  }
  if (marker < 0) return null;
  let title = -1;
  for (let index = marker - 1; index >= Math.max(0, marker - LOGIN_STORAGE_TITLE_REACH); index -= 1) {
    if (lines[index]!.toLowerCase() === LOGIN_TITLE_LINE) {
      title = index;
      break;
    }
  }
  if (title < 0) return null;
  const joined = lines.slice(title + 1, marker).filter((line) => line.length > 0)
    .join(" ").replace(/\s+/g, " ").toLowerCase();
  const failed = joined.includes("credentials could not be saved to")
    || joined.includes("confirm your new credentials were saved to");
  if (!failed) return null;
  if (joined.includes("logged in for now")) return "session_only";
  if (joined.includes("previous login's credentials are still in place")) return "previous_kept";
  return "not_logged_in";
}

/** 保存失敗の種別ごとの利用者向け文言（login_code_send_result.error にそのまま載る）。 */
export function loginStorageFailureMessage(failure: LoginStorageFailure): string {
  switch (failure) {
    case "session_only":
      return "ログインはできましたが、ログイン情報をホストに保存できませんでした（この Claude を終了すると、もう一度ログインが必要です）";
    case "previous_kept":
      return "サインインは完了しましたが、ログイン情報をホストに保存できなかったため、以前のログインのままです";
    case "not_logged_in":
      return "サインインは完了しましたが、ログイン情報をホストに保存できず、ログインできていません";
  }
}

/**
 * retry 画面の理由行。`OAuth error` で始まる行（末尾窓内の最後のもの）だけを採用する。
 * 直上行フォールバックは持たない（コードをエコーしたコード欄の行が理由として result / ログへ
 * 漏れる）。念のためコード欄マーカーを含む行は採用しない。
 */
export function loginCodeErrorLine(screen: string): string | null {
  const lines = screen.split("\n").map((line) => stripSgr(line).trim());
  const tail = lines.slice(-LOGIN_TAIL_WINDOW - 8);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const text = tail[index] ?? "";
    if (text.startsWith("OAuth error") && !text.includes(LOGIN_CODE_PROMPT_MARKER)) {
      return text.slice(0, 200);
    }
  }
  return null;
}

/**
 * login-code 経路の失敗（利用者へそのまま出せる文言だけを message に持つ）。
 * コード本文を含む生の backend エラー（tmux の args 等）を result / diag に流さないための型。
 * chat 注入の門番（1 キーも送る前の確定拒否）にも使う — hub はこの型を「未送出の失敗」として
 * uncertain（配送不明）に積まない。
 */
/**
 * 本文を 1 キーも打つ前に注入を諦めたときのエラー（**非配達が確定**）。
 * hub はこれを `uncertain`（配送不明）に積まず失敗として片付ける: uncertain は
 * 「二重送信が怖くて消せない」分類なので、非配達が確定しているものを積むと
 * 削除不能・後続ブロックのゾンビになる（`sessionHub` の同名コメント参照）。
 */
export class ChatInjectionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatInjectionRejectedError";
  }
}

/**
 * 本文を打ち始める前に注入を見送った（hub が終了の準備に入った, graceful shutdown）。1 キーも打っていない
 * ので、hub は発話を queue へ戻して queued のまま残し、次の hub が届ける。配送不明（uncertain）にも、
 * 非配達の確定（`ChatInjectionRejectedError`）にもしない。
 */
export class ChatInjectionDeferredError extends Error {
  constructor() {
    super("hub の終了の準備中のため、本文を打ち始める前に見送った（次の hub が届ける）");
    this.name = "ChatInjectionDeferredError";
  }
}

/**
 * `tmux ls` の失敗が「tmux サーバが無い」ことを表すか（空集合として扱ってよいか, TESTABLE）。
 * - `no server running on …`: socket ファイルはあるが、誰も listen していない
 * - `no sessions`
 *
 * socket ファイルそのものが無い形（`error connecting to … (No such file or directory)`）は**サーバ不在と読まない**。
 * tmux は自分では socket ファイルを消さない（`kill-server` でも自然終了でも残る。tmux 3.7 実測）ので、これが出るのは
 * tmux 以外（/tmp の掃除等）が消したときで、そのときサーバが動いていることがある（`kill -USR1` で socket を作り直すと
 * 会話が出てくる。このマシンでも再起動なしで起きた: 2026-09-13・09-26）。サーバ不在と読むと、reaper が生きている
 * 会話を回収して送信待ちの発話を捨て、開き直しで同じ会話の claude を二重に起動する（独立検証 2026-10-26 で再現）。
 * 判定できない失敗として投げる（reaper は tmux の会話の回収だけを見送る）。実 tmux のランナーは、この形を返す前に
 * socket を開いているプロセスを調べ、居なければ `no server running` に置き換え、tmux サーバが居れば socket を作り直して
 * 打ち直す（`withMissingTmuxSocketRecovery`）。ここまで届くのは見分けられなかったときだけ。
 */
export function tmuxServerAbsent(output: string): boolean {
  const text = output.toLowerCase();
  return text.includes("no server running") || text.includes("no sessions");
}

/** `mayStartTyping` が false（hub の終了の準備中）なら、打ち始める前に `ChatInjectionDeferredError` で抜ける。 */
export function deferIfStopping(options: Pick<SendTextSubmitOptions, "mayStartTyping">): void {
  if (options.mayStartTyping?.() === false) throw new ChatInjectionDeferredError();
}

export class LoginCodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginCodeError";
  }
}

/** login_code_send が拒否するメッセージ（コード入力待ちでない）。 */
export const LOGIN_CODE_PROMPT_NOT_VISIBLE =
  "Claude はログインコードの入力待ちではありません（/login を実行してから送ってください）";

/** retry 画面で login_code_send されたときの案内。 */
export const LOGIN_CODE_RETRY_PENDING =
  "Claude は再試行待ちです。「もう一度」を押してから、新しいコードを送ってください";

/** chat 注入が `/login` フロー中の画面を検出したときの拒否文言（hub が会話本文へそのまま出す）。 */
export const CHAT_BLOCKED_BY_LOGIN_PROMPT =
  "Claude が /login の途中です。転写カードから操作するか、キャンセルしてから送ってください";

/** コード送出は届いたが、待ってもコード欄が消えない（CR 取りこぼし・TUI 停止）。 */
export const LOGIN_CODE_NOT_ACCEPTED =
  "コードが Claude に受理されませんでした（もう一度送るか、ホスト側の画面を確認してください）";

/** コード本文がコード欄に反映されなかった（send-text 取りこぼし）。CR は撃たない。 */
export const LOGIN_CODE_NOT_ECHOED =
  "コードが入力欄に反映されませんでした（もう一度送ってください）";

/**
 * 打つ前のコード欄に前の入力が残っていて、消せなかった（または消す手段が無い）。
 * 残りの後ろへ足すと壊れたコードを送ってワンタイムコードを焼くので、何も打たずに断る。
 */
export const LOGIN_CODE_FIELD_NOT_EMPTY =
  "コード欄に前の入力が残っていて消せませんでした（キャンセルして /login をやり直してから送ってください）";

/** 交換が長引き、受理も拒否も確定しなかった。 */
export const LOGIN_CODE_UNSETTLED =
  "ログインの結果を確認できませんでした（ホスト側の画面を確認してください）";

/** login_code_send の失敗を利用者向け文言へ写す（コード本文・内部 args を漏らさない）。 */
export function loginCodeErrorMessage(error: unknown): string {
  if (error instanceof LoginCodeError) return error.message;
  const name = error instanceof Error ? error.name : "Error";
  return `コードの送出に失敗しました（${name}）`;
}

/** backend 非依存の login-code 送出手順の注入点。 */
export interface LoginCodeSubmitOps {
  /** 画面（判定不能は null）。 */
  capture: () => Promise<string | null>;
  sendLiteral: (text: string) => Promise<void>;
  sendEnter: () => Promise<void>;
  /**
   * コード欄を空にするキー（C-u = kill-line）を 1 回送る。打つ前の欄に前の入力が残っているときだけ使う。
   * 無ければ、残っているときは打たずに断る。
   */
  sendClear?: () => Promise<void>;
  /** 本文→CR の間隔（Ink の取り込み窓。実測 300ms 未満で CR が飲まれる）。 */
  delayMs: number;
  /** 画面ポーリング間隔。 */
  pollMs: number;
  /** CR 1 回あたり、コード欄が消えるのを待つ上限。交換中（pending）はこの 2 倍まで待つ。 */
  settleMs: number;
  now?: () => number;
}

/** コード欄のマスク表示の 1 字（実測 2.1.325）。 */
const LOGIN_CODE_MASK_CHAR = "*";

/** Ink が幅に収まらない行の末尾を切ったときに付ける省略記号（実測 2.1.325、herdr の pane 幅 119 桁）。 */
const LOGIN_CODE_TRUNCATION_MARK = "…";

/** コード欄が次の行へ折り返したとき、続きとして読む行数の上限。 */
const LOGIN_CODE_WRAP_REACH = 4;

/**
 * コード欄に表示されている中身（TESTABLE）。マスク（`*`）も省略記号（`…`）も表示のまま返す。
 * コード入力待ちの画面でなければ null、欄が空なら ""。
 *
 * 折り返しにも備える（実測は `…` で切る形だけ。折り返しの形は未実測）: コード欄の直下に続く、
 * 空白を含まない行（コードは空白を含まない。`Esc to cancel` などの文は空白を含む）を続きとして足す。
 */
export function loginCodeFieldText(screen: string): string | null {
  const lines = screen.split("\n").map((line) => stripSgr(line));
  const index = liveDialogLineIndex(lines, LOGIN_CODE_PROMPT_MARKER, LOGIN_FOOTER_REACH);
  if (index === null) return null;
  if (lines[index]?.trim() === LOGIN_CODE_PROMPT_MARKER && isLoginCodeBoxTop(lines[index + 1])) {
    return readLoginCodeBox(lines, index);
  }
  let text = (lines[index] ?? "").trim().slice(LOGIN_CODE_PROMPT_MARKER.length).trimStart();
  if (text.startsWith(">")) text = text.slice(1);
  text = text.trim();
  if (text.length === 0) return "";
  const end = Math.min(lines.length, index + 1 + LOGIN_CODE_WRAP_REACH);
  for (let below = index + 1; below < end; below += 1) {
    const next = (lines[below] ?? "").trim();
    if (next.length === 0 || /\s/.test(next)) break;
    text += next;
  }
  return text;
}

/** 2.1.330 の枠付き入力欄。上下の罫線と、マスクが続く各行を読む。 */
function readLoginCodeBox(lines: string[], markerIndex: number): string | null {
  const end = Math.min(lines.length, markerIndex + 1 + LOGIN_CODE_BOX_FOOTER_REACH);
  const rows: string[] = [];
  for (let index = markerIndex + 2; index < end; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (/^╰─+╯$/.test(line)) return rows.length === 0 ? null : rows.join("");
    const content = /^│ *([!-~]*) *│$/.exec(line)?.[1];
    if (content === undefined) return null;
    rows.push(content);
  }
  return null;
}

/**
 * コード欄に本文が反映されたか（TESTABLE）。**打つ前の欄が空だったこと**を前提にする
 * （`submitLoginCode` が打つ前に確かめ、残っていれば空にしてから打つ）。
 *
 * - 末尾が見える形: 入力は末尾 6 文字以外マスク表示される実測に合わせ、末尾 6 文字で照合する（従来どおり）。
 * - 幅で切られた形（実測 2.1.325・pane 幅 119 桁: `Paste code here if prompted >****…****…`）: 末尾 6 文字は
 *   見えない。欄の中身が「`*` だけが 1 字以上並び、末尾が `…`」で、見えている `*` の数がコードの長さより
 *   少ないときに反映ありとみなす。`…` は欄の中身が行に収まらなかった（= 見えている `*` より多く入った）
 *   証拠で、打つ前の欄は空だったので、その中身は今回打った分だけ。
 *
 * 確かめきれない部分: 切られた形では、`…` より後ろ（コードの末尾側）が欄に届いたかは見えない。
 * 行に収まる長さを超えて届いた後で取りこぼした場合（例: 100 字のコードの 95 字目で切れた）は
 * 見分けられず、Enter を撃つ。行に収まる長さで止まった取りこぼしは末尾が見えるので、従来どおり断れる。
 */
export function loginCodeEchoed(screen: string, code: string): boolean {
  const field = loginCodeFieldText(screen);
  if (field === null || field.length === 0) return false;
  const probe = code.slice(-Math.min(6, code.length));
  if (field.includes(probe)) return true;
  if (!field.endsWith(LOGIN_CODE_TRUNCATION_MARK)) return false;
  const visible = field.slice(0, -LOGIN_CODE_TRUNCATION_MARK.length);
  if (visible.length === 0) return false;
  for (const char of visible) {
    if (char !== LOGIN_CODE_MASK_CHAR) return false;
  }
  return visible.length < code.length;
}

/** 打つ前のコード欄を空にするとき、C-u を送る回数の上限。 */
const LOGIN_CODE_CLEAR_ATTEMPTS = 2;

/**
 * 打つ前のコード欄に残っている前の入力を C-u で消す（`submitLoginCode` の内部）。
 * 消えたのを画面で確かめられなければ、何も打たずに `LOGIN_CODE_FIELD_NOT_EMPTY` で断る。
 *
 * 2.1.330 の枠付き入力欄では C-u がカーソルより前の表示行を消す。空になったことを
 * 確かめてから次のコードを打つ。
 */
async function clearLoginCodeField(ops: LoginCodeSubmitOps, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (ops.sendClear === undefined) throw new LoginCodeError(LOGIN_CODE_FIELD_NOT_EMPTY);
  for (let attempt = 0; attempt < LOGIN_CODE_CLEAR_ATTEMPTS; attempt += 1) {
    await ops.sendClear();
    for (let look = 0; look < 2; look += 1) {
      await sleep(look === 0 ? ops.delayMs : ops.pollMs);
      const screen = await ops.capture();
      if (screen === null) continue;
      // コード欄が消えた（別の画面になった）ら、これ以上キーを送らない。
      if (loginCodeScreenState(screen) !== "prompt") throw new LoginCodeError(LOGIN_CODE_FIELD_NOT_EMPTY);
      if (loginCodeFieldText(screen) === "") return;
    }
  }
  throw new LoginCodeError(LOGIN_CODE_FIELD_NOT_EMPTY);
}

/**
 * `/login` のコードを送出し、結果を画面で確定させる（tmux / herdr 共通, TESTABLE）。
 * - 送出前にコード欄が無ければ何も送らず throw（retry 画面は専用の案内）
 * - 本文送出後、コード欄へのエコーを確認してから CR（反映していなければ CR を撃たず throw —
 *   切り詰めたコードを送ってワンタイムコードを焼かない）
 * - CR 後は `loginCodeScreenState` で待つ。retry / method は即 throw（余分な CR で retry を
 *   押さない）。accepted（陽性証拠）で受理。prompt が settleMs 残れば **再キャプチャして prompt
 *   のときだけ** CR を 1 回再送。pending は settleMs×2 まで待ち、確定しなければ throw。
 *   暗黙の ok は返さない。
 */
export async function submitLoginCode(code: string, ops: LoginCodeSubmitOps): Promise<void> {
  const now = ops.now ?? (() => Date.now());
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const initial = await ops.capture();
  const initialState = initial === null ? "pending" : loginCodeScreenState(initial);
  if (initialState === "retry") throw new LoginCodeError(LOGIN_CODE_RETRY_PENDING);
  if (initial === null || initialState !== "prompt") throw new LoginCodeError(LOGIN_CODE_PROMPT_NOT_VISIBLE);
  const field = loginCodeFieldText(initial);
  if (field === null) throw new LoginCodeError(LOGIN_CODE_PROMPT_NOT_VISIBLE);
  // 前の試行の入力が欄に残っている（反映を確かめられず Enter を撃たなかった等）と、後ろへ足して
  // 壊れたコードを送ってしまう。空にしてから打つ（反映の判定も「打つ前は空」を前提にしている）。
  if (field !== "") await clearLoginCodeField(ops, sleep);

  await ops.sendLiteral(code);
  await sleep(ops.delayMs);
  let echoed = false;
  for (let attempt = 0; attempt < 2 && !echoed; attempt += 1) {
    if (attempt > 0) await sleep(ops.pollMs);
    const screen = await ops.capture();
    echoed = screen !== null && loginCodeEchoed(screen, code);
  }
  if (!echoed) throw new LoginCodeError(LOGIN_CODE_NOT_ECHOED);

  const start = now();
  const pendingDeadline = start + ops.settleMs * 2;
  let entersSent = 0;
  let continueEnters = 0;
  let state: LoginCodeScreenState = "prompt";
  while (true) {
    if (state === "prompt") {
      if (entersSent >= 2) throw new LoginCodeError(LOGIN_CODE_NOT_ACCEPTED);
      await ops.sendEnter();
      entersSent += 1;
    } else if (state === "continue") {
      // ログインは完了している。継続待ちを Enter で閉じて入力欄へ戻す（最大 2 回）。閉じられなくても
      // 失敗にはしない（iOS 側は成功画面を「続ける」カードとして転写できる）。
      if (continueEnters >= 2) return;
      await ops.sendEnter();
      continueEnters += 1;
    }
    const attemptDeadline = now() + ops.settleMs;
    for (;;) {
      await sleep(ops.pollMs);
      const screen = await ops.capture();
      state = screen === null ? "pending" : loginCodeScreenState(screen);
      // 保存失敗（2.1.288+）はコードの拒否ではない。retry / continue どちらの形でも Enter は押さず、
      // 事情を返して利用者に委ねる（continue の形は「今回だけログイン済み」で、Enter で閉じると
      // 警告が画面から消える。retry の形で Enter を押すとサインインからやり直しになる）。
      const storageFailure = screen !== null && (state === "retry" || state === "continue")
        ? loginStorageFailure(screen)
        : null;
      if (storageFailure !== null) throw new LoginCodeError(loginStorageFailureMessage(storageFailure));
      if (state === "retry") {
        const reason = screen === null ? null : loginCodeErrorLine(screen);
        throw new LoginCodeError(
          `コードが拒否されました${reason !== null ? `（${reason}）` : ""}。もう一度サインインしてください`,
        );
      }
      if (state === "method") {
        throw new LoginCodeError("ログインが中断され、方式選択に戻りました。/login をやり直してください");
      }
      if (state === "accepted") return;
      if (state === "continue") break;
      if (state === "prompt" && now() >= attemptDeadline) break;
      if (state === "pending" && now() >= pendingDeadline) {
        // 継続待ちを閉じた後の描画遅延なら成功として扱う（継続画面を一度でも見ている）。
        if (continueEnters > 0) return;
        throw new LoginCodeError(LOGIN_CODE_UNSETTLED);
      }
    }
  }
}

/** 入力欄の行群を「モード記号 + 本文」へ分解する。 */
function splitInputPrompt(bodyLines: string[]): ClaudeInputBox {
  const body = [...bodyLines];
  const first = body[0] ?? "";
  const sigil = INPUT_PROMPT_SIGILS.find((s) => first.startsWith(s));
  if (sigil !== undefined) body[0] = first.slice(sigil.length);
  const text = body.join("\n").trim();
  return { prompt: sigil ?? "", text: isInputPlaceholder(text) ? "" : text };
}

/**
 * 発行するのは ls / capture-pane / send-keys / kill-session など即応するコマンドだけで、
 * 正当に長引くものは無い。無期限に待つと、これを直列 await する engine の read loop
 * （以後の全メッセージを読まなくなる）と hub の tick ループが同時に止まるため、
 * 上限を切って「失敗」として返す（`gitService` の execFile と同じ規約）。
 */
const TMUX_TIMEOUT_MS = 15_000;

/**
 * 実 tmux を起動する既定ランナー。tmux 非0 exit は throw せず結果で表現する。
 * 場所は命令のたびに決める（hub と engine は長く動くので、後から入れた tmux も使えるように）。
 * socket ファイルが消えたときの確かめ直し（`withMissingTmuxSocketRecovery`）を通す。`socketProbe` が null なら通さない。
 */
export function processTmuxCommandRunner(
  tmuxPath: string | (() => string) = defaultTmuxPath,
  timeoutMs: number = TMUX_TIMEOUT_MS,
  socketProbe: TmuxSocketProbe | null = defaultTmuxSocketProbe,
): TmuxCommandRunner {
  const run: TmuxCommandRunner = (args, input) =>
    new Promise((resolve, reject) => {
      const child = execFileActive(typeof tmuxPath === "string" ? tmuxPath : tmuxPath(), args, {
        maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs,
      }, (error, stdout, stderr) => {
        if (error && typeof (error as NodeJS.ErrnoException).code === "string") {
          // 実行ファイル起動自体の失敗（ENOENT 等）のみ throw（Swift 版と同じ境界）。
          reject(error);
          return;
        }
        const exitCode = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolve({ exitCode, stdout: String(stdout), stderr: String(stderr) });
      });
      // 標準入力で渡す本文（`load-buffer -`）。tmux が読まずに終わっても落ちないよう、書き込みの
      // 失敗は握る（結果は exit code で返る）。
      if (input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(input);
      }
    });
  return socketProbe === null ? run : withMissingTmuxSocketRecovery(run, socketProbe);
}

/**
 * socket ファイルが消えた tmux サーバの確かめ直しに使う OS 操作（テストで差し替える）。
 * socket を開いているプロセスの特定は Codex daemon の入れ替えと同じもの（lsof、無ければ /proc）を使う。
 */
export interface TmuxSocketProbe {
  /** socket を開いているプロセスの pid。調べられなければ null。 */
  findSocketPids(socketPath: string): Promise<number[] | null>;
  /** pid のコマンドライン。取れなければ null。 */
  readCommand(pid: number): Promise<string | null>;
  /** シグナルを送る。送れなければ（既に居ない等）false。 */
  signal(pid: number, signal: NodeJS.Signals): boolean;
  socketExists(socketPath: string): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const defaultTmuxSocketProbe: TmuxSocketProbe = {
  findSocketPids: (socketPath) => defaultCodexAppServerProcessControl.findSocketPids(socketPath),
  readCommand: (pid) => defaultCodexAppServerProcessControl.readCommand(pid),
  signal: (pid, signal) => defaultCodexAppServerProcessControl.signal(pid, signal),
  socketExists: (socketPath) => {
    try {
      return fs.statSync(socketPath).isSocket();
    } catch {
      return false;
    }
  },
  sleep: (ms) => sleepMs(ms),
  now: () => Date.now(),
};

/** socket ファイルが消えたときの確かめ直しの結果。 */
export type MissingTmuxSocketVerdict =
  /** socket を開いているプロセスが無い = サーバは動いていない。 */
  | { kind: "absent" }
  /** socket ファイルが戻った（tmux サーバへ SIGUSR1 を送って作り直させた、または調べている間に誰かが起こした）。 */
  | { kind: "restored"; signalledPids: number[] }
  /** 見分けられない（調べられない・tmux 以外が開いている・作り直されない）。 */
  | { kind: "unknown" };

/** 「サーバ不在」と確かめた結果を使い回す時間。一覧の取り直しが続いても毎回 lsof を走らせない。 */
const MISSING_SOCKET_ABSENT_CACHE_MS = 10_000;
/** SIGUSR1 を送ってから socket ファイルが戻るのを待つ上限と間隔。 */
const MISSING_SOCKET_RESTORE_WAIT_MS = 1_000;
const MISSING_SOCKET_RESTORE_POLL_MS = 50;

/**
 * tmux の失敗の出力が「socket ファイルが無い」形なら、そのパスを返す（TESTABLE）。
 * `error connecting to <path> (No such file or directory)`（tmux 3.7 実測。接続の段階の失敗で、サーバへは何も届いていない）。
 */
export function missingTmuxSocketPath(output: string): string | null {
  const match = /error connecting to (.+?) \(No such file or directory\)/.exec(output);
  return match?.[1] ?? null;
}

/** コマンドラインが tmux のプロセスか（`/opt/homebrew/bin/tmux new …`・`tmux: server …` 等）。 */
function isTmuxCommandLine(command: string): boolean {
  const program = path.basename(command.trim().split(/\s+/)[0] ?? "");
  return program === "tmux" || program === "tmux:";
}

/**
 * socket ファイルが消えた `socketPath` のサーバを確かめる（TESTABLE）。
 * tmux は自分では socket ファイルを消さない（`kill-server` でも自然終了でも残る。tmux 3.7 実測）ので、これは tmux 以外
 * （/tmp の掃除等）が消したときで、サーバが動いていることも、動いていないこともある。消えた socket もサーバのプロセスは
 * 開いたままで、lsof にはパスの名前で出る（接続しているクライアントは `->0x…` で出る。macOS 実測）。
 * - 誰も開いていない → サーバは動いていない（`absent`）
 * - 開いているのが tmux のサーバ 1 つだけ → SIGUSR1 を送って作り直させる（tmux(1): socket を誤って消したら SIGUSR1 で作り直せる）。
 *   socket ファイルが戻れば `restored`
 * - それ以外 → `unknown`（従来どおり、サーバ不在とは読まない）
 */
export async function checkMissingTmuxSocket(socketPath: string, probe: TmuxSocketProbe): Promise<MissingTmuxSocketVerdict> {
  const pids = await probe.findSocketPids(socketPath).catch(() => null);
  if (pids === null) return { kind: "unknown" };
  if (pids.length === 0) {
    // 調べている間に `tmux new` 等がサーバを起こしたなら、打ち直せば答えが返る。
    return probe.socketExists(socketPath) ? { kind: "restored", signalledPids: [] } : { kind: "absent" };
  }
  // 同じパスの名前を持つプロセスが 2 つ以上 = 置き去りのサーバが混ざっている。どちらにも作り直させると、socket を
  // 取り合って片方の会話が見えなくなるので触らない。
  if (pids.length > 1) return { kind: "unknown" };
  const command = await probe.readCommand(pids[0]!).catch(() => null);
  if (command === null || !isTmuxCommandLine(command)) return { kind: "unknown" };
  const signalled = pids.filter((pid) => probe.signal(pid, "SIGUSR1"));
  for (let waited = 0; ; waited += MISSING_SOCKET_RESTORE_POLL_MS) {
    if (probe.socketExists(socketPath)) return { kind: "restored", signalledPids: signalled };
    if (waited >= MISSING_SOCKET_RESTORE_WAIT_MS) return { kind: "unknown" };
    await probe.sleep(MISSING_SOCKET_RESTORE_POLL_MS);
  }
}

/**
 * 実 tmux のランナーに、socket ファイルが消えたときの確かめ直しを足す（TESTABLE）。
 * 以前はこの形を「判定できない失敗」として返し続け、/tmp の掃除で socket が消えた後は、tmux を使っていなくても
 * 会話一覧の取得が `tmux_error` で失敗し、reaper は tmux の会話の回収を毎分見送っていた（2026-12-09）。
 * - `absent`: socket ファイルが残っていてサーバが居ないときと同じ状態なので、tmux がその状態で返す
 *   `no server running on <path>` に置き換える（`tmuxServerAbsent` が空集合として読む）
 * - `restored`: 同じコマンドを 1 回だけ打ち直す。最初の 1 回は接続の段階で失敗していて、サーバへは何も届いて
 *   いないので、打ち直しても二重にならない
 * - `unknown`: 元の失敗のまま返す
 */
export function withMissingTmuxSocketRecovery(run: TmuxCommandRunner, probe: TmuxSocketProbe): TmuxCommandRunner {
  const absentUntil = new Map<string, number>();
  const inflight = new Map<string, Promise<MissingTmuxSocketVerdict>>();
  const verdictFor = async (socketPath: string): Promise<MissingTmuxSocketVerdict> => {
    const until = absentUntil.get(socketPath);
    if (until !== undefined && probe.now() < until && !probe.socketExists(socketPath)) return { kind: "absent" };
    let pending = inflight.get(socketPath);
    if (pending === undefined) {
      pending = checkMissingTmuxSocket(socketPath, probe).then((verdict) => {
        if (verdict.kind === "absent") absentUntil.set(socketPath, probe.now() + MISSING_SOCKET_ABSENT_CACHE_MS);
        else absentUntil.delete(socketPath);
        return verdict;
      }).finally(() => inflight.delete(socketPath));
      inflight.set(socketPath, pending);
    }
    return pending;
  };
  return async (args, input) => {
    const result = await run(args, input);
    if (result.exitCode === 0) return result;
    const socketPath = missingTmuxSocketPath(result.stderr);
    if (socketPath === null) return result;
    const verdict = await verdictFor(socketPath);
    if (verdict.kind === "absent") return { ...result, stderr: `no server running on ${socketPath}\n` };
    if (verdict.kind === "restored") return run(args, input);
    return result;
  };
}

/** TmuxSessionManager が投げる型付きエラー。 */
export class TmuxFailedError extends Error {
  constructor(
    public readonly args: string[],
    public readonly exitCode: number,
    public readonly stderr: string,
  ) {
    super(`tmux ${args.join(" ")} failed (exit ${exitCode}): ${stderr}`);
    this.name = "TmuxFailedError";
  }
}

/**
 * ボトムバーの**下**に常駐しうる TUI 行か（artifact タブ `\u29c9 <名前>` / agents パネルの
 * `\u23fa main` `\u25ef <agent名>`）。これらを読み飛ばさずに「最下行 = バー」と決め打つと、
 * subagent を走らせている会話でバーを見失う（iOS 側 `shouldSkipTailLine` と同じ規則。
 * 2026-07-29 にライブビュー全滅を起こした実障害と同型）。
 */
function isTrailingTuiLine(line: string): boolean {
  const trimmed = line.trim();
  const first = trimmed.codePointAt(0);
  // 2.1.340 の Remote Control は、端末の幅によってボトムバーの下に別行で接続状況を出す。
  // 通常の入力欄のバーが一緒に見えている場合にだけ読み飛ばせる常駐表示。
  if (line.startsWith("  ") && (trimmed === "/rc active" || trimmed === "/rc connecting…" ||
      trimmed === "/rc connecting..." || trimmed.startsWith("tmux focus-events off · add "))) return true;
  return first === 0x29c9 || first === 0x23fa || first === 0x25ef || first === 0x25cf;
}

/**
 * claude TUI のモード行（ボトムバー）か。`\u23f5\u23f5`=auto/acceptEdits, `\u23f8`=manual/plan の
 * 行頭グリフを必須にする（`shared/permissionMode.ts` と同じ規則）。定型句の部分一致で
 * 拾うと、会話本文やダイアログの選択肢が同じ語（`for agents` 等）を含むだけで誤検出する。
 * 旧版互換で単独の `? for shortcuts` 行も認める。
 */
function isComposerBarLine(line: string): boolean {
  const trimmed = line.trim();
  // シェルモード（入力欄の先頭 `!`）ではバーがモード記号を持たない（実測 2.1.278:
  // `! for shell mode`）。これを外すとシェルモード送信だけ再送判定が効かなくなる。
  if (trimmed.startsWith("!") && trimmed.includes("for shell mode")) return true;
  if (trimmed === "? for shortcuts") return true;
  const first = trimmed.codePointAt(0);
  return first === 0x23f5 || first === 0x23f8;
}

/**
 * ダイアログのフッター行が**画面下部に**出ているか（＝積極的なダイアログ判定）。
 * 実測 2.1.278 の 2 形: 設問/選択は `Enter to select · ↑/↓ to navigate · Esc to cancel`、
 * ツール承認は `Esc to cancel · Tab to amend`。どちらも行頭から始まる。確認系ダイアログの
 * `Enter to confirm · Esc to cancel` はここに含めない（Enter の後に出たときは「判別できない画面」のまま扱い、
 * 次の Enter を撃たない）。打ち始める前の門番は `screenShowsConfirmDialogFooter` で別に断る。
 *
 * バー非検出（`claudeComposerBarVisible === false`）を「ダイアログ」と見なして送信を拒む
 * 設計は、未知のフレーム（起動直後・制限待ち等）で送信が丸ごと不能になるため採らない。
 * **本文を打つかどうかの門番はこちら（積極判定・見逃しは従来動作）**、
 * **Enter を撃ち直すかどうかはバー検出（fail-closed・見逃しは再送しないだけ）** と役割を分ける。
 * 会話本文の引用で誤検出しないよう、末尾の数行に限り trim 後の行頭一致で見る
 * （`screenHasSelectionFooter` と同じ硬化）。
 */
const DRAFT_BLOCKED_FOOTER = "Send or clear your message to answer";
const DIALOG_SETTLING_FOOTER = "You can answer in a moment";
const DRAFT_STASH_HINT = "ctrl+s to stash";
export const DIALOG_WAITING_FOR_DRAFT = "dialog_waiting_for_draft";

/** The waiting footer sits immediately above the composer, outside the draft itself. */
function draftBlockedFooterIndex(lines: string[], includeSettling = false): number {
  const frame = findInputBoxFrame(lines);
  if (frame === null || !/^\s*[❯›!]/u.test(lines[frame.top + 1] ?? "")) return -1;
  let footer = frame.top - 1;
  while (footer >= 0 && lines[footer]?.trim() === "") footer -= 1;
  let hint = lines[footer]?.trim() ?? "";
  if (hint.toLowerCase() === DRAFT_STASH_HINT) {
    do { footer -= 1; } while (footer >= 0 && lines[footer]?.trim() === "");
    hint = (lines[footer]?.trim() ?? "").replace(/ ·$/u, "");
  }
  const waitingPrefix = DRAFT_BLOCKED_FOOTER + " · ";
  return hint === DRAFT_BLOCKED_FOOTER ||
    (hint.startsWith(waitingPrefix) && hint.slice(waitingPrefix.length).toLowerCase() === DRAFT_STASH_HINT) ||
    (includeSettling && hint === DIALOG_SETTLING_FOOTER)
    ? footer : -1;
}

export function screenShowsDraftBlockedDialog(screen: string | null): boolean {
  return screen !== null && screen.includes(DRAFT_BLOCKED_FOOTER) &&
    draftBlockedFooterIndex(screen.split("\n").map(stripSgr)) >= 0;
}

/** Look for the stash only in status rows below the composer. */
export function screenShowsStashedDraft(screen: string | null): boolean {
  if (screen === null || !screen.includes("draft stashed")) return false;
  const lines = screen.split("\n").map(stripSgr);
  const frame = findInputBoxFrame(lines);
  return frame !== null && lines.slice(frame.bottom + 1).some((line) => /(?:^|\s)draft stashed(?:\s|$)/u.test(line));
}

/** An occupied stash removes the Ctrl+S hint, including in narrow panes. */
export function screenAllowsDraftStash(screen: string): boolean {
  const lines = screen.split("\n").map(stripSgr);
  const frame = findInputBoxFrame(lines);
  const footer = draftBlockedFooterIndex(lines);
  if (frame === null || footer < 0) return false;
  const advertised = lines.slice(footer, frame.top).some((line) => line.trimEnd().toLowerCase().endsWith(DRAFT_STASH_HINT));
  return advertised && !screenShowsStashedDraft(screen);
}

export function screenDialogInputBlocked(screen: string | null): boolean {
  return screenShowsDraftBlockedDialog(screen) || (screen !== null && screen.includes(DIALOG_SETTLING_FOOTER) &&
    draftBlockedFooterIndex(screen.split("\n").map(stripSgr), true) >= 0);
}

/** Refuse chat without discarding the terminal's draft or dismissing the pending dialog. */
export function rejectDraftBlockedChat(screen: string | null): void {
  if (screenDialogInputBlocked(screen)) throw new ChatInjectionRejectedError(DIALOG_WAITING_FOR_DRAFT);
}

export function rejectClaudeAccountDialog(screen: string | null): void {
  if (screen !== null && claudeAccountDialogVisible(screen)) {
    throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
  }
}

export function screenShowsDialogFooter(screen: string): boolean {
  if (screenDialogInputBlocked(screen)) return true;
  if (parseQuestionAskFrame(screen) !== null && !claudeComposerBarVisible(screen)) return true;
  const bottom = screen
    .split("\n")
    .map((line) => stripSgr(line).trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-DIALOG_FOOTER_WINDOW_LINES);
  return bottom
    .some((line) => {
      const trimmed = line.trim();
      const lower = trimmed.toLowerCase();
      // ダイアログの下に残った貼り付け案内を入力欄のバーと誤認しても、行頭のフッターを優先する。
      if (lower.startsWith(ENTER_TO_SELECT) || lower.startsWith(ESC_TO_CANCEL)) return true;
      if (isClaudeSelectionFooterLine(trimmed) || isClaudeApprovalFooterLine(trimmed)) {
        return !claudeComposerBarVisible(screen);
      }

      // `/login` 成功後の継続待ち（`Login successful. Press Enter to continue…`）は**フッターを持たない**。
      // これを落とすと `classifySubmitFrame` が `unknown` になり、注入が通ってしまう:
      // 本文を打って Enter → Enter が継続待ちを閉じて本文は消え、次のフレームでは空の入力欄が
      // 見えるので送信確定ループが `submitted` を返す = **無言の配送済みレシート**
      // （2026-09-24 セルフレビュー 2 周目で実測。ここが `/login` フロー唯一の非フッター面）。
      return lower.startsWith("press enter to continue")
        || (lower.includes("login successful") && lower.includes("to continue"));
    });
}

/**
 * 確認系ダイアログ（Dialog 部品の既定フッター `Enter to confirm · Esc to cancel`。`/cd` の移動先の確認・MCP の承認・
 * フォルダ信頼・`/model` 等）が画面下部に出ているか（session-workdir-change, TESTABLE）。送信の門番は、打ち始める前
 * （と送信確定ループの Enter の前）にこれが見えたら本文を打たずに断る: 入力欄へ落ちた本文は画面に飲まれ、Enter で
 * カーソルのある選択肢が確定する（「移動しない」で移動が取り消される・MCP を勝手に有効にする）。末尾数行・行頭一致に
 * 加え、この形はボトムバーを消して描かれる（実測 2.1.325）ので、バーが見えている画面（入力欄の下書きの行など）では
 * 数えない。herdr の `screenHasConfirmFooter`（開き直しの転写カード用。位置を問わない）より狭い。
 */
export function screenShowsConfirmDialogFooter(screen: string): boolean {
  return confirmDialogFooterLines(screen).length > 0;
}

/** 起動時だけ出る Remote Control の確認。手動で開いた連携画面とは別の文言。 */
export function screenShowsRemoteControlStartup(screen: string): boolean {
  const lines = screen.split("\n").map((line) => stripSgr(line).trimEnd());
  while (lines.at(-1) === "") lines.pop();
  const first = Math.max(0, lines.length - 16);
  const title = lines.findIndex((line, index) => index >= first &&
    ["Turn on Remote Control?", "Keep Remote Control on?"].includes(line.trim()));
  if (title < 0) return false;
  const choice = lines.findIndex((line, index) => index > title &&
    /^(?:❯\s*)?(?:\d+\.\s*)?Keep off$/u.test(line.trim()));
  // 履歴に同じ問いが残っても、直下に通常の入力欄が描かれていれば現在の確認として扱わない。
  const composer = findFrameAbovePrompt(lines);
  return choice >= 0 && (composer === null || composer.top <= choice);
}

export function rejectRemoteControlStartup(screen: string | null): void {
  if (screen !== null && screenShowsRemoteControlStartup(screen)) {
    throw new ChatInjectionRejectedError(
      "Claude が Remote Control の起動時設定を確認しています。端末で確認を済ませてからメッセージを送り直してください",
    );
  }
}

/**
 * プランの承認（ExitPlanMode）の画面の問いの行の頭（実測 2.1.332）。狭い端末では文の途中で折り返すので頭だけを見る。
 * 計画が空のときの変種（`Exit plan mode?`、実測 2.1.337）の本文も同じ扱いにする。
 */
const PLAN_APPROVAL_PROMPT_PREFIXES = [
  "Claude has written up a plan and is ready to execute",
  "Claude wants to exit plan mode",
] as const;
const SHORT_PLAN_APPROVAL_PROMPT = "Would you like to proceed?";
/** 2.1.337 の選択肢。端末幅で折り返す長いモード名は先頭で見る。iOS の規則と揃える。 */
const PLAN_APPROVAL_OPTION_PREFIXES = [
  "Yes, clear context",
  "Yes, and use auto mode",
  "Yes, auto-accept edits",
  "Yes, manually approve edits",
  "Yes, and switch to default (",
  "Yes, and switch to BYPASS PERMISSIONS",
  "Tell Claude what to change",
  "No, keep planning",
] as const;
/** 問いの行を探す画面末尾の行数（空行を除く）。問い・選択肢 3〜5 件と説明・計画ファイルの案内 1〜2 行が収まる幅。 */
const PLAN_APPROVAL_WINDOW_LINES = 16;

/**
 * プランの承認の画面が最下部に出ているか（plan-approval-wait, TESTABLE）。この画面は選択肢の下に `Enter to select` /
 * `Esc to cancel` を描かず、最下行は `ctrl+g to edit in … · <計画ファイル>`（エディタが無い環境では何も無い）なので、
 * フッターの判定では見えない。送信の門番はこれが見えたら本文を 1 キーも打たずに断る（入力欄へ落ちた本文は捨てられ、
 * Enter はカーソルのある「Yes, and use auto mode」を確定する）。Esc で閉じる経路（答えずに送る）には乗せない:
 * Esc は計画の却下になる。入力欄のボトムバーが見えている画面（会話本文に同じ文が残っているだけ）では数えない。
 */
export function planApprovalDialogVisible(screen: string): boolean {
  const waiting = screenShowsDraftBlockedDialog(screen);
  if (!waiting && claudeComposerBarVisible(screen)) return false;
  if (waiting) screen = screenBeforeDraftComposer(screen);
  const lines = screen
    .split("\n")
    .map((line) => stripSgr(line).trim())
    .filter((line) => line !== "");
  return lines.slice(-PLAN_APPROVAL_WINDOW_LINES).some((line, offset, tail) => {
    if (PLAN_APPROVAL_PROMPT_PREFIXES.some((prefix) => line.startsWith(prefix))) return true;
    // 2.1.337 の短い問いは、直上の罫線と直下の計画用の選択肢または計画の見出しで裏付ける。
    const index = lines.length - tail.length + offset;
    if (line !== SHORT_PLAN_APPROVAL_PROMPT || !isPureFrameLine(lines[index - 1] ?? "")) return false;
    const first = (lines[index + 1] ?? "").replace(/^❯\s*/u, "");
    const numbered = first.startsWith("1. ");
    const option = numbered ? first.slice(3) : first;
    if (PLAN_APPROVAL_OPTION_PREFIXES.some((prefix) => option.startsWith(prefix))) return true;
    // 番号のない Yes / No や、書きかけの指摘だけの行は、計画の見出しが見える場合に拾う。
    return (numbered || option === "Yes" || option === "No")
      && lines.slice(0, index - 1).some((heading, i) => heading === "Ready to code?" && lines[i + 1] === "Here is Claude's plan:");
  });
}

/**
 * 確認系ダイアログのフッターに見える行（`screenShowsConfirmDialogFooter` の中身）。行頭が `Enter to confirm` の行に加え、
 * 選択式の形（例 `Space to select · Enter to confirm · Esc to cancel`）のように `Enter to confirm` と `Esc to` を両方含む
 * 行と、既存の判定に無い `· Esc to …` のフッター（実物: `Space to select · Esc to reject all`）も数える。
 */
export function confirmDialogFooterLines(screen: string): string[] {
  if (claudeComposerBarVisible(screen) || parseQuestionAskFrame(screen) !== null) return [];
  return screen
    .split("\n")
    .map((line) => stripSgr(line).trim())
    .filter((line) => line !== "")
    .slice(-DIALOG_FOOTER_WINDOW_LINES)
    .filter((line) => {
      const hint = line.toLowerCase();
      if (hint.startsWith("ctrl+g to edit in ") && planApprovalDialogVisible(screen)) return false;
      if (hint.includes(ESC_TO_CANCEL) && /^(?:usage limit reached|continuing automatically|continuing shortly)\b/u.test(hint)
          && parseUsageLimitWait(screen) !== null) return false;
      return hint.startsWith(ENTER_TO_CONFIRM)
        || (hint.includes(ENTER_TO_CONFIRM) && hint.includes("esc to "))
        || otherDialogFooter(hint);
    });
}

/**
 * 既存の判定（`screenShowsDialogFooter` の `Enter to select` / `Esc to cancel`）に無いフッターで、`· Esc to …` を含む行
 * （実物 2.1.325: MCP が 2 つ以上のときの承認 `Space to select · Esc to reject all`）。既存の 2 形は除く（設問を Esc で
 * 閉じて送る経路をここで断らない）。処理中の `esc to interrupt` は確認操作に含めない。
 */
function otherDialogFooter(line: string): boolean {
  if (isClaudeSelectionFooterLine(line) || isClaudeApprovalFooterLine(line)) return false;
  return /(?:^| · )esc to (?!interrupt\b)\S/u.test(line);
}

/**
 * 送信確定ループの Enter の前に、確認系ダイアログが新しく出たか。打った本文に含まれる行は数えない（ボトムバーが
 * 崩れた画面では、本文の最終行が `Enter to confirm` で始まるとフッターに見える。打つ前の門番が確認の画面の表示中は
 * 打たないので、ここで本文以外のフッターが見えたら打った後に出たもの）。
 */
export function confirmDialogAppeared(screen: string, typedText: string | null): boolean {
  const squash = (text: string): string => text.replace(/\s+/gu, "");
  const typed = typedText === null ? "" : squash(typedText);
  return confirmDialogFooterLines(screen).some((line) => typed === "" || !typed.includes(squash(line)));
}

/** ダイアログの表示中に送信を断るときの文言（tmux / herdr 共通）。 */
export const CHAT_BLOCKED_BY_DIALOG =
  "ダイアログの表示中はメッセージを送信できません（アプリで選択肢に答えてから送り直してください）";

/** ダイアログのフッターを探す viewport 末尾の行数（フッターは最下段に出る）。 */
const DIALOG_FOOTER_WINDOW_LINES = 4;

/**
 * **Esc で閉じてよい**選択ダイアログ（AskUserQuestion の設問 / ❯ メニュー）が画面下部に出ているか
 * （chat-cancel-choice, TESTABLE）。実測 2.1.283 のフッター:
 * - 設問（1 問）: `Enter to select · ↑/↓ to navigate · Esc to cancel`
 * - 設問（複数問）: `Enter to select · Tab/Arrow keys to navigate · Esc to cancel`
 * - 自由記述欄にフォーカス中: 上に `· ctrl+g to edit in VS Code` が挟まる（80 桁では折り返す）
 *
 * `screenShowsDialogFooter` より狭い: ツール承認（`Esc to cancel · Tab to amend`）と `/login` の
 * 継続待ちは含めない。承認の Esc は「ツールを拒否してターンを止める」で、選択肢を閉じるのとは
 * 重さが違う（承認はアプリの承認モーダルが正規の経路）。
 * 折り返しで `Esc to cancel` が次の行へ落ちるので、同じ行に両方あることは要求しない。
 * Esc は処理中の Claude を中断するキーでもあるため、**ボトムバーが見えているフレームでは
 * 決して true にしない**（本文の引用を末尾窓で拾っても、composer を見ているなら撃たない）。
 */
export function screenShowsCancellableChoice(screen: string): boolean {
  if (claudeComposerBarVisible(screen)) return false;
  const ask = parseQuestionAskFrame(screen);
  if (ask !== null) return !ask.editingOther;
  return screen
    .split("\n")
    .map((line) => stripSgr(line).trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-DIALOG_FOOTER_WINDOW_LINES)
    .some((line) => isClaudeSelectionFooterLine(line.trim()));
}

/**
 * ツール承認ダイアログ（フッター `Esc to cancel · Tab to amend`）が画面下部に出ているか（TESTABLE）。
 * pane_preview の「静止した入力待ち」として初回フレームから拾う。PermissionRequest がアプリの返事を
 * 待っている間は TUI にも同じ確認が出るので、転写カードを閉じるフレームにして送る（PanePreviewPump）。
 * フックが待っていない確認は転写カードで答えられる（開き直しでも初回からカードが出る）。
 * フッターはカーソルが 1 番目のとき `Esc to cancel · Tab to amend`、2 番目以降へ動かすと
 * `Esc to cancel` 単独になる（実測 2.1.283）ので、行頭の `Esc to cancel` で拾う（`/login` の各画面も
 * 同じフッターだが、そちらも静止した入力待ちとして初回から送る対象なので区別しない）。
 * 判定は `screenShowsCancellableChoice` と同じ硬化（末尾数行・行頭一致・ボトムバーが見えたら偽）。
 */
function screenBeforeDraftComposer(screen: string): string {
  const lines = screen.split("\n").map(stripSgr);
  const footer = draftBlockedFooterIndex(lines, true);
  return footer < 0 ? screen : lines.slice(0, footer).join("\n");
}

export function screenShowsApprovalDialog(screen: string): boolean {
  if (screenShowsDraftBlockedDialog(screen)) {
    return /^(?: *(?:Do you want to (?:proceed|allow|make|create|edit|overwrite)|Would you like to (?:allow|proceed)))/mu
      .test(screenBeforeDraftComposer(screen).split("\n").slice(-16).join("\n"))
      && !planApprovalDialogVisible(screen);
  }
  if (claudeComposerBarVisible(screen)) return false;
  return screen
    .split("\n")
    .map((line) => stripSgr(line).trim())
    .filter((line) => line !== "")
    .slice(-DIALOG_FOOTER_WINDOW_LINES)
    .some(isClaudeApprovalFooterLine);
}

/**
 * 本人だけが答えられるツール承認（auto モードで分類器の代わりに本人へ聞く確認, 実測 2.1.335）が画面下部に出ているか
 * （person-only-approval, TESTABLE）。この確認は PermissionRequest フックの許可を受け付けない（`hooksMayAllow: false`）
 * ので、フックがアプリの返事を待っている間でも画面の転写を抑えない（抑えるとアプリで答えられる面が無くなる）。
 * 形: 番号の無い選択肢がちょうど `Yes` と `No` の 2 行（順は問わず、カーソル `❯` はどちらか 1 行）で、その下は
 * フッター（行頭 `Esc to cancel`）まで空行だけ。右の変更ファイル欄（縦線から右）は落として読む。
 * ```
 *  Do you want to proceed?
 *  ❯ No
 *    Yes
 *
 *  Esc to cancel · Tab to amend
 * ```
 */
export function screenShowsPersonOnlyApproval(screen: string): boolean {
  if (!screenShowsApprovalDialog(screen)) return false;
  const waiting = screenShowsDraftBlockedDialog(screen);
  const body = waiting ? screenBeforeDraftComposer(screen) : screen;
  const lines = body.split("\n").map((line) => stripSgr(line).replace(/\s{2,}│.*$/u, "").trimEnd());
  let footer = lines.length - 1;
  if (waiting) footer = lines.length;
  while (!waiting && footer >= 0 && !isClaudeApprovalFooterLine((lines[footer] ?? "").trim())) footer -= 1;
  if (footer < 0) return false;
  let index = footer - 1;
  while (index >= 0 && lines[index]?.trim() === "") index -= 1;
  // フッターの直上から、題名がちょうど `Yes` / `No` の行だけを集める（問いの行・`Yes, and …` 等で止まる）。
  const options: string[] = [];
  while (index >= 0 && options.length < 3) {
    const trimmed = lines[index]?.trim() ?? "";
    const title = trimmed.replace(/^❯\s*/u, "");
    if (title !== "Yes" && title !== "No") break;
    options.unshift(trimmed);
    index -= 1;
  }
  if (options.length !== 2) return false;
  const titles = options.map((line) => line.replace(/^❯\s*/u, ""));
  const cursors = options.filter((line) => line.startsWith("❯")).length;
  // 選択肢の直上が `Yes, and …` のような 3 件目の選択肢なら、Yes / No の 2 件だけの確認ではない。
  const above = lines[index]?.trim() ?? "";
  const extraOption = /^(?:❯\s*)?(?:Yes|No)\b/u.test(above);
  return cursors === (waiting ? 0 : 1) && titles.includes("Yes") && titles.includes("No") && !extraOption;
}

/**
 * 処理中の Claude が、端末側で会話の途中まで上へスクロールされているか（scroll-pill, TESTABLE）。
 *
 * fullscreen 表示（settings の `tui: "fullscreen"`）の Claude は、上へスクロールされると最新位置へ
 * 自動では戻らず、スクロール領域の最下行の**中央**に案内（pill）を重ねる（実測 2.1.285。前後に
 * 空白 1 個の余白。背景が無いので左右には下の本文の文字が残る）:
 * - tmux: `1 new message: fn+↓ to scroll` / `Jump to bottom: fn+↓ to scroll`
 * - herdr: `…本文…      2 new messages (click) ↓      …本文…`
 *
 * この間スピナー行は画面外にあり、画面は処理中でも**まったく変わらない**。pane_preview の「2.5 秒
 * 静止で消灯」がそのまま効き、処理中表示が消える（開き直すと初回フレームも送られず一度も点かない）。
 * pill だけでは処理中か分からないので、入力欄の下（ボトムバー。下に agents パネル・⧉ 行・
 * statusLine が続くことがある）の `esc to interrupt` と両方が見えるときだけ真。
 * 規則は iOS `PanePreviewInterpreter.scrolledAwayBusy` と揃える。
 */
export function screenBusyButScrolledAway(screen: string): boolean {
  if (!mayContainScrollPill(screen)) return false;
  const lines = screen.split("\n").map((line) => stripSgr(line.replace(/\r$/, "")));
  const frame = findInputBoxFrame(lines);
  if (frame === null) return false;
  const busy = lines
    .slice(frame.bottom + 1)
    .some((line) => !line.trim().startsWith("❯") && line.includes("esc to interrupt"));
  return busy && scrollPillAboveInputBox(lines, frame.top);
}

/**
 * 端末側で上へスクロールされた画面を、最新位置へ戻してよいか（jump-to-latest, TESTABLE）。
 * 入力欄の直上に案内（pill）があり、入力欄を見ている（ボトムバーが見えていてダイアログが無い）
 * ときだけ真。ダイアログ中の End キーは選択肢を動かしうるので送らない。処理中かどうかは問わない。
 */
export function screenShouldJumpToLatest(screen: string): boolean {
  if (!mayContainScrollPill(screen)) return false;
  if (!claudeComposerBarVisible(screen) || screenShowsDialogFooter(screen)) return false;
  const lines = screen.split("\n").map((line) => stripSgr(line.replace(/\r$/, "")));
  const frame = findInputBoxFrame(lines);
  return frame !== null && scrollPillAboveInputBox(lines, frame.top);
}

/**
 * fullscreen 表示で上へスクロールされ、画面の下側（設問・承認ダイアログや入力欄）が見えていないか
 * （scrolled-hiding-bottom, TESTABLE）。
 *
 * fullscreen の Claude は、選択ダイアログ（AskUserQuestion 等）をスクロール領域の中に描く。上へ
 * スクロールされているとダイアログは画面外へ出て、入力欄もボトムバーも無い画面の最下行に案内（pill）
 * だけが重なる（実測 2.1.306: `… Jump to bottom: fn+↓ to scroll`。差分パネルを開いていれば行の右側に
 * パネルが続く）。この間は設問も入力欄も読めないので、回答前の確認は「設問が無い」と誤認し
 * （実機 2026-10-21: 回答したのに「設問が画面に出ていなかった」で回答を捨てた）、送信は入力欄を
 * 待ちきれず失敗する。
 *
 * 案内が画面の末尾数行にあり、入力欄（ボトムバー）もダイアログのフッターも見えないときだけ真。
 * このときは最新位置へ戻すキー（`JUMP_TO_LATEST_SEQUENCE`）を送ってよい: ダイアログ表示中に送っても
 * 選択肢のカーソルは動かない（実測 2.1.306）。
 */
export function screenScrolledAwayHidingBottom(screen: string): boolean {
  if (!mayContainScrollPill(screen)) return false;
  if (claudeComposerBarVisible(screen) || screenShowsDialogFooter(screen)) return false;
  return screen
    .split("\n")
    .map((line) => stripSgr(line.replace(/\r$/, "")).trim())
    .filter((line) => line !== "" && line !== "│")
    .slice(-SCROLL_PILL_BOTTOM_LINES)
    .some(isScrollPillLine);
}

/**
 * 上へスクロールされて下側が隠れた画面をどう片付けたか（scrolled-hiding-bottom）。
 * - `revealed`: 最新位置へ戻り、隠れていた下側（入力欄やダイアログ）が見えた。
 * - `dialog-cancelled`: 戻せなかったので、隠れていたダイアログを Esc で閉じ、入力欄が見えた。
 * - `escaped-unconfirmed`: Esc は送ったが、入力欄が出たのを読み直しの間に確かめられなかった。Esc は
 *   ダイアログをほぼ確実に閉じる（実測）ので、呼び出し側は「閉じた」として扱い（設問を再提示して Esc を
 *   重ねない）、本文は打たない。
 * - `stuck`: 戻せず、Esc も送らなかった・送れなかった（戻すキーの後に画面を読めない場合も含む）。
 *   以降は本文を 1 キーも打たない。
 */
export type HiddenBottomOutcome = "revealed" | "dialog-cancelled" | "escaped-unconfirmed" | "stuck";

/**
 * 上へスクロールされて入力欄・ダイアログが画面外にある画面を片付ける（scrolled-hiding-bottom, TESTABLE）。
 *
 * 1. `jumpAllowed`（「一番下へ戻る」が既定の ctrl+End のままだと設定ファイルで確かめられた）なら
 *    ctrl+End を送り、隠れていない画面になるまで読み直す。ダイアログ表示中でも選択肢は動かない（実測）。
 * 2. 戻らない・送れないとき、`cancelHiddenDialog`（利用者がこの設問に答えずに送る＝文字で回答する送信）
 *    なら Esc を **1 回だけ**送る。隠れていたダイアログが閉じ、スクロールしたままでも入力欄が下に出る
 *    （実測 2.1.306: 設問は「答えなかった」扱いで閉じる。承認ダイアログなら「許可しない」側に働く）。
 *    入力欄（ボトムバー）が見えるまで読み直す。2 回目の Esc は送らない（巻き戻し画面が開くため）。
 * どの段でも、キーを送った後に画面を読めなければそこで止める（何が起きたか分からない画面へ続けて打たない）。
 */
export async function revealHiddenBottom(io: {
  capture: () => Promise<string | null>;
  sendJump: () => Promise<void>;
  sendEscape: () => Promise<void>;
  jumpAllowed: boolean;
  cancelHiddenDialog: boolean;
  settleMs: number;
  maxReads: number;
}): Promise<{ outcome: HiddenBottomOutcome; screen: string | null }> {
  let screen: string | null = null;
  const settle = async (done: (frame: string) => boolean): Promise<"done" | "pending" | "unreadable"> => {
    for (let reads = 0; reads < io.maxReads; reads += 1) {
      await new Promise((resolve) => setTimeout(resolve, io.settleMs));
      screen = await io.capture();
      if (screen === null) return "unreadable";
      if (done(screen)) return "done";
    }
    return "pending";
  };
  if (io.jumpAllowed) {
    const sent = await io.sendJump().then(() => true, () => false);
    if (sent) {
      const jumped = await settle((frame) => !screenScrolledAwayHidingBottom(frame));
      if (jumped === "done") return { outcome: "revealed", screen };
      if (jumped === "unreadable") return { outcome: "stuck", screen: null };
    }
  }
  rejectDraftBlockedChat(screen);
  rejectClaudeAccountDialog(screen);
  if (!io.cancelHiddenDialog) return { outcome: "stuck", screen };
  const escaped = await io.sendEscape().then(() => true, () => false);
  if (!escaped) return { outcome: "stuck", screen };
  const cancelled = await settle((frame) => !screenScrolledAwayHidingBottom(frame) && claudeComposerBarVisible(frame));
  if (cancelled === "done") return { outcome: "dialog-cancelled", screen };
  return { outcome: "escaped-unconfirmed", screen: cancelled === "unreadable" ? null : screen };
}

/** 案内（pill）を画面の末尾から探す行数（空行を除く）。案内はスクロール領域の最下行に重なる。 */
const SCROLL_PILL_BOTTOM_LINES = 3;

/** 最新位置へ戻すキーを送ってから画面を読み直すまでの猶予（fullscreen の再描画待ち）の既定。 */
export const JUMP_SETTLE_MS = 500;
/** 戻すキーの後に画面を読み直す回数の上限（再描画が遅い環境向け）。 */
export const JUMP_SETTLE_READS = 3;

/**
 * 会話を開いたときの jump-to-latest で戻してよいか（`screenShouldJumpToLatest` + 「一番下へ戻る」の割り当てが
 * 既定の ctrl+End のまま）。割り当てを変えた後の ctrl+End が何をするかは分からないので送らない。
 */
export function jumpToLatestAllowed(screen: string, keyIsDefault: () => boolean = () => scrollBottomKeyIsDefault()): boolean {
  return screenShouldJumpToLatest(screen) && keyIsDefault();
}

/**
 * 最新位置へ戻るキー（Claude Code の `scroll:bottom` の既定 = ctrl+end, 実測 2.1.285）の生シーケンス。
 * tmux / herdr とも send-text（literal）で送る。入力欄の下書きとカーソル位置は変わらない（実測）。
 */
export const JUMP_TO_LATEST_SEQUENCE = "\u001b[1;5F";

/**
 * 入力欄の上の枠のすぐ上に pill があるか。pill の行と上の枠の間には空行が 1 行入ることがある（実測。
 * 入らない画面もある）。キュー済みの発話（`❯ 発話` と `ctrl+x ctrl+s to send now`）が挟まる画面も
 * 読み飛ばす（iOS の末尾スキップと同じ）。
 */
function scrollPillAboveInputBox(lines: string[], frameTop: number): boolean {
  for (let index = frameTop - 1, scanned = 0; index >= 0 && scanned < SCROLL_PILL_WINDOW_LINES; index -= 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (isScrollPillLine(trimmed)) return true;
    if (trimmed !== "" && !trimmed.startsWith("❯") && !trimmed.endsWith(SEND_NOW_HINT_SUFFIX)) return false;
    scanned += 1;
  }
  return false;
}

/** pane のフレームは毎秒数回届き、ほとんどに案内は無い。行に分ける前に文言の有無だけを見る。 */
function mayContainScrollPill(screen: string): boolean {
  return screen.includes("new message") || screen.includes("Jump to bottom");
}

/** 入力欄の上の枠から上へ pill を探す行数（空行・キュー済みの発話を読み飛ばす上限）。 */
const SCROLL_PILL_WINDOW_LINES = 8;

/**
 * 行（trim 済み）に、スクロール中の案内（pill）があるか。書式は CLI 本体の実装どおり:
 * `<N> new message(s)` または `Jump to bottom` に、` (click) ↓` / `: <キー> to scroll` /
 * ` (<キー>) ↓` / ` ↓` のどれかが続き、前後は空白か行の端。端末が極端に狭いと案内の本体だけに
 * なるが、その形は本文と区別がつかないので、案内だけの行に限って拾う。
 */
function isScrollPillLine(trimmed: string): boolean {
  if (/^(?:\d+ new messages?|Jump to bottom)$/u.test(trimmed)) return true;
  return /(?:^|\s)(?:\d+ new messages?|Jump to bottom)(?: \(click\) ↓|: \S+ to scroll| \([^)]+\) ↓| ↓)(?=\s|$)/u
    .test(trimmed);
}

/**
 * 選択ダイアログを Esc で閉じる試行の結果。
 * - `absent`: 閉じるべき選択ダイアログが見えない（1 キーも打っていない）。
 * - `cancelled`: Esc を 1 回打ち、ダイアログが消えたことを確認した。
 * - `stuck`: Esc を打ったが、待ってもダイアログが消えない（または画面を読めない）。
 */
export type ChoiceDialogCancelOutcome = "absent" | "cancelled" | "stuck";

/**
 * 選択ダイアログを Esc で閉じ、消えたことを確認する（tmux / herdr 共通, chat-cancel-choice）。
 *
 * **Esc は 1 回しか打たない**。実測 2.1.283 では設問が複数でも、自由記述欄にフォーカスが
 * あっても 1 回で閉じて 0.3 秒以内に空の入力欄へ戻る。閉じた後の入力欄へもう 1 回届くと
 * 「Esc 2 回」= 巻き戻し（rewind）の画面が開き、続けて打つ本文がそこへ落ちる。
 * 消えたかどうかは読めたフレームだけで判断する（capture 不能を「閉じた」と見なさない）。
 * ほかの会話からのメッセージの保留では Esc による拒否や確認画面からの移動を避ける。
 */
export async function cancelChoiceDialog(io: {
  /** 呼び出し側が直前に撮ったフレーム（事前確認の capture 回数を増やさない）。null = 撮れなかった。 */
  screen: string | null;
  capture: () => Promise<string | null>;
  sendEscape: () => Promise<void>;
  /** 既定は `screenShowsCancellableChoice`。herdr は従来の判定窓を渡す。 */
  detect?: (screen: string) => boolean;
  pollMs: number;
  maxPolls: number;
}): Promise<ChoiceDialogCancelOutcome> {
  const detect = io.detect ?? screenShowsCancellableChoice;
  rejectDraftBlockedChat(io.screen);
  if (io.screen === null || !detect(io.screen) || screenShowsHeldMessageDialog(io.screen)
    || planApprovalDialogVisible(io.screen)) return "absent";
  await io.sendEscape();
  for (let poll = 0; poll < io.maxPolls; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, io.pollMs));
    const after = await io.capture();
    rejectDraftBlockedChat(after);
    if (after !== null && !detect(after)) return "cancelled";
  }
  return "stuck";
}

/** Esc 後にダイアログの消滅を確かめる間隔と回数の既定（合計 約 2.4s）。 */
export const CHOICE_CANCEL_POLL_MS = 300;
export const CHOICE_CANCEL_MAX_POLLS = 8;

/**
 * 設問を閉じて送る指定なのに、入力欄へ戻ったことを画面で確かめられなかったときの拒否文言。
 * hub は「未回答の設問がある」と知っている。判別できない画面へ本文を打つと選択肢へ落ちる。
 */
export const CHAT_BLOCKED_BY_UNREADABLE_CHOICE =
  "設問の画面を確認できなかったため、メッセージを送信しませんでした（少し待って送り直すか、アプリで設問に答えてください）";

/** 設問は閉じたが、その後の入力欄を画面で確かめられなかったときの拒否文言。 */
export const CHAT_BLOCKED_AFTER_CHOICE_CANCELLED =
  "設問は閉じましたが、入力欄を確認できなかったためメッセージを送信しませんでした（送り直してください）";

/**
 * 選択ダイアログを閉じた直後のフレームを、入力欄が描画されるまで撮り直す（tmux / herdr 共通）。
 * 閉じた直後は描画途中でボトムバーが欠け、`unknown` に見えることがある。ここで諦めると
 * 「設問は閉じたのに本文は未送信」になるので、`unknown` の間だけ短く待つ。
 */
export async function settleFrameAfterChoiceCancel(io: {
  capture: () => Promise<string | null>;
  pollMs: number;
  maxPolls: number;
}): Promise<{ screen: string | null; frame: SubmitFrameVerdict }> {
  let screen = await io.capture();
  let frame = classifySubmitFrame(screen);
  for (let poll = 0; poll < io.maxPolls && frame === "unknown"; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, io.pollMs));
    screen = await io.capture();
    frame = classifySubmitFrame(screen);
  }
  return { screen, frame };
}

/**
 * 入力欄に残っていた文字（Tailii が打って送信を確かめられなかった本文など）を送り出せなかったときの
 * 拒否文言。今回の本文は 1 キーも打っていない。
 */
export const CHAT_BLOCKED_BY_UNSENT_OWN_TEXT =
  "入力欄に残っていた文字を送り切れなかったため、メッセージを送信しませんでした（連結送信の防止）";

/** 書きかけが残っているときの拒否文言（消したことを知らせられない呼び出し）。1 キーも打っていない。 */
export const CHAT_BLOCKED_BY_DRAFT =
  "入力欄に送信していない文字が残っているため、送信しませんでした（送信するか消してから、もう一度お試しください）";

/** 入力欄に残っていた文字を消せなかったときの拒否文言（residue-clear）。本文は 1 キーも打っていない。 */
export const CHAT_BLOCKED_BY_UNCLEARABLE_RESIDUE =
  "ホスト側の入力欄に残っていた文字を消せなかったため、メッセージを送信しませんでした（ホスト側の入力欄を空にしてから送り直してください）";

/**
 * fullscreen 表示で上へスクロールされたまま最新位置へ戻らず、入力欄も設問も見えないときの拒否文言
 * （scrolled-hiding-bottom）。1 キーも打っていない。
 */
export const CHAT_BLOCKED_BY_SCROLLED_AWAY =
  "ホスト側の画面が上へスクロールされていて入力欄が見えないため、メッセージを送信しませんでした（ホスト側の画面を一番下へ戻してから送り直してください）";

/** 選択ダイアログを閉じられなかったときの拒否文言（hub が会話本文へそのまま出す）。 */
export const CHAT_BLOCKED_BY_STUCK_CHOICE =
  "選択肢を閉じられなかったため、メッセージを送信しませんでした（アプリで選択肢に答えるか、ホスト側の画面で閉じてください）";

/**
 * キュー済みの発話の直下に出る「今すぐ送信」ヒント行の状態（chat-send-now, TESTABLE）。
 * - `absent`: ヒント行が無い = CLI のキューに利用者の発話は無い。
 * - `ready`: 既定のキー割り当てのヒントが出ている。
 * - `rebound`: ヒントは出ているが、キー割り当てが既定と違う（利用者が keybindings を変えた）。
 */
export type SendNowHintState = "absent" | "ready" | "rebound";

/** ヒント行の末尾（実測 2.1.283。chord の表記だけが端末で変わる）。 */
const SEND_NOW_HINT_SUFFIX = " to send now";

/** Claude Code 2.1.327 でヒントの前に付くキュー状態。 */
const SEND_NOW_QUEUED_PREFIX = "⎿  Queued · ";

/**
 * 既定の `chat:sendNow` の表記。tmux は `ctrl+x ctrl+s`、拡張キーを解する端末（herdr）は
 * `ctrl+enter` を出す（どちらの端末でも既定の割り当ては両方生きている）。
 */
const SEND_NOW_DEFAULT_CHORDS = new Set(["ctrl+x ctrl+s", "ctrl+enter"]);

/**
 * chord の表記か（`ctrl+j` / `alt+enter` / `ctrl+x ctrl+k` など。修飾キー + キーが 1〜2 打）。
 * 過去の発話の折り返しが偶然 ` to send now` で終わっただけの行を、割り当て変更と取り違えない。
 */
const CHORD_NOTATION = /^(?:ctrl|alt|shift|meta|cmd|super)\+\S+(?: (?:(?:ctrl|alt|shift|meta|cmd|super)\+)?\S+)?$/;

/** ヒント行を探す viewport 末尾の非空行数（スピナー・Tip・タスク一覧・agents パネルを挟む）。 */
const SEND_NOW_HINT_WINDOW_LINES = 40;

/** ヒント行から上へ、キュー済み発話の `❯` 行を探す行数（折り返した長い発話・複数件のキュー）。 */
const SEND_NOW_QUEUE_WALK_LINES = 40;

/**
 * 画面に「今すぐ送信」のヒントが出ているか。実測 2.1.283 の形:
 *
 * ```
 * ❯ キュー済みの発話（長ければ 2 桁字下げで折り返す）
 *   ctrl+x ctrl+s to send now
 * ✽ Proofing… (9s · ↓ 183 tokens)
 * ────────
 * ❯ Press up to edit queued messages
 * ```
 *
 * 会話本文がこの文言を引用しただけで拾わないよう、**ヒント行のすぐ上がキュー済みの発話**
 * （`❯` で始まる行と、その折り返し）であることを要求する。応答本文は `⏺` で始まるので、
 * 本文中の引用は上へ辿ると先に `⏺` に当たって外れる。
 * 誤検出しても実害は無い（キューが空のときの chord は何もしない。実測）。
 */
export function screenSendNowHint(screen: string): SendNowHintState {
  // fullscreen（`tui: fullscreen`）の差分パネルが右に出ていると、本文の各行は本文の列（約 150 桁）まで
  // 空白で埋められてからパネルの断片が続く。区切りはファイル一覧なら縦線 `│`（2.1.292 実測:
  // `  ctrl+enter to send now …│`）、ファイルの差分なら空白だけ（2.1.293 実測: `  ctrl+enter to send now …
  // 13 +    CURRENT_PROJECT_VERSION: "2"`。折り返した本文はパネルの 2〜3 桁手前まで届くので、
  // 空白の溝の幅は当てにできない）。末尾一致のままだとヒント行を見失い、iOS の「今すぐ送信」が一切
  // 出ず、chord も打たない（2026-10-07/08 実障害）。さらに本文側が空の行もパネルの断片で非空になり、
  // 画面を埋める fullscreen ではキュー済みの発話の下にそれが 40 行近く続いて走査窓がヒント行に届かない。
  // → ヒント行は「2 桁字下げの後、最初の空白 2 桁の並びまで」の語句で照合し（ヒントの文言そのものに
  //   空白 2 桁の並びは無い）、本文側が空の行（行頭の空白が長い行）は空行として数えない。
  const lines = screen.split("\n").map((line) => mainColumnText(stripSgr(line)));
  let scanned = 0;
  for (let index = lines.length - 1; index >= 0 && scanned < SEND_NOW_HINT_WINDOW_LINES; index -= 1) {
    const line = lines[index] ?? "";
    if (mainColumnBlank(line)) continue;
    scanned += 1;
    if (!line.startsWith("  ")) continue;
    const body = line.trimStart();
    // 接頭辞にも空白が 2 桁あるので、差分パネルとの空白を探す前に外す。
    const hint = body.startsWith(SEND_NOW_QUEUED_PREFIX) ? body.slice(SEND_NOW_QUEUED_PREFIX.length) : body;
    const text = hintCandidateText(hint).toLowerCase();
    if (!text.endsWith(SEND_NOW_HINT_SUFFIX)) continue;
    if (!lineFollowsQueuedPrompt(lines, index)) continue;
    const chord = text.slice(0, -SEND_NOW_HINT_SUFFIX.length).trim();
    if (SEND_NOW_DEFAULT_CHORDS.has(chord)) return "ready";
    if (CHORD_NOTATION.test(chord)) return "rebound";
  }
  return "absent";
}

/** 右の差分パネル（縦線 `│` 区切り）より左の本文（末尾の空白は落とす）。縦線が無ければそのまま。 */
function mainColumnText(line: string): string {
  const divider = line.indexOf("│");
  return (divider < 0 ? line : line.slice(0, divider)).trimEnd();
}

/**
 * 本文側が空とみなす行頭の空白の桁数。本文の字下げは深くても十数桁（ツール出力の継続行 5 桁 + その中の
 * コードの字下げ）。サイドパネルだけの行は、本文の列（100 桁以上）が空白のまま右に断片が乗る。
 */
const SIDEBAR_ONLY_INDENT = 40;

/** 空行、または本文側が空で右にサイドパネルの断片だけが乗っている行。 */
function mainColumnBlank(line: string): boolean {
  const body = line.trimStart();
  return body === "" || line.length - body.length >= SIDEBAR_ONLY_INDENT;
}

/**
 * 2 桁字下げの後に続く最初の語句（空白 2 桁以上の並びの手前まで）。ヒント行の文言そのものに空白 2 桁の
 * 並びは無いので、右にサイドパネルの断片が乗っていても文言だけを取り出せる。
 */
function hintCandidateText(line: string): string {
  const body = line.trimStart();
  const gap = body.search(/ {2}/);
  return (gap < 0 ? body : body.slice(0, gap)).trim();
}

/** `index` の行から上へ折り返し（字下げ行）と空行だけを辿って、`❯` で始まる行に着くか。 */
function lineFollowsQueuedPrompt(lines: string[], index: number): boolean {
  for (let walked = 0, cursor = index - 1; cursor >= 0 && walked < SEND_NOW_QUEUE_WALK_LINES; cursor -= 1) {
    const line = lines[cursor] ?? "";
    if (mainColumnBlank(line)) continue;
    walked += 1;
    if (line.codePointAt(0) === 0x276f) return true;
    if (!line.startsWith("  ")) return false;
  }
  return false;
}

/** `sendQueuedNow` の結果（ワイヤーの `chat_send_now_result.status` と同じ 4 値）。 */
export type SendQueuedNowOutcome =
  | { status: "sent" }
  | { status: "nothing_queued" }
  | { status: "blocked"; reason: string }
  | { status: "failed"; reason: string };

export const SEND_NOW_BLOCKED_BY_DIALOG =
  "ダイアログの表示中は「今すぐ送信」できません（アプリで選択肢に答えてからもう一度試してください）";
export const SEND_NOW_BLOCKED_BY_DRAFT =
  "ホスト側の入力欄に入力中の文字があるため「今すぐ送信」しませんでした（その文字ごと送信されるのを防ぐため）";
export const SEND_NOW_BLOCKED_BY_UNREADABLE =
  "画面を確認できなかったため「今すぐ送信」しませんでした（少し待ってもう一度試してください）";
export const SEND_NOW_BLOCKED_BY_REBOUND =
  "Claude Code のキー割り当てが変更されているため「今すぐ送信」できません（chat:sendNow を既定に戻してください）";
export const SEND_NOW_UNCONFIRMED =
  "「今すぐ送信」を送りましたが、届いたことを確認できませんでした";
export const SEND_NOW_EXPIRED_IN_QUEUE =
  "先に送ったメッセージの処理に時間がかかったため「今すぐ送信」しませんでした（もう一度試してください）";
export const SEND_NOW_BLOCKED_BY_SHUTDOWN =
  "ホスト側の再起動中のため「今すぐ送信」しませんでした（少し待ってもう一度試してください）";

/**
 * chord 後にヒント行の消滅を確かめる間隔と回数の既定（合計 約 6s）。短い発話は 0.7s 以内に消えるが、
 * 貼り付け扱いの長文（約 800 字超）は 4.5s かかった（実測 2.1.283）。届いているのに `failed` を
 * 返すと、利用者は届いた発話をもう一度流そうとする。
 */
export const SEND_NOW_POLL_MS = 300;
export const SEND_NOW_MAX_POLLS = 20;
/** 判別できないフレーム（描画の途中）を撮り直す回数。chord を送る前だけ（合計 約 1.5s）。 */
export const SEND_NOW_SETTLE_POLLS = 5;


/**
 * CLI のキューに溜まっている発話を今すぐ届ける（tmux / herdr 共通, chat-send-now）。
 * CLI の `chat:sendNow` を 1 回送り、ヒント行が消えたことを確かめる。
 *
 * 実測 2.1.283:
 * - ツールの実行中: ツールが背景へ回り、発話は同じターンへ届く（`queued_command`）。
 * - 応答の生成中 / `/` で始まる発話（添付のパス）: そのターンを打ち切り、発話は新しいターンで届く。
 * - キューが空 / アイドル: 何も起きない。
 * - **入力欄に文字がある: その文字ごと送信される**。Mac 側の下書きを勝手に送らないよう、
 *   入力欄が空と確かめられたフレームでだけ送る（fail-closed）。
 */
export async function sendQueuedNow(io: {
  capture: () => Promise<string | null>;
  sendChord: () => Promise<void>;
  pollMs: number;
  maxPolls: number;
  /** 判別できないフレームを撮り直す回数（既定 `SEND_NOW_SETTLE_POLLS`）。 */
  settlePolls?: number;
}): Promise<SendQueuedNowOutcome> {
  let screen = await io.capture();
  let frame = classifySubmitFrame(screen);
  // 描画の途中でバーが欠けたフレームは、少し待つと読める。読めるまで chord は送らない。
  for (let poll = 0; poll < (io.settlePolls ?? SEND_NOW_SETTLE_POLLS) && frame === "unknown"; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, io.pollMs));
    screen = await io.capture();
    frame = classifySubmitFrame(screen);
  }
  if (frame === "dialog") return { status: "blocked", reason: SEND_NOW_BLOCKED_BY_DIALOG };
  if (screen === null || frame === "unknown") {
    return { status: "blocked", reason: SEND_NOW_BLOCKED_BY_UNREADABLE };
  }
  if (frame === "pending") return { status: "blocked", reason: SEND_NOW_BLOCKED_BY_DRAFT };
  const hint = screenSendNowHint(screen);
  if (hint === "absent") return { status: "nothing_queued" };
  if (hint === "rebound") return { status: "blocked", reason: SEND_NOW_BLOCKED_BY_REBOUND };
  await io.sendChord();
  for (let poll = 0; poll < io.maxPolls; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, io.pollMs));
    const after = await io.capture();
    // 再描画中やダイアログの画面ではキュー行が隠れる。入力欄を読めたときだけ消滅を確定する。
    if (after === null || screenSendNowHint(after) !== "absent") continue;
    const afterFrame = classifySubmitFrame(after);
    if (afterFrame === "submitted" || afterFrame === "pending") return { status: "sent" };
  }
  return { status: "failed", reason: SEND_NOW_UNCONFIRMED };
}

/** 入力欄が見えていて、何も書かれていないか（シェルモードの `!` だけの入力欄は書きかけとみなす）。 */
export function composerIsEmpty(ansiScreen: string): boolean {
  return classifySubmitFrame(ansiScreen) === "submitted" && analyzeInputBox(ansiScreen)?.prompt !== "!";
}

/**
 * 画面最下部に composer のボトムバーが出ているか＝「いま見ているのは入力欄であって
 * ダイアログではない」か（TESTABLE。text / ANSI どちらのキャプチャでも使える）。
 *
 * `extractClaudeInputBox` はダイアログ本体の罫線ペアを入力欄と誤認する（実測 2.1.278:
 * 承認ダイアログで `inputBoxRealText` が `"1. Yes"`、設問ダイアログで選択肢全文を返す）。
 * 残存テキスト判定だけで Enter を撃つと選択肢を誤選択する＝ファイル書き込みを勝手に
 * 承認する実害になる。ダイアログのフッター文言を列挙する方式は取りこぼす
 * （承認ダイアログは `Esc to cancel \u00b7 Tab to amend` で `Enter to select` ではない）ため、
 * **バーが見えている時だけ入力欄として信じる** fail-closed 側で判定する。
 * 実測ではダイアログ表示中の viewport にモード行は 1 行も無い（設問・承認とも確認済み）。
 *
 * 判定は「末尾から常駐 TUI 行を読み飛ばした最初の行がバーか」。バーの直下しか見ないので、
 * 会話本文が偶然モード記号で始まっても拾わない。
 */
export function claudeComposerBarVisible(screen: string): boolean {
  const lines = screen
    .split("\n")
    .map((line) => stripSgr(line).trimEnd())
    .filter((line) => line.trim() !== "");
  let index = lines.length - 1;
  while (index >= 0 && isTrailingTuiLine(lines[index] ?? "")) index -= 1;
  const candidate = lines[index];
  if (candidate === undefined) return false;
  if (isComposerBarLine(candidate)) return true;
  // 貼り付けを取り込んだ後の十数秒は、バーの位置が `paste again to expand` に替わる（実測
  // 2.1.283。Mac 側で貼り付けた直後も同じ）。入力欄の罫線が見えているときだけバーの代わりと
  // 認める。認めないと、その間の送信はすべて成立を確認できない（`unknown`）。
  // ダイアログはフッターが先に判定される（実測: 貼り付けの直後に承認・設問が出ると、
  // 案内は残らずダイアログのフッターへ置き換わる）。
  return candidate.trim() === PASTE_EXPAND_HINT && claudeInputBoxRendered(screen);
}

/** 貼り付けを取り込んだ直後、ボトムバーの位置に出る案内（実測 2.1.283）。 */
const PASTE_EXPAND_HINT = "paste again to expand";

/**
 * 送信確定ループ 1 フレーム分の判定（純ロジック, TESTABLE）。
 * - `submitted`: バーが見えていて入力欄に実テキストが無い＝送信が成立した唯一の証拠。
 * - `pending`: バーが見えていて実テキストが残っている＝もう一度 Enter を撃つ。
 * - `dialog`: フッターまたは承認画面の文脈からダイアログと確認できた。Enter を撃つと選択肢を誤操作する。
 * - `unknown`: capture 不能、またはバーもダイアログも判別できない未知のフレーム。
 *
 * 「撃つな」と「送信できた」を同一視しないため 4 値に分ける（同一視すると capture が
 * 一度失敗しただけで無言の配送済みレシートになる）。薄字のプロンプト提案・プレースホルダーは
 * 実テキストに数えない（提案を残存と誤認して勝手に送信した実障害 2026-09-03 と同じ判定）。
 */
export type SubmitFrameVerdict = "submitted" | "pending" | "dialog" | "unknown";

export function classifySubmitFrame(ansiScreen: string | null): SubmitFrameVerdict {
  if (ansiScreen === null) return "unknown";
  // ダイアログは積極判定を優先する。ほかの会話からのメッセージの保留や、プランの承認には選択フッターが無い。
  // Enter を撃つと、表示中の「Deny」や「Yes, and use auto mode」が確定する。
  if (screenShowsRemoteControlStartup(ansiScreen) || screenShowsDialogFooter(ansiScreen) ||
      screenShowsHeldMessageDialog(ansiScreen) || claudeAccountDialogVisible(ansiScreen)) return "dialog";
  if (!claudeComposerBarVisible(ansiScreen)) return planApprovalDialogVisible(ansiScreen) ? "dialog" : "unknown";
  return inputBoxHasRealPendingText(ansiScreen) ? "pending" : "submitted";
}

/** 起動直後は、履歴の罫線やシェルの ❯ だけでは入力欄として扱わない。 */
export function claudeStartupComposerVisible(screen: string | null): boolean {
  if (screen === null || screenInLoginFlow(screen) || screenShowsConfirmDialogFooter(screen) ||
      screenScrolledAwayHidingBottom(screen)) return false;
  const verdict = classifySubmitFrame(screen);
  if (verdict !== "submitted" && verdict !== "pending") return false;
  const lines = screen.split("\n").map((line) => stripSgr(line).trimEnd());
  const frame = findFrameAbovePrompt(lines);
  if (frame === null) return false;
  // 枠とフッターの間には設定された statusLine（字下げ）と空行だけが入り得る。
  // 途中にメニューの見出しや選択肢があるときは、過去の入力欄が残っていても打たない。
  for (const line of lines.slice(frame.bottom + 1)) {
    if (isComposerBarLine(line) || line.trim() === PASTE_EXPAND_HINT) return true;
    if (line !== "" && !line.startsWith("  ")) return false;
  }
  return false;
}

export const CLAUDE_STARTUP_READY_TIMEOUT_MS = 10_000;
const CHAT_BLOCKED_BY_CLAUDE_STARTUP =
  "Claude の入力欄を確認できなかったため、メッセージを送信しませんでした。入力欄が表示されてから送り直してください";

/** 入力欄を読めない間は打鍵せずに待つ。起動時の確認画面には Enter や Esc も送らない。 */
export async function waitForClaudeStartupComposer(
  capture: () => Promise<string | null>, options: SendTextSubmitOptions, deadline: number,
): Promise<void> {
  for (;;) {
    deferIfStopping(options);
    const screen = await capture();
    rejectDraftBlockedChat(screen);
    rejectRemoteControlStartup(screen);
    if (screen !== null && screenInLoginFlow(screen)) throw new LoginCodeError(CHAT_BLOCKED_BY_LOGIN_PROMPT);
    if (screen !== null && (screenShowsConfirmDialogFooter(screen) || classifySubmitFrame(screen) === "dialog")) {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
    }
    if (claudeStartupComposerVisible(screen)) {
      deferIfStopping(options);
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_CLAUDE_STARTUP);
    await sleepMs(Math.min(200, remaining));
  }
}

export function requireClaudeStartupComposer(screen: string | null): void {
  rejectDraftBlockedChat(screen);
  rejectRemoteControlStartup(screen);
  if (!claudeStartupComposerVisible(screen)) throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_CLAUDE_STARTUP);
}

/** 確認モードと確認済み本文が同じ画面に見えるときだけ、ops の打鍵を許可する。 */
export function opsComposerMode(screen: string | null): string | null {
  if (screen === null || !claudeComposerBarVisible(screen) || classifySubmitFrame(screen) === "dialog") return null;
  if (inputBoxIsShellMode(extractClaudeInputBox(screen))) return null;
  const lines = screen.split("\n").map((line) => stripSgr(line).trim()).filter(Boolean);
  while (lines.length > 0 && isTrailingTuiLine(lines.at(-1)!)) lines.pop();
  const bar = lines.at(-1);
  if (bar === PASTE_EXPAND_HINT) {
    const modeLine = lines.at(-2);
    return modeLine === undefined ? null : parsePermissionMode(modeLine);
  }
  return bar === undefined ? null : parsePermissionMode(bar);
}

export function opsComposerModeMatches(screen: string | null, expected?: string): boolean {
  const mode = opsComposerMode(screen);
  // 承認なしの実行設定を許可している間は、入力欄が読めればどの許可モードでも送る。
  if (expected === OPS_ANY_PERMISSION_MODE) return mode !== null;
  return isOpsNormalPermissionMode(mode) && (expected === undefined || mode === expected);
}

/** 破棄できるのは直前に自分が打ち、まだ Enter を送っていないと確かめた本文だけ。 */
export function opsOwnInputText(screen: string | null, staged: string): string | undefined {
  if (screen === null || classifySubmitFrame(screen) !== "pending" || screenShowsConfirmDialogFooter(screen) ||
    planApprovalDialogVisible(screen) || inputBoxIsShellMode(extractClaudeInputBox(screen))) return undefined;
  const pending = inputBoxRealText(screen);
  const normalized = pending === null ? "" : normalizeForTextMatch(pending);
  return normalized.length > 0 && normalizeForTextMatch(staged) === normalized ? normalized : undefined;
}

export function opsComposerHasPrompt(screen: string | null, text: string | null, expected?: string): boolean {
  if (!opsComposerModeMatches(screen, expected) || screen === null || text === null) return false;
  const pending = inputBoxRealText(screen);
  return pending !== null && inputBoxTextMatchesRecordedPrompt(pending, text);
}

/** 送信確定・打鍵の反映確認で画面を読み直す間隔 ms（submit-fast-verify）。 */
export const SUBMIT_VERIFY_POLL_MS = 100;
/** 最初に画面を読むまでの待ち ms（submit-fast-verify。待ち全体がこれより短ければそちらに合わせる）。 */
export const SUBMIT_VERIFY_FIRST_MS = 150;

/**
 * Enter の後、送信が成立したかを決める（submit-fast-verify, TESTABLE）。
 *
 * 以前は `windowMs`（700ms）待ってから 1 回だけ読んでいた。成立は多くの場合 100〜200ms で画面に出るので、
 * 毎回の送信に約 0.5 秒の空き待ちが乗っていた。短い間隔で読み直すが、**期限前に抜けるのは
 * `submitted` が 2 回続けて見えたときだけ**にする。描画途中のフレームはボトムバーが欠けて `dialog` /
 * `unknown` に見えたり、入力欄が一瞬空に見えたりする（短周期で読むと撃ち直すべき場面で打ち切る、が
 * 以前この方式を避けた理由）。続けて 2 回の一致を求めれば一瞬の描画は通らず、それ以外の判定は
 * 従来どおり期限の時点のフレームで下す。待ち全体が 0（テスト）なら 1 回読むだけで、従来と同じ回数になる。
 */
export async function settleSubmitVerdict(io: {
  capture: () => Promise<string | null>;
  windowMs: number;
  firstDelayMs?: number;
  pollMs?: number;
  /** 呼び出し側が成立を確かめられたら真（`SendTextSubmitOptions.confirmSubmitted`）。真なら画面を待たずに `submitted`。 */
  confirmed?: () => boolean;
  stashWasPresent?: boolean;
}): Promise<SubmitFrameVerdict> {
  const deadline = Date.now() + io.windowMs;
  const pollMs = io.pollMs ?? SUBMIT_VERIFY_POLL_MS;
  await sleepMs(Math.min(io.firstDelayMs ?? SUBMIT_VERIFY_FIRST_MS, io.windowMs));
  let submittedOnce = false;
  for (;;) {
    if (io.confirmed?.() === true) return "submitted";
    const screen = await io.capture();
    if (screenDialogInputBlocked(screen)) return "pending";
    const verdict = classifySubmitFrame(screen);
    // A submission can pop a stashed draft into the composer. Never send that draft with a retry.
    if (io.stashWasPresent === true && verdict === "pending" && !screenShowsStashedDraft(screen)) return "unknown";
    const remaining = deadline - Date.now();
    if (remaining <= 0) return verdict;
    if (verdict === "submitted") {
      if (submittedOnce) return verdict;
      submittedOnce = true;
    } else {
      submittedOnce = false;
    }
    await sleepMs(Math.min(pollMs, remaining));
  }
}

/**
 * 条件が満たされるまで短い間隔で確かめる（submit-fast-verify, TESTABLE）。満たされたら true、
 * `windowMs` を過ぎても満たされなければ false。期限ちょうどにもう 1 回確かめる（以前の
 * 「待つ → 確かめる → 少し待つ → もう一度確かめる」の 2 回目に当たる）。待ち全体が 0（テスト）なら
 * 2 回確かめるだけで、以前と同じ回数になる。陽性の判定（入力欄に本文が見えた）だけで抜けるので、
 * 描画途中のフレームで早まることは無い。
 */
export async function pollUntilTrue(
  check: () => Promise<boolean>,
  io: { windowMs: number; firstDelayMs?: number; pollMs?: number },
): Promise<boolean> {
  const deadline = Date.now() + io.windowMs;
  const pollMs = io.pollMs ?? SUBMIT_VERIFY_POLL_MS;
  await sleepMs(Math.min(io.firstDelayMs ?? SUBMIT_VERIFY_FIRST_MS, io.windowMs));
  if (await check()) return true;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining > 0) await sleepMs(Math.min(pollMs, remaining));
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 送信確定ループの結果。`blocked` は本文を 1 キーも打てずに諦めた（非配達が確定）。 */
export type SubmitOutcome = "submitted" | "blocked" | "unconfirmed";

/** 送信確定ループの Enter 再送上限（tmux / herdr 共通）。 */
export const SUBMIT_ATTEMPT_LIMIT = 4;

/** reattach の型付き結果。 */
export type ReattachResult =
  | { kind: "attached"; info: SessionInfo; recentOutput: string }
  | { kind: "notFound"; error: ControlMessage };

/** tmux セッションの list / reattach / kill とメタデータ統合。 */
export class TmuxSessionManager {
  private readonly runner: TmuxCommandRunner;
  readonly store: SessionMetadataStore;
  private readonly captureLines: number;
  /** login-code 送出の待ち時間（テスト注入用）。 */
  private readonly loginTiming: { delayMs: number; pollMs: number; settleMs: number };
  private readonly protocolVersion: number;
  /** clearInputBox の C-u 1回ごとの反映待ち ms（herdr 側と同じ既定 150ms。テスト注入用）。 */
  private readonly clearKeyDelayMs: number;
  /** 本文送出 → Enter の間隔 ms（Ink の再描画待ち。テスト注入用）。 */
  private readonly submitDelayMs: number;
  /** Enter → 送信成立確認 の間隔 ms（テスト注入用）。 */
  private readonly submitVerifyDelayMs: number;
  /** 選択ダイアログを Esc で閉じた後の消滅確認の間隔 ms（テスト注入用）。 */
  private readonly choiceCancelPollMs: number;
  private readonly jumpSettleMs: number;
  private readonly scrollBottomKeyAvailable: () => boolean;
  /** 会話ごとの、打ったが送信を確かめられていない本文（residue-clear で自分の本文を消さないため）。 */
  private readonly ownUnsubmittedText = new Map<string, OwnUnsubmittedInput>();
  private readonly readyClaudeLaunches = new Map<string, string>();
  private readonly paneControlRunner: TmuxCommandRunner;
  private readonly paneControlForeground: typeof readTtyForegroundProcesses;
  private readonly startupReadyTimeoutMs: number;
  /** 「今すぐ送信」の chord 後、ヒント行の消滅確認の間隔 ms（テスト注入用）。 */
  private readonly sendNowPollMs: number;
  /** 貼り付けた本文が入力欄に入るのを確かめる間隔と上限 ms（テスト注入用）。 */
  private readonly pastedTextPollMs: number;
  private readonly pastedTextTimeoutMs: number;
  private readonly clearSettleMs: number;
  /** 貼り付けバッファ名の通番。 */
  private pasteSequence = 0;

  constructor(options: {
    runner?: TmuxCommandRunner;
    store?: SessionMetadataStore;
    captureLines?: number;
    protocolVersion?: number;
    loginTiming?: { delayMs?: number; pollMs?: number; settleMs?: number };
    clearKeyDelayMs?: number;
    submitDelayMs?: number;
    submitVerifyDelayMs?: number;
    choiceCancelPollMs?: number;
    /** 最新位置へ戻すキーの後に画面を読み直すまでの猶予（テストで 0 にする）。 */
    jumpSettleMs?: number;
    /** 「一番下へ戻る」が既定の ctrl+End のままか（既定は keybindings.json を読む。テストで差し替える）。 */
    scrollBottomKeyAvailable?: () => boolean;
    sendNowPollMs?: number;
    pastedTextPollMs?: number;
    pastedTextTimeoutMs?: number;
    /** C-u をまとめて打った後、入力欄が変わるのを待つ上限（テスト用に短くできる）。 */
    clearSettleMs?: number;
    startupReadyTimeoutMs?: number;
    paneControlForeground?: typeof readTtyForegroundProcesses;
  } = {}) {
    this.runner = options.runner ?? processTmuxCommandRunner();
    this.paneControlRunner = options.runner ?? processTmuxCommandRunner(defaultTmuxPath, PANE_CONTROL_COMMAND_TIMEOUT_MS, null);
    this.paneControlForeground = options.paneControlForeground ?? readTtyForegroundProcesses;
    this.startupReadyTimeoutMs = options.startupReadyTimeoutMs ?? CLAUDE_STARTUP_READY_TIMEOUT_MS;
    this.store = options.store ?? new SessionMetadataStore();
    this.captureLines = options.captureLines ?? 50;
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_V1;
    this.clearKeyDelayMs = options.clearKeyDelayMs ?? 150;
    this.submitDelayMs = options.submitDelayMs ?? 150;
    this.submitVerifyDelayMs = options.submitVerifyDelayMs ?? 700;
    this.choiceCancelPollMs = options.choiceCancelPollMs ?? CHOICE_CANCEL_POLL_MS;
    this.jumpSettleMs = options.jumpSettleMs ?? JUMP_SETTLE_MS;
    this.scrollBottomKeyAvailable = options.scrollBottomKeyAvailable ?? (() => scrollBottomKeyIsDefault());
    this.sendNowPollMs = options.sendNowPollMs ?? SEND_NOW_POLL_MS;
    this.pastedTextPollMs = options.pastedTextPollMs ?? PASTED_TEXT_POLL_MS;
    this.pastedTextTimeoutMs = options.pastedTextTimeoutMs ?? PASTED_TEXT_TIMEOUT_TMUX_MS;
    this.clearSettleMs = options.clearSettleMs ?? TYPED_TEXT_CLEAR_SETTLE_MS;
    this.loginTiming = {
      delayMs: options.loginTiming?.delayMs ?? 150,
      pollMs: options.loginTiming?.pollMs ?? 250,
      settleMs: options.loginTiming?.settleMs ?? 5_000,
    };
  }

  /**
   * 現存する各セッションを name/cwd/alive で列挙する（name 昇順、メタのみは alive:false）。
   * updatedAt はここでは付与しない。tmux `#{session_activity}` はセッション作成自体を「活動」
   * として刻むため、会話ゼロの新規セッションが実会話より上に浮く。整列時刻の権威は
   * SessionActivityProvider（Claude の会話行の時刻 / Codex の rollout mtime）に一本化する。
   */
  async list(): Promise<SessionInfo[]> {
    const [alive, allMetas] = await Promise.all([this.liveSessionNames(), this.store.allAsync()]);
    // herdr backend のメタは HerdrSessionManager が列挙する（Composite で和を取る）。
    // 端末なしの会話（API 作業, executionRoute: "api"）は ApiAgentSessionBackend が列挙する。
    const metas = allMetas.filter((meta) => meta.backend !== "herdr" && meta.executionRoute !== "api");
    // herdr 担当の名前は tmux の生存集合からも外す。backend 切替前の同名 tmux セッションが
    // 生き残っている間（reaper の idle 回収まで）、ここが backend:"tmux" を確定申告すると
    // Composite の tmux 優先マージで正しい herdr 行（メタ = ルーティング権威）が消え、
    // iOS の観測が tmux に固定される（cwd/会話 id も欠けて稼働中ピルの join からも落ちる）。
    const herdrNames = new Set(
      allMetas.filter((meta) => meta.backend === "herdr" || meta.executionRoute === "api").map((meta) => meta.name),
    );

    const cwdByName = new Map<string, string>();
    const claudeSessionIdByName = new Map<string, string>();
    const providerSessionIdByName = new Map<string, string>();
    const agentByName = new Map<string, "claude" | "codex" | "agy">();
    for (const meta of metas) {
      cwdByName.set(meta.name, meta.cwd);
      if (meta.claudeSessionId !== undefined) claudeSessionIdByName.set(meta.name, meta.claudeSessionId);
      const agent = meta.agent ?? "claude";
      if (meta.agent !== undefined) agentByName.set(meta.name, meta.agent);
      const providerSessionId = meta.providerSessionId ?? (agent === "claude" ? meta.claudeSessionId : undefined);
      if (providerSessionId !== undefined) providerSessionIdByName.set(meta.name, providerSessionId);
    }

    const names = new Set<string>([...alive].filter((name) => !herdrNames.has(name)));
    for (const meta of metas) names.add(meta.name);

    // backend は tmux も常に明示する。iOS は欄なしを「host 未申告」として既知の観測値を
    // 保持するため、欄の省略を tmux の意味に使わない（session-backend）。
    const infos: SessionInfo[] = [...names].map((name) => ({
      name,
      cwd: cwdByName.get(name) ?? "",
      alive: agentByName.get(name) !== "agy" && alive.has(name),
      ...(agentByName.get(name) !== "agy" ? { backend: "tmux" as const } : {}),
      ...(claudeSessionIdByName.has(name) ? { claudeSessionId: claudeSessionIdByName.get(name)! } : {}),
      ...(agentByName.has(name) ? { agent: agentByName.get(name)! } : {}),
      ...(providerSessionIdByName.has(name)
        ? { providerSessionId: providerSessionIdByName.get(name)! }
        : {}),
    }));
    return infos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** 既存セッションへ reattach（生存: attached / 不在: session_not_found エラー封筒）。 */
  async reattach(name: string): Promise<ReattachResult> {
    validateSessionName(name);
    const aliveNames = await this.liveSessionNames();
    if (!aliveNames.has(name)) {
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
    // Claude が終了してシェルだけ残った tmux は、存在していても入力先としては無効。
    // stale session を消して notFound と同じ再開経路へ流し、engine に --resume 起動させる。
    // Codex のターンは App Server が駆動し、TUI が shell command に見える待機期間もあるため除外する。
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
    return { kind: "attached", info: { name, cwd, alive: true, backend: "tmux" }, recentOutput: recent };
  }

  /** pane 内のエージェント生存判定。tmux エラーや空出力は二重起動を避けて true に倒す。 */
  async agentProcessAlive(name: string): Promise<boolean> {
    validateSessionName(name);
    try {
      const result = await this.runner([
        "display-message", "-p", "-t", this.paneTarget(name), "#{pane_current_command}",
      ]);
      if (result.exitCode !== 0) return true;
      return paneCommandLooksLikeAgent(result.stdout);
    } catch {
      return true;
    }
  }

  /** メタに記録した pane の子プロセスを、実行世代の照合に使う。 */
  async agentProcessIds(name: string): Promise<number[] | null> {
    validateSessionName(name);
    try {
      const result = await this.runner(["display-message", "-p", "-t", this.paneTarget(name), "#{pane_pid}"]);
      const pid = Number(result.stdout.trim());
      return result.exitCode === 0 && Number.isSafeInteger(pid) && pid > 0 ? [pid] : null;
    } catch {
      return null;
    }
  }

  /**
   * 会話カスタムタイトルの端末表示追随（session-title）。tmux はセッション名自体が
   * 識別子（rename は全経路の解決を壊す）のため no-op。
   */
  async setDisplayTitle(name: string, _title: string | null): Promise<void> {
    validateSessionName(name);
  }

  /** 指定セッションのみを終了する（tmux kill-session -t <name>）。 */
  async kill(name: string): Promise<void> {
    validateSessionName(name);
    const args = ["kill-session", "-t", name];
    const result = await this.runner(args);
    if (result.exitCode !== 0) {
      throw new TmuxFailedError(args, result.exitCode, result.stderr);
    }
    this.forgetOwnUnsubmittedInput(name);
  }

  /**
   * 本文入力と送信確定を 1 操作で行う（chat 注入・kick 用, SessionBackend 共通面）。
   * literal 送出 → 150ms（Ink 再描画待ち）→ Enter。
   */
  async sendTextSubmit(name: string, text: string, options: SendTextSubmitOptions = {}): Promise<void> {
    const startedAtMs = Date.now();
    deferIfStopping(options);
    const launchId = this.store.get(name)?.claudeLaunchId;
    const starting = launchId !== undefined && this.readyClaudeLaunches.get(name) !== launchId;
    if (starting) {
      await waitForClaudeStartupComposer(
        () => this.captureVisibleScreenAnsiOrNull(name), options, startedAtMs + this.startupReadyTimeoutMs,
      );
    }
    await options.beforeTyping?.();
    // 1 回の capture で「/login フロー中か」と「残存テキスト」を判定する（chat 毎の capture を増やさない）。
    let screen = await this.captureVisibleScreenOrNull(name);
    rejectClaudeAccountDialog(screen);
    rejectDraftBlockedChat(screen);
    let hiddenDialogCancelled = false;
    // fullscreen 表示で上へスクロールされ、入力欄やダイアログが画面外にあると、以降の判定が
    // 何も読めない（実機 2026-10-21）。最新位置へ戻すか、答えずに送る送信なら隠れたダイアログを
    // Esc で閉じてから読み直す。どちらもできなければ 1 キーも打たない（隠れた設問ダイアログへ
    // 本文が入ると選択肢や自由記述が動く）。
    if (screen !== null && screenScrolledAwayHidingBottom(screen)) {
      const revealed = await revealHiddenBottom({
        capture: () => this.captureVisibleScreenOrNull(name),
        sendJump: () => this.sendKeys(name, [JUMP_TO_LATEST_SEQUENCE], true),
        sendEscape: () => this.sendKeys(name, ["Escape"]),
        jumpAllowed: this.scrollBottomKeyAvailable(),
        cancelHiddenDialog: options.cancelChoiceDialog === true,
        settleMs: this.jumpSettleMs,
        maxReads: JUMP_SETTLE_READS,
      });
      if (revealed.outcome === "stuck") throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_SCROLLED_AWAY);
      if (revealed.outcome === "dialog-cancelled" || revealed.outcome === "escaped-unconfirmed") {
        hiddenDialogCancelled = true;
        options.onChoiceDialogCancelled?.();
      }
      if (revealed.outcome === "escaped-unconfirmed") throw new ChatInjectionRejectedError(CHAT_BLOCKED_AFTER_CHOICE_CANCELLED);
      screen = revealed.screen;
      rejectDraftBlockedChat(screen);
      rejectClaudeAccountDialog(screen);
    }
    // `/login` フロー中（方式選択 / コード入力待ち / retry）は通常の入力欄が無く、注入した本文が
    // 選択リストやコード欄へ入る。明示エラーで chat_send を失敗させる（コードは login_code_send、
    // 再試行/中断は pane_key_send の専用経路）。
    if (screen !== null && screenInLoginFlow(screen)) {
      throw new LoginCodeError(CHAT_BLOCKED_BY_LOGIN_PROMPT);
    }
    // 中断（停止）直後の入力欄に残存テキストがあるまま注入すると、今回の本文がその後ろへ連結され
    // 1 メッセージになる（実機FB 2026-07-29）。残存は送らずに消して（C-u）から注入する（residue-clear,
    // herdr 側と同じ規則）:
    // - transcript の直近の発話と同文 = 出力前の中断で claude が書き戻した「配送済みの発話」
    //   → 黙って破棄。Enter で送り直すと同じ発話が二重に届く（実機 2026-09-08）。
    // - Tailii 自身が前に打って送信を確かめられなかった本文（CLI が止まっていた等。アプリでは
    //   送信済みとして見えている）→ 従来どおり Enter で独立送信し切る（消すと送ったはずの発話が失われる）。
    // - いまから打つ本文そのもの（同じ発話の前の試行が打ったまま途切れた分。hub の再起動が注入の途中に
    //   重なった等）→ 知らせずに消して打ち直す（届くのはこの 1 通だけ。`inputBoxShowsTextBeingSent`）。
    // - それ以外（設問の回答キーの取り残し「1」・Mac 側の打ちかけ等）→ 破棄し、消した内容を
    //   `onResidueDiscarded` で知らせる（渡していない呼び出しは、触れずに断る）。以前は Enter で
    //   独立送信していたが、取り残しの「1」や打ちかけが Claude へ勝手に届いていた（2026-10-22 利用者提案で変更）。
    // 判定は ANSI で行い、薄字（faint）のプロンプト提案/プレースホルダーを実テキストと
    // 数えない（実障害 2026-09-03: 提案を残留と誤認し Enter で勝手に送信していた）。
    // 残存の有無は **composer フレームでだけ** 意味を持つ。ダイアログ表示中の
    // `inputBoxRealText` はカーソル行（`1. Yes` 等）を返すので、これを残存と信じて
    // Enter を撃つと選択肢を誤確定する（実測 2.1.278）。
    // 隠れていたダイアログを閉じた直後は描画途中でボトムバーが欠けることがある。入力欄が描画されるまで
    // 短く撮り直し、それでも読めなければ「閉じたが確かめられない」で返す（herdr と同じ扱い）。
    let { screen: ansiScreen, frame } = await settleFrameAfterChoiceCancel({
      capture: () => this.captureVisibleScreenAnsiOrNull(name),
      pollMs: this.choiceCancelPollMs,
      maxPolls: hiddenDialogCancelled ? CHOICE_CANCEL_MAX_POLLS : 0,
    });
    rejectDraftBlockedChat(ansiScreen);
    rejectClaudeAccountDialog(ansiScreen);
    if (starting) requireClaudeStartupComposer(ansiScreen);
    // 確認系ダイアログ（`Enter to confirm`）の表示中は 1 キーも打たない（session-workdir-change）。`classifySubmitFrame`
    // は判別できない画面（unknown）とみなして打ち込みへ進めるので、ここで別に断る。設問を閉じる指定の送信でも Esc は
    // 打たない（フォルダ信頼の確認の Esc は Claude を終了させる）。
    rejectRemoteControlStartup(ansiScreen);
    if (ansiScreen !== null && (screenShowsConfirmDialogFooter(ansiScreen) || planApprovalDialogVisible(ansiScreen))) {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
    }
    if (hiddenDialogCancelled && frame === "unknown") {
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_AFTER_CHOICE_CANCELLED);
    }
    if (frame === "dialog" && options.cancelChoiceDialog === true) {
      // 利用者が「選択肢に答えずにメッセージを送る」と決めた送信（chat-cancel-choice）。
      // 選択ダイアログなら Esc で閉じ、消えたのを確かめてから入力欄へ流す（Mac 側で手動 Esc
      // するのと同じ操作）。承認ダイアログ / `/login` の継続待ちは `absent` になり、下の拒否へ落ちる。
      const outcome = await cancelChoiceDialog({
        screen: ansiScreen,
        capture: () => this.captureVisibleScreenAnsiOrNull(name),
        sendEscape: () => this.sendKeys(name, ["Escape"]),
        pollMs: this.choiceCancelPollMs,
        maxPolls: CHOICE_CANCEL_MAX_POLLS,
      });
      if (outcome !== "absent") {
        const settled = await settleFrameAfterChoiceCancel({
          capture: () => this.captureVisibleScreenAnsiOrNull(name),
          pollMs: this.choiceCancelPollMs,
          maxPolls: outcome === "cancelled" ? CHOICE_CANCEL_MAX_POLLS : 0,
        });
        ansiScreen = settled.screen;
        frame = settled.frame;
        rejectDraftBlockedChat(ansiScreen);
        rejectClaudeAccountDialog(ansiScreen);
      }
      if (outcome === "cancelled") options.onChoiceDialogCancelled?.();
      // Esc は打ったが閉じない。ここで本文を打つとダイアログへ落ちるので、何も打たずに諦める
      // （Esc 自体は選択肢を確定しない。非配達は確定している）。
      if (outcome === "stuck" && frame === "dialog") {
        throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_STUCK_CHOICE);
      }
      if (outcome === "cancelled" && frame === "unknown") {
        throw new ChatInjectionRejectedError(CHAT_BLOCKED_AFTER_CHOICE_CANCELLED);
      }
    }
    if (options.cancelChoiceDialog === true && frame === "unknown") {
      // 設問がある前提の送信は fail-closed: 入力欄（ボトムバー）が見えたときだけ打つ。
      // 指定の無い送信は従来どおり（未知フレームで送信が丸ごと不能にならないよう fail-open）。
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_UNREADABLE_CHOICE);
    }
    if (frame === "dialog") {
      // 本文を 1 キーも打たずに諦める（ダイアログへ打ち込むより確実に安全）。
      // 非配達が確定しているので、hub は uncertain に積まず失敗として片付ける。
      // 見逃し側（未知フレーム）は従来どおり注入へ進む＝送信が丸ごと不能にはならない。
      throw new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DIALOG);
    }
    // ここから入力欄を触る（残り物を消す / 送り出す・本文を打つ）。hub が終了の準備に入っていたら、
    // 1 キーも打たずに見送る（次の hub が届ける）。ダイアログを閉じた事実は上で伝え済み。
    deferIfStopping(options);
    const pending = frame === "pending" ? (inputBoxRealText(ansiScreen ?? "") ?? "") : "";
    if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined)) {
      if (options.opsNormalTurn === true && !opsTerminalPromptSafe(text)) throw new ChatInjectionRejectedError(OPS_LITERAL_REQUIRED);
      if (!opsComposerModeMatches(ansiScreen, options.opsExpectedPermissionMode)) throw new ChatInjectionRejectedError(OPS_PERMISSION_CHANGED);
      const previous = options.recordedPromptText?.();
      if (pending.length > 0 && (previous == null || !inputBoxTextMatchesRecordedPrompt(pending, previous))) {
        throw new ChatInjectionRejectedError("ops_pending_input");
      }
    }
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
        if ((await this.submitTypedText(name, pending)) !== "submitted") {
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

    // 入力欄がシェルモード（プロンプト `!`）のまま残っていると、注入した通常メッセージが
    // そのままシェルコマンドとして実行される。空入力の Backspace（tmux キー名は BSpace）で
    // 記号を消して通常入力へ戻す。`!` 始まりの本文は注入時に自分でシェルモードへ入るので、
    // 常に通常モードから始めるのが決定的で安全（herdr 側 exitShellMode と同じ防御）。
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
    // ここから本文を打つ。送信を確かめられるまでは「自分が打った本文」として覚えておく（確かめられないまま
    // 戻ったら、次の送信で入力欄に残っていても消さずに送り出す。例外で抜けたら覚えを消す）。
    const ownInput = new OwnUnsubmittedInput(text);
    this.ownUnsubmittedText.set(name, ownInput);
    let pasted: PasteOutcome = "arrived";
    let outcome: SubmitOutcome;
    try {
      if (tmuxTypedTextWouldBreak(text) && textIsPasteSafe(text) && typedTextProbe(text) !== null) {
        // 1 回で打つと壊れる本文は、小分けの括弧付き貼り付けで渡す（long-text-paste）。
        // 入ったのを確かめられなくても、打つ場合と同じく送信確定へ進む（画面を読めないだけの
        // ことがある。Enter は貼り付けの後ろに並ぶので、途中までの本文が送信されることは無い）。
        pasted = await pasteTextInline(text, {
          paste: (pieces) => this.pasteBracketed(name, pieces),
          capture: () => this.captureVisibleScreenAnsiOrNull(name),
          sendKills: (count) => this.sendKeys(name, Array.from({ length: count }, () => "C-u")),
          pollMs: this.pastedTextPollMs,
          timeoutMs: this.pastedTextTimeoutMs,
          clearDelayMs: this.clearKeyDelayMs,
          clearSettleMs: this.clearSettleMs,
          verifyDeadlineMs: startedAtMs + INJECT_VERIFY_BUDGET_MS,
        });
      } else {
        await this.sendKeys(name, [text], true);
      }
      outcome = await this.submitTypedText(name, text, options, pasted === "arrived" ? ownInput : undefined, starting);
    } catch (error) {
      // 打った後に例外で抜けた（配送不明。打つ途中・Enter の送出の失敗）。覚えを残すと、アプリの明示再送で
      // 残りを「自分の本文」として送り出し、続けて打ち直す本文と同じ発話が 2 回届く。覚えを消し、残りは
      // 「今回の本文そのもの」（明示再送）か「それ以外」（別の発話）として扱わせる。
      if (this.ownUnsubmittedText.get(name) === ownInput) this.ownUnsubmittedText.delete(name);
      throw error;
    }
    // 画面で貼り付けの反映を確かめられなくても、新しい会話ログの発話が一致すれば成立。
    // 止まっている CLI の画面が空の入力欄のままなら、従来どおり未確認として残す。
    const unconfirmed = outcome !== "submitted" || pasted === "unverified";
    if (unconfirmed && (options.beforeFirstSubmit === undefined || options.confirmSubmitted?.() !== true)) {
      ownInput.injecting = false;
      options.onUnconfirmedSubmit?.();
    } else if (this.ownUnsubmittedText.get(name) === ownInput) {
      this.ownUnsubmittedText.delete(name);
      if (starting && this.store.get(name)?.claudeLaunchId === launchId) this.readyClaudeLaunches.set(name, launchId);
    }
  }

  /**
   * 小分けにした本文を、1 つずつ括弧付き貼り付けとして pane へ渡す（long-text-paste）。
   * 本文は標準入力から tmux の貼り付けバッファへ載せる（`load-buffer -`）。引数で渡すと、tmux は
   * 末尾の `;` をコマンドの区切りとして落とし、約 16KB を超えると `command too long` で失敗する
   * （実測 tmux 3.7）。`paste-buffer -p` で括弧を付け、`-r` で改行を LF のまま渡す（`-r` が無いと
   * LF を CR に置き換える）。`-d` で貼った後にバッファを消す。バッファ名は呼び出しごとに変える
   * （並行する注入と取り違えない）。
   */
  private async pasteBracketed(name: string, pieces: string[]): Promise<void> {
    const target = this.paneTarget(name);
    for (const piece of pieces) {
      this.pasteSequence += 1;
      const buffer = `tailii-${process.pid}-${this.pasteSequence}`;
      const args = ["load-buffer", "-b", buffer, "-", ";", "paste-buffer", "-p", "-r", "-d", "-b", buffer, "-t", target];
      const result = await this.runner(args, piece);
      if (result.exitCode !== 0) {
        // 載せたまま貼れなかったバッファを残さない（本文が tmux に残る）。
        await this.runner(["delete-buffer", "-b", buffer]).catch(() => undefined);
        throw new TmuxFailedError(args, result.exitCode, result.stderr);
      }
    }
  }

  /**
   * CLI のキューに溜まっている発話を今すぐ届ける（chat-send-now, SessionBackend 共通面）。
   * `C-x C-s` は 1 回の send-keys で続けて送る（chord を分断しない）。
   */
  async sendQueuedNow(name: string, onSent?: () => void): Promise<SendQueuedNowOutcome> {
    return sendQueuedNow({
      capture: () => this.captureVisibleScreenAnsiOrNull(name),
      sendChord: () => this.sendKeys(name, ["C-x", "C-s"]).then(onSent),
      pollMs: this.sendNowPollMs,
      maxPolls: SEND_NOW_MAX_POLLS,
    });
  }

  /**
   * 入力済みの本文を Enter で送信し、成立を確認するまで上限つきで Enter を撃ち直す
   * （herdr 側 `sendTextSubmit` の送信確定ループと同型）。
   *
   * 1 回の Enter では送信が成立しない既知の経路:
   * - **不可視文字の確認待ち（2.1.277+）**: 本文にゼロ幅文字などが含まれていると、最初の
   *   Enter は送信せず除去だけ行い、「Removed N invisible characters · review and press
   *   Enter to send」を出して入力欄に本文を残す（2.1.278 実測）。旧実装はここで戻っていたため、
   *   本文が入力欄に滞留したまま iOS へ配送済みレシートを返し、次の送信の冒頭 flush で
   *   ようやく 1 通遅れて届いていた。
   * - Ink の再描画中に CR が飲まれる場合（herdr で実測済みの同型事象）。
   *
   * 送信済みの空入力への Enter は no-op なので、余分な Enter で二重送信にはならない。
   * 打ち切り判定は `submitSettledFromScreen`（同一フレームから「ダイアログでない」＋
   * 「実テキストが無い」を導く fail-closed 判定）に委ね、herdr 側と同じ規則を共有する。
   *
   * 成立の確認は `settleSubmitVerdict`（submit-fast-verify）: 最長 700ms（`submitVerifyDelayMs`）待つが、
   * `submitted` が 2 回続けて見えたら早めに抜ける。描画途中のフレームを捕まえるとボトムバーが欠けて
   * 「ダイアログ」と誤判定し、撃ち直すべき場面で黙って打ち切ってしまう（＝この修正が潰した不具合の
   * 再発）ので、`submitted` 以外の判定は従来どおり期限の時点のフレームで下す。
   *
   * 割り切り: ループ中（約 0.85〜3.4s）に Mac 側で打ち始めた下書きは「未送信テキスト」に
   * 見えるため Enter で送られ得る（herdr では既存の挙動）。冒頭の残存判定が先に効くので窓は狭い。
   *
   * @returns 送信成立を確認できたら true。上限まで撃っても確認できなければ false
   *   （呼び出し側が `onUnconfirmedSubmit` で監査ログへ残す。throw はしない — 実際には
   *   送信済みかもしれない本文を明示再送へ倒すと二重送信になるため）。
   */
  private async submitTypedText(
    name: string, typedText: string | null = null, options: SendTextSubmitOptions = {},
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
      // 呼び出し側が成立を確かめた（`/cd` の完了行など）。それ以上 Enter を撃たない。
      if (attempt > 0 && options.confirmSubmitted?.() === true) return report("submitted");
      // **撃つ前に必ずフレームを見る**。ダイアログ表示中・判定不能のまま Enter を撃つと
      // 選択肢を誤操作する（承認ダイアログならファイル書き込みを勝手に承認する）。
      await sleepMs(this.submitDelayMs);
      const beforeScreen = await this.captureVisibleScreenAnsiOrNull(name);
      if ((options.opsNormalTurn === true || options.opsApprovedModelChange !== undefined) && (options.isSessionCurrent?.() === false || !opsComposerHasPrompt(beforeScreen, typedText, options.opsExpectedPermissionMode))) {
        if (attempt === 0) {
          const owned = typedText === null ? undefined : opsOwnInputText(beforeScreen, typedText);
          if (owned !== undefined && options.isSessionCurrent?.() !== false) await this.clearInputBox(name, owned, options.isSessionCurrent);
          throw new ChatInjectionRejectedError(OPS_PERMISSION_CHANGED);
        }
        return report("unconfirmed");
      }
      ownInput?.noteVisible(beforeScreen);
      const before = classifySubmitFrame(beforeScreen);
      const stashed = screenShowsStashedDraft(beforeScreen);
      if (stashWasPresent && before === "pending" && !stashed) return report("unconfirmed");
      stashWasPresent ||= stashed;
      if (before === "dialog") return report("blocked");
      // 打った後に新しく出た確認系ダイアログ（`Enter to confirm`）へも Enter を撃たない（選択肢が確定する,
      // session-workdir-change）。打った本文が崩れた画面でフッターに見えるだけなら撃つ。
      if (beforeScreen !== null && confirmDialogAppeared(beforeScreen, typedText)) return report("blocked");
      // 「撃つ前に入力欄が空」は送信成立の証拠にならない（本文を打った直後にこれなら、
      // 打鍵が入力欄へ届いていない＝ RC limbo 等）。打ち切らずに Enter は必ず 1 回撃つ
      // （空 composer への Enter は no-op。薄字の提案は実テキストに数えないので送らない）。
      if (starting && !claudeStartupComposerVisible(beforeScreen)) return report("unconfirmed");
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
      // 撃った**後**にダイアログが出たのは、本文が送られてそれが開いた場合
      // （`/remote-control` など）。送信は成立しているので打ち切る。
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
   * `/login` の OAuth コードを入力欄へ渡して確定する（login_code_send）。
   * コード入力待ちの画面でなければ何も送らず throw する（誤って通常入力欄へ
   * コードが本文として送信されるのを防ぐ）。literal 送出 → 150ms → Enter は
   * sendTextSubmit と同じ Ink の取り込み間隔。
   */
  async sendLoginCode(name: string, code: string): Promise<void> {
    await submitLoginCode(code, {
      capture: () => this.captureVisibleScreenOrNull(name),
      sendLiteral: (text) => this.sendKeys(name, [text], true),
      sendEnter: () => this.sendKeys(name, ["Enter"]),
      sendClear: () => this.sendKeys(name, ["C-u"]),
      delayMs: this.loginTiming.delayMs,
      pollMs: this.loginTiming.pollMs,
      settleMs: this.loginTiming.settleMs,
    });
  }

  /** 画面キャプチャ（判定不能=capture 失敗は null）。 */
  private async captureVisibleScreenOrNull(name: string): Promise<string | null> {
    try {
      return await this.captureVisibleScreen(name);
    } catch {
      return null;
    }
  }

  /**
   * 入力欄がシェルモードなら BSpace で通常入力へ戻す。判定不能・tmux エラーは no-op
   * （fail-open。この補助操作のエラーを表に出すと「送信できない」原因が BSpace 送出の
   * 失敗に見えてしまうので、実エラーは続く本文注入の send-keys 失敗として顕在化させる）。
   */
  private async exitShellMode(name: string): Promise<void> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const box = extractClaudeInputBox(await this.captureVisibleScreen(name));
        if (!inputBoxIsShellMode(box) || (box?.text.length ?? 0) > 0) return;
        await this.sendKeys(name, ["BSpace"]);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    } catch {
      // no-op（fail-open）
    }
  }

  /**
   * 入力欄を空にする（中断で書き戻された配送済み発話の破棄用, restored-prompt-discard）。
   * C-u(kill-line) を繰り返す（herdr 側 clearInputBox と同じ規則: 多行本文は末尾行→改行の順に
   * 消え 2N-1 回で必ず空になる。Backspace は本文の実文字を削るため使わない）。空にできたら true。
   * 入力欄が見えない / 上限回数で空にならない / capture 失敗は false（呼び出し側は注入を諦めて
   * 明示再送へ倒す。残存の上へ重ね打ちして連結送信するよりよい）。
   */
  async clearInputBox(name: string, owned?: string, isCurrent?: () => boolean): Promise<boolean> {
    try {
      let first: string | null = null;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const ansiScreen = await this.captureVisibleScreenAnsiOrNull(name);
        if (ansiScreen === null || screenDialogInputBlocked(ansiScreen) || planApprovalDialogVisible(ansiScreen)) return false;
        const realText = inputBoxRealText(ansiScreen);
        if (realText === null || isCurrent?.() === false) return false;
        if (owned !== undefined && (classifySubmitFrame(ansiScreen) === "dialog" ||
          screenShowsConfirmDialogFooter(ansiScreen) || !owned.startsWith(normalizeForTextMatch(realText)))) return false;
        if (realText.replace(/\s+/g, "").length === 0) return true;
        first ??= realText;
        await this.sendKeys(name, ["C-u"], false, isCurrent);
        await new Promise((resolve) => setTimeout(resolve, this.clearKeyDelayMs));
      }
      const ansiScreen = await this.captureVisibleScreenAnsiOrNull(name);
      if (ansiScreen === null || screenDialogInputBlocked(ansiScreen) || planApprovalDialogVisible(ansiScreen)) return false;
      const realText = inputBoxRealText(ansiScreen);
      if (realText === null) return false;
      if (realText.replace(/\s+/g, "").length === 0) return true;
      // 消えてはいるが行が多い（9 行以上の本文は 15 回では消し切れない）。進んでいる限り続ける。
      // 1 字も消えていない残存（C-u の効かない中身）には、これ以上打たない。
      if (realText === first) return false;
      return await clearTypedInput(CLEAR_UNKNOWN_INPUT_BOUND, {
        capture: () => this.captureVisibleScreenAnsiOrNull(name),
        sendKills: (count) => this.sendKeys(name, Array.from({ length: count }, () => "C-u")),
        clearDelayMs: this.clearKeyDelayMs,
        clearSettleMs: this.clearSettleMs,
      });
    } catch {
      return false;
    }
  }


  /**
   * 入力欄判定用に **viewport 全体**を取る（末尾 N 行で切らない）。
   *
   * claude TUI の入力欄の最大高さは端末サイズにほぼ比例する（実測 2.1.220:
   * 63 行端末で 26 行 / 120 行端末で 55 行）。固定行数の窓では大きな端末で上罫線が
   * 窓外に出て入力欄を見失い、本文を重ね打ちして送信失敗する。窓を広く取っても
   * `extractClaudeInputBox` は罫線で入力欄を切り出すので過検出にはならない。
   * tmux は `-S` を付けなければ viewport のみ（履歴を引かない）。
   */
  private async captureVisibleScreen(name: string): Promise<string> {
    const args = ["capture-pane", "-p", "-t", this.paneTarget(name)];
    const result = await this.runner(args);
    if (result.exitCode !== 0) {
      throw new TmuxFailedError(args, result.exitCode, result.stderr);
    }
    const lines = result.stdout.split("\n");
    while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  /**
   * viewport 全体を ANSI エスケープ付き（`capture-pane -e`）で取る。faint（SGR 2）属性で
   * プロンプト提案/プレースホルダーを実テキストと見分けるのに使う（inputBoxHasRealPendingText）。
   * 判定不能=capture 失敗は null（fail-open）。
   */
  private async captureVisibleScreenAnsiOrNull(name: string): Promise<string | null> {
    // 判定不能は fail-open で null（残留 flush 判定を止めない）。exitCode≠0 だけでなく
    // runner の reject（spawn 失敗など）も握る（text 側 captureVisibleScreenOrNull と同じ約束）。
    try {
      const args = ["capture-pane", "-p", "-e", "-t", this.paneTarget(name)];
      const result = await this.runner(args);
      if (result.exitCode !== 0) return null;
      const lines = result.stdout.split("\n");
      while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
        lines.pop();
      }
      return lines.join("\n");
    } catch {
      return null;
    }
  }

  /** SessionBackend: プロンプト提案抽出用の viewport ANSI キャプチャ（失敗は throw）。 */
  async captureVisibleAnsi(name: string): Promise<string> {
    validateSessionName(name);
    const args = ["capture-pane", "-p", "-e", "-t", this.paneTarget(name)];
    const result = await this.runner(args);
    if (result.exitCode !== 0) {
      throw new TmuxFailedError(args, result.exitCode, result.stderr);
    }
    const lines = result.stdout.split("\n");
    while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  async capturePaneControl(name: string): Promise<PaneControlCapture | null> {
    const meta = this.store.get(name);
    const agent = paneControlAgent(meta, name);
    if (meta === null || agent === null || meta.backend === "herdr") return null;
    let target = meta.tmuxPaneId;
    if (target === undefined) {
      const listed = await this.paneControlRunner(["list-panes", "-s", "-t", exactTmuxSession(name), "-F", "#{pane_id}"]);
      if (listed.exitCode !== 0 || !/^%\d+$/u.test(listed.stdout.trim())) return null;
      target = listed.stdout.trim();
    }
    const format = "#{pid}|#{session_id}|#{pane_id}|#{pane_pid}|#{session_name}|" + TMUX_STATUS_FORMAT;
    const capture = await this.paneControlRunner([
      "display-message", "-p", "-t", target, format, ";", "capture-pane", "-p", "-e", "-t", target,
    ]);
    if (capture.exitCode !== 0) return null;
    const newline = capture.stdout.indexOf("\n");
    const [server, sessionId, pane, panePid, nameOnServer, screenState] =
      /^([1-9]\d*)\|(\$\d+)\|(%\d+)\|([1-9]\d*)\|([^|]+)\|(.*)$/u
        .exec(capture.stdout.slice(0, newline))?.slice(1) ?? [];
    if (newline < 0 || server === undefined || pane === undefined || nameOnServer !== name || target !== pane) return null;
    const status = parseTmuxStatus(screenState);
    if (status === null || status.dead || status.inMode || status.drawing || status.tty === "") return null;
    const foregroundPid = paneControlForeground(await this.paneControlForeground(status.tty), agent);
    if (foregroundPid === null) return null;
    const metadata = paneControlMetadataIdentity(meta);
    const unchanged = () => {
      const current = this.store.get(name);
      return current !== null && paneControlMetadataIdentity(current) === metadata;
    };
    // tmux 側でもサーバー・pane の世代と状態を確かめ、コピーモードや別の pane へ送らない。
    const fields = "#{pid}|#{session_id}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_in_mode}|#{pane_width}|#{pane_height}";
    const guard = `#{==:${fields},${server}|${sessionId}|${pane}|${panePid}|0|0|${status.cols}|${status.rows}}`;
    const operableForeground = agent === "claude" ? "^(claude|[0-9]+([.][0-9]+)+)$" : "^codex$";
    const literalGuard = `#{&&:${guard},#{m/r:${operableForeground},#{pane_current_command}}}`;
    const cursor = reportedTmuxCursor(screenState, status);
    return {
      ...(cursor === undefined ? {} : { cursor }),
      identity: JSON.stringify(["tmux", metadata, server, sessionId, pane, panePid, status.tty, foregroundPid]),
      screenState: JSON.stringify([status.cols, status.rows, status.cursor, status.alternate, status.extendedKeys]),
      ansi: capture.stdout.slice(newline + 1),
      send: async (key, active = unchanged, modifiers = 0, repeatCount) => {
        if (!active() || !unchanged()) return false;
        const command = paneControlTmuxKeyCommand(pane, key, modifiers, status.extendedKeys, repeatCount);
        if (command === null) throw new UnsupportedPaneControlKeyError();
        const extended = isExtendedPaneControlKey(key, modifiers) || repeatCount !== undefined;
        if (extended && (paneControlForeground(await this.paneControlForeground(status.tty), agent) !== foregroundPid ||
          !active() || !unchanged())) return false;
        const sent = await this.paneControlRunner(["if-shell", "-F", "-t", pane, extended ? literalGuard : guard,
          `${command} ; display-message -p tailii-pane-control-sent`]);
        return sent.exitCode === 0 && sent.stdout.trim() === "tailii-pane-control-sent";
      },
      input: async (text, active, typed = false) => {
        if (!validPaneControlInput(text) || !active() || !unchanged() ||
          paneControlForeground(await this.paneControlForeground(status.tty), agent) !== foregroundPid ||
          !active() || !unchanged()) return false;
        const buffer = `tailii-pane-input-${randomUUID()}`;
        const sent = await this.paneControlRunner([
          "load-buffer", "-b", buffer, "-", ";", "if-shell", "-F", "-t", pane, literalGuard,
          `paste-buffer ${typed ? "" : "-p "}-d -b ${buffer} -t ${pane} ; display-message -p tailii-pane-control-sent`,
          `delete-buffer -b ${buffer}`,
        ], text);
        return sent.exitCode === 0 && sent.stdout.trim() === "tailii-pane-control-sent";
      },
    };
  }

  captureInputPreview(name: string): Promise<ClaudeInputPreview> {
    return captureClaudeInputPreview(name, () => this.captureVisibleAnsi(name), this.ownUnsubmittedText);
  }

  forgetOwnUnsubmittedInput(name: string): void {
    this.readyClaudeLaunches.delete(name);
    this.ownUnsubmittedText.delete(name);
  }

  /** 指定セッションの pane へ tmux send-keys を発行する（literal は -l）。 */
  async sendKeys(name: string, keys: string[], literal = false, beforeSend?: () => boolean): Promise<void> {
    validateSessionName(name);
    if (keys.length === 0) return;
    const target = this.paneTarget(name);
    const run = async (args: string[]): Promise<void> => {
      if (beforeSend?.() === false) throw new ChatInjectionDeferredError();
      const result = await this.runner(args);
      if (result.exitCode !== 0) throw new TmuxFailedError(args, result.exitCode, result.stderr);
    };
    if (!literal) {
      await run(["send-keys", "-t", target, ...keys]);
      return;
    }
    // literal は `--` で引数終端を明示する（先頭が `-` の本文 — base64url の OAuth コード等 —
    // を tmux がフラグと誤認して `unknown flag` で失敗する）。
    // 末尾が `;` の引数は、tmux がコマンドの区切りとして `;` を落とす（実測 tmux 3.7:
    // `abc;` → `abc`）。末尾の `;` は切り離し、文字コード（`-H 3b`）で打つ。
    if (!keys.some((key) => key.endsWith(";"))) {
      await run(["send-keys", "-t", target, "-l", "--", ...keys]);
      return;
    }
    for (const key of keys) {
      const body = key.replace(/;+$/, "");
      if (body !== "") await run(["send-keys", "-t", target, "-l", "--", body]);
      const semicolons = key.length - body.length;
      if (semicolons > 0) await run(["send-keys", "-t", target, "-H", ...Array.from({ length: semicolons }, () => "3b")]);
    }
  }

  /** `capture-pane -p -t <name> -S -<N>` で末尾 N 行のペイン内容を返す（末尾空行は削る）。 */
  async capturePane(name: string, options: CapturePaneOptions = {}): Promise<string> {
    const args = ["capture-pane", "-p"];
    if (options.joinWrappedLines ?? false) args.push("-J");
    args.push("-t", this.paneTarget(name), "-S", `-${options.lines ?? this.captureLines}`);
    const result = await this.runner(args);
    if (result.exitCode !== 0) {
      throw new TmuxFailedError(args, result.exitCode, result.stderr);
    }
    const lines = result.stdout.split("\n");
    while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  /** pane ID が記録済みなら `%N` を使い、旧メタデータでは session 名へ戻す。 */
  private paneTarget(name: string): string {
    validateSessionName(name);
    return this.store.get(name)?.tmuxPaneId ?? name;
  }

  /** `tmux ls` の生存セッション名集合。サーバ未起動 = 空集合として扱う。 */
  private async liveSessionNames(): Promise<Set<string>> {
    const args = ["ls", "-F", "#{session_name}"];
    const result = await this.runner(args);
    if (result.exitCode !== 0) {
      if (tmuxServerAbsent(result.stdout + result.stderr)) return new Set();
      throw new TmuxFailedError(args, result.exitCode, result.stderr);
    }
    const out = new Set<string>();
    for (const raw of result.stdout.split("\n")) {
      const line = raw.trim();
      // Web クライアントのターミナルで足したシェルは、会話ではない。
      if (line.length > 0 && !isTerminalShellName(line)) out.add(line);
    }
    return out;
  }
}
