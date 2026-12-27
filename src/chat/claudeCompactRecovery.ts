import { posix as path } from "node:path";
import { PROTOCOL_V1, type ControlMessage } from "../protocol.js";
import { isCompactSummaryRecord } from "../shared/compactSummary.js";
import { narrationText } from "../shared/narration.js";
import { IMAGE_EXTENSIONS } from "./imageService.js";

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
const MAX_IMAGE_PATH_LENGTH = 4_096;
const MAX_IMAGE_DATA_LENGTH = 8 * 1024 * 1024;
const MAX_IMAGE_EVIDENCE = 512;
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

export function isCanonicalClaudeRecoveryRecord(record: RecordFields, sessionId: string): boolean {
  return !isInternal(record) && (record.sessionId === undefined || record.sessionId === sessionId) &&
    (record.type === "assistant" || (record.type === "user" && !isCompactSummaryRecord(record)));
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

type RecoveredText = Extract<ControlMessage, { type: "chat_output" }>;
type RecoveredRead = Extract<ControlMessage, { type: "tool_activity" }>;
type RecoveredMessage = RecoveredText | RecoveredRead;

type ImageEvidence =
  | { kind: "use"; id: string; file: string | null }
  | { kind: "result"; id: string; hasImage: boolean };

interface ImageBlob {
  evidence: ImageEvidence[];
  order: number;
}

function imageReadPath(block: RecordFields): string | null {
  const input = fields(block.input);
  const file = input?.file_path;
  if (block.name !== "Read" || isInternal(block) || input === null || isInternal(input) ||
    typeof file !== "string" || file.length > MAX_IMAGE_PATH_LENGTH || !path.isAbsolute(file) || file.endsWith("/") ||
    path.normalize(file) !== file || /[\u0000-\u001f\u007f-\u009f]/u.test(file)) return null;
  return IMAGE_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase()) ? file : null;
}

function isSuccessfulImageResult(block: RecordFields): boolean {
  if (isInternal(block) || (block.is_error !== undefined && block.is_error !== false) ||
    !Array.isArray(block.content) || block.content.length !== 1) return false;
  const image = fields(block.content[0]);
  const source = fields(image?.source);
  if (image?.type !== "image" || isInternal(image) || source?.type !== "base64" || isInternal(source)) return false;
  const { data, media_type: mime } = source;
  if (typeof data !== "string" || data.length < 8 || data.length > MAX_IMAGE_DATA_LENGTH ||
    data.length % 4 !== 0) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (/[^A-Za-z0-9+/]/u.test(data.slice(0, data.length - padding))) return false;

  // 署名だけを確認する。会話の画像データを保持せず、サムネにも流さない。
  const bytes = Buffer.from(data.slice(0, 16), "base64");
  switch (mime) {
    case "image/png":
      return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case "image/jpeg":
      return bytes.subarray(0, 3).toString("hex") === "ffd8ff";
    case "image/gif": {
      const header = bytes.subarray(0, 6).toString("latin1");
      return header === "GIF87a" || header === "GIF89a";
    }
    case "image/webp":
      return bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
        bytes.subarray(8, 12).toString("latin1") === "WEBP";
    default:
      return false;
  }
}

interface RecoveryCandidate {
  message: RecoveredMessage;
  responseId: string;
}

/**
 * Claude Code 2.1.358 の圧縮後に正規の発話行が途切れる場合に限り、メインスレッドで
 * 実行まで進んだ応答の本文と Read 画像を回収する。API 入力に含まれる複製行だけでは表示しない。
 */
export class ClaudeCompactRecovery {
  private phase: "idle" | "boundary" | "summary" = "idle";
  private lastRequest: { id: string; length: number } | null = null;
  private readonly seenReferences = new Set<string>();
  private readonly calls = new Map<string, true>();
  private readonly blobs = new Map<string, AssistantBlob>();
  private readonly imageBlobs = new Map<string, ImageBlob | null>();
  private readonly seenReadIds = new Set<string>();
  private imageEvidenceCount = 0;
  private imageWindowOverflow = false;
  private readonly timestamps = new WeakMap<ControlMessage, string>();
  private readonly sourceOffsets = new WeakMap<ControlMessage, number>();
  private readonly recentResponses = new Map<string, RecoveredText | null>();
  private pending: RecoveryCandidate[] = [];
  private history: RecoveredMessage[] = [];
  private confirmed = false;
  private historyTruncated = false;
  private sawCanonicalSinceBoundary = false;
  private awaitingRecentTailAnchor: boolean;
  private recentTailMode: boolean;

