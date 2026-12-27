import { PROTOCOL_V1, type ControlMessage } from "../protocol.js";
import { isCompactSummaryRecord } from "../shared/compactSummary.js";
import { narrationText } from "../shared/narration.js";

type RecordFields = Record<string, unknown>;
type ApiRecordType = "api-request-blob" | "api-request" | "call-started";

const MAX_REFERENCES = 32_768;
const MAX_TAIL = 2_048;
const MAX_RECENT_CALLS = 1_024;
const MAX_RECENT_BLOBS = 128;
const MAX_TEXT_LENGTH = 32_768;
const MAX_BLOCKS = 128;
const MAX_HISTORY_MESSAGES = 256;
const MAX_RECENT_RESPONSES = 256;
export const CLAUDE_COMPACT_STREAM_ID_PREFIX = "claude-compact:";

function fields(value: unknown): RecordFields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordFields : null;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function isInternal(record: RecordFields): boolean {
  return record.isSidechain === true || record.isMeta === true || record.neutralizedByFork === true;
}

function rememberRecent<T>(entries: Map<string, T>, id: string, value: T, limit: number): void {
  if (entries.has(id)) return;
  if (entries.size >= limit) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(id, value);
}

function matchesCanonicalText(content: unknown, expected: string): boolean {
  if (typeof content === "string") return content === expected;
  if (!Array.isArray(content) || content.length > MAX_BLOCKS) return false;
  let offset = 0;
  for (const part of content) {
    const block = fields(part);
    if (block?.type === "text" && typeof block.text === "string") {
      if (!expected.startsWith(block.text, offset)) return false;
      offset += block.text.length;
    } else if (narrationText(block) !== null) {
      return false;
    }
  }
  return offset === expected.length;
}

interface AssistantBlob {
  text: string;
  toolIds: string[];
}

type RecoveredMessage = Extract<ControlMessage, { type: "chat_output" }>;

interface RecoveryCandidate {
  message: RecoveredMessage;
  responseId: string;
}

/**
 * Claude Code 2.1.358 の圧縮後に正規の発話行が途切れる場合に限り、メインスレッドで
 * 実行まで進んだ応答の text を回収する。API 入力に含まれる複製行だけでは発話とみなさない。
 */
export class ClaudeCompactRecovery {
  private phase: "idle" | "boundary" | "summary" = "idle";
  private lastRequest: { id: string; length: number } | null = null;
  private readonly seenReferences = new Set<string>();
  private readonly calls = new Map<string, true>();
  private readonly blobs = new Map<string, AssistantBlob>();
  private readonly timestamps = new WeakMap<ControlMessage, string>();
  private readonly recentResponses = new Map<string, RecoveredMessage | null>();
  private pending: RecoveryCandidate[] = [];
  private history: RecoveredMessage[] = [];
  private confirmed = false;
  private historyTruncated = false;
  private sawCanonicalSinceBoundary = false;

  constructor(private readonly sessionId: string) {}

  wantsApiRecord(type: ApiRecordType): boolean {
    return this.phase === "summary" && (type === "api-request" || this.lastRequest !== null);
  }

  timestampOf(message: ControlMessage): string | undefined {
    return this.timestamps.get(message);
  }

  finishHistory(): ControlMessage[] {
    const history = this.history;
    this.history = [];
    return history;
  }

  /** 現在の圧縮境界から末尾までの一部を失っていれば true。 */
  wasHistoryTruncated(): boolean {
    return this.historyTruncated;
  }

  observe(record: RecordFields, history = false): ControlMessage[] {
    if (isInternal(record)) return [];
    // 古い形式の正規行でも、対象 transcript にあれば回収を止める。
    if (record.sessionId === undefined || record.sessionId === this.sessionId) {
      if (record.type === "assistant" || (record.type === "user" && !isCompactSummaryRecord(record))) {
        this.reset();
        this.sawCanonicalSinceBoundary = true;
        return this.aliasFor(record);
      }
    }
    if (record.sessionId !== this.sessionId) return [];

    if (record.type === "system" && record.subtype === "compact_boundary") {
      this.reset();
      // 正規行の復帰を挟んだ次の境界は別区間。復帰していなければ既出の参照を持ち越す。
      if (this.sawCanonicalSinceBoundary) this.seenReferences.clear();
      this.sawCanonicalSinceBoundary = false;
      this.historyTruncated = false;
      this.phase = "boundary";
      return [];
    }
    if (this.phase === "boundary" && isCompactSummaryRecord(record)) {
      this.phase = "summary";
      return [];
    }
    if (this.phase !== "summary") return [];

    switch (record.type) {
      case "call-started":
        if (this.lastRequest !== null && isId(record.toolUseId)) {
          this.historyTruncated ||= this.calls.size >= MAX_RECENT_CALLS && !this.calls.has(record.toolUseId);
          rememberRecent(this.calls, record.toolUseId, true, MAX_RECENT_CALLS);
        }
        return [];
      case "api-request-blob":
        this.observeBlob(record);
        return [];
      case "api-request":
        return this.observeRequest(record, history);
      default:
        return [];
    }
  }

