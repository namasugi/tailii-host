import { isReviewCardPut, reviewCardPutDeckID } from "./reviewCardActivity.js";
import { notRunToolLabel } from "./notRunToolLabel.js";
import { ClaudeCompactRecovery, isCanonicalClaudeRecoveryRecord } from "./claudeCompactRecovery.js";
import { CLAUDE_HISTORY_BYTES, readClaudeRecoveryLookahead, readRecentClaudeWindow, type ClaudeHistoryWindowOptions } from "./claudeHistoryWindow.js";
export type { ClaudeHistoryCursor } from "./claudeHistoryWindow.js";
// transcriptTailer.ts
// tailii (TS host) — 会話出力キャプチャ（claude セッショントランスクリプト tail）
// Swift 版 TranscriptTailer.swift の移植。
// claude のセッショントランスクリプト（JSONL）を tail し、assistant/user ターンのテキストを
// `chat_output` デルタ（1 ターン = 1 streamId、確定で eof:true）として生成する。
// あわせて tool_use → tool_activity / AskUserQuestion → question_prompt / tool_result →
// question_dismiss / model 変化 → モデルマーカーを送出する。
// 抽出対象を text ブロックと、CLI が発話として画面に出す narration（shared/narration.ts）に限定し、
// 秘密（接続鍵）を運ぶ経路を作らない（9.3）。

import { unwrapPastedContent } from "../shared/pastedContent.js";
import * as fs from "node:fs";
import * as path from "node:path";
import type { McpSkillCatalog } from "./mcpSkillCatalog.js";
import {
  PROTOCOL_V1,
  type ChatRole,
  type ControlMessage,
  type QuestionOption,
  type QuestionPromptQuestion,
  isToolDenialKind,
  type ToolActivity,
  type ToolActivityDiff,
  type ToolActivityTodo,
  type ToolDenialKind,
} from "../protocol.js";
import { isCompactSummaryRecord } from "../shared/compactSummary.js";
import { crossSessionDeliveryNoticeText } from "../shared/crossSession.js";
import { artifactAttachmentNotice, artifactAttachmentOf } from "../shared/artifactAttachment.js";
import { isLocalCommandModelCopyRecord } from "../shared/localCommandModelCopy.js";
import { isStopHookFeedbackRecord } from "../shared/stopHookFeedback.js";
import { narrationText } from "../shared/narration.js";
import { isInjectedSkillContent } from "../shared/skillInjection.js";
import { isPromptCommandText, isTurnCompanionRecord } from "../shared/commandExpansion.js";
import { connectorFilesActivity, connectorSavedFiles } from "../shared/connectorDownloads.js";
import { abortableSleep } from "../shared/sleep.js";
import { versionAtLeast } from "../shared/cliVersions.js";
import type { ClaudeAutoCompactResolver } from "./claudeAutoCompactWindow.js";
import type { ClaudeModelObservation } from "../hub/engineRelaySocket.js";
import { findTranscriptElsewhere } from "../sessions/claudeTranscriptLocator.js";
import { isNonMessageRecordType } from "../shared/transcriptRecord.js";
import { claudeApiDenial, claudeApiDenialTranscriptText, type ClaudeApiDenial } from "../shared/claudeApiDenial.js";
import {
  confirmedModelSelection,
  modelCommandInvocation,
  sessionModelFallback,
  type ClaudeModelCommand,
  type ClaudeModelFallback,
} from "./claudeModelFallback.js";
import {
  createSystemNoticeContext,
  fallbackBlockNotice,
  systemNoticeText,
  type SystemNoticeContext,
} from "../shared/systemNotice.js";

/** 全履歴再生の開始。旧 host が落としていた narration を iOS 側で履歴順へ挿入する。 */
export const HISTORY_BEGIN_STREAM_ID = "pc:history-begin";
/** 履歴再生完了マーカーの streamId（iOS 側 `ChatLogModel` と対で解釈する）。 */
export const HISTORY_DONE_STREAM_ID = "pc:history-done";
/** 履歴を読み直せず取り込みを打ち切ったマーカー（Hub が出す。iOS は完了と同じく待ちを解く）。 */
export const HISTORY_CANCELLED_STREAM_ID = "pc:history-cancelled";
/** 利用中モデル通知マーカーの streamId（iOS 側 `ChatLogModel` と対で解釈する）。 */
export const MODEL_STREAM_ID = "pc:model";
/** 会話単位の一時切替。JSON の from/to または null（解除）。 */
export const MODEL_FALLBACK_STREAM_ID = "pc:model-fallback";
/** Claude Code の自動圧縮基準にするウィンドウ。無効または不明なら 0。 */
export const AUTO_COMPACT_WINDOW_STREAM_ID = "pc:auto-compact-window";
export const CLAUDE_CONTEXT_WINDOW_STREAM_ID = "pc:claude-context-window";
/** 現在コンテキストトークン数通知マーカーの streamId（iOS 側 `ChatLogModel` と対で解釈する）。 */
export const CONTEXT_STREAM_ID = "pc:context";
/**
 * 実効 reasoning effort 通知マーカーの streamId（iOS 側 `ChatLogModel` と対で解釈する）。
 * claude は assistant 行のトップレベル `effort` に、その応答で実際に使った effort を記録する
 * （`--effort` 起動値 / `/effort` 変更後の値。2.1.234 で確認）。iOS の工数バッジは楽観表示
 * しか持たなかったので、これを権威として同期する。
 */
export const EFFORT_STREAM_ID = "pc:effort";
/** claude の effort 既知値（未知値は通知しない）。 */
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * 会話ログの出現を待つ間に、記録どおりの slug 以外を探す間隔（全 slug の一覧を読むので毎周期はやらない,
 * session-workdir-change）。
 */
export const ELSEWHERE_CHECK_INTERVAL_MS = 1_000;

/** 再生中にイベントループへ譲る読み取り量の目安（Codex rollout tail と同じ 1MiB）。 */
const TRANSCRIPT_YIELD_BYTES = 1024 * 1024;
/** 再生中にイベントループへ譲る間隔（Hub の送信キュー書き出し間隔 8ms に合わせる）。 */
const TRANSCRIPT_YIELD_INTERVAL_MS = 8;
// 履歴ページ直後の差分購読は短い重複区間を指定する。起点と表示行が近ければ通知しない。
const REATTACH_GAP_NOTICE_AFTER_MS = 60_000;
const CLAUDE_HISTORY_GAP_ID = "claude-history:gap";

const API_RECORD_PREFIXES = (["api-request-blob", "api-request", "call-started"] as const)
  .map((type) => ({ type, bytes: Buffer.from(`{"type":"${type}",`) }));

/**
 * 利用者の中断確定マーカー（claude が transcript に user 行として記録する
 * "[Request interrupted by user]" / "[Request interrupted by user for tool use]"）。
 * iOS 側 `ChatLogModel` は同じ文字列を `contains` で「停止中」解除に使うが、host は処理中状態
 * （権威）を落とす側なので行頭一致に絞り、ピア封筒などの本文引用では反応しない。
 */
const INTERRUPT_MARKER_PREFIX = "[Request interrupted by user";

/** user ターン本文が中断確定マーカーか（行頭一致。本文中の引用は除外する）。 */
export function isClaudeInterruptMarker(text: string): boolean {
  return text.trimStart().startsWith(INTERRUPT_MARKER_PREFIX);
}

/**
 * API エラー終端行か（claude が transcript に記録する合成 assistant 行。`isApiErrorMessage: true`、
 * model は `<synthetic>`。実測 2026-09-07: 使用量上限 `error: "rate_limit"` 429「You've hit your
 * session limit · resets 2am」/ `server_error` 529 Overloaded / `authentication_failed` 403
 * 「Please run /login」）。この行が書かれた時点でターンは終わっており TUI は入力待ちに戻るが、
 * Stop hook はこの終わり方では発火しない（利用者の中断と同じ）。
 * キー名の部分一致で前置フィルタしてから JSON で確認する（毎行の parse 二重化を避ける。値や
 * 空白の書式には依存させない — 書式変更で判定が無言で失効しないように）。
 */
export function apiErrorAssistantKind(text: string): string | null {
  // 引用符込みでキー名を探す（本文中に同名文字列を含む巨大 tool_result 行で parse を走らせない）。
  if (!text.includes('"isApiErrorMessage"')) return null;
  const record = parseTranscriptRecord(text);
  return record == null ? null : apiErrorKindOf(record, text);
}

function apiErrorKindOf(record: Record<string, unknown>, text: string): string | null {
  if (record["type"] !== "assistant" || record["isApiErrorMessage"] !== true ||
      !text.includes('"isApiErrorMessage"')) return null;
  return typeof record["error"] === "string" ? record["error"] : "";
}

/**
 * 制限リセット後の自動再開プロンプト（isMeta の user 行）を利用者向けの注記へ。cross-session の
 * 起こし（`Another Claude session sent a message:` / 封筒）は自動再開ではないので対象外。
 */
const AUTO_CONTINUE_NOTICE = "⏱️ 使用量制限がリセットされ、Claude Code が作業を自動再開しました";

/**
 * 予約した再開（ScheduleWakeup / `/loop` / CronCreate の発火）で Claude Code が流すプロンプトの注記
 * （scheduled-prompt）。transcript では user 行（`isMeta: true` / `turnOrigin: "scheduled"` /
 * `scheduledTaskId`）として書かれ、そのままだと利用者が発話したように見える（実機 2026-10-05: 作業中の
 * Claude が予約した保険の再開が、利用者の吹き出しで出た）。本文は予約時のプロンプトなので添える。
 */
const SCHEDULED_PROMPT_NOTICE_PREFIX = "⏰ 予約していた再開";
/** 注記に添える予約プロンプトの上限（コードポイント）。 */
const SCHEDULED_PROMPT_NOTICE_MAX = 200;

/** 予約した再開の注記本文。 */
function scheduledPromptNotice(prompt: string): string {
  const points = Array.from(prompt.trim().replaceAll(/\s+/g, " "));
  const body = points.length > SCHEDULED_PROMPT_NOTICE_MAX
    ? `${points.slice(0, SCHEDULED_PROMPT_NOTICE_MAX).join("")}…`
    : points.join("");
  return body.length > 0 ? `${SCHEDULED_PROMPT_NOTICE_PREFIX}: ${body}` : SCHEDULED_PROMPT_NOTICE_PREFIX;
}

/** 制限到達から自動再開プロンプトを待つ時間窓（週次制限のリセットでも一晩は待つ）。 */
const AUTO_CONTINUE_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * isMeta の user 行のうち、自動再開プロンプトではないと分かる harness 由来の形（cross-session の起こし /
 * idle 通知 / 停止境界の注入 / バックグラウンド通知封筒）。これらは畳まず従来どおり present() に委ねる。
 */
function looksLikeOtherHarnessPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.includes("<cross-session-message") ||
    trimmed.includes("<agent-message") ||
    trimmed.startsWith("Another Claude session sent a message") ||
    trimmed.startsWith("[Cross-session") ||
    trimmed.startsWith("<system-reminder>") ||
    trimmed.includes("<task-notification>")
  );
}

/**
 * transcript 末尾を読み、最後のターン記録が「ターン終端マーカー」ならその行の timestamp(ms) を
 * 返す。終端マーカー = 利用者の中断確定（user 行）/ API エラー終端（`isApiErrorMessage` の
 * assistant 行）。マーカーの後に新しい発話（本文のある user ターン）があれば null（=ターン進行中
 * の可能性）。Hub 再起動時の復元で「再起動前に中断済み / 使用量上限で止まったまま放置された会話」
 * を処理中に戻さないために使う（engine の再接続購読は newerThanMs 付きで履歴マーカーを流さない
 * ため、tail 経由では観測できない）。本文の無い user 行（tool_result / 画像のみ / スキル注入）と
 * ローカルコマンド記録（`/effort` `/rename` `/model` 等。type=system の旧形も、現行の type=user
 * `<command-name>` 形も。ターンを始めない）、isMeta の注記（`[Image: …]` 等）、AskUserQuestion の回答
 * （tool_result 由来）は発話とみなさない（`userLineKind`）。画像のみの発話で始まった進行中ターンは稀に idle 判定になり得るが、次の hook
 * （PreToolUse 等）の active で数秒後に自己修復する。末尾 tailBytes だけを読むので、それより
 * 長い最終行は解釈できず null（=処理中のまま）に倒れる。
 */
export function findTrailingTurnEndMarkerMs(transcriptPath: string, tailBytes = 256 * 1024): number | null {
  return findTrailingTurnEndMarker(transcriptPath, tailBytes)?.atMs ?? null;
}

export function findTrailingTurnEndMarker(transcriptPath: string, tailBytes = 256 * 1024):
  { atMs: number; outcome: "interrupted" } | { atMs: number; outcome: "failed"; error: string } | null {
  let last: ReturnType<typeof findTrailingTurnEndMarker> = null;
  for (const line of readTranscriptTailLines(transcriptPath, tailBytes)) {
    if (!line) continue;
    const record = parseTranscriptRecord(line);
    if (record == null || record["type"] === "system") continue;
    const error = apiErrorKindOf(record, line);
    if (error !== null) {
      // timestamp 不明の終端行は判定材料にしない（直前の有効な中断マーカーを null で潰さない）。
      const atMs = timestampMs(record["timestamp"]);
      if (Number.isFinite(atMs)) last = { outcome: "failed", error, atMs };
      continue;
    }
    const turn = extractTurnFromRecord(record, line);
    if (turn === null || turn.role !== "user" || turn.text.length === 0) continue;
    // 発話でない user 形の記録（isMeta 注記・ローカルコマンド記録・tool_result 由来の本文）はターンを
    // 始めないので、直前の終端マーカーを隠さない。attachment（吸収された queued 発話）は従来どおり
    // 進行中の証拠として数える。
    const kind = userLineKind(record);
    if (kind === "meta" || kind === "local-command" || kind === "tool-result") continue;
    const atMs = timestampMs(record["timestamp"]);
    last = isClaudeInterruptMarker(turn.text) && Number.isFinite(atMs) ? { outcome: "interrupted", atMs } : null;
  }
  return last;
}

