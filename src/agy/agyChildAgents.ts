// agyChildAgents.ts
// 会話が起こした子のエージェント（invoke_subagent のサブエージェント・swarm のワーカー）を、agy の手元の記録から読む。
//
// ACP には子の一覧も状態も出ない（`session/list` は親の会話だけ。子の完了も知らせない。1.5.25 で実測）。
// そこで、ここだけ agy の手元のファイルを読む。どちらも公開された仕様ではないので、読めないときは
// 「子は居ない」「動いていない」として扱い、会話そのものは止めない。
//   <データ置き場>/brain/<親の会話 id>/.system_generated/subagents/<子の会話 id>.json … 子の登録（役割・止められたか）
//   <データ置き場>/conversation_summaries.db                                          … 子の会話が動いているか
//   <データ置き場>/brain/<子の会話 id>/.system_generated/logs/transcript.jsonl        … 子の会話の中身（1 行 = 1 ステップ）

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { transcriptPage, type SubagentTranscriptResult } from "../chat/subagentTranscript.js";
import type { SubagentTranscriptEntry } from "../protocol.js";
import { loadNodeSqlite, type NodeSqliteDatabaseConstructor } from "../shared/nodeSqlite.js";
import { stripAgyInlineSystemMessages } from "./agyInlineSystemMessage.js";
import { defaultAgyDataDir } from "./agySessionStore.js";

export interface AgyChildAgent {
  /** 子の会話 id。 */
  conversationId: string;
  /** 役割（例: "iOS UI & Rendering Researcher"・"Swarm Worker (verifier)"）。 */
  role: string | null;
  /** 種類（例: "research"・"worker"）。 */
  typeName: string | null;
  /** 止められた（kill された）。 */
  killed: boolean;
  /** いま動いているか。分からないときは false。 */
  running: boolean;
  /** 登録された時刻（epoch ms）。 */
  startedAtMs: number | null;
  /** 最後に動いた時刻（epoch ms）。 */
  updatedAtMs: number | null;
}

export interface AgyChildAgentSource {
  /** 親の会話が起こした子の一覧（登録された順）。読めなければ空。 */
  list(parentConversationId: string): AgyChildAgent[];
  /** 子の会話の中身。読めなければ空。 */
  transcript(childConversationId: string, before?: number): SubagentTranscriptResult;
}

export interface AgyChildAgentReaderOptions {
  dataDir?: string;
  loadSqlite?: () => NodeSqliteDatabaseConstructor | null;
  now?: () => number;
  onLog?: (message: string) => void;
}

/** 子の登録は多くても数十。壊れた・巨大なフォルダで hub を止めないための上限。 */
const MAX_CHILD_AGENTS = 200;
/** 登録のフォルダで調べるファイル数の上限（更新時刻を見るだけ。中身を読むのは新しい `MAX_CHILD_AGENTS` 件）。 */
const MAX_REGISTRY_FILES_SCANNED = 2_000;
const MAX_REGISTRY_FILE_BYTES = 64 * 1024;
/** 子の会話の中身を読む上限（これより大きい会話ログは末尾だけ読む）。 */
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_TEXT = 1_000;
const MAX_TOOL_INPUT = 300;
/** 先頭の `⚙️` は、アプリが「知らせ」として中央の札にする印（ツールの結果にすると、まとめ行の中に畳まれて見えない）。 */
const TRANSCRIPT_HEAD_OMITTED_NOTE = "⚙️ 会話ログが大きいため、これより前は省略しています";
/**
 * 「動いている」の印が残ったままの子を、いつまでも動いている扱いにしない。
 * 最後に動いてからこの時間を超えたら、動いていないとみなす。短くすると、長い作業（背景コマンドの完了待ちなど、
 * 記録が進まない間）の途中の子を止まった扱いにして、会話ごと閉じてしまう。前のプロセスの残りは、
 * 追跡の側が別に見分ける（読み込み直した時刻より前の印を信じない）。
 */
