import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { forEachFileLine, forEachRolloutLine, textOf, utteranceOrigin } from "../commands/chat/chatState.js";
import { isClaudeInterruptMarker } from "../chat/transcriptTailer.js";
import { utteranceDigest } from "../hub/chatDeliveryLog.js";
import { isStopHookFeedbackRecord } from "../shared/stopHookFeedback.js";
import { ensureOpsDirectory, writeOpsFile } from "./privateFiles.js";

export interface OpsChatAnchor {
  session: string;
  conversationId: string;
  cwd: string;
  clientMessageId: string;
  agent: "claude" | "codex";
  route: string;
  startedAt: number;
  boot: string;
  textHash?: string;
  transcript?: TranscriptOffset;
  hookAt?: number;
  turnId?: string;
  outcome?: "completed" | "failed" | "interrupted" | "unknown";
  endedAt?: number;
  reason?: string;
  reply?: string | null;
}

interface TranscriptOffset {
  device: number;
  inode: number;
  start: number;
}

/** 長い既存の会話を、送信ごとに先頭から読み直さない。 */
export function opsTranscriptOffset(file: string | null): TranscriptOffset | undefined {
  if (file === null) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    if (stat.size > 0 && (fs.readSync(fd, last, 0, 1, stat.size - 1) !== 1 || last[0] !== 10)) return undefined;
    return { device: stat.dev, inode: stat.ino, start: stat.size };
  } catch { return undefined; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function offsetFor(file: string, offset: TranscriptOffset | undefined): number | undefined {
  if (offset === undefined || file.endsWith(".zst")) return undefined;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat?.dev === offset.device && stat?.ino === offset.inode && stat.size >= offset.start ? offset.start : undefined;
}

export interface TurnTranscript {
  turnId?: string;
  reply: string | null;
  outcome?: OpsChatAnchor["outcome"];
  endedAt?: number;
  reason?: string;
  superseded?: boolean;
}

function json(line: string): Record<string, unknown> {
  try {
    const obj: unknown = JSON.parse(line);
    return object(obj);
  } catch { return {}; }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function time(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

const maxReplyChars = 256 * 1024;

export function readOpsClaudeTurn(file: string, anchor: OpsChatAnchor): TurnTranscript {
  let turnId: string | undefined;
  let outcome: TurnTranscript["outcome"];
  let endedAt: number | undefined;
  let reason: string | undefined;
  let superseded = false;
  let reply = "";
  const found = forEachFileLine(file, (line) => {
    if (superseded || outcome !== undefined) return;
    const row = json(line);
    const at = time(row["timestamp"]);
    const type = row["type"];
    if (!Number.isFinite(at) || ((anchor.turnId === undefined || anchor.route === "api") && at < anchor.startedAt) ||
        (anchor.endedAt !== undefined && at > anchor.endedAt)) return;
    const body = textOf(object(row["message"])["content"]).trim();
    if (type === "user") {
      if (isClaudeInterruptMarker(body)) {
        if (turnId !== undefined) { outcome = "interrupted"; endedAt = at; }
        return;
      }
      // 確認カードの念押しで Stop フックが止めた行（review-cards 15.3）は同じターンの続きで、次の発話ではない。
      if (isStopHookFeedbackRecord(row)) return;
      const meta = row["isMeta"] === true || row["isSidechain"] === true;
      if (meta && turnId === undefined) return;
      if (body.length === 0 || utteranceOrigin(row["origin"], body).kind === "injected") return;
      if (turnId !== undefined) { superseded = true; return; }
      const id = row["uuid"];
      if (typeof id !== "string") return;
      if (anchor.turnId !== undefined && anchor.route !== "api") {
        if (id === anchor.turnId) turnId = id;
      } else if (anchor.route === "api" && id === anchor.turnId) {
        turnId = id;
      } else if (utteranceDigest(body) === anchor.textHash) {
        turnId = id;
      } else {
        superseded = true;
      }
      return;
    }
    if (turnId === undefined) return;
    if (type === "assistant" && row["isApiErrorMessage"] === true) {
      outcome = "failed";
      endedAt = at;
      reason = typeof row["error"] === "string" ? row["error"] : "claude_api_error";
    } else if (type === "assistant" && row["isSidechain"] !== true && body && reply.length < maxReplyChars) {
      reply = (reply ? `${reply}\n\n${body}` : body).slice(0, maxReplyChars);
    } else if (type === "system" && row["subtype"] === "turn_duration") {
      outcome = "completed";
      endedAt = at;
    }
  }, { startOffset: offsetFor(file, anchor.transcript) });
  return found ? { turnId, reply: reply || null, outcome, endedAt, reason, superseded } : { reply: null };
}

export function readOpsCodexTurn(file: string, anchor: OpsChatAnchor): TurnTranscript {
  let turnId = anchor.turnId;
  let current: unknown;
  let outcome: TurnTranscript["outcome"];
  let endedAt: number | undefined;
  let reason: string | undefined;
  let reply = "";
  const found = forEachRolloutLine(file, (line) => {
    if (outcome !== undefined) return;
    const row = json(line);
    if (row["type"] !== "event_msg") return;
    const payload = object(row["payload"]);
    const kind = payload["type"];
    if (kind === "task_started") { current = payload["turn_id"] ?? payload["turnId"]; return; }
    const item = object(payload["item"]);
    const eventTurn = payload["turn_id"] ?? payload["turnId"] ?? current;
    if (kind === "item_completed" && item["type"] === "UserMessage" && item["client_id"] === anchor.clientMessageId &&
      turnId === undefined && typeof eventTurn === "string") turnId = eventTurn;
    if (turnId === undefined || eventTurn !== turnId) return;
    if (kind === "task_complete" || kind === "turn_aborted") {
      outcome = kind === "turn_aborted" ? "interrupted" : payload["error"] ? "failed" : "completed";
      endedAt = time(row["timestamp"]);
      if (outcome === "failed") reason = "codex_turn_failed";
      if (typeof payload["last_agent_message"] === "string") reply = payload["last_agent_message"].slice(0, maxReplyChars);
      return;
    }
    if (kind === "agent_message" && payload["phase"] !== "commentary" && typeof payload["message"] === "string") {
      reply = payload["message"].slice(0, maxReplyChars);
    }
    if (kind === "item_completed" && item["type"] === "AgentMessage" && item["phase"] !== "commentary") {
      const parts = Array.isArray(item["content"]) ? item["content"] : [];
      const text = typeof item["text"] === "string" ? item["text"] : parts.map((part) => object(part)["text"]).filter((part) => typeof part === "string").join("\n");
      if (text) reply = text.slice(0, maxReplyChars);
    }
  }, { startOffset: offsetFor(file, anchor.transcript), types: new Set(["event_msg"]) });
  return found ? { turnId, reply: reply || null, outcome, endedAt, reason } : { reply: null };
}

export function readOpsCodexActiveTurn(file: string | null): string | undefined {
  if (file === null) return undefined;
  let active: string | undefined;
  const readable = forEachRolloutLine(file, (line) => {
    const row = json(line);
    const payload = object(row["payload"]);
    const id = payload["turn_id"];
    if (row["type"] !== "event_msg" || typeof id !== "string") return;
    if (payload["type"] === "task_started") active = id;
    else if (id === active && (payload["type"] === "task_complete" || payload["type"] === "turn_aborted")) active = undefined;
  }, { types: new Set(["event_msg"]) });
  return readable ? active : undefined;
}

export class OpsChatProgress {
  readonly boot = randomUUID();
  private readonly anchors = new Map<string, OpsChatAnchor>();
  private readonly activeBySession = new Map<string, string>();
  private readonly seen = new Map<string, number>();
  private seenLoaded = false;
  private nextSweep = 0;

  constructor(private readonly directory?: string) {}

  private file(id: string): string | undefined {
    return this.directory !== undefined && /^ops-[a-f0-9]{64}$/.test(id) ? path.join(this.directory, `${id}.json`) : undefined;
  }

  read(id: string): OpsChatAnchor | undefined {
    this.sweep();
    const cached = this.anchors.get(id);
    if (cached !== undefined) return cached;
    const file = this.file(id);
    if (file === undefined) return undefined;
    try { return JSON.parse(fs.readFileSync(file, "utf8")) as OpsChatAnchor; }
    catch { return undefined; }
  }

  current(session: string): OpsChatAnchor | undefined {
    const id = this.activeBySession.get(session);
    return id === undefined ? undefined : this.read(id);
  }

  save(anchor: OpsChatAnchor): void {
    this.anchors.set(anchor.clientMessageId, anchor);
    if (anchor.outcome === undefined) this.activeBySession.set(anchor.session, anchor.clientMessageId);
    else if (this.activeBySession.get(anchor.session) === anchor.clientMessageId) this.activeBySession.delete(anchor.session);
    const file = this.file(anchor.clientMessageId);
    if (file === undefined) return;
    ensureOpsDirectory(path.dirname(file));
    writeOpsFile(file, JSON.stringify(anchor));
    // 完了済みのメタは台帳のファイルに置き、メモリを占有し続けない。
    if (anchor.outcome !== undefined) this.anchors.delete(anchor.clientMessageId);
  }

  private sweep(): void {
    if (this.directory === undefined || Date.now() < this.nextSweep) return;
    const now = Date.now();
    this.nextSweep = now + 60 * 60_000;
    const keepSince = now - 30 * 24 * 60 * 60_000;
    try {
      for (const name of fs.readdirSync(this.directory)) {
        if (!/^ops-[a-f0-9]{64}\.json$/.test(name)) continue;
        const id = name.slice(0, -5);
        if (this.anchors.has(id)) continue;
        const file = path.join(this.directory, name);
        if ((fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now) < keepSince) fs.rmSync(file, { force: true });
      }
    } catch { /* 削除できないときは次の掃除に回す。 */ }
  }

  end(session: string, outcome: NonNullable<OpsChatAnchor["outcome"]>, endedAt: number,
    turnId?: string, reason?: string, transcript?: TurnTranscript): void {
    const anchor = this.current(session);
    if (anchor === undefined || endedAt < anchor.startedAt || (turnId !== undefined && anchor.turnId !== turnId)) return;
    this.save({ ...anchor, outcome, endedAt, reason,
      ...(transcript !== undefined ? { reply: transcript.reply, turnId: anchor.turnId ?? transcript.turnId } : {}) });
  }

  seenAt(id: string): number {
    if (this.directory !== undefined && !this.seenLoaded) {
      this.seenLoaded = true;
      try {
        const values = object(JSON.parse(fs.readFileSync(path.join(this.directory, "seen.json"), "utf8")));
        for (const [id, at] of Object.entries(values).slice(-4_000)) {
          if (typeof at === "number" && Number.isFinite(at)) this.seen.set(id, at);
        }
      } catch { /* 既読の記録が無ければ初回として表示する。 */ }
    }
    return this.seen.get(id) ?? 0;
  }

  markSeen(id: string, at: number): void {
    if (at <= this.seenAt(id)) return;
    this.seen.delete(id);
    this.seen.set(id, at);
    if (this.seen.size > 4_000) this.seen.delete(this.seen.keys().next().value!);
    if (this.directory !== undefined) {
      ensureOpsDirectory(this.directory);
      writeOpsFile(path.join(this.directory, "seen.json"), JSON.stringify(Object.fromEntries(this.seen)));
    }
  }
}