/** 記録に同じ tool_use_id の結果があれば、hook の dismiss が届かなくても解決を確定できる。 */
export function hasTrailingToolResult(transcriptPath: string, toolUseId: string, tailBytes = 256 * 1024): boolean {
  return readTranscriptTailLines(transcriptPath, tailBytes).some((line) => {
    const record = parseTranscriptRecord(line);
    if (record?.["type"] !== "user") return false;
    const message = record["message"];
    if (typeof message !== "object" || message === null) return false;
    return extractToolResultIds((message as Record<string, unknown>)["content"]).includes(toolUseId);
  });
}

function readTranscriptTailLines(transcriptPath: string, tailBytes: number): string[] {
  let fd: number;
  try {
    fd = fs.openSync(transcriptPath, "r");
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    // 1 バイト手前から読み、窓の先頭が行境界なら先頭要素は空文字になる（完全な行を捨てない）。
    const readStart = start > 0 ? start - 1 : 0;
    const buffer = Buffer.alloc(size - readStart);
    const read = fs.readSync(fd, buffer, 0, buffer.length, readStart);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (start > 0) lines.shift(); // 途中から読んだ先頭の欠け行（または境界の空要素）を捨てる。
    return lines.map((line) => line.replaceAll("\r", ""));
  } catch {
    return [];
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 二重 close 等は無視。
    }
  }
}

/** 旧名（中断マーカーのみ）の互換エイリアス。判定は終端マーカー全般（中断 + API エラー）へ広がっている。 */
export const findTrailingInterruptMarkerMs = findTrailingTurnEndMarkerMs;

/**
 * transcript 末尾を読み、最後に記録された「本物の発話」（`userLineKind` = utterance）の本文を返す
 * （claude 会話のみ。中断確定マーカー・ローカルコマンド記録・tool_result・isMeta 注記・attachment は
 * 発話に数えない。不明 / 読めない / 末尾が中断マーカーは null）。
 *
 * 用途は chat 注入前の「入力欄の残存テキスト」の身元判定（restored-prompt-discard）。Claude Code
 * 2.1.263 は、出力が始まる前に中断（C-c / Esc）されると **その発話の本文を入力欄へ書き戻す**
 * （transcript には user 行が残ったまま、次の発話の parentUuid はその前へ戻る）。queued 発話が
 * ある中断は書き戻さず自動送信する（実測 2026-09-08 sandbox）。したがって注入時に入力欄へ残って
 * いる本文が「transcript の直近の発話と同文」なら、それは既に配送・表示済みで利用者が取り消した
 * ものなので、Enter で送り直すと同じ発話が二重に届く（実機 2026-09-08: 中断→別文を送信で
 * 中断前の発話が重複投稿）。呼び出し側はこの本文と照合して flush（Enter）ではなく破棄（C-u）を選ぶ。
 */
export function findTrailingUserPromptText(transcriptPath: string, tailBytes = 256 * 1024, atMs?: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    const readStart = start > 0 ? start - 1 : 0;
    const buffer = Buffer.alloc(size - readStart);
    const read = fs.readSync(fd, buffer, 0, buffer.length, readStart);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = (lines[index] ?? "").replaceAll("\r", "");
      if (!line) continue;
      const record = parseTranscriptRecord(line);
      if (record == null) continue;
      const body = userLineBodyText(record);
      if (userLineKind(record, body) !== "utterance") continue;
      if (atMs !== undefined && timestampMs(record["timestamp"]) !== atMs) continue;
      if (body === null || body.trim().length === 0) return null;
      return isClaudeInterruptMarker(body) ? null : body;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 二重 close 等は無視。
    }
  }
}

const SUBMITTED_PROMPT_MAX_APPEND_BYTES = 256 * 1024;
const OPEN_READ_ONLY_TRANSCRIPT = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/**
 * 最初の Enter 直前に末尾を控え、そこから増えた完全な行だけを発話の送信確認に使う。
 * ファイルの移動・差し替え・巻き戻りや別の発話を確認した場合は、画面の判定に任せる。
 */
