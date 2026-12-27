// historyPage.ts
// tailii (TS host) — 会話履歴のページ取得（history-page）。
//
// 会話を初めて開く（iOS にキャッシュが無い）ときは全履歴を頭から流さず、最新の数行を先に返し、
// 残りは新しい順にページで返す。キャッシュより古い過去を遡るときも同じページを使う。
// ページの中身は全履歴の再送と同じ ChatTailController の出力（本文・ツール・画像・stream 別名）を、
// 表示 1 行ぶんの単位で切り出したもの。順序はページ内では古い順（iOS はそのまま先頭へ足す）。

import type { ControlMessage } from "../protocol.js";
import { encodeControlMessage, escapeLineSeparators } from "../protocol/encode.js";
import type { CodexReasoningHistory } from "../codex/codexNativeTurnController.js";
import { isCodexRolloutFallbackIdentity, type CodexReasoningSummaryMessage } from "../codex/codexReasoningSummary.js";

/** App Server の確定要約で rollout を補う。共通 ID の順序は rollout から引き継ぐ。 */
export function mergeCodexReasoningHistory(
  rollout: readonly ControlMessage[], history: CodexReasoningHistory,
): ControlMessage[] {
  const rolloutTurnIds = new Set<string>();
  const rolloutUnstableTurnIds = new Set<string>();
  const rolloutIds = new Set<string>();
  for (const event of rollout) {
    if (event.type !== "codex_reasoning_summary") continue;
    rolloutTurnIds.add(event.turnId);
    rolloutIds.add(event.id);
    if (isCodexRolloutFallbackIdentity(event)) rolloutUnstableTurnIds.add(event.turnId);
  }
  const replacement = new Map<string, CodexReasoningSummaryMessage>();
  const byAnchor = new Map<string, CodexReasoningSummaryMessage[]>();
  const tail: CodexReasoningSummaryMessage[] = [];
  for (const row of history.reasoningHistory) {
    if (rolloutUnstableTurnIds.has(row.turnId) || (history.legacyReasoningTurnIds.has(row.turnId) && rolloutTurnIds.has(row.turnId))) continue;
    if (rolloutIds.has(row.id)) replacement.set(row.id, row);
    else if (row.beforeStreamId === undefined) tail.push(row);
    else {
      const rows = byAnchor.get(row.beforeStreamId) ?? [];
      rows.push(row);
      byAnchor.set(row.beforeStreamId, rows);
    }
  }
  const result: ControlMessage[] = [];
  for (const event of rollout) {
    const aliases = event.type === "chat_stream_alias" ? [event.streamId, ...event.aliasStreamIds]
      : event.type === "chat_output" ? [event.streamId] : event.type === "tool_activity" ? [event.activity.id] : [];
    for (const alias of aliases) {
      const rows = byAnchor.get(alias);
      if (rows === undefined) continue;
      result.push(...rows);
      byAnchor.delete(alias);
    }
    const row = event.type === "codex_reasoning_summary" ? replacement.get(event.id) : undefined;
    result.push(row === undefined ? event : { ...row, beforeStreamId: undefined });
  }
  for (const rows of byAnchor.values()) result.push(...rows);
  result.push(...tail);
  return result;
}

/** ページ応答 1 通のエンコード後サイズ上限（Web 側の HEIC→PNG 展開後でも 16 MiB 未満に収める余裕値）。 */
export const MAX_HISTORY_PAGE_BYTES = 6 * 1024 * 1024;

/** `history_page_response` 外枠 JSON の既定見積もりバイト数（`envelopeOverheadBytes` 未指定時のフォールバック）。 */
const HISTORY_PAGE_ENVELOPE_OVERHEAD_BYTES = 256;

/**
 * 実際の `id`・`hostNowMs`・`anchorMissing` を含む空 `history_page_response` を
 * 実配送と同じエンコーダー（`escapeLineSeparators` 含む）で計測し、
 * 長い ID や U+2028 / U+2029 を含む ID でも `maxBytes` 超過を防ぐ。
 */
