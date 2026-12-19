import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { markReviewCardsCleanup } from "../../hub/reviewCardsCleanup.js";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import type { ReviewCardsRequestMessage } from "../../protocol/reviewCardsMessages.js";
import { engineDiag, type HandlerRegistry, type HandlerContext } from "../context.js";

type ReviewCardsResponse = Extract<HubServerMessage, { type: "review_cards_app_response" }>;
type CleanupResponse = Extract<HubServerMessage, { type: "review_cards_conversation_deleted_result" }>;

function requestReviewCards(message: ReviewCardsRequestMessage, ctx: HandlerContext): void {
  const id = randomUUID();
  const v = ctx.state.negotiatedVersion;
  const error = { code: "unavailable", message: "確認カードの接続が切れました。もう一度お試しください。" };
  ctx.trackBackground((async () => {
    try {
      if (await ctx.hubLink.waitUntilReady?.(10_000) === false ||
          ctx.hubLink.reviewCardsAvailable?.() === false) throw new Error("Review Cards Hub unavailable");
      const response = await ctx.hubRpc<ReviewCardsResponse>(
        { type: "review_cards_app_request", id, payload: { ...message, v } }, id,
        message.type === "review_cards_answer" ? 120_000 : 10_000,
      );
      ctx.writer.write(response.payload);
    } catch (failure) {
      engineDiag(`確認カードの通信に失敗: ${String(failure)}`);
      switch (message.type) {
        case "review_cards_answer":
          ctx.writer.write({ type: "review_cards_answer_result", v, requestId: message.requestId, deckId: message.deckId, ok: false, error });
          break;
        case "review_cards_get_request":
          ctx.writer.write({ type: "review_cards_get_response", v, id: message.id, deck: null, error });
          break;
        case "review_cards_list_request":
          ctx.writer.write({ type: "review_cards_list_response", v, id: message.id, decks: [], error });
          break;
        case "review_cards_dismiss":
          ctx.writer.write({ type: "error", v, id: message.deckId, ...error });
          break;
        case "review_cards_auto_set":
          ctx.writer.write({
            type: "review_cards_auto_result", v, requestId: message.requestId, conversationId: message.conversationId, ok: false, error,
          });
          break;
      }
    }
  })());
}

export const reviewCardsHandlers: HandlerRegistry = {
  review_cards_list_request: requestReviewCards,
  review_cards_get_request: requestReviewCards,
  review_cards_answer: requestReviewCards,
  review_cards_dismiss: requestReviewCards,
  review_cards_auto_set: requestReviewCards,
};

export async function removeConversationReviewCards(conversationId: string, ctx: HandlerContext): Promise<void> {
  if (ctx.hubLink.reviewCardsAvailable === undefined) return;
  const id = randomUUID();
  try {
    markReviewCardsCleanup(join(ctx.homeDir, ".tailii", "review-cards"), conversationId);
  } catch (error) {
    engineDiag(`確認カードの削除依頼を記録できませんでした conversationId=${conversationId}: ${String(error)}`);
  }
  try {
    if (await ctx.hubLink.waitUntilReady?.(5_000) === false ||
        !ctx.hubLink.reviewCardsAvailable()) throw new Error("Review Cards Hub unavailable");
    const response = await ctx.hubRpc<CleanupResponse>(
      { type: "review_cards_conversation_deleted", id, conversationId }, id, 5_000,
    );
    if (!response.ok) engineDiag(`確認カードの削除に失敗 conversationId=${conversationId}`);
  } catch (error) {
    engineDiag(`確認カードの削除に失敗 conversationId=${conversationId}: ${String(error)}`);
  }
}