export function watchSubmittedClaudePrompt(
  transcriptPath: string, conversationId: string, text: string, startedAtMs = Date.now(),
): (() => boolean) | undefined {
  let baseline: fs.Stats;
  let anchor: TranscriptAnchor;
  try {
    const fd = fs.openSync(transcriptPath, OPEN_READ_ONLY_TRANSCRIPT);
    try {
      baseline = fs.fstatSync(fd);
      if (!baseline.isFile()) return undefined;
      const length = Math.min(baseline.size, TRANSCRIPT_ANCHOR_BYTES);
      const tail = Buffer.alloc(length);
      if (fs.readSync(fd, tail, 0, length, baseline.size - length) !== length) return undefined;
      if (!sameTranscriptRevision(baseline, fs.fstatSync(fd))) return undefined;
      anchor = endAnchor(tail, baseline.size);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  let offset = baseline.size;
  let skipPartialLine = offset !== 0 && anchor.bytes[anchor.bytes.length - 1] !== 0x0a;
  let invalidated = false;
  let confirmed = false;

  return () => {
    if (confirmed) return true;
    if (invalidated) return false;
    try {
      const fd = fs.openSync(transcriptPath, OPEN_READ_ONLY_TRANSCRIPT);
      try {
        const stat = fs.fstatSync(fd);
        const appended = stat.size - offset;
        if (stat.dev !== baseline.dev || stat.ino !== baseline.ino ||
          appended < 0 || appended > SUBMITTED_PROMPT_MAX_APPEND_BYTES) {
          invalidated = true;
          return false;
        }
        if (appended === 0) return false;
        const preceding = Buffer.alloc(anchor.bytes.length);
        if (fs.readSync(fd, preceding, 0, preceding.length, anchor.offset) !== preceding.length ||
          !preceding.equals(anchor.bytes)) {
          invalidated = true;
          return false;
        }
        const buffer = Buffer.alloc(appended);
        const count = fs.readSync(fd, buffer, 0, appended, offset);
        const completeEnd = buffer.subarray(0, count).lastIndexOf(0x0a) + 1;
        if (completeEnd === 0 || !sameTranscriptRevision(stat, fs.fstatSync(fd))) return false;
        const current = fs.lstatSync(transcriptPath);
        if (current.dev !== baseline.dev || current.ino !== baseline.ino || !current.isFile()) {
          invalidated = true;
          return false;
        }
        if (!sameTranscriptRevision(stat, current)) return false;

        const complete = buffer.subarray(0, completeEnd);
        const lines = new TextDecoder("utf-8", { fatal: true }).decode(complete).split("\n");
        if (skipPartialLine) {
          lines.shift();
          skipPartialLine = false;
        }
        offset += completeEnd;
        anchor = endAnchor(complete, offset);
        for (const line of lines) {
          const record = parseTranscriptRecord(line);
          if (record == null) continue;
          const body = submittedClaudePromptBody(record, startedAtMs);
          if (body === undefined) continue;
          if (record["sessionId"] === conversationId && body === text) {
            confirmed = true;
            return true;
          }
          invalidated = true;
          return false;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      invalidated = true;
    }
    return false;
  };
}

/** 普段の発話と同じ行を使う合成レコードやツール応答は、本文が一致しても送信の証拠にしない。 */
function submittedClaudePromptBody(record: Record<string, unknown>, startedAtMs: number): string | null | undefined {
  const message = record["message"];
  if (record["type"] !== "user" || record["isMeta"] === true || record["isSidechain"] === true ||
    record["neutralizedByFork"] === true || record["isVisibleInTranscriptOnly"] === true ||
    record["turnCompanion"] === true || record["isSynthetic"] === true || record["toolUseResult"] != null ||
    record["sourceToolAssistantUUID"] != null || typeof record["uuid"] !== "string" ||
    record["uuid"].length === 0 || timestampMs(record["timestamp"]) <= startedAtMs ||
    !message || typeof message !== "object") return undefined;
  const { role, content } = message as Record<string, unknown>;
  if (role !== "user" || (typeof content !== "string" && !Array.isArray(content))) return undefined;
  if (Array.isArray(content)) {
    const types = content.map((block: unknown) =>
      block !== null && typeof block === "object" && "type" in block ? block.type : undefined);
    if (types.includes("tool_result")) return undefined;
    if (types.some((type) => type !== "text")) return null;
  }
  const body = userLineBodyText(record);
  if (body === null || userLineKind(record, body) !== "utterance" || isClaudeInterruptMarker(body) ||
    isPromptCommandText(body) || looksLikeOtherHarnessPrompt(body)) return undefined;
  return body;
}

/**
 * transcript 由来の claude ターン権威ライフサイクル。Claude Code の Stop hook は利用者の中断と
 * API エラー終端（使用量上限 429 等）では発火しないため、hook だけを見ている hub の処理中状態が
 * ターン終了後も残る。終端マーカーを timestamp 付きで観測し、hub が「処理開始より後のマーカー」
 * だけを処理完了へ写像する（codex の `CodexTurnLifecycleEvent` と同型の副チャネル）。
 */
export interface ClaudeTurnLifecycleEvent {
  /**
   * `interrupted` = 利用者の中断確定 user 行 / `api_error` = `isApiErrorMessage` の合成 assistant 行 /
   * `turn_start` = Claude がターンを始める入力（利用者の発話や別セッションの配送通知など）。
   * ローカルコマンド記録・tool_result 由来・attachment など、ターンを始めない行は除く（`userLineKind`）。
   * `turn_start` は「終端マーカーより後に新しい発話が transcript に現れたか」の観測用で、hub の
   * 処理中状態を直接は動かさない（権威は hook）。
   */
  kind: "interrupted" | "api_error" | "turn_start" | "relocated";
  /**
   * `api_error` のエラー種別（合成 assistant 行の `error`。実測: `rate_limit` = 使用量制限 429 /
   * `server_error` 529 / `authentication_failed` 403）。hub は `rate_limit` のとき、Claude Code の
   * 自動再開待ち（usage-limit-wait）を pane から見張り push で知らせる。不明は省略。
   */
  errorKind?: string | null;
  /** Claude Code が API エラー本文で明示した認証失敗・拒否の区別。通知文言だけに使う。 */
  apiDenial?: ClaudeApiDenial;
  /** transcript 行の timestamp（Unix ms）。履歴再生で流れる過去ターンのマーカーを除外する根拠。 */
  atMs: number;
  /**
   * `relocated` = 会話中の `/cd`・EnterWorktree / ExitWorktree で作業フォルダが移った行（`{"type":"relocated",
   * "relocatedCwd":…}`, session-workdir-change）。行に時刻が無いので `atMs` は観測時刻、移った先は `cwd`。
   */
  cwd?: string;
  /** 既存内容の再生を終えた後（追尾中）に書かれた行か（`relocated` だけが付ける）。 */
  live?: boolean;
}

const MAX_COMMAND_CHARACTERS = 8_000;
const MAX_DESCRIPTION_CHARACTERS = 2_000;
const MAX_DIFF_FIELD_CHARACTERS = 24_000;
/** TodoWrite チェックリストの最大項目数。 */
const MAX_TODO_ITEMS = 50;
/** TodoWrite 項目本文の最大文字数。 */
const MAX_TODO_CONTENT_CHARACTERS = 300;
/** スキル本文の後付けを待つ Skill カードの最大保持数。 */
const MAX_PENDING_SKILL_ACTIVITIES = 16;
/** 結果待ちのツールカードを持つ上限（並列呼び出し + 結果が届かないまま残るぶん, tool-denial）。 */
const MAX_AWAITING_RESULT_ACTIVITIES = 64;

export interface TranscriptTailerOptions {
  /** 追記ポーリング間隔（ms）。既定 50ms。 */
  pollIntervalMs?: number;
  /** tail 継続の最大 ms。null/未指定なら EOF で即終了（tail しない）。 */
  tailDeadlineMs?: number | null;
  /** EOF 後も abort まで無期限に tail するか。既定 false（本番 engine は true）。 */
  tailIndefinitely?: boolean;
  /** 履歴再生マーカーを流すか。全履歴は開始+完了、差分は完了のみ。既定 false。 */
  emitReplayDoneMarker?: boolean;
  resolveAutoCompactWindow?: ClaudeAutoCompactResolver;
  resolveModelObservation?: (sessionId: string) => (ClaudeModelObservation & { atMs: number }) | undefined;
}

/** 抽出された 1 ターン。 */
interface Turn {
  id: string | null;
  role: ChatRole;
  text: string;
  toolActivities: ToolActivity[];
  questionPrompts: { id: string; questions: QuestionPromptQuestion[] }[];
  toolResultIds: string[];
  model: string | null;
  contextTokens: number | null;
  /** assistant 行の実効 reasoning effort（トップレベル `effort`。既知値以外は null）。 */
  effort: string | null;
  /** Skill ツール起動で注入されたスキル本文（該当ツールカードへ後付けする）。 */
  skillInjection?: { toolUseId: string; text: string };
  /** user 行の `isMeta`（harness 注入のプロンプト。制限リセット後の自動再開プロンプト判定に使う）。 */
  isMeta?: boolean;
  /** 予約した再開の発火で流れたプロンプトの user 行（`turnOrigin: "scheduled"` / `scheduledTaskId`）。 */
  scheduled?: boolean;
  /** Claude が再開時に受け取った別セッションへの配送結果。表示だけ system 注記にする。 */
  deliveryNotice?: string;
  /** プロンプト展開系スラッシュコマンドの起動行（`<command-message>` 先頭, command-expansion）。 */
  promptCommand?: true;
  /** ターンの同伴行（isMeta + turnCompanion）の parentUuid。直前の起動行なら展開済みプロンプト。 */
  companionOf?: string;
  /** Artifact ツールの tool_result から拾った公開 URL（該当ツールカードへ後付けする, artifact-card）。 */
  artifactResults?: { toolUseId: string; url: string }[];
  reviewCardResults?: { toolUseId: string; deckId: string }[];
  /** 実行されなかった / 中断されたツール呼び出し（行の `toolDenialKind` + エラーの tool_result, tool-denial）。 */
  toolDenials?: { toolUseId: string; kind: ToolDenialKind }[];
}

/** tail 中の可変状態（1 ストリームぶん）。 */
interface TailState {
  mcpSkills: McpSkillCatalog | null;
  seq: number;
  lastModel: string | null;
  lastAssistantModelAtMs: number;
  /** assistant 応答を待たずに transcript の /model 出力で確定したモデル。 */
  confirmedModel: string | null;
  lastContextTokens: number | null;
  lastEffort: string | null;
  observeRuntime?: (record: Record<string, unknown>) => void;
  /** system 注記の連投・重複抑止（api_error の再試行 / 同一警告 / fallback 二重告知, system-notice）。 */
  noticeCtx: SystemNoticeContext;
  activeQuestionIds: Set<string>;
  /** 本文待ちの Skill ツールカード（tool_use id → 発行済み activity）。 */
  pendingSkillActivities: Map<string, ToolActivity>;
  /** 公開 URL 待ちの Artifact ツールカード（tool_use id → 発行済み activity, artifact-card）。 */
  pendingArtifactActivities: Map<string, ToolActivity>;
  /**
   * 結果待ちのツールカード（tool_use id → 発行済み activity, tool-denial）。tool_result が拒否 / 中断
   * だったときに理由付きで再送するために持つ。結果が届いたら外し、届かないものは上限で最古から捨てる。
   */
  awaitingResultActivities: Map<string, ToolActivity>;
  /** カードにした、コネクタから保存したファイル（connector-downloads）。別の行で繰り返されても、もう出さない。 */
  connectorFiles: Set<string>;
  /**
   * 直近の API エラー終端が使用量制限（`error: "rate_limit"`）で、その後まだ本物の発話が無い
   * （usage-limit-wait）。この間に届く isMeta の user 発話は Claude Code の自動再開プロンプト
   * （2.1.234〜。文言は固定だが transcript では isMeta の user 行）とみなし、system 注記へ畳む。
   */
  rateLimitArmed: boolean;
  /** `rateLimitArmed` を立てた api_error 行の timestamp（時間窓の起点。不明は null）。 */
  rateLimitArmedAtMs: number | null;
  /** 既存内容の再生が終わり live 追尾に入ったか（診断ログは live 行だけに出す）。 */
  live: boolean;
  /**
   * 直前に見たプロンプト展開系スラッシュコマンド起動行の uuid（command-expansion）。次の行がこれを
   * parentUuid に持つ同伴行なら展開済みプロンプトなので表示しない。他の行を見たら消す。
   */
  lastPromptCommandUuid: string | null;
  /** ターン権威ライフサイクルの観測者（hub が処理中状態の補完に使う）。 */
  onLifecycle: ((event: ClaudeTurnLifecycleEvent) => void) | null;
}

function createTailState(observer: TailState["onLifecycle"], mcpSkills: McpSkillCatalog | null): TailState {
  return {
    mcpSkills,
    seq: 0,
    lastModel: null,
    lastAssistantModelAtMs: Number.NEGATIVE_INFINITY,
    confirmedModel: null,
    lastContextTokens: null,
    lastEffort: null,
    noticeCtx: createSystemNoticeContext(),
    activeQuestionIds: new Set(),
    pendingSkillActivities: new Map(),
    pendingArtifactActivities: new Map(),
    awaitingResultActivities: new Map(),
    connectorFiles: new Set(),
    rateLimitArmed: false,
    rateLimitArmedAtMs: null,
    live: false,
    lastPromptCommandUuid: null,
    onLifecycle: observer,
  };
}

/** claude セッショントランスクリプト（JSONL）の tail 実装。 */
export class TranscriptTailer {
  private readonly pollIntervalMs: number;
  private readonly tailDeadlineMs: number | null;
  private readonly tailIndefinitely: boolean;
  private readonly emitReplayDoneMarker: boolean;
  private readonly resolveAutoCompactWindow: ClaudeAutoCompactResolver | undefined;
  private readonly resolveModelObservation: TranscriptTailerOptions["resolveModelObservation"];
  private lifecycleObserver: ((event: ClaudeTurnLifecycleEvent) => void) | null = null;

  constructor(options: TranscriptTailerOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.tailDeadlineMs = options.tailDeadlineMs ?? null;
    this.tailIndefinitely = options.tailIndefinitely ?? false;
    this.emitReplayDoneMarker = options.emitReplayDoneMarker ?? false;
    this.resolveAutoCompactWindow = options.resolveAutoCompactWindow;
    this.resolveModelObservation = options.resolveModelObservation;
  }

  /** ターン権威ライフサイクル（中断マーカー等）の観測者を登録する。以後に開始した tail から有効。 */
  setTurnLifecycleObserver(observer: ((event: ClaudeTurnLifecycleEvent) => void) | null): void {
    this.lifecycleObserver = observer;
  }

  /** `path` の最新範囲を読み、以後の追記を追尾する。 */
  async *streamTranscript(
    transcriptPath: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ControlMessage, void, void> {
    yield* this.runTail(transcriptPath, null, signal);
  }

  /** 履歴の一範囲だけを再生する。カーソルが指定された場合は、その直前の範囲を読む。 */
  async *streamHistory(
    dir: string, preferredSessionId: string | null, signal: AbortSignal, window?: ClaudeHistoryWindowOptions,
  ): AsyncGenerator<ControlMessage, void, void> {
    signal.throwIfAborted();
    const resolved = TranscriptTailer.resolveJsonl(dir, preferredSessionId);
    if (resolved === null) throw new Error("transcript not found");
    yield* this.runTail(resolved, null, signal, true, null, undefined, window);
  }

  /**
   * `projectDir`（`~/.claude/projects/<slug>/`）配下の対象 JSONL を解決して tail する。
   * preferredSessionId 指定時は `<id>.jsonl` 優先、無指定は最新 mtime の *.jsonl。
   * まだ無ければ出現をポーリングで待つ（無期限 tail は abort まで、上限 tail は deadline まで）。
   */
  async *streamProjectDir(
    dir: string,
    preferredSessionId: string | null,
    newerThanMs: number | null = null,
    signal?: AbortSignal,
    mcpSkills: McpSkillCatalog | null = null,
    runtime?: { cwd: string; api: boolean },
  ): AsyncGenerator<ControlMessage, void, void> {
    const start = Date.now();
    let resolved: string | null = null;
    let lastElsewhereCheckMs = start;
    while (!signal?.aborted) {
      resolved = TranscriptTailer.resolveJsonl(dir, preferredSessionId, newerThanMs);
      if (resolved !== null) break;
      // 1 回も発話していない会話で作業フォルダを変えると、会話ログは移動先の slug に初めて作られる
      // （session-workdir-change）。記録どおりの slug だけを待つと永遠に現れないので、間引いてほかの slug も探す。
      if (preferredSessionId !== null && Date.now() - lastElsewhereCheckMs >= ELSEWHERE_CHECK_INTERVAL_MS) {
        lastElsewhereCheckMs = Date.now();
        resolved = findTranscriptElsewhere(dir, preferredSessionId);
        if (resolved !== null) break;
      }
      if (!this.tailIndefinitely) {
        if (this.tailDeadlineMs === null || Date.now() - start >= this.tailDeadlineMs) return;
      }
      await abortableSleep(this.pollIntervalMs, signal);
    }
    if (resolved !== null && !signal?.aborted) {
      yield* this.runTail(resolved, newerThanMs, signal, false, mcpSkills, runtime);
    }
  }

  /**
   * `dir` 配下の対象 JSONL を解決する。
   * preferredSessionId 指定時は「その会話 `<id>.jsonl` だけ」を対象にする（実在しなければ null で
   * 出現待ちへフォールスルーし、mtime 最新の別会話へは決して吸着させない）。無指定時のみ最新 mtime の
   * *.jsonl（newerThanMs 指定時は、それより後に更新されたものだけを候補にする）。無ければ null。
   */
  static resolveJsonl(
    dir: string,
    preferredSessionId: string | null,
    newerThanMs: number | null = null,
  ): string | null {
    // preferred はその会話に厳密束縛する。新規セッションは engine が生成した session-id を
    // preferred として渡すため、同一 cwd に別の稼働会話があっても（その jsonl が mtime 最新でも）
    // 取り違えない。未出現なら null を返し、呼び出し側のポーリングで自会話の出現を待つ。
    if (preferredSessionId) {
      const candidate = path.join(dir, `${preferredSessionId}.jsonl`);
      return fs.existsSync(candidate) ? candidate : null;
    }
    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return null;
    }
    let best: { path: string; mtimeMs: number } | null = null;
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const p = path.join(dir, file);
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(p).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      if (newerThanMs !== null && mtimeMs <= newerThanMs) continue;
      if (best === null || mtimeMs > best.mtimeMs) best = { path: p, mtimeMs };
    }
    return best?.path ?? null;
  }

  /** 単一 JSONL ファイルの範囲を再生し、ライブ購読なら追記を追尾する。 */
  private async *runTail(
    transcriptPath: string,
    newerThanMs: number | null,
    signal?: AbortSignal,
    historyOnly = false,
    mcpSkills: McpSkillCatalog | null = null,
    runtime?: { cwd: string; api: boolean },
    window?: ClaudeHistoryWindowOptions,
  ): AsyncGenerator<ControlMessage, void, void> {
    let fd: number;
    try {
      fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (historyOnly) throw error;
      return;
    }
    try {
      let replay;
      while (!signal?.aborted) {
        try {
          replay = await readRecentClaudeWindow(fd, signal, window?.before);
          break;
        } catch (error) {
          if (historyOnly) throw error;
          if (!(error instanceof Error && error.message === "Claude transcript changed while reading")) return;
          if (!this.tailIndefinitely) return;
          await abortableSleep(this.pollIntervalMs, signal);
        }
      }
      if (replay === undefined || signal?.aborted) return;
      let position = replay.start;
      let hasCanonical = window?.before?.canonicalAfter === true;
      let hasVisible = false;
      let firstCanonicalMs = Number.POSITIVE_INFINITY;
      let sentGapNotice = false;
      const allowRecovery = window?.before?.canonicalAfter !== true;
      // 改行までの断片。4KB ごとに全体を連結し直すと、数MBの画像行で二乗のコピーになる
      // （299MB の会話で 1 回の再生に約 25GB の複製・4.6 秒停止を実測）。
      let lineParts: Buffer[] = [];
      let lineBytes = 0;
      let skipUntilNewline = replay.skipUntilNewline;
      const takeLine = (suffix?: Buffer): Buffer => {
        if (suffix !== undefined && suffix.length > 0) {
          lineParts.push(suffix);
          lineBytes += suffix.length;
        }
        const line = lineParts.length === 1 ? lineParts[0]! : Buffer.concat(lineParts, lineBytes);
        lineParts = [];
        lineBytes = 0;
        return line;
      };
      const state = createTailState(historyOnly ? null : this.lifecycleObserver, mcpSkills);
      // 履歴ページはキャッシュされる。設定の現在値は全履歴・差分購読とライブ追尾だけで流す。
      const resolveWindow = historyOnly ? undefined : this.resolveAutoCompactWindow;
      const resolveModel = historyOnly || runtime?.api === true ? undefined : this.resolveModelObservation;
      const sessionId = path.basename(transcriptPath, ".jsonl");
      const recovery = new ClaudeCompactRecovery(sessionId, { recentTail: replay.start > 0 });
      const fallback = new ModelFallbackObservation(transcriptPath, fd, resolveWindow !== undefined || resolveModel !== undefined);
      // Claude の定型の API 記録は、復元に要らない間は UTF-8 化せず、巨大な行の断片も保管しない。
      // キー順や空白が異なる行、短すぎて判定できない断片は通常の JSON パースへ回す。
      const shouldSkipApiLine = (prefix: Buffer): boolean => {
        for (const { type, bytes } of API_RECORD_PREFIXES) {
          if (prefix.length >= bytes.length && prefix.subarray(0, bytes.length).equals(bytes)) {
            return !allowRecovery || !recovery.wantsApiRecord(type);
          }
        }
        return false;
      };
      let cwd = runtime?.cwd ?? null;
      let version: string | null = null;
      let legacyRuntime = false;
      let lastLegacyRuntimeAtMs = Number.NEGATIVE_INFINITY;
      let runtimeChanged = false;
      let lastWindow: number | null = null;
      let lastMeasuredWindow: number | null = null;
      let publishedModel: string | null = null;
      let refreshWindowAt = 0;
      if (resolveWindow !== undefined || resolveModel !== undefined) {
        state.observeRuntime = (record) => {
          if (record.isSidechain === true || record.neutralizedByFork === true) return;
          const relocated = record.type === "relocated";
          if (!relocated && record.type !== "user" && record.type !== "assistant" && record.type !== "system") return;
          const nextCwd = relocated ? record.relocatedCwd : record.cwd;
          if (typeof nextCwd === "string" && path.isAbsolute(nextCwd) && cwd !== nextCwd) {
            cwd = nextCwd;
            runtimeChanged = true;
          }
          if (typeof record.version === "string" && version !== record.version) {
            version = record.version;
            legacyRuntime = resolveModel !== undefined && versionAtLeast(version, "2.1.345") === false;
            runtimeChanged = true;
          }
          if (legacyRuntime && typeof record.version === "string") {
            lastLegacyRuntimeAtMs = Math.max(lastLegacyRuntimeAtMs, timestampMs(record.timestamp));
          }
        };
      }

      function* emitWindow(force: boolean, model: string | null): Generator<ControlMessage> {
        if (resolveWindow === undefined) return;
        const now = Date.now();
        if (!force && !runtimeChanged && now < refreshWindowAt) return;
        runtimeChanged = false;
        refreshWindowAt = now + 2_000;
        const window = resolveWindow({ model, version, cwd, api: runtime?.api ?? false });
        if (force || window !== lastWindow) {
          lastWindow = window;
          yield modelMarker(AUTO_COMPACT_WINDOW_STREAM_ID, String(window));
        }
      }

      const updatesModel = (message: ControlMessage): boolean =>
        message.type === "chat_output" && (message.streamId === MODEL_STREAM_ID || message.streamId === MODEL_FALLBACK_STREAM_ID);
      const isModelMarker = (message: ControlMessage): message is Extract<ControlMessage, { type: "chat_output" }> =>
        message.type === "chat_output" && message.streamId === MODEL_STREAM_ID;

      function* emitCurrentModel(force = false): Generator<ControlMessage> {
        if (resolveModel === undefined) {
          yield* emitWindow(force, fallback.value?.to ?? state.lastModel);
          return;
        }
        const observed = resolveModel(sessionId);
        const transcriptModel = state.confirmedModel ?? state.lastModel;
        const effectiveModel = fallback.value?.to ?? transcriptModel;
        const compatible = observed?.model !== undefined && (observed.model === effectiveModel ||
          (observed.model.endsWith("[1m]") && observed.model.slice(0, -4) === effectiveModel));
        // /model と拒否時の一時切替は transcript の時刻で照合する。同じ API モデルでも transcript に
        // [1m] が落ちる場合があるため、assistant 行だけではフック由来の接尾辞を落とさない。
        const current = observed !== undefined && observed.atMs >= fallback.atMs && observed.atMs > lastLegacyRuntimeAtMs &&
          (compatible || (fallback.value == null && observed.atMs >= state.lastAssistantModelAtMs))
          ? observed : undefined;
        const model = fallback.value == null ? current?.model ?? transcriptModel : transcriptModel;
        const modelChanged = model !== publishedModel;
        if (modelChanged && model !== null) {
          publishedModel = model;
          yield modelMarker(MODEL_STREAM_ID, model);
        }
        const measuredWindow = current?.contextWindow;
        if (force || modelChanged || (measuredWindow ?? 0) !== lastMeasuredWindow) {
          lastMeasuredWindow = measuredWindow ?? 0;
          yield modelMarker(CLAUDE_CONTEXT_WINDOW_STREAM_ID, String(lastMeasuredWindow));
        }
        yield* emitWindow(force || modelChanged, fallback.value?.to ?? model);
      }

      function* emitRecovered(messages: ControlMessage[], timestamp?: unknown): Generator<ControlMessage> {
        for (const message of messages) {
          const at = recovery.timestampOf(message) ?? timestamp;
          if (newerThanMs === null || timestampMs(at) > newerThanMs) {
            if (message.type === "chat_output" || message.type === "tool_activity") hasVisible = true;
            yield message;
          }
        }
      }

      function* emitObservedLine(
        line: Buffer, offset: number, text = line.toString("utf8"), record = parseTranscriptRecord(text),
      ): Generator<ControlMessage> {
        if (record == null) {
          if (state.live) yield* emitCurrentModel();
          return;
        }
        // 復元イベントは表示へ直接送る。本文からツール・モデル・ターン開始や終了を観測しない。
        // 遅着の正規行を既出IDに対応付ける印は、その正規行より先に送る。
        if (isCanonicalClaudeRecoveryRecord(record, sessionId)) {
          hasCanonical = true;
          const atMs = timestampMs(record.timestamp);
          if (Number.isFinite(atMs)) firstCanonicalMs = Math.min(firstCanonicalMs, atMs);
        }
        if (allowRecovery) yield* emitRecovered(recovery.observe(record, !state.live, offset), record.timestamp);
        if (record.type === "api-request-blob" || record.type === "api-request" || record.type === "call-started") {
          if (state.live) yield* emitCurrentModel();
          return;
        }
        let modelChanged = false;
        for (const message of fallback.observe(line, offset, state, newerThanMs, record)) {
          modelChanged ||= updatesModel(message);
          if (isModelMarker(message)) {
            if (state.live && resolveModel !== undefined) continue;
            publishedModel = message.text;
          }
          yield message;
        }
        for (const message of emitLineAfter(text, record, state, newerThanMs)) {
          if (isModelMarker(message)) {
            if (state.live && resolveModel !== undefined) continue;
            publishedModel = message.text;
          }
          if (message.type === "tool_activity" ||
            (message.type === "chat_output" && !message.streamId.startsWith("pc:"))) hasVisible = true;
          yield message;
          if (state.live && message.type === "chat_output" && message.streamId === MODEL_STREAM_ID) {
            yield* emitCurrentModel(true);
            modelChanged = false;
          }
        }
        if (state.live) yield* emitCurrentModel(modelChanged);
      }
      const start = Date.now();
      let chunks = replay.chunks;
      let bytesSinceYield = 0;
      let lastYieldAtMs = Date.now();
      let wasAtEof = false;
      let rejectedAtEof: Buffer | null = null;
      if ((this.emitReplayDoneMarker || historyOnly) && newerThanMs === null) {
        yield {
          type: "chat_output", v: PROTOCOL_V1, streamId: HISTORY_BEGIN_STREAM_ID,
          role: "system", text: replay.start > 0 ? "partial" : "", eof: true,
        };
      }

      while (!signal?.aborted) {
        if (wasAtEof) {
          const changes = await fallback.checkRewrite(state, signal);
          for (const message of changes) {
            if (isModelMarker(message)) {
              if (resolveModel !== undefined) continue;
              publishedModel = message.text;
            }
            yield message;
          }
          yield* emitCurrentModel(changes.some(updatesModel));
          wasAtEof = false;
        }
        if (state.live && chunks.length === 0) {
          try {
            if (fs.fstatSync(fd).size > position) {
              const appended = await readRecentClaudeWindow(fd, signal, undefined, position);
              if (appended.start > position) {
                position = appended.start;
                lineParts = [];
                lineBytes = 0;
                rejectedAtEof = null;
                skipUntilNewline = appended.skipUntilNewline;
                if (!sentGapNotice) {
                  sentGapNotice = true;
                  yield modelMarker(CLAUDE_HISTORY_GAP_ID, "更新が多いため、途中の履歴を一部省略しました。");
                }
              }
              chunks = appended.chunks;
            }
          } catch {
            // 次の周期で追記を読み直す。
          }
        }

        const data = chunks.pop();
        if (data === undefined || data.length === 0) {
          // 初回 EOF = 既存内容の再生完了。現在値を揃えてから完了シグナルを流す。
          if (!state.live) {
            // 購読開始が書き込み途中に重なることがある。未完の最終行は後続の追記と結合するため残す。
            // 改行だけが無い完全な JSON は従来どおり履歴に含める。
            if (lineBytes > 0) {
              const pendingOffset = position - lineBytes;
              const pending = takeLine();
              const text = pending.toString("utf8");
              const record = parseTranscriptRecord(text);
              if (record === undefined) {
                rejectedAtEof = pending;
                lineParts = [pending];
                lineBytes = pending.length;
              } else {
                yield* emitObservedLine(pending, pendingOffset, text, record);
              }
            }
            // 正規行が戻らず途切れたままの区間だけ、最初の EOF で確定する。
            yield* emitRecovered(recovery.finishHistory());
            const before = window?.before;
            if (allowRecovery && before !== undefined && recovery.wantsApiRecord("api-request")) {
              // 次の窓が根拠の確認だけに使った最初の continue を、前後を照合できるこの窓で補う。
              // 後続の continue は、次の窓で使う表示IDなのでこの窓では再出力しない。
              let anchorOffset: number | null = null;
              for await (const { offset, line } of readClaudeRecoveryLookahead(fd, before, signal)) {
                const record = parseTranscriptRecord(line.toString("utf8"));
                if (record == null) continue;
                if (isCanonicalClaudeRecoveryRecord(record, sessionId) ||
                  (record.sessionId === sessionId && record.type === "system" && record.subtype === "compact_boundary")) break;
                if (anchorOffset === null && record.type === "api-request" &&
                  record.sessionId === sessionId && record.querySource === "repl_main_thread") {
                  const thread = record.thread as { type?: unknown } | null | undefined;
                  if (thread?.type !== "continue") break;
                  anchorOffset = offset;
                }
                recovery.observe(record, true, offset);
                // すでに確認済みならアンカーの処理時点で、そうでなければ次の裏付けが揃った時点で止める。
                const recovered = recovery.finishHistory().filter((message) => {
                  const source = recovery.sourceOffsetOf(message);
                  return source !== undefined && source <= (anchorOffset ?? before.offset - 1);
                });
                yield* emitRecovered(recovered);
                if (anchorOffset !== null && recovered.length > 0) break;
              }
            }
            const older = replay.older === null || !hasCanonical ? replay.older :
              { ...replay.older, canonicalAfter: true as const };
            window?.onWindow?.(older, replay.endCursor);
            if (!hasVisible && older !== null && newerThanMs === null && (before === undefined || before.latest)) {
              yield modelMarker("claude-history:earlier", "直近の記録に表示できる発話がありません。上にスクロールして履歴を読み込めます。");
            }
            if (newerThanMs !== null && newerThanMs > 0 && older !== null && hasVisible && Number.isFinite(firstCanonicalMs) &&
              firstCanonicalMs - newerThanMs > REATTACH_GAP_NOTICE_AFTER_MS) {
              sentGapNotice = true;
              yield modelMarker(CLAUDE_HISTORY_GAP_ID, "途中の履歴が一部省略された可能性があります。");
            }
            mcpSkills?.finishReplay();
            // 差分購読でも起点前から一時切替と /model の確定を読む。過去の切替を順次流さず、
            // 最新の値だけ送る。切替の記録が無ければ null で iOS の古いキャッシュを解除する。
            const currentModel = state.confirmedModel ?? (resolveWindow === undefined ? null : state.lastModel);
            if (currentModel !== null && newerThanMs !== null) {
              publishedModel = currentModel;
              yield modelMarker(MODEL_STREAM_ID, currentModel);
            }
            if (fallback.value !== undefined || this.emitReplayDoneMarker || historyOnly) {
              yield modelMarker(MODEL_FALLBACK_STREAM_ID, JSON.stringify(fallback.value ?? null));
            }
            if (resolveModel !== undefined) yield* emitCurrentModel(true);
            else yield* emitWindow(true, fallback.value?.to ?? state.lastModel);
            state.live = true;
            if (this.emitReplayDoneMarker || historyOnly) {
              // 選択した窓の観測時刻を、次の開き直しの起点に使う（reattach-since）。
              // 再生中の追記は次のライブ読み取りに含めるので、完了時刻まで進めない。
              yield modelMarker(HISTORY_DONE_STREAM_ID, String(replay.cutoffMs));
            }
          }
          if (historyOnly) return;
          if (!this.tailIndefinitely) {
            if (this.tailDeadlineMs === null || Date.now() - start >= this.tailDeadlineMs) {
              if (lineBytes > 0) {
                const pendingOffset = position - lineBytes;
                const pending = takeLine();
                // 初回 EOF で不正と判明した断片は、追記が無ければ解析し直さない。
                if (pending === rejectedAtEof) {
                  yield* emitObservedLine(pending, pendingOffset, "", null);
                } else {
                  yield* emitObservedLine(pending, pendingOffset);
                }
              }
              return;
            }
          }
          wasAtEof = true;
          await abortableSleep(this.pollIntervalMs, signal);
          continue;
        }

        const bytesRead = data.length;
        position += bytesRead;
        fallback.observeCursor(data, position);
        // 改行区切りで完結行を切り出して処理する。行は次の readSync より前に処理し終える。
        let offset = 0;
        let nl = data.indexOf(0x0a);
        while (nl >= 0 && !signal?.aborted) {
          const suffix = data.subarray(offset, nl);
          if (!skipUntilNewline && lineBytes + suffix.length <= CLAUDE_HISTORY_BYTES &&
            (lineBytes > 0 || !shouldSkipApiLine(suffix))) {
            const lineOffset = position - bytesRead + offset - lineBytes;
            const line = lineBytes > 0 ? takeLine(suffix) : suffix;
            if (line === rejectedAtEof) {
              yield* emitObservedLine(line, lineOffset, "", null);
            } else {
              yield* emitObservedLine(line, lineOffset);
            }
          } else if (state.live) {
            yield* emitCurrentModel();
          }
          lineParts = [];
          lineBytes = 0;
          skipUntilNewline = false;
          rejectedAtEof = null;
          offset = nl + 1;
          nl = data.indexOf(0x0a, offset);
        }
        if (offset < bytesRead && !skipUntilNewline) {
          const rest = data.subarray(offset);
          skipUntilNewline = lineBytes + rest.length > CLAUDE_HISTORY_BYTES ||
            (lineBytes === 0 && shouldSkipApiLine(rest));
          if (skipUntilNewline) {
            lineParts = [];
            lineBytes = 0;
          } else {
            // 再利用する読み取り buffer からコピーし、改行まで断片を保持する。
            lineParts.push(Buffer.from(rest));
            lineBytes += rest.length;
          }
        }
        // 履歴の再生は 1 回の同期処理で終えない。Hub は同じイベントループで送信キューの
        // 書き出し・切断・他会話の購読を処理するため、巨大な会話の再生中に数秒固まると
        // 自分のキューに数MBを積み上げて「遅い client」と誤判定して切ってしまう（10-20 実障害）。
        bytesSinceYield += bytesRead;
        const now = Date.now();
        if (bytesSinceYield >= TRANSCRIPT_YIELD_BYTES || now - lastYieldAtMs >= TRANSCRIPT_YIELD_INTERVAL_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          bytesSinceYield = 0;
          lastYieldAtMs = Date.now();
        }
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // 二重 close 等は無視。
      }
    }
  }
}

/** 不完全・不正な JSON は undefined、完全な非オブジェクトは null。EOF では前者だけ追記を待つ。 */
function parseTranscriptRecord(text: string): Record<string, unknown> | null | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : null;
  } catch {
    return undefined;
  }
}

/**
 * 差分（newerThanMs）は起点より後に記録された行だけを通す。timestamp 不明行は重複回避を優先して除外。
 * 起点より前の行も読んで状態（Artifact / Skill / 設問の対応表・現在モデル等）だけは進める。捨てると
 * 起点をまたぐ結果（公開 URL・Skill 本文・設問の解消）を元のカードへ結び付けられない（reattach-since）。
 */
function* emitLineAfter(
  text: string,
  record: Record<string, unknown>,
  state: TailState,
  newerThanMs: number | null,
): Generator<ControlMessage, void, void> {
  const atMs = newerThanMs === null ? undefined : timestampMs(record["timestamp"]);
  if (newerThanMs !== null && atMs !== undefined && atMs <= newerThanMs) {
    // 起点より前のライフサイクル（中断・API エラー等）は過去の出来事なので処理中状態へ流さない。
    const onLifecycle = state.onLifecycle;
    state.onLifecycle = null;
    try {
      for (const _ of emitLine(text, record, state, atMs)) { /* 起点より前: 状態だけ進めて出力しない */ }
    } finally {
      state.onLifecycle = onLifecycle;
    }
    return;
  }
  yield* emitLine(text, record, state, atMs);
}

function timestampMs(value: unknown): number {
  if (typeof value === "string") {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1_000 : value;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * user 形の記録の種別。ターン境界の判定（発話の観測 / 末尾の終端判定）で「本物の発話」だけを
 * 数えるために使う。実 transcript（2.1.26x）では type=user の行に発話以外が混ざる:
 * - `isMeta`: 画像注記 `[Image: …]`・`<local-command-caveat>`・エージェント継続プロンプト
 * - ローカルコマンド記録: `<command-name>/model</command-name>` / `<local-command-stdout>`（type=system
 *   だった時期もあるが現行は type=user）
 * - tool_result のみ（AskUserQuestion の回答は toolUseResult から本文化されるが発話ではない）
 * - `attachment`（ターン途中で吸収された queued 発話）
 */
type UserLineKind = "utterance" | "delivery-notice" | "attachment" | "meta" | "local-command" | "tool-result" | "other";

/**
 * ローカルコマンド記録の本文先頭。`<command-name>` 先頭の形が `/model` `/effort` 等のローカル
 * コマンド（ターンを始めない）。`<command-message>` 先頭の形はプロンプト展開系のスラッシュコマンド
 * （`/hq:brief` 等 = 本物のターン開始）で、実 transcript 169 本の観測ではタグ順がこの区別に対応
 * している（2026-09-07）。順序の仮定が崩れた版が出たら `<command-name>` の中身で判定に変える。
 */
const LOCAL_COMMAND_BODY_PREFIXES = ["<command-name>", "<local-command-stdout>", "<local-command-caveat>"];
/**
 * `isMeta: true` の user 行のうち「注記」（ターンを始めない）の本文先頭。isMeta は一律に注記では
 * なく、cross-session の起こし（`Another Claude session sent a message:`）や監視系の自動再開
 * プロンプトも isMeta で書かれ、これらはターンを始める本物の発話（実 transcript で確認）。
 */
const META_ANNOTATION_BODY_PREFIXES = [
  "[Image:", "<local-command-caveat>", "Your tool call was malformed",
];

/**
 * user 行の本文（content が文字列ならそのまま、ブロック配列なら text ブロックの連結。tool_result
 * のみ等は ""）。user 行でない / 解釈不能は null。`userLineKind` の種別判定と、注入前の残存テキスト
 * 照合（`findTrailingUserPromptText`）が同じ本文を見る。
 */
function userLineBodyText(record: Record<string, unknown>): string | null {
  if (record["type"] !== "user") return null;
  const message = record["message"];
  if (typeof message !== "object" || message === null) return null;
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (typeof block === "object" && block !== null &&
      (block as Record<string, unknown>)["type"] === "text" &&
      typeof (block as Record<string, unknown>)["text"] === "string"
      ? ((block as Record<string, unknown>)["text"] as string) : ""))
    .join("");
}

function userLineKind(record: Record<string, unknown>, body = userLineBodyText(record)): UserLineKind {
  if (record["type"] === "attachment") return "attachment";
  if (record["type"] !== "user") return "other";
  if (body === null) return "other";
  const trimmed = body.trim();
  if (trimmed.length === 0) return "tool-result";
  // 配送通知で Claude は再開し得るが、入力欄に戻された利用者の発話の照合には使わない。
  if (crossSessionDeliveryNoticeText(record, body) !== null) return "delivery-notice";
  // 圧縮の要約（isCompactSummary）は harness が書く文脈で、ターンを始めない。
  if (isCompactSummaryRecord(record)) return "meta";
  // ローカルコマンド出力のモデル向けの写し（`/context` の Markdown 版）もターンを始めない。
  if (isLocalCommandModelCopyRecord(record)) return "meta";
  // 会話へのアーティファクトの添付（artifact-attachment）も、次の発話の文脈でターンを始めない。
  if (artifactAttachmentOf(record, body) !== null) return "meta";
  // Stop フックが止めたときの行（review-cards 15.3）は同じターンの続きで、利用者の発話ではない。
  if (isStopHookFeedbackRecord(record)) return "meta";
  if (record["isMeta"] === true) {
    // スキル本文の注入と既知の注記だけを「注記」にする。それ以外の isMeta
    // （cross-session の起こし・自動再開プロンプト）はターンを始める発話として扱う。
    if (isInjectedSkillContent(record, body)) return "meta";
    if (META_ANNOTATION_BODY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return "meta";
  }
  if (LOCAL_COMMAND_BODY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return "local-command";
  return "utterance";
}

function modelMarker(streamId: string, text: string): ControlMessage {
  return { type: "chat_output", v: PROTOCOL_V1, streamId, role: "system", text, eof: true };
}

/** 表示用の注記が重複で省略されても、一時切替の状態は transcript から独立に更新する。 */
interface TranscriptAnchor {
  offset: number;
  bytes: Buffer;
}

interface ModelFallbackState {
  value?: ClaudeModelFallback | null;
  selectedModel: string | null;
  atMs: number;
  command: ClaudeModelCommand | null;
  anchor: TranscriptAnchor | null;
}

function initialModelFallbackState(): ModelFallbackState {
  return { atMs: Number.NEGATIVE_INFINITY, command: null, selectedModel: null, anchor: null };
}

const TRANSCRIPT_ANCHOR_BYTES = 64;

function endAnchor(bytes: Buffer, end: number): TranscriptAnchor {
  const suffix = Buffer.from(bytes.subarray(-TRANSCRIPT_ANCHOR_BYTES));
  return { offset: end - suffix.length, bytes: suffix };
}

function sameTranscriptRevision(first: fs.Stats, second: fs.Stats): boolean {
  return first.ino === second.ino && first.dev === second.dev && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

/**
 * Claude は再試行の provisional 行を取り消す際、行の先頭まで truncate し後続行を書き戻す。
 * 普段は本文と同じ位置から観測し、書き換えが見つかった会話だけ一時切替の読み取り位置を持つ。
 * 再走査の結果は現在値にだけ使う。本文やツール履歴は再生しない。
 */
class ModelFallbackObservation {
  private state = initialModelFallbackState();
  private cursorAnchor: TranscriptAnchor | null = null;
  private revision: fs.Stats | null = null;
  private repairOffset: number | null = null;

  constructor(
    private readonly path: string, private readonly fd: number, private readonly observeAllSelections: boolean,
  ) {
    try { this.revision = fs.fstatSync(this.fd); } catch { /* 本文の追尾は継続する。 */ }
  }

  get value(): ClaudeModelFallback | null | undefined { return this.state.value; }
  get atMs(): number { return this.state.atMs; }

  observeCursor(data: Buffer, end: number): void {
    if (this.repairOffset === null) this.cursorAnchor = endAnchor(data, end);
  }

  *observe(
    line: Buffer, offset: number, tail: TailState, newerThanMs: number | null,
    record: Record<string, unknown>,
  ): Generator<ControlMessage> {
    if (this.repairOffset !== null || !mightAffectModelFallback(line)) return;
    const previous = this.value;
    const selected = observeModelFallback(line, offset, this.state, this.observeAllSelections, record);
    if (this.value != null && this.value !== previous) tail.confirmedModel = null;
    if (previous != null && this.value === null) tail.noticeCtx.lastFallbackKey = null;
    if (selected !== null) {
      tail.lastModel = tail.confirmedModel = selected;
      if (tail.live || newerThanMs === null || this.state.atMs > newerThanMs) {
        yield modelMarker(MODEL_STREAM_ID, selected);
      }
    }
    if (tail.live && this.value !== previous) yield modelMarker(MODEL_FALLBACK_STREAM_ID, JSON.stringify(this.value ?? null));
  }

  private unchanged(anchor: TranscriptAnchor | null, size: number): boolean {
    if (anchor === null) return true;
    if (anchor.offset + anchor.bytes.length > size) return false;
    const bytes = Buffer.alloc(anchor.bytes.length);
    const read = fs.readSync(this.fd, bytes, 0, bytes.length, anchor.offset);
    return read === bytes.length && bytes.equals(anchor.bytes);
  }

  async checkRewrite(tail: TailState, signal?: AbortSignal): Promise<ControlMessage[]> {
    if (this.cursorAnchor === null && this.repairOffset === null) return [];
    try {
      const revision = fs.fstatSync(this.fd);
      if (this.revision !== null && sameTranscriptRevision(this.revision, revision)) return [];
      const stablePrefix = this.unchanged(this.cursorAnchor, revision.size) && this.unchanged(this.state.anchor, revision.size);
      if (stablePrefix && this.repairOffset === null) {
        this.revision = revision;
        return [];
      }
      // 書き換えの途中なら、本文位置で拾った切替で現在値を更新しない。
      this.repairOffset ??= 0;
      // 追記は独立位置から読み、書き換わったら最新の範囲から現在値を取り直す。
      const appendFrom = stablePrefix ? this.repairOffset : 0;
      const window = await readRecentClaudeWindow(this.fd, signal, undefined, appendFrom);
      if (window.end !== revision.size) return [];
      const next = stablePrefix && window.start === appendFrom ? { ...this.state } : initialModelFallbackState();
      const nextOffset = this.scan(window, next);
      if (nextOffset === null) return [];
      const sample = Buffer.alloc(Math.min(TRANSCRIPT_ANCHOR_BYTES, nextOffset));
      if (fs.readSync(this.fd, sample, 0, sample.length, nextOffset - sample.length) !== sample.length) return [];
      // 読み取り中に切り詰め、追記、差し替えが起きたら次の周期で取り直す。
      const after = fs.fstatSync(this.fd);
      if (!sameTranscriptRevision(revision, after) || !sameTranscriptRevision(after, fs.statSync(this.path))) return [];
      const previous = this.value;
      const previousSelection = this.state.selectedModel;
      this.state = next;
      this.repairOffset = nextOffset;
      this.revision = after;
      this.cursorAnchor = endAnchor(sample, nextOffset);
      const messages: ControlMessage[] = [];
      if (next.selectedModel !== null && next.selectedModel !== previousSelection) {
        tail.lastModel = tail.confirmedModel = next.selectedModel;
        messages.push(modelMarker(MODEL_STREAM_ID, next.selectedModel));
      }
      if (next.value != null) tail.confirmedModel = null;
      if (!sameFallback(previous, next.value)) {
        if (next.value == null) tail.noticeCtx.lastFallbackKey = null;
        messages.push(modelMarker(MODEL_FALLBACK_STREAM_ID, JSON.stringify(next.value ?? null)));
      }
      return messages;
    } catch {
      return []; // ファイルの書き換え中・中断。次の追尾周期で取り直す。
    }
  }

  private scan(
    { start, end, chunks, skipUntilNewline }: Awaited<ReturnType<typeof readRecentClaudeWindow>>, state: ModelFallbackState,
  ): number | null {
    if (skipUntilNewline) return end;
    let position = start;
    if (start >= end) return position;
    const fragments: Buffer[] = [];
    for (let chunk = chunks.pop(); chunk !== undefined; chunk = chunks.pop()) {
      let offset = 0;
      for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, offset)) {
        const suffix = chunk.subarray(offset, nl);
        const line = fragments.length > 0 ? Buffer.concat([...fragments, suffix]) : suffix;
        fragments.length = 0;
        if (mightAffectModelFallback(line)) {
          const record = parseTranscriptRecord(line.toString("utf8"));
          if (record != null) observeModelFallback(line, position, state, this.observeAllSelections, record);
        }
        position += line.length + 1;
        offset = nl + 1;
      }
      if (offset < chunk.length) fragments.push(chunk.subarray(offset));
    }
    // 最終行が書き込み途中なら、次の追記で改行が確定してから読む。
    return fragments.length === 0 ? position : null;
  }
}

function sameFallback(first: ClaudeModelFallback | null | undefined, second: ClaudeModelFallback | null | undefined): boolean {
  return first?.from === second?.from && first?.to === second?.to;
}

function mightAffectModelFallback(line: Buffer): boolean {
  return line.includes('"model_refusal_fallback"') || line.includes("<command-name>") ||
    line.includes("<local-command-stdout>");
}

function observeModelFallback(
  line: Buffer, offset: number, state: ModelFallbackState, observeAllSelections: boolean,
  record: Record<string, unknown>,
): string | null {
  const atMs = timestampMs(record["timestamp"]);
  const remember = (): void => {
    if (Number.isFinite(atMs)) state.atMs = atMs;
    const uuid = typeof record["uuid"] === "string" ? Buffer.from(JSON.stringify(record["uuid"])) : null;
    const at = uuid === null ? -1 : line.lastIndexOf(uuid);
    const end = at < 0 || uuid === null ? line.length : at + uuid.length;
    state.anchor = endAnchor(line.subarray(0, end), offset + end);
  };

  const fallback = sessionModelFallback(record);
  if (fallback !== undefined) {
    if (Number.isFinite(atMs) && atMs < state.atMs) return null;
    remember();
    if (!sameFallback(state.value, fallback)) state.value = fallback;
    state.selectedModel = null;
    return null;
  }
  if (record["isSidechain"] === true || record["isMeta"] === true || record["neutralizedByFork"] === true) return null;
  const body = record["type"] === "user" ? userLineBodyText(record)
    : record["type"] === "system" && record["subtype"] === "local_command" &&
      typeof record["content"] === "string" ? record["content"] : null;
  if (body === null) return null;
  const trimmed = body.trim();
  if (trimmed.startsWith("<command-name>")) {
    state.command = modelCommandInvocation(record, trimmed);
    return null;
  }
  if (!trimmed.startsWith("<local-command-stdout>")) return null;
  const selection = confirmedModelSelection(record, trimmed, state.command);
  if (record["parentUuid"] === state.command?.uuid || selection !== null) state.command = null;
  if (selection === null || (Number.isFinite(atMs) && atMs < state.atMs)) return null;
  remember();
  if (state.value == null && !observeAllSelections) return null;
  if (state.value != null) state.value = null;
  state.selectedModel = selection.model;
  return selection.model;
}

/** パース済みの transcript 行から生成メッセージを列挙する。 */
function* emitLine(
  text: string, record: Record<string, unknown>, state: TailState, atMs: number | undefined,
): Generator<ControlMessage, void, void> {
  state.mcpSkills?.observe(text.replaceAll("\r", ""));
  // API エラー終端（使用量上限 429 / 529 / 認証失敗）: 中断と同じくターン終了の権威。表示用の
  // 行解釈（extractTurn）とは独立に判定する（表示側で落とされてもターン終了は見逃さない）。
  // 実機 2026-09-07: 「You've hit your session limit」で止まった会話が hub では処理中のまま残り、
  // 停止ボタン点灯・背景購読の継続（開き直しても履歴再生が走らず host 経路が配線されない）・
  // reaper の計時停止を招いていた。
  const apiErrorKind = apiErrorKindOf(record, text);
  if (apiErrorKind !== null) {
    // 使用量制限（rate_limit）の後は、Claude Code が自動再開で流す isMeta の発話を注記へ畳む。
    state.rateLimitArmed = apiErrorKind === "rate_limit";
    const errorAtMs = atMs ??= timestampMs(record["timestamp"]);
    state.rateLimitArmedAtMs = state.rateLimitArmed && Number.isFinite(errorAtMs) ? errorAtMs : null;
    if (state.onLifecycle !== null && Number.isFinite(errorAtMs)) {
      const apiDenial = apiErrorKind === "authentication_failed"
        ? claudeApiDenial(extractAssistantText(messageOf(record)?.["content"] ?? record["content"]), record["apiErrorStatus"])
        : undefined;
      state.onLifecycle({ kind: "api_error", atMs: errorAtMs, errorKind: apiErrorKind,
        ...(apiDenial !== undefined ? { apiDenial } : {}) });
    }
  }
  // 作業フォルダの移動（session-workdir-change）。表示する行ではないので観測者へだけ知らせる。
  if (state.onLifecycle !== null && record["type"] === "relocated") {
    const relocatedCwd = record["relocatedCwd"];
    if (typeof relocatedCwd === "string" && relocatedCwd.startsWith("/") && text.includes('"relocated"')) {
      state.onLifecycle({ kind: "relocated", atMs: Date.now(), cwd: relocatedCwd, live: state.live });
      state.observeRuntime?.({ type: "relocated", relocatedCwd });
      return;
    }
  }
  // コネクタから保存したファイル（connector-downloads）。端末には場所だけが出るので、開けるカードにする。
  const savedFiles = connectorSavedFiles(record).filter((file) => !state.connectorFiles.has(file));
  if (savedFiles.length > 0) {
    for (const file of savedFiles) state.connectorFiles.add(file);
    yield { type: "tool_activity", v: PROTOCOL_V1, activity: connectorFilesActivity(record, savedFiles) };
  }
  const turn = extractTurnFromRecord(record, text, state.noticeCtx, state.observeRuntime);
  if (turn === null) return;
  // 組み込みのプロンプト展開系コマンド（`/doctor` 等）の展開済みプロンプト: 起動行（`▶ /doctor`）の
  // 直後に isMeta + turnCompanion の user 行として書かれる。利用者の発話ではなく CLI も表示しない
  // 内部コンテキストなので流さない（実機 2026-10-06: 長い本文が発話バブルで出ていた）。ターンは
  // 起動行で始まっている（turn_start 済み）ので、ここで落としても境界は変わらない。
  const promptCommandUuid = state.lastPromptCommandUuid;
  state.lastPromptCommandUuid = turn.promptCommand === true ? turn.id : null;
  if (turn.companionOf !== undefined && promptCommandUuid !== null && turn.companionOf === promptCommandUuid) return;
  if (state.rateLimitArmed && turn.role === "assistant" && apiErrorKind === null) {
    // 自動再開プロンプトを挟まず assistant が動いた（queued 発話の自動 dequeue 等）→ 武装解除。
    state.rateLimitArmed = false;
  }
  let foldAutoContinue = false;
  // 予約した再開のプロンプト（scheduled-prompt）は自動再開の判定より先に見る: どちらも isMeta の user 行で、
  // 制限に当たった後に保険の予約が発火すると「制限がリセットされ自動再開した」と誤って畳んでしまう。
  // 予約の行は制限待ちの武装も解かない（後から来る本物の自動再開プロンプトを畳めるように残す）。
  const scheduledPrompt = turn.role === "user" && turn.scheduled === true && turn.text.length > 0;
  const userKind = turn.role === "user" && turn.text.length > 0 ? userLineKind(record) : null;
  if (!scheduledPrompt && userKind === "utterance") {
    const lineAtMs = atMs ??= timestampMs(record["timestamp"]);
    const inWindow =
      state.rateLimitArmedAtMs === null || !Number.isFinite(lineAtMs) ||
      lineAtMs - state.rateLimitArmedAtMs <= AUTO_CONTINUE_WINDOW_MS;
    if (turn.isMeta === true && state.rateLimitArmed && inWindow && !looksLikeOtherHarnessPrompt(turn.text)) {
      // 自動再開の固定プロンプト（usage-limit-wait）: 利用者の発話ではないので system 注記にする。
      // 文言そのものは公開されていないため、live 行に限り本文の先頭を診断ログへ残し次回の精緻化に使う。
      if (state.live) {
        process.stderr.write(
          `[tailii-host tailer] auto-continue-prompt 検出（isMeta, rate_limit 後）: ${turn.text.slice(0, 120).replaceAll("\n", " ")}\n`,
        );
      }
      state.rateLimitArmed = false;
      // 注記への書き換えはライフサイクル観測（turn_start）の後に行う（下）。
      foldAutoContinue = true;
    } else if (turn.isMeta !== true || !inWindow) {
      // 本物の発話が来た（利用者が制限後に別の指示を出した）/ 時間窓を過ぎた → 武装解除。
      state.rateLimitArmed = false;
    }
  }

  // 中断確定マーカー: ターン終了の権威（Stop hook は中断で発火しない）。表示用の chat_output
  // とは別に、行の timestamp 付きで観測者へ通知する。timestamp 不明行は履歴/ライブを区別
  // できないため通知しない（誤って進行中ターンを終了扱いにしない側へ倒す）。
  if (state.onLifecycle !== null && turn.role === "user" && turn.text.length > 0) {
    atMs ??= timestampMs(record["timestamp"]);
    if (Number.isFinite(atMs)) {
      if (isClaudeInterruptMarker(turn.text)) {
        state.onLifecycle({ kind: "interrupted", atMs });
      } else if (userKind === "utterance" || userKind === "delivery-notice") {
        // 利用者の発話や別セッションの配送通知で Claude が再開し得る。hub は「終端マーカーより後に入力が
        // 現れた」証拠として、遅着した UserPromptSubmit を捨てるかの判断に使う。
        state.onLifecycle({ kind: "turn_start", atMs });
      }
    }
  }

  // 自動再開プロンプト（usage-limit-wait）: 発話としての観測（turn_start）は上で済ませ、表示だけ注記へ畳む。
  if (turn.deliveryNotice !== undefined) {
    turn.role = "system";
    turn.text = turn.deliveryNotice;
  } else if (foldAutoContinue) {
    turn.role = "system";
    turn.text = AUTO_CONTINUE_NOTICE;
  } else if (scheduledPrompt) {
    // 予約した再開のプロンプト（scheduled-prompt）: ターンは始める（turn_start は上で観測済み）が、
    // 利用者の発話ではないので表示は注記へ畳む。
    turn.role = "system";
    turn.text = scheduledPromptNotice(turn.text);
  }

  for (const prompt of turn.questionPrompts) {
    if (state.activeQuestionIds.has(prompt.id)) continue;
    state.activeQuestionIds.add(prompt.id);
    yield { type: "question_prompt", v: PROTOCOL_V1, id: prompt.id, questions: prompt.questions };
  }

  for (const activity of turn.toolActivities) {
    // Artifact カードは tool_result に載る公開 URL（`Published … at https://claude.ai/…`）を後付けする
    // ため保持する（artifact-card）。上限は Skill と共用の値で最古から破棄。
    if (activity.name === "Artifact") {
      state.pendingArtifactActivities.set(activity.id, activity);
      if (state.pendingArtifactActivities.size > MAX_PENDING_SKILL_ACTIVITIES) {
        const oldest = state.pendingArtifactActivities.keys().next().value;
        if (oldest !== undefined) state.pendingArtifactActivities.delete(oldest);
      }
    }
    // Skill ツールカードは注入されるスキル本文（後続の isMeta 行）を詳細へ後付けする
    // ため保持する。本文が届かないまま溜まらないよう上限で最古から破棄。
    if (activity.name === "Skill") {
      state.pendingSkillActivities.set(activity.id, activity);
      if (state.pendingSkillActivities.size > MAX_PENDING_SKILL_ACTIVITIES) {
        const oldest = state.pendingSkillActivities.keys().next().value;
        if (oldest !== undefined) state.pendingSkillActivities.delete(oldest);
      }
    }
    state.awaitingResultActivities.set(activity.id, activity);
    if (state.awaitingResultActivities.size > MAX_AWAITING_RESULT_ACTIVITIES) {
      const oldest = state.awaitingResultActivities.keys().next().value;
      if (oldest !== undefined) state.awaitingResultActivities.delete(oldest);
    }
    yield { type: "tool_activity", v: PROTOCOL_V1, activity };
  }

  // 注入されたスキル本文が届いたら、該当 Skill カードを本文付きで再送する
  // （iOS は同一 id の tool_activity を既存カードの更新として扱う）。
  if (turn.skillInjection !== undefined) {
    const pending = state.pendingSkillActivities.get(turn.skillInjection.toolUseId);
    if (pending !== undefined) {
      state.pendingSkillActivities.delete(turn.skillInjection.toolUseId);
      const bodyCap = cap(turn.skillInjection.text, MAX_COMMAND_CHARACTERS);
      const enriched: ToolActivity = { ...pending, commandTruncated: bodyCap.truncated };
      if (bodyCap.value !== null) enriched.command = bodyCap.value;
      yield { type: "tool_activity", v: PROTOCOL_V1, activity: enriched };
    }
  }

  // Artifact の公開 URL が届いたら、該当カードを url 付きで再送する（iOS は同一 id を更新として扱う）。
  for (const result of turn.artifactResults ?? []) {
    const pending = state.pendingArtifactActivities.get(result.toolUseId);
    if (pending === undefined) continue;
    state.pendingArtifactActivities.delete(result.toolUseId);
    yield { type: "tool_activity", v: PROTOCOL_V1, activity: { ...pending, url: result.url } };
  }

  // 拒否 / 中断で終わったツール呼び出しは、該当カードを理由付きで再送する（tool-denial）。成功した
  // 呼び出しは何も送らない。結果が届いたカードは待ち行列から外す。
  for (const denial of turn.toolDenials ?? []) {
    const awaiting = state.awaitingResultActivities.get(denial.toolUseId);
    if (awaiting === undefined) continue;
    yield {
      type: "tool_activity", v: PROTOCOL_V1,
      activity: { ...awaiting, label: notRunToolLabel(awaiting.label), denial: denial.kind },
    };
  }
  for (const result of turn.reviewCardResults ?? []) {
    const awaiting = state.awaitingResultActivities.get(result.toolUseId);
    if (awaiting?.name !== "Bash" || !isReviewCardPut(awaiting.command ?? "")) continue;
    yield { type: "tool_activity", v: PROTOCOL_V1, activity: { ...awaiting, reviewDeckId: result.deckId } };
  }
  for (const id of turn.toolResultIds) state.awaitingResultActivities.delete(id);

  for (const id of turn.toolResultIds) {
    if (!state.activeQuestionIds.has(id)) continue;
    state.activeQuestionIds.delete(id);
    yield { type: "question_dismiss", v: PROTOCOL_V1, id };
  }

  // 利用中モデルの通知: assistant ターンの `message.model` が変わったらマーカーを 1 通流す。
  // Claude Code が合成メッセージ（/remote-control 等の "No response requested."）へ記録する
  // プレースホルダ "<synthetic>" は実利用モデルではないため通知しない。
  if (turn.model !== null && turn.model.length > 0 && !turn.model.startsWith("<") &&
    record["isSidechain"] !== true && record["neutralizedByFork"] !== true) {
    if (record["type"] === "assistant") {
      state.lastAssistantModelAtMs = Math.max(state.lastAssistantModelAtMs, atMs ?? timestampMs(record["timestamp"]));
    }
    if (turn.model !== state.lastModel) {
      state.confirmedModel = null;
      state.lastModel = turn.model;
      yield modelMarker(MODEL_STREAM_ID, turn.model);
    }
  }

  // 実効 effort の通知: assistant 行の `effort` が変わったらマーカーを 1 通流す（工数バッジ同期）。
  if (turn.effort !== null && turn.effort !== state.lastEffort) {
    state.lastEffort = turn.effort;
    yield {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId: EFFORT_STREAM_ID,
      role: "system",
      text: turn.effort,
      eof: true,
    };
  }

  // 現在コンテキストトークン数の通知: assistant ターンの `message.usage` 合計が変わったらマーカーを 1 通流す。
  if (turn.contextTokens !== null && turn.contextTokens !== state.lastContextTokens) {
    state.lastContextTokens = turn.contextTokens;
    yield {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId: CONTEXT_STREAM_ID,
      role: "system",
      text: String(turn.contextTokens),
      eof: true,
    };
  }

  // テキストターン: 1 ターン = 1 chat_output（確定, eof:true）。
  if (turn.text.length > 0) {
    state.seq += 1;
    const streamId = turn.id ?? `turn-${state.seq}`;
    yield {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId,
      role: turn.role,
      text: turn.text,
      eof: true,
    };
  }
}

/** JSONL の 1 行から assistant/user ターンを寛容に抽出する（形式依存を 1 関数に集約）。 */
export function extractTurn(
  line: string, ctx?: SystemNoticeContext, observe?: TailState["observeRuntime"],
): Turn | null {
  const record = parseTranscriptRecord(line);
  return record == null ? null : extractTurnFromRecord(record, line, ctx, observe);
}

function messageOf(record: Record<string, unknown>): Record<string, unknown> | null {
  const message = record["message"];
  return typeof message === "object" && message !== null ? message as Record<string, unknown> : null;
}

function extractTurnFromRecord(
  rec: Record<string, unknown>, line: string, ctx?: SystemNoticeContext, observe?: TailState["observeRuntime"],
): Turn | null {
  observe?.(rec);

  // claude 2.x: ターン処理中に送信されたメッセージは通常の user 行ではなく、配信時点の
  // attachment(queued_command) 行としてだけ transcript に残る（queue-operation の
  // enqueue/remove はキュー操作のログで、取り消しがあり得るため写像しない）。
  if (rec["type"] === "attachment") {
    const attachment =
      typeof rec["attachment"] === "object" && rec["attachment"] !== null
        ? (rec["attachment"] as Record<string, unknown>)
        : null;
    if (attachment?.["type"] !== "queued_command") return null;
    // 貼り付けとして送った発話の包み（`<pasted_content>`）は表示しない（long-text-paste）。
    const prompt = typeof attachment["prompt"] === "string" ? unwrapPastedContent(attachment["prompt"]) : "";
    if (prompt.length === 0) return null;
    return {
      id: typeof rec["uuid"] === "string" ? rec["uuid"] : null,
      role: "user",
      text: prompt,
      toolActivities: [],
      questionPrompts: [],
      toolResultIds: [],
      model: null,
      contextTokens: null,
      effort: null,
    };
  }

  if (rec["type"] === "system") {
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    const emptyTurn = {
      id: typeof rec["uuid"] === "string" ? rec["uuid"] : null,
      toolActivities: [],
      questionPrompts: [],
      toolResultIds: [],
      model: null,
      contextTokens: null,
      effort: null,
    };
    // Remote Control の activation 通知（bridge_status）。未接続から /remote-control で
    // 有効化したとき、可視信号はこの行だけ（TUI バナーは通常ターンに残らない）。
    if (rec["subtype"] === "bridge_status" && content.includes("/remote-control is active")) {
      return { ...emptyTurn, role: "system", text: `📱 ${content}` };
    }
    // ローカルコマンドの実行/出力記録（<command-name> / <local-command-stdout> タグ）。
    // claude 2.1.220 は type=system で書く。iOS 側 present() がタグを
    // 「▶ /cmd」「出力の system 行」へ整形する（空出力は iOS 側で破棄）。
    if (rec["subtype"] === "local_command" && content.includes("<")) {
      return { ...emptyTurn, role: "user", text: content };
    }
    // 利用者に意味のある通知（モデル自動切替 / API エラー / 会話圧縮 / warning・error 級）を
    // 日本語の system 注記へ（system-notice）。握り潰すと「理由なくモデルが変わった」ように
    // 見える（2026-09-04 実障害: model_refusal_fallback）。転写規則は shared/systemNotice.ts。
    const notice = systemNoticeText(rec, ctx);
    if (notice !== null) return { ...emptyTurn, role: "system", text: notice };
    return null;
  }

  const message = messageOf(rec);
  // 2.1.300+ の `api-request-blob`（API へ送った message の複製。role 付き）等、user / assistant
  // 以外の種別は message.role があっても表示しない（直前の発話・応答が二重に出て、tool_result と
  // 同居する text「Tool loaded.」が発話バブルになる）。
  if (isNonMessageRecordType(rec["type"])) return null;
  const roleStr = (message?.["role"] as string | undefined) ?? (rec["type"] as string | undefined);
  let role: ChatRole;
  if (roleStr === "assistant") role = "assistant";
  else if (roleStr === "user") role = "user";
  else return null; // system / summary / 未知は対象外（text ターンに限定）
  // 圧縮の要約（isCompactSummary の user 行）は発話ではないので出さない。圧縮の事実は直前の
  // compact_boundary の system 注記が伝える（実機 2026-09-24: 要約全文が発話バブルで出ていた）。
  if (isCompactSummaryRecord(rec)) return null;
  // ローカルコマンド出力のモデル向けの写し（`/context` の Markdown 版）も発話ではない。同じ内容は
  // 直前の `<local-command-stdout>` 行が system 行として出す（実機 2026-09-30: 発話バブルで出ていた）。
  if (isLocalCommandModelCopyRecord(rec)) return null;
  // Stop フックが止めたときの行（`Stop hook feedback:`、review-cards 15.3）も発話ではない。念押しの文はエージェント
  // あての指示で、ターンは同じ promptId のまま続く。
  if (isStopHookFeedbackRecord(rec)) return null;

  const id =
    (typeof rec["uuid"] === "string" ? rec["uuid"] : null) ??
    (typeof rec["id"] === "string" ? rec["id"] : null);

  const rawContent = message?.["content"] ?? rec["content"];
  // assistant は text に加えて narration（thinking ブロックとして記録された途中経過の発話）も本文にする。
  // CLI はどちらも同じ「⏺ 本文」で出す（2026-09-28 実機: narration を読まず途中経過が消えていた）。
  // user 行は、貼り付けとして送った発話の包み（`<pasted_content>`）を外す（long-text-paste）。
  // アプリは送った本文そのものと照合するので、包みが付いたままだと同じ発話が二重に出る。
  const plainText = role === "assistant"
    ? extractAssistantText(rawContent)
    : unwrapPastedContent(extractText(rawContent));
  // AskUserQuestion の回答行は text ブロックではなく tool_result +
  // top-level toolUseResult.answers に記録される。通常の tool_result は会話ログへ
  // 流さず、設問と回答の構造を持つ行だけ user バブル用の要約へ変換する。
  // Claude Code はスキル実行時、展開済み SKILL.md 全文を user の text ブロックとして
  // transcript へ注入する。これはユーザー発話ではなくエージェント内部コンテキスト
  // なので会話画面へは転送せず、Skill ツール起動（sourceToolUseID あり）の場合だけ
  // 該当ツールカードの詳細本文として紐づける。
  const injectedSkill = role === "user" && isInjectedSkillContent(rec, plainText);
  const visiblePlainText = injectedSkill ? "" : role === "assistant" && rec["isApiErrorMessage"] === true
    ? claudeApiDenialTranscriptText(rec["error"], plainText, rec["apiErrorStatus"]) : plainText;
  const text = visiblePlainText || extractQuestionAnswerText(rec["toolUseResult"]);
  const toolActivities = extractToolActivities(rawContent);
  const questionPrompts = extractQuestionPrompts(rawContent, id);
  const toolResultIds = extractToolResultIds(rawContent);
  const model = typeof message?.["model"] === "string" ? (message["model"] as string) : null;
  const contextTokens = role === "assistant" ? extractContextTokens(message?.["usage"]) : null;
  const rawEffort = rec["effort"];
  const effort =
    role === "assistant" && typeof rawEffort === "string" && EFFORT_LEVELS.has(rawEffort) ? rawEffort : null;
  // モデル自動切替の実時刻告知: assistant 行の `fallback` ブロック（from/to）は切替の瞬間に
  // 書かれ、フォールバック先の最初のツール実行より前に位置する。本文もツールも無いこの行を
  // system 注記へ転写する（model は残して pc:model マーカーも同じ行で切り替える）。後から
  // 来る system/model_refusal_fallback は ctx で重複告知を抑える（system-notice）。
  if (role === "assistant" && text.length === 0 && toolActivities.length === 0) {
    const fallbackNotice = fallbackBlockNotice(rawContent, ctx);
    if (fallbackNotice !== null) {
      return {
        id, role: "system", text: fallbackNotice,
        toolActivities: [], questionPrompts: [], toolResultIds: [], model, contextTokens, effort,
      };
    }
  }
  // 会話へのアーティファクトの添付（artifact-attachment）: 利用者の発話ではないので、題名とリンクの
  // 札の注記にする（iOS が書き出しで札として描く）。ターンは始めない（`userLineKind` も meta）。
  if (role === "user") {
    const attachment = artifactAttachmentOf(rec, plainText);
    if (attachment !== null) {
      return {
        id, role: "system", text: artifactAttachmentNotice(attachment),
        toolActivities: [], questionPrompts: [], toolResultIds: [], model, contextTokens, effort,
      };
    }
  }
  const turn: Turn = { id, role, text, toolActivities, questionPrompts, toolResultIds, model, contextTokens, effort };
  if (injectedSkill && typeof rec["sourceToolUseID"] === "string" && plainText.length > 0) {
    turn.skillInjection = { toolUseId: rec["sourceToolUseID"], text: plainText };
  }
  if (role === "user") {
    if (rec["isMeta"] === true) turn.isMeta = true;
    const deliveryNotice = crossSessionDeliveryNoticeText(rec, plainText);
    if (deliveryNotice !== null) turn.deliveryNotice = deliveryNotice;
    if (isPromptCommandText(plainText)) turn.promptCommand = true;
    if (isTurnCompanionRecord(rec) && typeof rec["parentUuid"] === "string") turn.companionOf = rec["parentUuid"];
    if (rec["turnOrigin"] === "scheduled" || (rec["isMeta"] === true && typeof rec["scheduledTaskId"] === "string")) {
      turn.scheduled = true;
    }
    const artifactResults = extractArtifactResults(rawContent);
    if (artifactResults.length > 0) turn.artifactResults = artifactResults;
    if (line.includes('deckId')) {
      const reviewCardResults = extractReviewCardResults(rawContent);
      if (reviewCardResults.length > 0) turn.reviewCardResults = reviewCardResults;
    }
    const toolDenials = extractToolDenials(rec["toolDenialKind"], rawContent);
    if (toolDenials.length > 0) turn.toolDenials = toolDenials;
  }
  return turn;
}

/** usage から現在コンテキスト相当のトークン数を合算する（未知フィールドは 0 扱い）。 */
function extractContextTokens(usage: unknown): number | null {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return null;
  const rec = usage as Record<string, unknown>;
  return (
    numberOrZero(rec["input_tokens"]) +
    numberOrZero(rec["cache_read_input_tokens"]) +
    numberOrZero(rec["cache_creation_input_tokens"])
  );
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** content から text ブロックのみを連結する（tool_use/tool_result/image 等は無視）。 */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "text") continue;
    if (typeof rec["text"] === "string") parts.push(rec["text"]);
  }
  return parts.join("");
}

/** assistant の content から、text ブロックと narration の本文を出現順に連結する。 */
function extractAssistantText(content: unknown): string {
  if (!Array.isArray(content)) return extractText(content);
  const parts: string[] = [];
  let hasNarration = false;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] === "text") {
      if (typeof rec["text"] === "string") parts.push(rec["text"]);
      continue;
    }
    if (narrationText(rec) !== null && typeof rec["thinking"] === "string") {
      // ブロックごとに trim すると、narration 末尾の段落区切りが消えて次の text に密着する。
      parts.push(rec["thinking"]);
      hasNarration = true;
    }
  }
  const text = parts.join("");
  return hasNarration ? text.trim() : text;
}