export function measureHistoryPageResponseOverheadBytes(
  id: string,
  hostNowMs: number,
  anchorMissing = false,
): number {
  const emptyResponse = encodeControlMessage({
    type: "history_page_response",
    v: 99,
    id,
    lines: [],
    hasMore: false,
    hostNowMs,
    ...(anchorMissing ? { anchorMissing: true } : {}),
  });
  return Buffer.byteLength(emptyResponse, "utf8") + 1;
}

export interface TrimmedHistoryPage {
  events: ControlMessage[];
  lines: string[];
  hasMore: boolean;
  failed: boolean;
}

export interface TrimHistoryPageOptions {
  /** 単一ユニットが maxBytes を超える場合、識別子・アンカー・状態属性を維持した省略ユニットへ変換して継続可能にする。 */
  omitOversizedUnit?: boolean;
}

function isHistoryStateMarker(event: ControlMessage): boolean {
  return event.type === "chat_output" && event.streamId.startsWith("pc:");
}

function encodedLineArrayEntryBytes(line: string): number {
  return Buffer.byteLength(escapeLineSeparators(JSON.stringify(line)), "utf8") + 1;
}

const OMITTED_PAGE_CHAT_TEXT = "（この発言は表示上限 16 MB を超えるため省略しました）";
const OMITTED_PAGE_TOOL_DESCRIPTION = "（このツール出力は表示上限 16 MB を超えるため省略しました）";

function omitOversizedPageEvent(event: ControlMessage): ControlMessage | null {
  if (event.type === "chat_output") {
    return {
      ...event,
      text: OMITTED_PAGE_CHAT_TEXT,
    };
  }
  if (event.type === "tool_activity") {
    const a = event.activity;
    const safeLabel = a.label.length > 256 ? `${a.label.slice(0, 256)}…` : a.label;
    return {
      ...event,
      activity: {
        id: a.id,
        name: a.name,
        label: safeLabel,
        description: OMITTED_PAGE_TOOL_DESCRIPTION,
        commandTruncated: a.commandTruncated || a.command !== undefined,
        descriptionTruncated: true,
        ...(a.denial !== undefined ? { denial: a.denial } : {}),
        ...(a.outcome !== undefined ? { outcome: a.outcome } : {}),
        ...(a.autoReview !== undefined ? { autoReview: a.autoReview } : {}),
        ...(a.reviewDeckId !== undefined ? { reviewDeckId: a.reviewDeckId } : {}),
      },
    };
  }
  if (event.type === "codex_reasoning_summary") {
    return {
      ...event,
      paragraphs: ["（推論要約は表示上限を超えるため省略しました）"],
    };
  }
  if (event.type === "chat_stream_alias") {
    return event;
  }
  return null;
}

/**
 * エンコード済み `history_page_response` が上限バイト数を超える場合、末尾の `pc:*` 状態マーカーは
 * 保護しつつ、継続取得可能な原子ユニット単位（本文＋別名＋添付画像、またはツール元カード＋画像＋後着更新）で
 * 先頭（古い側）から削って上限内に収め、`hasMore = true` とする。
 * アンカーを持つ本体ユニットが 1 件も上限に収まらない場合は、
 * `options.omitOversizedUnit` が真なら最新ユニットを識別子・状態属性保持の省略表現へ変換し、
 * 偽なら `failed: true` を返す。
 */
