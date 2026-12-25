// Codex MCP の操作結果。接続失敗・操作失敗・成功（結果未確認を含む）を分け、
// chat の全体エラー注記ではなく、詳細を開ける tool_activity にする。

import { createHash } from "node:crypto";
import type { ToolActivity } from "../protocol.js";
import { compareVersions } from "./codexAppServer.js";
import { codexRefusalFromText, refusedActivity } from "./codexAutoReview.js";

const DETAIL_LIMIT = 8_000;
const PERSISTENCE_ERROR_MARKER = "\n... MCP error truncated for persistence ...\n";
const PERSISTENCE_ERROR_LIMIT_BYTES = 64 * 1024;
const PERSISTENCE_MARKER_BYTES = Buffer.byteLength(PERSISTENCE_ERROR_MARKER);
const PERSISTENCE_CONTENT_BYTES = PERSISTENCE_ERROR_LIMIT_BYTES - PERSISTENCE_MARKER_BYTES;
const PERSISTENCE_HEAD_BYTES = Math.floor(PERSISTENCE_CONTENT_BYTES / 2);
const PERSISTENCE_TAIL_BYTES = PERSISTENCE_CONTENT_BYTES - PERSISTENCE_HEAD_BYTES;
const MAX_UTF8_BOUNDARY_ROUNDING = 3;

export interface PaginatedMcpHistory {
  usesMcpPersistenceLimits: boolean;
}