export const AGY_CHILD_RUNNING_STALE_MS = 6 * 60 * 60 * 1_000;
/**
 * 状態の記録が読めないときの代わり: 会話ログがこの時間のうちに書かれた・起こされたばかりなら動いているとみなす。
 * 短くすると、手順の合間が長い子を止まった扱いにして会話ごと閉じてしまう。長い分、終わった子の表示が遅れる
 * （状態の記録が読めるときは使わないので、遅れるのは読めないときだけ）。
 */
export const AGY_CHILD_RECENT_ACTIVITY_MS = 5 * 60 * 1_000;

const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u;
/** メッセージの送り主が、ほかの会話（親・仲間のエージェント）かどうかの見分け。 */
const CONVERSATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

interface SummaryRow {
  running: boolean;
  killed: boolean;
  updatedAtMs: number | null;
}

export class AgyChildAgentReader implements AgyChildAgentSource {
  private readonly dataDir: string;
  private readonly loadSqlite: () => NodeSqliteDatabaseConstructor | null;
  private readonly now: () => number;
  private readonly onLog: ((message: string) => void) | undefined;
  private summaryFailureLogged = false;

  constructor(options: AgyChildAgentReaderOptions = {}) {
    this.dataDir = options.dataDir ?? defaultAgyDataDir();
    this.loadSqlite = options.loadSqlite ?? loadNodeSqlite;
    this.now = options.now ?? Date.now;
    this.onLog = options.onLog;
  }

  list(parentConversationId: string): AgyChildAgent[] {
    if (!CONVERSATION_ID_PATTERN.test(parentConversationId)) return [];
    const registryDir = path.join(
      this.dataDir, "brain", parentConversationId, ".system_generated", "subagents",
    );
    let names: string[];
    try {
      names = fs.readdirSync(registryDir);
    } catch {
      return [];
    }

    // 上限を超える登録があるときは、新しく書かれたものを残す（動いている子は、新しい側に居る）。
    const candidates: Array<{ name: string; file: string; startedAtMs: number | null; modifiedAtMs: number }> = [];
    for (const name of names.filter((entry) => entry.endsWith(".json")).slice(0, MAX_REGISTRY_FILES_SCANNED)) {
      const file = path.join(registryDir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_REGISTRY_FILE_BYTES) continue;
        candidates.push({
          name,
          file,
          startedAtMs: usableTime(stat.birthtimeMs) ?? usableTime(stat.mtimeMs),
          modifiedAtMs: stat.mtimeMs,
        });
      } catch {
        continue;
      }
    }
    candidates.sort((lhs, rhs) => rhs.modifiedAtMs - lhs.modifiedAtMs);

    const registered: Array<Omit<AgyChildAgent, "running" | "updatedAtMs"> & { order: number }> = [];
    for (const { name, file, startedAtMs } of candidates.slice(0, MAX_CHILD_AGENTS)) {
      let record: Record<string, unknown> | null;
      try {
        record = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch {
        continue;
      }
      if (record === null) continue;
      const conversationId = stringValue(record["conversationId"]) ?? name.slice(0, -".json".length);
      if (!CONVERSATION_ID_PATTERN.test(conversationId) || conversationId === parentConversationId) continue;
      const descriptor = asRecord(record["subagentDescriptor"]);
      const spawnStepIndex = record["spawnStepIndex"];
      registered.push({
        conversationId,
        role: descriptor !== null ? stringValue(descriptor["role"]) : null,
        typeName: descriptor !== null ? stringValue(descriptor["typeName"]) : null,
        killed: /KILLED/iu.test(stringValue(record["state"]) ?? ""),
        // 登録は状態が変わると書き直される（作成時刻も変わる）。子の会話のフォルダが作られた時刻を先に使う。
        startedAtMs: this.conversationCreatedAt(conversationId) ?? startedAtMs,
        order: typeof spawnStepIndex === "number" && Number.isFinite(spawnStepIndex) ? spawnStepIndex : Number.MAX_SAFE_INTEGER,
      });
    }
    if (registered.length === 0) return [];
    registered.sort((lhs, rhs) =>
      lhs.order !== rhs.order
        ? lhs.order - rhs.order
        : (lhs.startedAtMs ?? 0) !== (rhs.startedAtMs ?? 0)
          ? (lhs.startedAtMs ?? 0) - (rhs.startedAtMs ?? 0)
          : lhs.conversationId < rhs.conversationId ? -1 : 1);

    const summaries = this.readSummaries(registered.map((child) => child.conversationId));
    const nowMs = this.now();
    return registered.map(({ order: _order, ...child }) => {
      const summary = summaries?.get(child.conversationId);
      if (summary !== undefined) {
        const killed = child.killed || summary.killed;
        // 記録の時刻が読めないときは、起こされた時刻で古さを見る。
        const lastActiveMs = summary.updatedAtMs ?? child.startedAtMs;
        const stale = lastActiveMs !== null && nowMs - lastActiveMs > AGY_CHILD_RUNNING_STALE_MS;
        return { ...child, killed, running: summary.running && !killed && !stale, updatedAtMs: summary.updatedAtMs };
      }
      // 状態の記録が読めない・まだ行が無い: 会話ログが最近書かれたか、起こされた直後なら動いているとみなす
      // （起こした直後は、登録だけあって状態の記録も会話ログもまだ無いことがある）。
      const updatedAtMs = this.transcriptModifiedAt(child.conversationId);
      const recentlyActive = updatedAtMs !== null && nowMs - updatedAtMs <= AGY_CHILD_RECENT_ACTIVITY_MS;
      const sinceStartMs = child.startedAtMs !== null ? nowMs - child.startedAtMs : null;
      const justStarted = sinceStartMs !== null && sinceStartMs >= -5_000 && sinceStartMs <= AGY_CHILD_RECENT_ACTIVITY_MS;
      return { ...child, running: (recentlyActive || justStarted) && !child.killed, updatedAtMs };
    });
  }