/** 選択肢を選ばず Notes 欄だけで確定したときに Claude Code が入れる回答値。 */
const NOTES_ONLY_ANSWER = "(notes only)";

/** annotations[question] からメモ本文を取り出す（無ければ空文字）。 */
function extractQuestionNotes(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "";
  const notes = (value as Record<string, unknown>)["notes"];
  return typeof notes === "string" ? notes.trim() : "";
}

/** AskUserQuestion の toolUseResult を、会話ログへ表示するユーザー回答文へ整形する。 */
function extractQuestionAnswerText(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "";
  const result = value as Record<string, unknown>;
  const rawQuestions = result["questions"];
  const rawAnswers = result["answers"];
  if (!Array.isArray(rawQuestions)) return "";
  if (typeof rawAnswers !== "object" || rawAnswers === null || Array.isArray(rawAnswers)) return "";
  const answers = rawAnswers as Record<string, unknown>;
  const rawAnnotations = result["annotations"];
  const annotations =
    typeof rawAnnotations === "object" && rawAnnotations !== null && !Array.isArray(rawAnnotations)
      ? (rawAnnotations as Record<string, unknown>)
      : {};
  const rows: string[] = [];
  for (const rawQuestion of rawQuestions) {
    if (typeof rawQuestion !== "object" || rawQuestion === null || Array.isArray(rawQuestion)) continue;
    const question = (rawQuestion as Record<string, unknown>)["question"];
    if (typeof question !== "string" || question.trim().length === 0) continue;
    const rawAnswer = answers[question];
    const answer =
      typeof rawAnswer === "string"
        ? rawAnswer.trim()
        : Array.isArray(rawAnswer)
          ? rawAnswer.filter((item): item is string => typeof item === "string").join("、").trim()
          : "";
    // preview 付き設問には Other 行が無く、自由記述は Notes 欄が受ける。選択肢を選ばずに
    // 確定すると回答値が `(notes only)` になるので、会話ログにはメモ本文の方を出す。
    // メモが空なら回答値をそのまま出す（"(notes only)" のまま出す方が、行ごと消えるよりまし）。
    const notes = extractQuestionNotes(annotations[question]);
    let shown = answer;
    if (notes.length > 0) {
      shown = answer === NOTES_ONLY_ANSWER || answer.length === 0
        ? notes
        : `${answer}（メモ: ${notes}）`;
    }
    if (shown.length === 0) continue;
    rows.push(`・${question.trim()} → ${shown}`);
  }
  return rows.length > 0 ? `回答:\n${rows.join("\n")}` : "";
}