  private reset(): void {
    this.phase = "idle";
    this.lastRequest = null;
    this.calls.clear();
    this.blobs.clear();
    this.pending = [];
    this.history = [];
    this.confirmed = false;
  }

  private aliasFor(record: RecordFields): ControlMessage[] {
    if (record.type !== "assistant" || record.sessionId !== this.sessionId || !isId(record.uuid)) return [];
    const message = fields(record.message);
    if (message?.role !== "assistant" || !isId(message.id) || isInternal(message)) return [];
    const recovered = this.recentResponses.get(message.id);
    if (recovered == null || !matchesCanonicalText(message.content, recovered.text)) return [];
    this.recentResponses.delete(message.id);
    return [{
      type: "chat_stream_alias",
      v: PROTOCOL_V1,
      streamId: record.uuid,
      aliasStreamIds: [recovered.streamId],
    }];
  }

  private observeBlob(record: RecordFields): void {
    if (this.lastRequest === null || !isId(record.hash) || this.seenReferences.has(record.hash)) return;
    const message = fields(record.message);
    if (message?.role !== "assistant" || isInternal(message)) return;
    const content = message.content;
    if (!Array.isArray(content) || content.length > MAX_BLOCKS) return;

    const toolIds: string[] = [];
    let text = "";
    for (const part of content) {
      const block = fields(part);
      if (block === null || isInternal(block)) continue;
      if (block?.type === "tool_use" && isId(block.id)) {
        toolIds.push(block.id);
      }
      if (block?.type === "text" && typeof block.text === "string") {
        if (text.length + block.text.length > MAX_TEXT_LENGTH) return;
        text += block.text;
      }
    }
    if (toolIds.length > 0 && text.trim().length > 0) {
      this.historyTruncated ||= this.blobs.size >= MAX_RECENT_BLOBS && !this.blobs.has(record.hash);
      rememberRecent(this.blobs, record.hash, { text, toolIds }, MAX_RECENT_BLOBS);
    }
  }

  private observeRequest(record: RecordFields, history: boolean): ControlMessage[] {
    if (record.querySource !== "repl_main_thread") return [];
    const { id, keep, tail } = record;
    const thread = fields(record.thread);
    const isRoot = record.base == null && keep === 0 && thread?.type === "create";
    const lastRequest = this.lastRequest;
    const responseId = thread?.type === "continue" ? thread.previous_message_id : undefined;
    const isDelta = lastRequest !== null && record.base === lastRequest.id && id !== lastRequest.id &&
      isId(responseId) &&
      typeof keep === "number" && Number.isSafeInteger(keep) && keep > 0 && keep <= lastRequest.length;

    if ((!isRoot && !isDelta) || !isId(id) || typeof keep !== "number" ||
      !Array.isArray(tail) || tail.length > MAX_TAIL || !tail.every(isId)) {
      this.lastRequest = null;
      this.calls.clear();
      this.blobs.clear();
      this.pending = [];
      this.history = [];
      this.confirmed = false;
      this.historyTruncated = true;
      return [];
    }
    this.lastRequest = { id, length: keep + tail.length };

    // 新しい create は圧縮済みの文脈を丸ごと含むため、ここでは一切表示しない。
    // 見たハッシュを上限で捨てると再圧縮後の再出力が起き得るので、上限を超えたら回収を止める。
    const timestamp = typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp))
      ? record.timestamp : undefined;
    const messages: RecoveryCandidate[] = [];
    for (const hash of tail) {
      if (this.seenReferences.has(hash)) continue;
      if (this.seenReferences.size >= MAX_REFERENCES) {
        this.reset();
        this.historyTruncated = true;
        return [];
      }
      this.seenReferences.add(hash);
      const blob = this.blobs.get(hash);
      this.blobs.delete(hash);
      if (!isDelta || !isId(responseId) || timestamp === undefined ||
        !blob?.toolIds.some((toolId) => this.calls.has(toolId))) continue;
      const message: RecoveredMessage = {
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: `${CLAUDE_COMPACT_STREAM_ID_PREFIX}${hash}`,
        role: "assistant",
        text: blob.text,
        eof: true,
      };
      this.timestamps.set(message, timestamp);
      messages.push({ message, responseId });
    }

    if (isRoot) {
      this.calls.clear();
      this.blobs.clear();
    }
    if (messages.length === 0) return [];
    if (!this.confirmed) {
      if (this.pending.length === 0) {
        this.pending = messages;
        return [];
      }
      // 正規行が戻らず、独立した二つの差分で裏付けが揃ってから保留分を出す。
      this.confirmed = true;
      messages.unshift(...this.pending);
      this.pending = [];
    }
    const result = messages.map(({ message, responseId }) => {
      // 履歴再読込で本文を取り消した場合も、先にライブで受信した端末のため alias を残す。
      if (this.recentResponses.has(responseId)) this.recentResponses.set(responseId, null);
      else rememberRecent(this.recentResponses, responseId, message, MAX_RECENT_RESPONSES);
      return message;
    });
    if (!history) return result;
    this.historyTruncated ||= this.history.length + result.length > MAX_HISTORY_MESSAGES;
    this.history = [...this.history, ...result].slice(-MAX_HISTORY_MESSAGES);
    return [];
  }
}