  transcript(childConversationId: string, before?: number): SubagentTranscriptResult {
    const file = this.transcriptPath(childConversationId);
    if (file === null) return { entries: [], omitted: 0 };
    try {
      const tail = readTail(file, MAX_TRANSCRIPT_BYTES);
      if (tail === null) return { entries: [], omitted: 0 };
      const entries = parseAgyChildTranscript(tail.text);
      // 大きすぎて末尾だけを読んだときは、先頭に「省略した」の 1 行を置く（行の通し番号が、どのページでも揃う）。
      if (tail.truncated) entries.unshift({ role: "user", text: TRANSCRIPT_HEAD_OMITTED_NOTE });
      return transcriptPage(entries, before);
    } catch {
      return { entries: [], omitted: 0 };
    }
  }

  private transcriptPath(childConversationId: string): string | null {
    if (!CONVERSATION_ID_PATTERN.test(childConversationId)) return null;
    return path.join(
      this.dataDir, "brain", childConversationId, ".system_generated", "logs", "transcript.jsonl",
    );
  }

  private conversationCreatedAt(childConversationId: string): number | null {
    try {
      const stat = fs.statSync(path.join(this.dataDir, "brain", childConversationId));
      return usableTime(stat.birthtimeMs);
    } catch {
      return null;
    }
  }

  private transcriptModifiedAt(childConversationId: string): number | null {
    const file = this.transcriptPath(childConversationId);
    if (file === null) return null;
    try {
      return usableTime(fs.statSync(file).mtimeMs);
    } catch {
      return null;
    }
  }

