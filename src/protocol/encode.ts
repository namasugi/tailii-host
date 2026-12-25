// protocol/encode.ts
// ControlMessage → canonical NDJSON 1 行のエンコード（キー辞書順 = golden 安定）。

import { PROTOCOL_LEGACY, type ControlMessage } from "./messages.js";
import type { Raw } from "./common.js";

/** `ControlMessage` を canonical NDJSON 1 行（改行なし）へエンコードする。 */
export function encodeControlMessage(message: ControlMessage): string {
  return escapeLineSeparators(JSON.stringify(canonicalize(wireObject(message))));
}

/**
 * JSON の文字列の中の U+2028 / U+2029 を `\u2028` / `\u2029` に直す（JSON として同じ値）。
 * JSON.stringify はこの 2 文字をそのまま出すが、`node:readline` で行を読む旧 engine はこの文字でも行を割る。
 */
export function escapeLineSeparators(line: string): string {
  return line.replace(/[\u2028\u2029]/g, (char) => (char === "\u2028" ? "\\u2028" : "\\u2029"));
}

/** 型ごとの wire オブジェクトを組み立てる（v0 は v キーを持たない）。 */
export function wireObject(message: ControlMessage): Raw {
  const out: Raw = {};
  for (const [key, value] of Object.entries(message)) {
    if (key === "v" || key === "activity" || key === "node" || value === undefined) continue;
    out[key] = value;
  }
  if (message.v !== PROTOCOL_LEGACY) out["v"] = message.v;

  if (message.type === "tool_activity" || message.type === "session_tool_activity") {
    const activity = message.activity;
    out["id"] = activity.id;
    out["name"] = activity.name;
    out["label"] = activity.label;
    if (activity.file !== undefined) out["file"] = activity.file;
    if (activity.addedLines !== undefined) out["addedLines"] = activity.addedLines;
    if (activity.removedLines !== undefined) out["removedLines"] = activity.removedLines;
    if (activity.diff !== undefined) {
      const diff: Raw = {
        oldStringTruncated: activity.diff.oldStringTruncated,
        newStringTruncated: activity.diff.newStringTruncated,
      };
      if (activity.diff.oldString !== undefined) diff["oldString"] = activity.diff.oldString;
      if (activity.diff.newString !== undefined) diff["newString"] = activity.diff.newString;
      out["diff"] = diff;
    }
    if (activity.command !== undefined) {
      out["command"] = activity.command;
      out["commandTruncated"] = activity.commandTruncated;
    }
    if (activity.description !== undefined) {
      out["description"] = activity.description;
      out["descriptionTruncated"] = activity.descriptionTruncated;
    }
    if (activity.todos !== undefined) out["todos"] = activity.todos;
    if (activity.files !== undefined) out["files"] = activity.files;
    if (activity.url !== undefined) out["url"] = activity.url;
    if (activity.denial !== undefined) out["denial"] = activity.denial;
    if (activity.autoReview !== undefined) out["autoReview"] = activity.autoReview;
    if (activity.outcome !== undefined) out["outcome"] = activity.outcome;
    if (activity.mcpArgumentsMissingFromHistory !== undefined) {
      out["mcpArgumentsMissingFromHistory"] = activity.mcpArgumentsMissingFromHistory;
    }
    if (activity.mcpErrorMiddleTruncated !== undefined) out["mcpErrorMiddleTruncated"] = activity.mcpErrorMiddleTruncated;
    if (activity.mcpErrorFingerprint !== undefined) out["mcpErrorFingerprint"] = activity.mcpErrorFingerprint;
    if (activity.reviewDeckId !== undefined) out["reviewDeckId"] = activity.reviewDeckId;
  }

  if (message.type === "subagent_node") {
    const node = message.node;
    out["agentType"] = node.agentType;
    if (node.currentActivity !== undefined) out["currentActivity"] = node.currentActivity;
    out["depth"] = node.depth;
    out["label"] = node.label;
    if (node.model !== undefined) out["model"] = node.model;
    if (node.effort !== undefined) out["effort"] = node.effort;
    out["nodeId"] = node.nodeId;
    if (node.parentNodeId !== undefined) out["parentNodeId"] = node.parentNodeId;
    out["status"] = node.status;
    out["toolUseId"] = node.toolUseId;
    out["ts"] = node.ts;
    if (node.kind !== undefined) out["kind"] = node.kind;
    if (node.command !== undefined) out["command"] = node.command;
    if (node.exitCode !== undefined) out["exitCode"] = node.exitCode;
    if (node.startTs !== undefined) out["startTs"] = node.startTs;
  }

  return out;
}

/** オブジェクトのキーを再帰的に辞書順へ並べ替える（JSONEncoder .sortedKeys 相当）。 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    // 理由コードの values は将来の任意キーを運ぶので、プロトタイプ名も JSON のキーとして扱う。
    const sorted: Raw = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const inner = (value as Raw)[key];
      if (inner !== undefined) sorted[key] = canonicalize(inner);
    }
    return sorted;
  }
  return value;
}