export function paginatedMcpHistory(historyMode: unknown, creationVersion: unknown): PaginatedMcpHistory | undefined {
  if (historyMode !== "paginated") return undefined;
  // cli_version は作成時の版。更新後の追記も混じり得るが、古い null だけでは省略と判定できない。
  const version = typeof creationVersion === "string"
    ? /^(\d+\.\d+\.\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/u.exec(creationVersion) : null;
  if (version?.[1] === undefined) return { usesMcpPersistenceLimits: false };
  const comparison = compareVersions(version[1], "0.177.0");
  return { usesMcpPersistenceLimits: comparison > 0 || (comparison === 0 && version[2] === undefined) };
}

export function codexMcpItemActivity(
  item: Record<string, unknown>, history?: PaginatedMcpHistory,
): ToolActivity | null {
  if (item["type"] !== "mcpToolCall") return null;
  const status = item["status"];
  if (status !== "completed" && status !== "failed") return null;
  const error = record(item["error"]);
  const message = error?.["message"];
  const transportError = string(message);
  // 保存時の印があれば作成版が古くても、アップグレード後に書かれたエラーと判断できる。
  const markerIndex = history !== undefined && typeof message === "string"
    ? persistenceErrorMarkerIndex(message) : -1;
  const middleTruncatedError = markerIndex >= 0 && typeof message === "string"
    ? clipErrorMiddle(message.slice(0, markerIndex).trimStart(),
      message.slice(markerIndex + PERSISTENCE_ERROR_MARKER.length).trimEnd(),
      PERSISTENCE_ERROR_MARKER)
    : history?.usesMcpPersistenceLimits === true && transportError !== null
      ? clipLongError(transportError) : null;
  const activity = mcpActivity(item["id"], item["server"], item["tool"], item["arguments"], item["result"],
    transportError, status === "failed", {
      argumentsMissingFromHistory: history?.usesMcpPersistenceLimits === true && item["arguments"] === null,
      middleTruncatedError,
    });
  if (activity !== null && activity.descriptionTruncated && transportError !== null && typeof message === "string") {
    activity.mcpErrorFingerprint = errorFingerprint(message);
  }
  return activity;
}

function errorFingerprint(message: string): string {
  const bytes = Buffer.from(message);
  const hash = createHash("sha256");
  if (bytes.length <= PERSISTENCE_ERROR_LIMIT_BYTES) {
    return hash.update(bytes).digest("hex");
  }
  // Codex の truncate_middle_with_marker と同じバイト列をハッシュし、保存済み本文と照合する。
  let headEnd = PERSISTENCE_HEAD_BYTES;
  let tailStart = bytes.length - PERSISTENCE_TAIL_BYTES;
  // Codex は UTF-8 文字の途中を切らず、先頭側は切り下げ、末尾側は切り上げる。
  while ((bytes.readUInt8(headEnd) & 0xc0) === 0x80) headEnd--;
  while ((bytes.readUInt8(tailStart) & 0xc0) === 0x80) tailStart++;
  return hash.update(bytes.subarray(0, headEnd)).update(PERSISTENCE_ERROR_MARKER)
    .update(bytes.subarray(tailStart)).digest("hex");
}

function persistenceErrorMarkerIndex(message: string): number {
  if (!message.includes(PERSISTENCE_ERROR_MARKER)) return -1;
  // 保存された左右の長さは、割り当てたバイト上限から UTF-8 の境界調整分だけ短くなり得る。
  // この範囲を使い、本文にたまたま含まれる短い行を保存時の印と混同しない。
  const bytes = Buffer.from(message);
  if (bytes.length < PERSISTENCE_ERROR_LIMIT_BYTES - 2 * MAX_UTF8_BOUNDARY_ROUNDING ||
      bytes.length > PERSISTENCE_ERROR_LIMIT_BYTES) return -1;
  const offset = bytes.indexOf(PERSISTENCE_ERROR_MARKER, PERSISTENCE_HEAD_BYTES - MAX_UTF8_BOUNDARY_ROUNDING);
  if (offset < 0 || offset > PERSISTENCE_HEAD_BYTES) return -1;
  const tailBytes = bytes.length - offset - PERSISTENCE_MARKER_BYTES;
  if (tailBytes < PERSISTENCE_TAIL_BYTES - MAX_UTF8_BOUNDARY_ROUNDING || tailBytes > PERSISTENCE_TAIL_BYTES) return -1;
  return bytes.subarray(0, offset).toString("utf8").length;
}

export function codexRolloutMcpActivity(
  payload: Record<string, unknown>, history?: PaginatedMcpHistory,
): ToolActivity | null {
  if (payload["type"] === "item_completed") {
    const item = record(payload["item"]);
    return item?.["type"] === "McpToolCall" ? codexMcpItemActivity({ ...item, type: "mcpToolCall" }, history) : null;
  }
  if (payload["type"] !== "mcp_tool_call_end") return null;
  const result = record(payload["result"]);
  if (result === null) return null;
  const invocation = record(payload["invocation"]);
  const toolResult = record(result["Ok"]);
  const error = string(result["Err"]);
  // 未知の result を成功扱いしない。
  if (toolResult === null && error === null) return null;
  return mcpActivity(payload["call_id"], invocation?.["server"], invocation?.["tool"], invocation?.["arguments"],
    toolResult, error, toolResult?.["isError"] === true || toolResult?.["is_error"] === true);
}

function clipLongError(message: string): string | null {
  const characters = [...message];
  if (characters.length <= DETAIL_LIMIT) return null;
  const marker = "\n…\n";
  const budget = DETAIL_LIMIT - marker.length;
  const headLimit = Math.floor(budget / 2);
  return characters.slice(0, headLimit).join("") + marker + characters.slice(-(budget - headLimit)).join("");
}

function clipErrorMiddle(prefix: string, suffix: string, marker: string): string {
  const head = [...prefix];
  const tail = [...suffix];
  const budget = DETAIL_LIMIT - marker.length;
  // 短い側に余りがあれば長い側に回し、保存時の印と両端を残す。
  const headLimit = Math.min(head.length, Math.max(Math.floor(budget / 2), budget - tail.length));
  const tailStart = Math.max(0, tail.length - (budget - headLimit));
  return head.slice(0, headLimit).join("") + marker + tail.slice(tailStart).join("");
}

function mcpActivity(
  idValue: unknown, server: unknown, tool: unknown, args: unknown, result: unknown,
  transportError: string | null, failed: boolean,
  history?: { argumentsMissingFromHistory: boolean; middleTruncatedError: string | null },
): ToolActivity | null {
  const id = string(idValue);
  if (id === null) return null;
  const toolResult = record(result);
  // 結果を欠く成功通知は詳細の差し替えに使わない。本文を含まない実際の結果や失敗は配信する。
  if (transportError === null && !failed && (toolResult === null || Object.keys(toolResult).length === 0)) return null;
  const parsed = mcpToolResultOutcome(toolResult);
  const toolFailed = failed || toolResult?.["isError"] === true || toolResult?.["is_error"] === true;
  const outcome: ToolActivity["outcome"] = transportError !== null ? "connection_failed"
    : parsed.unverified ? "unverified" : toolFailed ? "failed" : "completed";
  const operation = string(record(args)?.["command"]);
  const label = `${clip(string(server) ?? "不明", 80)} / ${clip(string(tool) ?? "不明", 80)}` +
    (operation === null ? "" : ` · ${clip(operation, 80)}`);
  const command = args === undefined || args === null ? undefined : JSON.stringify(args, null, 2);
  const detail = transportError ?? parsed.detail;
  const middleTruncatedError = history?.middleTruncatedError ?? null;
  const activity: ToolActivity = {
    // live / rollout の同じ call_id は同じ id。コマンドカードの id 空間と分ける。
    id: `mcp-${id}`, name: "MCP", label,
    outcome,
    ...(command === undefined ? {} : { command: clip(command, DETAIL_LIMIT) }),
    commandTruncated: [...(command ?? "")].length > DETAIL_LIMIT,
    ...(detail === null ? {} : { description: middleTruncatedError ?? clip(detail, DETAIL_LIMIT) }),
    descriptionTruncated: middleTruncatedError !== null || [...(detail ?? "")].length > DETAIL_LIMIT,
    ...(history?.argumentsMissingFromHistory === true ? { mcpArgumentsMissingFromHistory: true } : {}),
    ...(middleTruncatedError === null ? {} : { mcpErrorMiddleTruncated: true }),
  };
  // 断られた操作（自動レビュー・利用者）も、エラーとして届く。
  const refusal = transportError === null ? null : codexRefusalFromText(transportError);
  return refusal === null ? activity : refusedActivity(activity, refusal);
}

/**
 * 本文の success / error はツール固有の任意データなので、通常の成否判定には使わない。
 * 実測した「操作成功・検証未完了」だけを中立の状態に分け、他は上位 status / isError に従う。
 */
function mcpToolResultOutcome(result: Record<string, unknown> | null): { unverified: boolean; detail: string | null } {
  const parts = Array.isArray(result?.["content"]) ? result["content"].flatMap((entry: unknown) => {
    const text = string(typeof entry === "string" ? entry : record(entry)?.["text"]);
    return text === null ? [] : [text];
  }) : [];
  const text = parts.length > 0 ? parts.join("\n") : null;
  let body = record(result?.["structuredContent"]) ?? record(result?.["structured_content"]);
  if (body === null && text?.trim().startsWith("{")) {
    try { body = record(JSON.parse(text)); } catch { /* 通常のテキストはそのまま応答として使う。 */ }
  }
  const error = body?.["error"];
  const hasError = error !== undefined && error !== null && error !== false && error !== "" && error !== 0;
  const detail = string(error) ?? string(record(error)?.["message"]) ?? string(body?.["message"]) ?? string(body?.["reason"]);
  const hint = string(body?.["hint"]);
  return {
    unverified: body?.["success"] === true && body["verified"] === false && !hasError,
    detail: detail === null ? hint ?? text : hint === null || detail.includes(hint) ? detail : `${detail} — ${hint}`,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function clip(value: string, limit: number): string {
  return [...value].slice(0, limit).join("");
}
