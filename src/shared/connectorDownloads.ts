// connectorDownloads.ts
// tailii (TS host) — Claude のコネクタから保存したファイルを、記録の行から読む純ロジック（TESTABLE, connector-downloads）。
//
// Claude Code は、コネクタが差し出したファイルを `~/.claude/projects/<フォルダ>.<符号>/connector-downloads/` の下に保存し、
// 端末にはその場所をお知らせの行で出す。記録では `connectorFileLines` の付いた system 行か、ツールの結果の行になる。中身は
// `{ line, shown, path }` の列で、本文の `line` 行目（0 から）の終わりが `shown`、`path` がその絶対パス（2.1.358 の CLI の中の
// 説明による。実物の記録はまだ見ていない）。

import * as path from "node:path";
import type { ToolActivity } from "../protocol.js";
import { expandTilde } from "./paths.js";

/** 保存先。`projects/<フォルダ>/connector-downloads/<符号>/` の下のファイルだけを受ける。 */
const SAVED = /^\/.+\/projects\/[^/]+\/connector-downloads\/[^/]+\/[^/]+$/;

/** 保存を知らせる行なら、保存先の絶対パス。ほかの行は空。 */
export function connectorSavedFiles(record: Record<string, unknown>): string[] {
  const lines = record["connectorFileLines"];
  if (!Array.isArray(lines)) return [];
  const files = lines.flatMap((line) => {
    const { path: file, shown } = (line ?? {}) as { path?: unknown; shown?: unknown };
    const found = typeof file === "string" ? file : shown;
    return typeof found === "string" ? [path.normalize(expandTilde(found))] : [];
  });
  return [...new Set(files)].filter((file) => SAVED.test(file));
}

/** 保存したファイルを開けるカード。 */
export function connectorFilesActivity(record: Record<string, unknown>, files: readonly string[]): ToolActivity {
  const [first = ""] = files;
  return {
    id: `connector-files:${typeof record["uuid"] === "string" ? record["uuid"] : first}`,
    name: "ConnectorFiles",
    label: `コネクタから保存 ${path.basename(first)}${files.length > 1 ? ` ほか${files.length - 1}件` : ""}`,
    file: first,
    files: [...files],
    commandTruncated: false,
    descriptionTruncated: false,
  };
}