export function trimHistoryPageLinesToMaxBytes(
  events: readonly ControlMessage[],
  lines: readonly string[],
  hasMore: boolean,
  maxBytes = MAX_HISTORY_PAGE_BYTES,
  envelopeOverheadBytes = HISTORY_PAGE_ENVELOPE_OVERHEAD_BYTES,
  options?: TrimHistoryPageOptions,
): TrimmedHistoryPage {
  const count = Math.min(events.length, lines.length);
  const body: { event: ControlMessage; line: string; bytes: number }[] = [];
  const markers: { event: ControlMessage; line: string; bytes: number }[] = [];
  let totalBytes = envelopeOverheadBytes;
  for (let i = 0; i < count; i += 1) {
    const event = events[i]!;
    const line = lines[i]!;
    const bytes = encodedLineArrayEntryBytes(line);
    totalBytes += bytes;
    if (isHistoryStateMarker(event)) markers.push({ event, line, bytes });
    else body.push({ event, line, bytes });
  }
  if (totalBytes <= maxBytes) {
    return {
      events: events.slice(0, count),
      lines: lines.slice(0, count),
      hasMore,
      failed: false,
    };
  }
  if (body.length === 0) {
    return { events: [], lines: [], hasMore: false, failed: true };
  }
  let markerBytes = 0;
  for (const marker of markers) markerBytes += marker.bytes;

  type AtomicUnit = { indices: number[]; bytes: number; hasAnchor: boolean };
  const units: AtomicUnit[] = [];
  const textUnitByStreamId = new Map<string, AtomicUnit>();
  const toolUnitById = new Map<string, AtomicUnit>();
  let pendingAliases: number[] = [];
  let pendingAliasBytes = 0;
  let lastUnit: AtomicUnit | undefined;

  for (let i = 0; i < body.length; i += 1) {
    const entry = body[i]!;
    const event = entry.event;
    if (event.type === "chat_stream_alias") {
      pendingAliases.push(i);
      pendingAliasBytes += entry.bytes;
      continue;
    }
    if (event.type === "chat_output") {
      const existing = textUnitByStreamId.get(event.streamId);
      if (existing) {
        existing.indices.push(...pendingAliases, i);
        existing.bytes += pendingAliasBytes + entry.bytes;
        pendingAliases = [];
        pendingAliasBytes = 0;
        lastUnit = existing;
      } else {
        const unit: AtomicUnit = {
          indices: [...pendingAliases, i],
          bytes: pendingAliasBytes + entry.bytes,
          hasAnchor: true,
        };
        pendingAliases = [];
        pendingAliasBytes = 0;
        textUnitByStreamId.set(event.streamId, unit);
        units.push(unit);
        lastUnit = unit;
      }
      continue;
    }
    if (event.type === "codex_reasoning_summary") {
      const unit: AtomicUnit = {
        indices: [...pendingAliases, i],
        bytes: pendingAliasBytes + entry.bytes,
        hasAnchor: true,
      };
      pendingAliases = [];
      pendingAliasBytes = 0;
      units.push(unit);
      lastUnit = unit;
      continue;
    }
    if (event.type === "tool_activity") {
      const existing = toolUnitById.get(event.activity.id);
      if (existing) {
        existing.indices.push(...pendingAliases, i);
        existing.bytes += pendingAliasBytes + entry.bytes;
        pendingAliases = [];
        pendingAliasBytes = 0;
        lastUnit = existing;
      } else {
        const unit: AtomicUnit = {
          indices: [...pendingAliases, i],
          bytes: pendingAliasBytes + entry.bytes,
          hasAnchor: true,
        };
        pendingAliases = [];
        pendingAliasBytes = 0;
        toolUnitById.set(event.activity.id, unit);
        units.push(unit);
        lastUnit = unit;
      }
      continue;
    }
    if (event.type === "image_available") {
      if (lastUnit) {
        lastUnit.indices.push(i);
        lastUnit.bytes += entry.bytes;
      } else {
        const unit: AtomicUnit = { indices: [i], bytes: entry.bytes, hasAnchor: false };
        units.push(unit);
        lastUnit = unit;
      }
    }
  }

  let keptBodyBytes = 0;
  for (const unit of units) keptBodyBytes += unit.bytes;
  let uStart = 0;
  while (uStart < units.length && envelopeOverheadBytes + markerBytes + keptBodyBytes > maxBytes) {
    keptBodyBytes -= units[uStart]!.bytes;
    uStart += 1;
  }
  while (uStart < units.length && !units[uStart]!.hasAnchor) {
    keptBodyBytes -= units[uStart]!.bytes;
    uStart += 1;
  }
  if (uStart >= units.length) {
    if (options?.omitOversizedUnit === true) {
      // maxBytes 拡大後も単一ユニットが上限を超える場合は、最後のアンカー付きユニットを
      // 識別子・アンカー・状態属性を維持した省略表現へ変換してページ取得と遡りを継続させる。
      let targetUnitIndex = units.length - 1;
      while (targetUnitIndex >= 0 && !units[targetUnitIndex]!.hasAnchor) {
        targetUnitIndex -= 1;
      }
      if (targetUnitIndex >= 0) {
        const unit = units[targetUnitIndex]!;
        const omittedEvents: ControlMessage[] = [];
        const omittedLines: string[] = [];
        let omittedBytes = 0;
        for (const idx of unit.indices) {
          const orig = body[idx]!;
          const omitted = omitOversizedPageEvent(orig.event);
          if (omitted === null) continue;
          const omittedLine = encodeControlMessage(omitted);
          const entryBytes = encodedLineArrayEntryBytes(omittedLine);
          if (envelopeOverheadBytes + markerBytes + omittedBytes + entryBytes > maxBytes) continue;
          omittedEvents.push(omitted);
          omittedLines.push(omittedLine);
          omittedBytes += entryBytes;
        }
        const hasAnchorEvent = omittedEvents.some((ev) =>
          (ev.type === "chat_output" && !ev.streamId.startsWith("pc:"))
          || ev.type === "tool_activity"
          || ev.type === "codex_reasoning_summary",
        );
        if (hasAnchorEvent) {
          return {
            events: [...omittedEvents, ...markers.map((entry) => entry.event)],
            lines: [...omittedLines, ...markers.map((entry) => entry.line)],
            hasMore: hasMore || targetUnitIndex > 0,
            failed: false,
          };
        }
      }
    }
    return { events: [], lines: [], hasMore: false, failed: true };
  }
  const keptIndices: number[] = [];
  for (let u = uStart; u < units.length; u += 1) {
    keptIndices.push(...units[u]!.indices);
  }
  keptIndices.sort((a, b) => a - b);
  return {
    events: [...keptIndices.map((idx) => body[idx]!.event), ...markers.map((entry) => entry.event)],
    lines: [...keptIndices.map((idx) => body[idx]!.line), ...markers.map((entry) => entry.line)],
    hasMore: true,
    failed: false,
  };
}