  constructor(private readonly sessionId: string, options: { recentTail?: boolean } = {}) {
    this.recentTailMode = options.recentTail === true;
    this.awaitingRecentTailAnchor = this.recentTailMode;
    if (this.awaitingRecentTailAnchor) this.phase = "summary";
  }

  wantsApiRecord(type: ApiRecordType): boolean {
    return this.phase === "summary" && (type === "api-request" || this.lastRequest !== null);
  }

  timestampOf(message: ControlMessage): string | undefined {
    return this.timestamps.get(message);
  }

  sourceOffsetOf(message: ControlMessage): number | undefined {
    return this.sourceOffsets.get(message);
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

  observe(record: RecordFields, history = false, sourceOffset?: number): ControlMessage[] {
    if (isInternal(record)) return [];
    // 古い形式の正規行でも、対象 transcript にあれば回収を止める。
    if (isCanonicalClaudeRecoveryRecord(record, this.sessionId)) {
      this.reset();
      this.sawCanonicalSinceBoundary = true;
      return this.aliasFor(record);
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
        return this.observeRequest(record, history, sourceOffset);
      default:
        return [];
    }
  }

  private reset(): void {
    this.phase = "idle";
    this.awaitingRecentTailAnchor = false;
    this.recentTailMode = false;
    this.lastRequest = null;
    this.calls.clear();
    this.blobs.clear();
    this.clearImageWindow();
    this.pending = [];
    this.history = [];
    this.confirmed = false;
  }

  private clearImageWindow(): void {
    this.imageBlobs.clear();
    this.imageEvidenceCount = 0;
    this.imageWindowOverflow = false;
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
    this.observeImageBlob(record.hash, message);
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

  private observeImageBlob(hash: string, message: RecordFields | null): void {
    if (this.imageWindowOverflow) return;
    if (this.imageBlobs.has(hash)) {
      this.imageWindowOverflow = true;
      return;
    }
    if (this.imageBlobs.size >= MAX_RECENT_BLOBS) {
      this.imageWindowOverflow = true;
      return;
    }
    const content = message?.content;
    if (message === null || isInternal(message) || !Array.isArray(content) || content.length > MAX_BLOCKS) {
      this.imageBlobs.set(hash, null);
      return;
    }
    const evidence: ImageEvidence[] = [];
    for (const part of content) {
      const block = fields(part);
      if (message.role === "assistant" && block?.type === "tool_use" && isId(block.id)) {
        evidence.push({ kind: "use", id: block.id, file: imageReadPath(block) });
      } else if (message.role === "user" && block?.type === "tool_result" && isId(block.tool_use_id)) {
        evidence.push({ kind: "result", id: block.tool_use_id, hasImage: isSuccessfulImageResult(block) });
      }
    }
    this.imageEvidenceCount += evidence.length;
    this.imageWindowOverflow = this.imageEvidenceCount > MAX_IMAGE_EVIDENCE;
    this.imageBlobs.set(hash, { evidence, order: this.imageBlobs.size });
  }

  private collectReads(tail: readonly string[]): Map<string, RecoveredRead[]> {
    const reads = new Map<string, RecoveredRead[]>();
    if (this.imageWindowOverflow || new Set(tail).size !== tail.length) return reads;

    type Located<E> = { evidence: E; hash: string; tailIndex: number; blobOrder: number };
    const uses = new Map<string, Located<Extract<ImageEvidence, { kind: "use" }>> | null>();
    const results = new Map<string, Located<Extract<ImageEvidence, { kind: "result" }>> | null>();
    for (const [tailIndex, hash] of tail.entries()) {
      if (this.seenReferences.has(hash)) continue;
      const blob = this.imageBlobs.get(hash);
      if (blob == null) continue;
      for (const evidence of blob.evidence) {
        if (evidence.kind === "use") {
          uses.set(evidence.id, uses.has(evidence.id) ? null : { evidence, hash, tailIndex, blobOrder: blob.order });
        } else {
          results.set(evidence.id, results.has(evidence.id) ? null : { evidence, hash, tailIndex, blobOrder: blob.order });
        }
      }
    }

    for (const [id, use] of uses) {
      const result = results.get(id);
      const file = use?.evidence.file;
      // Claude Code は送信にあたり形式を変換することがある。原本の拡張子と結果の署名は別々に判定する。
      if (use == null || result == null || file == null || !result.evidence.hasImage ||
        use.tailIndex >= result.tailIndex || use.blobOrder >= result.blobOrder ||
        this.seenReadIds.has(id)) continue;
      if (this.seenReadIds.size >= MAX_REFERENCES) {
        this.historyTruncated = true;
        break;
      }
      this.seenReadIds.add(id);
      const at = reads.get(use.hash) ?? [];
      at.push({
        type: "tool_activity",
        v: PROTOCOL_V1,
        activity: {
          id,
          name: "Read",
          file,
          label: `既読 ${path.basename(file)}`,
          commandTruncated: false,
          descriptionTruncated: false,
        },
      });
      reads.set(use.hash, at);
    }
    return reads;
  }

  private observeRequest(record: RecordFields, history: boolean, sourceOffset: number | undefined): ControlMessage[] {
    if (record.querySource !== "repl_main_thread") {
      this.clearImageWindow();
      return [];
    }
    const { id, keep, tail } = record;
    const timestamp = typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp))
      ? record.timestamp : undefined;
    const thread = fields(record.thread);
    const isRoot = record.base == null && keep === 0 && thread?.type === "create";
    const lastRequest = this.lastRequest;
    const responseId = thread?.type === "continue" ? thread.previous_message_id : undefined;
    const isContinue = isId(record.base) && id !== record.base && isId(responseId) &&
      typeof keep === "number" && Number.isSafeInteger(keep) && keep > 0;
    // 切断された履歴の最初の continue は読み始めの足場に限る。先行する blob は表示に使えない。
    const isAnchor = this.awaitingRecentTailAnchor && isContinue && timestamp !== undefined &&
      keep <= MAX_REFERENCES - MAX_TAIL;
    this.awaitingRecentTailAnchor = false;
    const isDelta = isContinue && lastRequest !== null && record.base === lastRequest.id && keep <= lastRequest.length;

    if ((!isRoot && !isAnchor && !isDelta) || !isId(id) || typeof keep !== "number" ||
      !Array.isArray(tail) || tail.length > MAX_TAIL || !tail.every(isId)) {
      this.lastRequest = null;
      this.calls.clear();
      this.blobs.clear();
      this.clearImageWindow();
      this.pending = [];
      this.history = [];
      this.confirmed = false;
      this.historyTruncated = true;
      return [];
    }
    this.lastRequest = { id, length: keep + tail.length };

    // 新しい create は圧縮済みの文脈を丸ごと含むため、ここでは一切表示しない。
    // 見たハッシュを上限で捨てると再圧縮後の再出力が起き得るので、上限を超えたら回収を止める。
    const messages: RecoveryCandidate[] = [];
    const reads = isDelta && timestamp !== undefined ? this.collectReads(tail) : new Map<string, RecoveredRead[]>();
    this.clearImageWindow();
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
      if (!isDelta || !isId(responseId) || timestamp === undefined) continue;
      for (const message of reads.get(hash) ?? []) {
        this.timestamps.set(message, timestamp);
        if (sourceOffset !== undefined) this.sourceOffsets.set(message, sourceOffset);
        messages.push({ message, responseId });
      }
      if (!blob?.toolIds.some((toolId) => this.calls.has(toolId))) continue;
      const message: RecoveredText = {
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: `${CLAUDE_COMPACT_STREAM_ID_PREFIX}${hash}`,
        role: "assistant",
        text: blob.text,
        eof: true,
      };
      this.timestamps.set(message, timestamp);
      if (sourceOffset !== undefined) this.sourceOffsets.set(message, sourceOffset);
      messages.push({ message, responseId });
    }