  /** 子の会話が動いているかを、会話の一覧の記録から読む。読めなければ null。 */
  private readSummaries(conversationIds: readonly string[]): Map<string, SummaryRow> | null {
    const DatabaseSync = this.loadSqlite();
    if (DatabaseSync === null) return null;
    const file = path.join(this.dataDir, "conversation_summaries.db");
    if (!fs.existsSync(file)) return null;
    let db;
    try {
      // この記録は WAL 方式。ふつうに開くと、読み取り専用でも補助ファイル（-shm / -wal）を agy のフォルダに作り、
      // （`file:…?immutable=1` の形で開けるのは Node 22.15 から。それより前の Node では開けずに失敗し、
      //   会話ログでの代用になる。）
      // 閉じた後も残す（agy が開いていない間に読むと起きる）。agy のフォルダには何も書かないために:
      //   - 補助ファイルが両方あって書きかけがある（agy が開いている）→ ふつうに開く（こちらは何も作らない）
      //   - それ以外 → 本体だけを「変わらないもの」として読む（補助ファイルを使わない・作らない）
      // 待ちは短く（待っている間、hub のほかの処理が止まる）。取れなければ今回は会話ログで代用する。
      const location = hasPendingWal(file) ? file : `${pathToFileURL(file).href}?immutable=1`;
      db = new DatabaseSync(location, { readOnly: true, timeout: 50 });
    } catch (error) {
      this.logSummaryFailure(error);
      return null;
    }
    try {
      const placeholders = conversationIds.map(() => "?").join(",");
      const rows = db
        .prepare(
          "SELECT conversation_id, status, not_fully_idle, killed, last_modified_time " +
          `FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
        )
        .all(...conversationIds);
      const summaries = new Map<string, SummaryRow>();
      for (const raw of rows) {
        const row = asRecord(raw);
        if (row === null) continue;
        const conversationId = stringValue(row["conversation_id"]);
        if (conversationId === null) continue;
        summaries.set(conversationId, {
          running: /RUNNING/iu.test(stringValue(row["status"]) ?? "") || truthy(row["not_fully_idle"]),
          killed: truthy(row["killed"]),
          updatedAtMs: parseSummaryTime(row["last_modified_time"]),
        });
      }
      return summaries;
    } catch (error) {
      this.logSummaryFailure(error);
      return null;
    } finally {
      try { db.close(); } catch { /* 読み取り専用の接続。閉じられなくても害はない。 */ }
    }
  }

  private logSummaryFailure(error: unknown): void {
    if (this.summaryFailureLogged) return;
    this.summaryFailureLogged = true;
    const message = error instanceof Error ? error.message : String(error);
    this.onLog?.(`[agy] 子のエージェントの状態を読めません（会話ログの更新時刻で代用します）: ${message}`);
  }
}

/**
 * 子の会話ログ（1 行 = 1 ステップ）を、エージェントの会話画面の行へ写す。
 *   USER_INPUT … 利用者（= 親からの指示）。`<USER_REQUEST>` の中だけを取る
 *   PLANNER_RESPONSE … 本文と、ツールの呼び出し。本文に混ざって届くシステムの知らせは除く
 *   GENERIC … ツールの結果
 *   SYSTEM_MESSAGE … ほかの会話（親・仲間）からのメッセージは利用者の行にする（子への指示はここに入る）。
 *                    自分の背景コマンドの完了はツールの結果。システムの知らせは出さない
 */
export function parseAgyChildTranscript(jsonl: string): SubagentTranscriptEntry[] {
  const entries: SubagentTranscriptEntry[] = [];
  for (const line of jsonl.split(/\r?\n/u)) {
    if (line.length === 0) continue;
    let record: Record<string, unknown> | null;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (record === null) continue;
    const ts = parseStepTime(record["created_at"]);
    const withTs = (entry: SubagentTranscriptEntry): SubagentTranscriptEntry =>
      ts === null ? entry : { ...entry, ts };
    const content = typeof record["content"] === "string" ? record["content"] : "";
    switch (record["type"]) {
      case "USER_INPUT": {
        const text = userRequestText(content);
        if (text.length > 0) entries.push(withTs({ role: "user", text }));
        break;
      }
      case "PLANNER_RESPONSE": {
        const text = stripAgyInlineSystemMessages(content).trim();
        if (text.length > 0) entries.push(withTs({ role: "assistant", text }));
        const calls = Array.isArray(record["tool_calls"]) ? record["tool_calls"] : [];
        for (const rawCall of calls) {
          const call = asRecord(rawCall);
          const name = call !== null ? stringValue(call["name"]) : null;
          if (call === null || name === null) continue;
          const summary = toolCallSummary(call["args"]);
          entries.push(withTs({
            role: "assistant",
            kind: "tool_use",
            text: summary.length > 0 ? `${name} ${summary}` : name,
          }));
        }
        break;
      }
      case "GENERIC": {
        const text = toolResultText(content);
        if (text.length > 0) entries.push(withTs({ role: "tool", kind: "tool_result", text: clamp(text, MAX_TOOL_TEXT) }));
        break;
      }
      case "SYSTEM_MESSAGE": {
        const message = systemMessage(content);
        if (message === null) break;
        if (message.sender.includes("/task-")) {
          entries.push(withTs({ role: "tool", kind: "tool_result", text: clamp(message.text, MAX_TOOL_TEXT) }));
        } else if (CONVERSATION_UUID_PATTERN.test(message.sender)) {
          entries.push(withTs({ role: "user", text: message.text }));
        }
        break;
      }
      default:
        break;
    }
  }
  return entries;
}

/**
 * システムメッセージの中の 1 通（`[Message] timestamp=… sender=… priority=… content=本文`）を読む。
 * この形でなければ null。
 */
function systemMessage(content: string): { sender: string; text: string } | null {
  // 前置きの文にも `<SYSTEM_MESSAGE>` の語が入るので、`[Message]` が続く開始タグを探す。
  const matched =
    /<SYSTEM_MESSAGE>\s*\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=([\s\S]*)$/u.exec(content);
  if (matched === null) return null;
  const text = matched[2]!.replace(/<\/SYSTEM_MESSAGE>\s*$/u, "").trim();
  return text.length > 0 ? { sender: matched[1]!, text } : null;
}

function userRequestText(content: string): string {
  const open = content.indexOf("<USER_REQUEST>");
  if (open < 0) return content.trim();
  const start = open + "<USER_REQUEST>".length;
  const close = content.indexOf("</USER_REQUEST>", start);
  return (close < 0 ? content.slice(start) : content.slice(start, close)).trim();
}

/** ツールの引数から、1 行で読める要点を作る（コマンド・パス・指示の先頭）。 */
function toolCallSummary(rawArgs: unknown): string {
  const args = asRecord(rawArgs);
  if (args === null) return "";
  for (const key of ["toolSummary", "CommandLine", "Path", "Prompt", "Query", "text", "brief"]) {
    const value = unquoted(args[key]);
    if (value !== null) return clamp(value.replace(/\s+/gu, " "), MAX_TOOL_INPUT);
  }
  return "";
}

/** 会話ログの引数は、文字列が JSON の文字列として入っていることがある（`"\"ls\""`）。 */
function unquoted(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") text = parsed.trim();
    } catch {
      // そのまま使う。
    }
  }
  return text.length > 0 ? text : null;
}

/** ツールの結果の頭に付く「Created At: …」「Completed At: …」の行を落とす。 */
function toolResultText(content: string): string {
  const lines = content.split(/\r?\n/u);
  while (lines.length > 0 && /^(Created At|Completed At): /u.test(lines[0]!)) lines.shift();
  return lines.join("\n").trim();
}

function clamp(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  // 切り口がサロゲートペアの前半なら 1 つ手前で切る（孤立サロゲートを残さない）。
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * 大きなファイルは末尾だけ読む（先頭の欠けた 1 行は JSON として読めないので、行の解釈で捨てられる）。
 * ふつうのファイルでなければ読まない（名前付きパイプなどは、読むと戻ってこない）。
 */
function readTail(file: string, maxBytes: number): { text: string; truncated: boolean } | null {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return null;
  if (stat.size <= maxBytes) return { text: fs.readFileSync(file, "utf8"), truncated: false };
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const read = fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
    return { text: buffer.subarray(0, read).toString("utf8"), truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

/** 書きかけ（まだ本体へ移していない分）のある WAL と、その索引の両方があるか。 */
function hasPendingWal(databaseFile: string): boolean {
  try {
    return fs.statSync(`${databaseFile}-wal`).size > 0 && fs.statSync(`${databaseFile}-shm`).isFile();
  } catch {
    return false;
  }
}

/** 会話の一覧の記録の時刻（`2026-01-02 03:04:05.123456+00:00`）を epoch ms にする。 */
function parseSummaryTime(value: unknown): number | null {
  if (typeof value === "number") return usableTime(value);
  if (typeof value !== "string" || value.length === 0) return null;
  const normalized = value.trim().replace(" ", "T").replace(/(\.\d{3})\d+/u, "$1");
  return usableTime(Date.parse(normalized));
}

function parseStepTime(value: unknown): number | null {
  return typeof value === "string" && value.length > 0 ? usableTime(Date.parse(value)) : null;
}

function usableTime(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function truthy(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return false;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
