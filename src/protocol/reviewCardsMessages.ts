import type { ReviewAutoState } from "../reviewCards/auto.js";
import type { ReviewAnswer, ReviewDeck, ReviewDeckSummary, ReviewResult } from "../reviewCards/types.js";

export type { ReviewAutoState };

export interface ReviewCardsWireError {
  code: string;
  message: string;
  hint?: string;
  candidates?: string[];
}

export type ReviewCardsRequestMessage =
  | { type: "review_cards_list_request"; v: number; id: string; conversationIds?: string[]; taskIds?: string[] }
  | { type: "review_cards_get_request"; v: number; id: string; deckId: string }
  | { type: "review_cards_answer"; v: number; requestId: string; deckId: string; answers: ReviewAnswer[]; note?: string }
  | { type: "review_cards_dismiss"; v: number; deckId: string }
  /** 確認カードを自動で出すスイッチ（review-cards 15.5 節）。 */
  | { type: "review_cards_auto_set"; v: number; requestId: string; conversationId: string; on: boolean };

export type ReviewCardsReply =
  | {
      type: "review_cards_list_response"; v: number; id: string; decks: ReviewDeckSummary[]; error?: ReviewCardsWireError;
      /** 要求の `conversationIds` ごとのスイッチ（会話 ID → 状態）。`conversationIds` の無い要求では省く。 */
      auto?: Record<string, ReviewAutoState>;
    }
  | { type: "review_cards_get_response"; v: number; id: string; deck: ReviewDeck | null; error?: ReviewCardsWireError }
  | ({ type: "review_cards_answer_result"; v: number; requestId: string; deckId: string } & (
      { ok: true; result: ReviewResult } | { ok: false; error: ReviewCardsWireError }))
  | ({ type: "review_cards_auto_result"; v: number; requestId: string; conversationId: string } & (
      { ok: true; auto: ReviewAutoState } | { ok: false; error: ReviewCardsWireError; auto?: ReviewAutoState }))
  | { type: "error"; v: number; id: string; code: string; message: string };

export type ReviewCardsChanged = {
  type: "review_cards_changed"; v: number; conversation: string; conversationId: string; deck: ReviewDeckSummary | null;
};

/** スイッチの変更と、作成中（念押しで止めた間）の上げ下げ。つないでいる全部のクライアントへ届く。 */
export type ReviewCardsAutoChanged = {
  type: "review_cards_auto_changed"; v: number; conversation: string; conversationId: string; auto: ReviewAutoState;
};

export type ReviewCardsMessage =
  | ReviewCardsRequestMessage | Exclude<ReviewCardsReply, { type: "error" }> | ReviewCardsChanged | ReviewCardsAutoChanged;

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0");
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function error(value: unknown): boolean {
  return object(value) && id(value.code) && typeof value.message === "string" &&
    (value.hint === undefined || typeof value.hint === "string") &&
    (value.candidates === undefined || strings(value.candidates));
}

function autoState(value: unknown): boolean {
  return object(value) && typeof value.on === "boolean" && typeof value.available === "boolean" &&
    (value.reason === undefined || value.reason === "no_hook" || value.reason === "task" || value.reason === "agent") &&
    (value.creating === undefined || typeof value.creating === "boolean");
}

function deck(value: unknown): boolean {
  return object(value) && id(value.deckId) && id(value.conversation) && id(value.conversationId) && typeof value.title === "string" &&
    (value.state === "open" || value.state === "answered" || value.state === "superseded" || value.state === "dismissed");
}

export function isReviewCardsRequest(message: { type: string }): message is ReviewCardsRequestMessage {
  return message.type === "review_cards_list_request" || message.type === "review_cards_get_request" ||
    message.type === "review_cards_answer" || message.type === "review_cards_dismiss" || message.type === "review_cards_auto_set";
}

export function isReviewCardsReply(message: { type: string }): message is ReviewCardsReply {
  return message.type === "review_cards_list_response" || message.type === "review_cards_get_response" ||
    message.type === "review_cards_answer_result" || message.type === "review_cards_auto_result" || message.type === "error";
}

export function decodeReviewCards(raw: Record<string, unknown>, v: number): ReviewCardsMessage | null {
  switch (raw.type) {
    case "review_cards_list_request": {
      const { conversationIds, taskIds } = raw;
      if (!id(raw.id) || (conversationIds !== undefined && !strings(conversationIds)) ||
          (taskIds !== undefined && !strings(taskIds))) return null;
      return { type: raw.type, v, id: raw.id, conversationIds, taskIds };
    }
    case "review_cards_get_request":
      return id(raw.id) && id(raw.deckId) ? { type: raw.type, v, id: raw.id, deckId: raw.deckId } : null;
    case "review_cards_dismiss":
      return id(raw.deckId) ? { type: raw.type, v, deckId: raw.deckId } : null;
    case "review_cards_answer":
      // 内容・理由の候補・カードの所属は hub のストアで検証して相関エラーを返す。
      return id(raw.requestId) && id(raw.deckId) && Array.isArray(raw.answers) &&
        (raw.note === undefined || typeof raw.note === "string")
        ? { type: raw.type, v, requestId: raw.requestId, deckId: raw.deckId, answers: raw.answers, note: raw.note } : null;
    case "review_cards_auto_set":
      return id(raw.requestId) && id(raw.conversationId) && typeof raw.on === "boolean"
        ? { type: raw.type, v, requestId: raw.requestId, conversationId: raw.conversationId, on: raw.on } : null;
    case "review_cards_list_response":
      if (!id(raw.id) || !Array.isArray(raw.decks) || !raw.decks.every((entry) => deck(entry) && Number.isInteger(entry.cards))) return null;
      if (raw.auto !== undefined && !(object(raw.auto) && Object.entries(raw.auto).every(([key, value]) => id(key) && autoState(value)))) {
        return null;
      }
      break;
    case "review_cards_get_response":
      if (!id(raw.id) || (raw.deck !== null && !(object(raw.deck) && deck(raw.deck) && Array.isArray(raw.deck.cards)))) return null;
      break;
    case "review_cards_answer_result":
      if (!id(raw.deckId) || !id(raw.requestId) || (raw.ok === true ? !object(raw.result) : raw.ok !== false || !error(raw.error))) return null;
      break;
    case "review_cards_auto_result":
      if (!id(raw.requestId) || !id(raw.conversationId) || (raw.auto !== undefined && !autoState(raw.auto)) ||
          (raw.ok === true ? raw.auto === undefined : raw.ok !== false || !error(raw.error))) return null;
      break;
    case "review_cards_auto_changed":
      if (!id(raw.conversation) || !id(raw.conversationId) || !autoState(raw.auto)) return null;
      break;
    case "review_cards_changed":
      if (!id(raw.conversation) || !id(raw.conversationId) ||
          (raw.deck !== null && !(object(raw.deck) && deck(raw.deck) && Number.isInteger(raw.deck.cards)))) return null;
      break;
    default:
      return null;
  }
  if (raw.error !== undefined && !error(raw.error)) return null;
  return { ...raw, v } as ReviewCardsMessage;
}