/** ページの終端（この行より前を返す）。どちらも無ければ最新のページ。 */
export interface HistoryPageAnchor {
  streamId?: string;
  toolId?: string;
}

export interface HistoryPageSlice {
  events: ControlMessage[];
  /** これより古い行がまだある。 */
  hasMore: boolean;
  /** 終端の行が見つかった（最新のページは常に true）。 */
  anchorFound: boolean;
}

/** ページに載せる型（表示の行と、その位置合わせに要るものだけ）。 */
function isPageEvent(event: ControlMessage): boolean {
  switch (event.type) {
    case "chat_output":
      // pc:* は履歴境界・現在モデル等のマーカー。過去のページで現在値を上書きさせない。
      return !event.streamId.startsWith("pc:");
    case "chat_stream_alias":
    case "tool_activity":
    case "image_available":
      return true;
    case "codex_reasoning_summary":
      return event.state === "complete" && event.paragraphs.length > 0;
    default:
      return false;
  }
}

/**
 * 全履歴の出力列から、`anchor` より前の最後の `limit` 行ぶんを切り出す。
 *
 * 行の数え方は iOS の表示に合わせる: 本文（chat_output）は streamId ごとに 1 行、連続する
 * ツール実行（tool_activity）はまとめて 1 行。stream 別名と画像は直後 / 直前の行に付ける。
 * 既出 id の tool_activity（後着の内容更新）は新しい行にしない。
 * `anchor` が見つからなければ空（それより古い行は返せない）。
 */