    if (isRoot || isAnchor) {
      this.calls.clear();
      this.blobs.clear();
    }
    if (messages.length === 0) {
      if (this.recentTailMode && !this.confirmed) this.pending = [];
      return [];
    }
    if (!this.confirmed) {
      if (this.pending.length === 0) {
        this.pending = messages;
        return [];
      }
      if (this.pending[0]?.responseId === responseId) {
        if (this.recentTailMode) this.pending = [];
        return [];
      }
      // 正規行が戻らず、独立した二つの差分で裏付けが揃ってから保留分を出す。
      this.confirmed = true;
      messages.unshift(...this.pending);
      this.pending = [];
    }
    const result = messages.map(({ message, responseId }) => {
      // 履歴再読込で本文を取り消した場合も、先にライブで受信した端末のため alias を残す。
      if (message.type === "chat_output") {
        if (this.recentResponses.has(responseId)) this.recentResponses.set(responseId, null);
        else rememberRecent(this.recentResponses, responseId, message, MAX_RECENT_RESPONSES);
      }
      return message;
    });
    if (!history) return result;
    this.historyTruncated ||= this.history.length + result.length > MAX_HISTORY_MESSAGES;
    this.history = [...this.history, ...result].slice(-MAX_HISTORY_MESSAGES);
    return [];
  }
}