/** content から tool_use ブロックを構造化表示データへ変換する。 */
export function extractToolActivities(content: unknown): ToolActivity[] {
  if (!Array.isArray(content)) return [];
  const activities: ToolActivity[] = [];
  content.forEach((block, index) => {
    if (typeof block !== "object" || block === null) return;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_use") return;
    const name = rec["name"];
    if (typeof name !== "string" || !name) return;
    const id = typeof rec["id"] === "string" ? rec["id"] : `tool-${index + 1}`;
    const input =
      typeof rec["input"] === "object" && rec["input"] !== null && !Array.isArray(rec["input"])
        ? (rec["input"] as Record<string, unknown>)
        : {};
    activities.push(makeToolActivity(id, name, input));
  });
  return activities;
}

function makeToolActivity(id: string, name: string, input: Record<string, unknown>): ToolActivity {
  switch (name) {
    case "Agent":
    case "Task": {
      const prompt = cap(str(input["prompt"]), MAX_COMMAND_CHARACTERS);
      const description = cap(str(input["description"]), MAX_DESCRIPTION_CHARACTERS);
      return {
        id, name, label: nonEmpty(description.value) ?? `実行済み ${name}`,
        ...(prompt.value !== null ? { command: prompt.value } : {}),
        ...(description.value !== null ? { description: description.value } : {}),
        commandTruncated: prompt.truncated, descriptionTruncated: description.truncated,
      };
    }
    case "Bash": {
      const commandCap = cap(str(input["command"]), MAX_COMMAND_CHARACTERS);
      const descriptionCap = cap(str(input["description"]), MAX_DESCRIPTION_CHARACTERS);
      const summary = nonEmpty(descriptionCap.value) ?? commandPrefix(commandCap.value) ?? "Bash";
      const activity: ToolActivity = {
        id,
        name,
        label: `実行済み ${summary}`,
        commandTruncated: commandCap.truncated,
        descriptionTruncated: descriptionCap.truncated,
      };
      if (commandCap.value !== null) activity.command = commandCap.value;
      if (descriptionCap.value !== null) activity.description = descriptionCap.value;
      return activity;
    }
    case "Edit":
    case "MultiEdit": {
      const file = filePath(input);
      const oldCap = cap(str(input["old_string"]), MAX_DIFF_FIELD_CHARACTERS);
      const newCap = cap(str(input["new_string"]), MAX_DIFF_FIELD_CHARACTERS);
      const counts = lineDelta(str(input["old_string"]), str(input["new_string"]));
      const diff: ToolActivityDiff = {
        oldStringTruncated: oldCap.truncated,
        newStringTruncated: newCap.truncated,
      };
      if (oldCap.value !== null) diff.oldString = oldCap.value;
      if (newCap.value !== null) diff.newString = newCap.value;
      const activity: ToolActivity = {
        id,
        name,
        label: `編集済み ${displayPath(file, name)}`,
        addedLines: counts.added,
        removedLines: counts.removed,
        diff,
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (file !== null) activity.file = file;
      return activity;
    }
    case "Write":
    case "NotebookEdit": {
      const file = filePath(input);
      const newText = str(input["content"]) ?? str(input["new_string"]);
      const newCap = cap(newText, MAX_DIFF_FIELD_CHARACTERS);
      const counts = lineDelta(null, newText);
      const diff: ToolActivityDiff = { oldStringTruncated: false, newStringTruncated: newCap.truncated };
      if (newCap.value !== null) diff.newString = newCap.value;
      const activity: ToolActivity = {
        id,
        name,
        label: `作成済み ${displayPath(file, name)}`,
        addedLines: counts.added,
        removedLines: counts.removed,
        diff,
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (file !== null) activity.file = file;
      return activity;
    }
    case "Read": {
      const file = filePath(input);
      const activity: ToolActivity = {
        id,
        name,
        label: `既読 ${displayPath(file, name)}`,
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (file !== null) activity.file = file;
      return activity;
    }
    case "Grep":
    case "Glob":
    case "LS": {
      const file = filePath(input);
      const pattern = str(input["pattern"]) ?? str(input["path"]);
      const summary = nonEmpty(pattern) ?? displayPath(file, name);
      const activity: ToolActivity = {
        id,
        name,
        label: `検索済み ${summary}`,
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (file !== null) activity.file = file;
      return activity;
    }
    case "Skill": {
      // input = { skill: "name", args?: "..." }（claude 2.1.220 実測）。
      // 展開済みスキル本文は後続の isMeta 行から command として後付けされる。
      const skill = nonEmpty(str(input["skill"]));
      const argsCap = cap(str(input["args"]), MAX_DESCRIPTION_CHARACTERS);
      const activity: ToolActivity = {
        id,
        name,
        label: skill === null ? "実行済み Skill" : `実行済み スキル ${skill}`,
        commandTruncated: false,
        descriptionTruncated: argsCap.truncated,
      };
      if (argsCap.value !== null) activity.description = argsCap.value;
      return activity;
    }
    case "SendUserFile": {
      // Claude Code が成果物（PDF 等）を利用者へ渡すツール。input = { files: [abs], caption?, display? }。
      // iOS はこのカードをダウンロード導線にする（file-download）。
      const files = Array.isArray(input["files"])
        ? (input["files"] as unknown[]).filter((f): f is string => typeof f === "string" && f.length > 0)
        : [];
      const captionCap = cap(str(input["caption"]), MAX_DESCRIPTION_CHARACTERS);
      const first = files[0] ?? null;
      const summary = first === null
        ? null
        : files.length > 1
          ? `${displayPath(first, name)} ほか${files.length - 1}件`
          : displayPath(first, name);
      const activity: ToolActivity = {
        id,
        name,
        label: summary === null ? "ファイルを送信" : `ファイルを送信 ${summary}`,
        commandTruncated: false,
        descriptionTruncated: captionCap.truncated,
      };
      if (first !== null) activity.file = first;
      if (files.length > 0) activity.files = files;
      if (captionCap.value !== null) activity.description = captionCap.value;
      return activity;
    }
    case "Artifact": {
      // Claude Code の Artifact ツール（`/design` のキャンバスや共有ページの公開, Week 34）。
      // input = { file_path?, title?, description?, favicon?, url?（更新時）, action?（list/read 等） }。
      // 公開 URL は tool_result（`Published <path> at https://claude.ai/code/artifact/<id>`）から後付けする。
      const action = nonEmpty(str(input["action"]));
      const title = nonEmpty(str(input["title"]));
      const filePath = nonEmpty(str(input["file_path"]));
      const descriptionCap = cap(str(input["description"]), MAX_DESCRIPTION_CHARACTERS);
      const subject = title ?? (filePath !== null ? displayPath(filePath, name) : null);
      const label = action !== null && action !== "publish"
        ? `Artifact ${action}`
        : subject === null ? "Artifact を公開" : `Artifact を公開 ${subject}`;
      const activity: ToolActivity = {
        id,
        name,
        label,
        commandTruncated: false,
        descriptionTruncated: descriptionCap.truncated,
      };
      if (filePath !== null) activity.file = filePath;
      if (descriptionCap.value !== null) activity.description = descriptionCap.value;
      // 公開（action 無し / publish）だけ URL を載せる。read / comments / upload_asset 等は入力に url を
      // 取るが「開く」導線にしない（カードは公開操作だけ）。
      const url = nonEmpty(str(input["url"]));
      if ((action === null || action === "publish") && url !== null && /^https:\/\/claude\.ai\//.test(url)) {
        activity.url = url;
      }
      return activity;
    }
    case "TodoWrite": {
      const todos = extractTodos(input["todos"]);
      const activity: ToolActivity = {
        id,
        name,
        label: "Todoを更新しました",
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (todos !== null) activity.todos = todos;
      return activity;
    }
    default: {
      const file = filePath(input);
      const activity: ToolActivity = {
        id,
        name,
        label: `実行済み ${displayPath(file, name)}`,
        commandTruncated: false,
        descriptionTruncated: false,
      };
      if (file !== null) activity.file = file;
      return activity;
    }
  }
}

function filePath(input: Record<string, unknown>): string | null {
  for (const key of ["file_path", "path", "notebook_path"]) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** TodoWrite の todos 入力（`[{content, status, activeForm}]`）をチェックリストへ落とす。 */
function extractTodos(value: unknown): ToolActivityTodo[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const capped: ToolActivityTodo[] = [];
  for (const item of value.slice(0, MAX_TODO_ITEMS)) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const content = rec["content"];
    if (typeof content !== "string" || !content) continue;
    const status = typeof rec["status"] === "string" ? rec["status"] : "pending";
    capped.push({ content: cap(content, MAX_TODO_CONTENT_CHARACTERS).value ?? content, status });
  }
  return capped.length === 0 ? null : capped;
}

function displayPath(p: string | null, fallback: string): string {
  if (!p) return fallback;
  const base = path.basename(p);
  return base.length === 0 ? p : base;
}

function nonEmpty(text: string | null): string | null {
  const trimmed = (text ?? "").trim();
  return trimmed.length === 0 ? null : trimmed;
}

function commandPrefix(command: string | null): string | null {
  const trimmed = nonEmpty(command);
  if (trimmed === null) return null;
  return trimmed.length > 80 ? trimmed.slice(0, 80) + "..." : trimmed;
}

function cap(text: string | null, limit: number): { value: string | null; truncated: boolean } {
  if (text === null) return { value: null, truncated: false };
  if (text.length <= limit) return { value: text, truncated: false };
  return { value: text.slice(0, limit), truncated: true };
}

function lineDelta(oldText: string | null, newText: string | null): { added: number; removed: number } {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const oldCounts = new Map<string, number>();
  for (const line of oldLines) oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  let unchanged = 0;
  for (const line of newLines) {
    const count = oldCounts.get(line);
    if (count !== undefined && count > 0) {
      oldCounts.set(line, count - 1);
      unchanged += 1;
    }
  }
  return {
    added: Math.max(0, newLines.length - unchanged),
    removed: Math.max(0, oldLines.length - unchanged),
  };
}

function splitLines(text: string | null): string[] {
  if (!text) return [];
  return text.split("\n");
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** AskUserQuestion の tool_use 入力から、質問本文と選択肢だけを抽出する（他 tool の input は読まない）。 */
function extractQuestionPrompts(
  content: unknown,
  fallbackId: string | null,
): { id: string; questions: QuestionPromptQuestion[] }[] {
  if (!Array.isArray(content)) return [];
  const prompts: { id: string; questions: QuestionPromptQuestion[] }[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_use" || rec["name"] !== "AskUserQuestion") continue;
    const input = rec["input"];
    if (typeof input !== "object" || input === null) continue;
    const rawQuestions = (input as Record<string, unknown>)["questions"];
    if (!Array.isArray(rawQuestions)) continue;
    const questions: QuestionPromptQuestion[] = [];
    for (const raw of rawQuestions) {
      if (typeof raw !== "object" || raw === null) continue;
      const q = decodeQuestionPromptQuestion(raw as Record<string, unknown>);
      if (q !== null) questions.push(q);
    }
    if (questions.length === 0) continue;
    const id =
      (typeof rec["id"] === "string" ? rec["id"] : null) ??
      fallbackId ??
      `ask-user-question-${prompts.length + 1}`;
    prompts.push({ id, questions });
  }
  return prompts;
}

/**
 * AskUserQuestion の tool_input（`{questions:[...]}`）から設問を抽出する（PreToolUse hook 用）。
 * transcript の tool_use ブロックと同じデコーダを共有する（表示仕様の単一情報源）。
 * 解釈できる設問が 1 件も無ければ空配列。
 */
export function questionsFromToolInput(toolInput: Record<string, unknown>): QuestionPromptQuestion[] {
  const rawQuestions = toolInput["questions"];
  if (!Array.isArray(rawQuestions)) return [];
  const questions: QuestionPromptQuestion[] = [];
  for (const raw of rawQuestions) {
    if (typeof raw !== "object" || raw === null) continue;
    const q = decodeQuestionPromptQuestion(raw as Record<string, unknown>);
    if (q !== null) questions.push(q);
  }
  return questions;
}

function decodeQuestionPromptQuestion(raw: Record<string, unknown>): QuestionPromptQuestion | null {
  const question = raw["question"];
  if (typeof question !== "string") return null;
  const header = typeof raw["header"] === "string" ? raw["header"] : "";
  const multiSelect = raw["multiSelect"] === true;
  const options: QuestionOption[] = [];
  if (Array.isArray(raw["options"])) {
    for (const rawOption of raw["options"] as unknown[]) {
      if (typeof rawOption !== "object" || rawOption === null) continue;
      const rec = rawOption as Record<string, unknown>;
      const label = rec["label"];
      if (typeof label !== "string") continue;
      const preview = rec["preview"];
      options.push({
        label,
        description: typeof rec["description"] === "string" ? rec["description"] : "",
        ...(typeof preview === "string" && preview.length > 0 ? { preview } : {}),
      });
    }
  }
  return { header, question, multiSelect, options };
}

/** Artifact ツールの tool_result から公開 URL を拾う（`https://claude.ai/code/artifact/<id>` 等）。 */
const ARTIFACT_URL_PATTERN = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+/;

function extractArtifactResults(content: unknown): { toolUseId: string; url: string }[] {
  if (!Array.isArray(content)) return [];
  const out: { toolUseId: string; url: string }[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_result" || typeof rec["tool_use_id"] !== "string") continue;
    const text = toolResultPlainText(rec["content"]);
    if (!text.includes("claude.ai/")) continue;
    const match = ARTIFACT_URL_PATTERN.exec(text);
    if (match !== null) out.push({ toolUseId: rec["tool_use_id"], url: match[0] });
  }
  return out;
}

function extractReviewCardResults(content: unknown): { toolUseId: string; deckId: string }[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: unknown) => {
    if (typeof block !== "object" || block === null) return [];
    const rec = block as Record<string, unknown>;
    const toolUseId = rec["tool_use_id"];
    if (rec["type"] !== "tool_result" || rec["is_error"] === true || typeof toolUseId !== "string") return [];
    const deckId = reviewCardPutDeckID(toolResultPlainText(rec["content"]));
    return deckId === undefined ? [] : [{ toolUseId, deckId }];
  });
}

/**
 * 拒否 / 中断で終わった tool_result を拾う（tool-denial）。Claude Code は tool_result を運ぶ user 行の
 * top-level に `toolDenialKind` を書く（2.1.283 以降の実 transcript で確認）。成功した結果と同じ行に
 * 混ざっても誤って印を付けないよう、`is_error` の付いたブロックだけを対象にする。
 */
function extractToolDenials(kind: unknown, content: unknown): { toolUseId: string; kind: ToolDenialKind }[] {
  if (!isToolDenialKind(kind) || !Array.isArray(content)) return [];
  const out: { toolUseId: string; kind: ToolDenialKind }[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_result" || rec["is_error"] !== true) continue;
    const toolUseId = rec["tool_use_id"];
    if (typeof toolUseId !== "string") continue;
    // Esc で実行中の呼び出しを停止したとき、Claude Code は user-rejected の本文に訂正文を付ける。
    const resultKind = kind === "user-rejected" && toolResultPlainText(rec["content"]).includes(
      "Correction to the text above: this call was stopped while running",
    ) ? "interrupted" : kind;
    out.push({ toolUseId, kind: resultKind });
  }
  return out;
}

/** tool_result の content（文字列 / text ブロック配列）を平文へ。 */
function toolResultPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const rec = block as Record<string, unknown>;
      return rec["type"] === "text" && typeof rec["text"] === "string" ? rec["text"] : "";
    })
    .join("\n");
}

function extractToolResultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_result") continue;
    if (typeof rec["tool_use_id"] === "string") ids.push(rec["tool_use_id"]);
  }
  return ids;
}