export function sliceHistoryPage(
  all: readonly ControlMessage[],
  anchor: HistoryPageAnchor | null,
  limit: number,
): HistoryPageSlice {
  const events: ControlMessage[] = [];
  const reasoningPositions = new Map<string, number>();
  for (const event of all) {
    if (!isPageEvent(event)) continue;
    if (event.type === "codex_reasoning_summary") {
      const position = reasoningPositions.get(event.id);
      if (position !== undefined) {
        events[position] = event;
        continue;
      }
      reasoningPositions.set(event.id, events.length);
    }
    events.push(event);
  }
  let end = events.length;
  if (anchor !== null && (anchor.streamId !== undefined || anchor.toolId !== undefined)) {
    const anchorStreams = anchor.streamId === undefined ? null : streamGroup(events, anchor.streamId);
    end = events.findIndex((event) =>
      (anchorStreams !== null && event.type === "chat_output" && anchorStreams.has(event.streamId)) ||
      (anchor.streamId !== undefined && event.type === "codex_reasoning_summary" && event.id === anchor.streamId) ||
      (anchor.toolId !== undefined && event.type === "tool_activity" && event.activity.id === anchor.toolId));
    if (end < 0) return { events: [], hasMore: false, anchorFound: false };
    // 終端の行の直前に連なる stream 別名はその行のもの（前のページへ入れない）。
    while (end > 0 && events[end - 1]!.type === "chat_stream_alias") end -= 1;
  }

  // 行の開始位置（直前に連なる stream 別名を含める）を古い順に集める。
  const rowStarts: number[] = [];
  const seenTools = new Set<string>();
  let previousRowKind: "text" | "tool" | "reasoning" | null = null;
  let previousStreamId: string | null = null;
  let aliasRunStart: number | null = null;
  for (let index = 0; index < end; index += 1) {
    const event = events[index]!;
    if (event.type === "chat_stream_alias") {
      aliasRunStart ??= index;
      continue;
    }
    let startsRow = false;
    if (event.type === "chat_output") {
      startsRow = previousRowKind !== "text" || event.streamId !== previousStreamId;
      previousRowKind = "text";
      previousStreamId = event.streamId;
    } else if (event.type === "codex_reasoning_summary") {
      startsRow = true;
      previousRowKind = "reasoning";
      previousStreamId = null;
    } else if (event.type === "tool_activity") {
      const isNewTool = !seenTools.has(event.activity.id);
      seenTools.add(event.activity.id);
      if (isNewTool) {
        startsRow = previousRowKind !== "tool";
        previousRowKind = "tool";
        previousStreamId = null;
      }
    }
    if (startsRow) rowStarts.push(aliasRunStart ?? index);
    aliasRunStart = null;
  }

  const take = Math.max(1, Math.floor(limit));
  const firstRow = Math.max(0, rowStarts.length - take);
  const start = rowStarts.length === 0 ? end : rowStarts[firstRow]!;
  // ツールの内容更新（同じ id の後着）は元のカードと同じページで渡す: 元がこれより前のページにある更新は
  // 載せず（iOS が更新の位置に新しいカードを作る）、元がこのページにあるツールは終端より後の最終内容を添える。
  const firstToolIndex = new Map<string, number>();
  const lastToolIndex = new Map<string, number>();
  events.forEach((event, index) => {
    if (event.type !== "tool_activity") return;
    if (!firstToolIndex.has(event.activity.id)) firstToolIndex.set(event.activity.id, index);
    lastToolIndex.set(event.activity.id, index);
  });
  const page = events.slice(start, end).filter((event) =>
    event.type !== "tool_activity" || firstToolIndex.get(event.activity.id)! >= start);
  for (const [id, first] of firstToolIndex) {
    const last = lastToolIndex.get(id)!;
    if (first >= start && first < end && last >= end) page.push(events[last]!);
  }
  // 最新のページには現在値のマーカー（モデル・コンテキスト量・effort 等）の最後の値を添える。続きの購読は
  // 差分なので、その範囲に assistant 行が無ければマーカーが届かず、ヘッダが空のままになる。
  if (anchor === null) page.push(...latestStateMarkers(all));
  return { events: page, hasMore: firstRow > 0, anchorFound: true };
}

/** 履歴境界以外の `pc:*` マーカーごとの最後の値（現在の状態）。 */
function latestStateMarkers(all: readonly ControlMessage[]): ControlMessage[] {
  const latest = new Map<string, ControlMessage>();
  for (const event of all) {
    if (event.type !== "chat_output" || !event.streamId.startsWith("pc:") ||
      event.streamId.startsWith("pc:history-")) continue;
    latest.delete(event.streamId);
    latest.set(event.streamId, event);
  }
  return [...latest.values()];
}

/** `streamId` と stream 別名（chat_stream_alias）で同一視される streamId の集合。 */
function streamGroup(events: readonly ControlMessage[], streamId: string): Set<string> {
  const group = new Set([streamId]);
  for (const event of events) {
    if (event.type !== "chat_stream_alias") continue;
    const ids = [event.streamId, ...event.aliasStreamIds];
    if (ids.some((id) => group.has(id))) for (const id of ids) group.add(id);
  }
  return group;
}
