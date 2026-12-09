import { PROTOCOL_V1, type ControlMessage } from "../protocol.js";

export type CodexReasoningSummaryMessage = Extract<ControlMessage, { type: "codex_reasoning_summary" }>;
const ENDED_TURNS_LIMIT = 500;

type ReasoningNotification =
  | { kind: "started" | "completed"; itemId: string; paragraphs: string[] }
  | { kind: "partAdded"; itemId: string }
  | { kind: "delta"; itemId: string; index: number; text: string };

/** 保留してよい App Server 通知の欄を取り出す。 */
export function readCodexReasoningNotification(
  method: string, params: Record<string, unknown>,
): ReasoningNotification | null {
  if (method === "item/started" || method === "item/completed") {
    const value = params["item"];
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const { type, id, summary } = value as Record<string, unknown>;
    if (type !== "reasoning" || typeof id !== "string" || id.length === 0) return null;
    const paragraphs = Array.isArray(summary) ? summary.map((part) => typeof part === "string" ? part : "") : [];
    return { kind: method === "item/started" ? "started" : "completed", itemId: id, paragraphs };
  }
  if (method !== "item/reasoning/summaryPartAdded" && method !== "item/reasoning/summaryTextDelta") return null;
  const { itemId, summaryIndex, delta } = params;
  if (typeof itemId !== "string" || itemId.length === 0 || typeof summaryIndex !== "number" ||
    !Number.isSafeInteger(summaryIndex) || summaryIndex < 0) return null;
  if (method === "item/reasoning/summaryPartAdded") return { kind: "partAdded", itemId };
  return typeof delta === "string" && delta.length > 0 ? { kind: "delta", itemId, index: summaryIndex, text: delta } : null;
}

export function isCodexRolloutFallbackIdentity(row: CodexReasoningSummaryMessage): boolean {
  return row.id.startsWith("codex-reasoning-rollout:");
}

export function codexReasoningSummaryMessage(
  threadId: string,
  turnId: string,
  itemId: string,
  paragraphs: readonly unknown[],
  state: CodexReasoningSummaryMessage["state"],
): CodexReasoningSummaryMessage {
  return {
    type: "codex_reasoning_summary", v: PROTOCOL_V1,
    id: `codex-reasoning:${encodeURIComponent(threadId)}:${encodeURIComponent(turnId)}:${encodeURIComponent(itemId)}`,
    turnId, state,
    paragraphs: paragraphs.filter((value): value is string => typeof value === "string" && value.trim().length > 0),
  };
}

interface LiveReasoningItem {
  turnId: string;
  paragraphs: Map<number, string>;
  complete: boolean;
}

/** App Server 接続ごとの増分だけを合成し、各通知を行全体の更新として配信する。 */
export class CodexLiveReasoning {
  private readonly items = new Map<string, Map<string, LiveReasoningItem>>();
  private readonly endedTurns = new Set<string>();

  constructor(private readonly threadId: string) {}

  seed(turnId: string, itemId: string): void {
    const items = this.items.get(turnId) ?? new Map<string, LiveReasoningItem>();
    items.set(itemId, { turnId, paragraphs: new Map(), complete: true });
    this.items.set(turnId, items);
  }

  notification(
    turnId: string,
    event: ReasoningNotification,
  ): CodexReasoningSummaryMessage | null {
    if (this.endedTurns.has(turnId)) return null;
    const { itemId, kind } = event;
    const turn = this.items.get(turnId) ?? new Map<string, LiveReasoningItem>();
    this.items.set(turnId, turn);
    const previous = turn.get(itemId);
    if (previous?.complete || (previous !== undefined && (kind === "started" || kind === "partAdded"))) return null;
    const current = previous ?? { turnId, paragraphs: new Map<number, string>(), complete: false };
    turn.set(itemId, current);
    if (kind === "completed") {
      current.complete = true;
      current.paragraphs.clear();
      const message = codexReasoningSummaryMessage(this.threadId, turnId, itemId, event.paragraphs, "complete");
      return message.paragraphs.length > 0 ? message : { ...message, state: "remove" };
    }
    if (kind === "started") event.paragraphs.forEach((text, index) => current.paragraphs.set(index, text));
    if (kind === "delta") {
      current.paragraphs.set(event.index, (current.paragraphs.get(event.index) ?? "") + event.text);
    }
    return this.message(itemId, current, "receiving");
  }

  finish(turnId: string): CodexReasoningSummaryMessage[] {
    this.endedTurns.add(turnId);
    if (this.endedTurns.size > ENDED_TURNS_LIMIT) this.endedTurns.delete(this.endedTurns.values().next().value!);
    const items = this.items.get(turnId);
    this.items.delete(turnId);
    return [...items ?? []].flatMap(([itemId, item]) =>
      item.complete ? [] : [this.message(itemId, item, "remove")]);
  }

  pause(): CodexReasoningSummaryMessage[] {
    return [...this.items.values()].flatMap((items) => [...items].flatMap(([itemId, item]) =>
      item.complete ? [] : [this.message(itemId, item, "paused")]));
  }

  private message(
    itemId: string, item: LiveReasoningItem, state: "receiving" | "paused" | "remove",
  ): CodexReasoningSummaryMessage {
    const paragraphs = state === "remove" ? [] :
      [...item.paragraphs.entries()].sort(([a], [b]) => a - b).map(([, text]) => text);
    return codexReasoningSummaryMessage(this.threadId, item.turnId, itemId, paragraphs, state);
  }
}
