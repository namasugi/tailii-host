import { record, string } from "./input.js";
import { REVIEW_CARD_REASONS, ReviewCardsError, type ReviewAnswer, type ReviewDeck, type ReviewResult } from "./types.js";

function invalidAnswer(field: string, reason: string): never {
  throw new ReviewCardsError("invalid_answer", "確認カードの答えを確認してください。", `${field} ${reason}`);
}

export function normalizeReviewAnswer(
  deck: ReviewDeck, requestId: string, rawAnswers: unknown, rawNote?: unknown,
): Pick<ReviewResult, "requestId" | "answers" | "note"> {
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256 || /[\x00-\x1f\x7f]/.test(requestId)) {
    invalidAnswer("requestId", "は 1〜256 字で指定してください。");
  }
  if (!Array.isArray(rawAnswers) || rawAnswers.length > deck.cards.length) {
    invalidAnswer("answers", "はカードごとの答えを配列で指定してください。");
  }
  try {
    const note = rawNote === undefined ? undefined
      : string(rawNote, "note", 2000, { allowEmpty: true }).trim() || undefined;
    const cards = new Map(deck.cards.map((card) => [card.id, card]));
    const answers = new Map<string, ReviewAnswer>();
    for (const [index, value] of rawAnswers.entries()) {
      const field = `answers[${index}]`;
      const item = record(value, field);
      const cardId = string(item.cardId, `${field}.cardId`, 40);
      const card = cards.get(cardId);
      if (!card) invalidAnswer(`${field}.cardId`, "に対応するカードがありません。");
      if (answers.has(cardId)) invalidAnswer(`${field}.cardId`, "が重複しています。");
      const verdict = item.verdict;
      if (verdict !== "ok" && verdict !== "fix" && verdict !== "skip") invalidAnswer(`${field}.verdict`, "は ok・fix・skip のいずれかを指定してください。");
      if (item.reasons !== undefined && (!Array.isArray(item.reasons) || item.reasons.length > 9)) {
        invalidAnswer(`${field}.reasons`, "にはカードの候補を配列で指定してください。");
      }
      const reasons = Array.isArray(item.reasons) ? item.reasons : [];
      const chosen = [...new Set(reasons)];
      const options = [...(card.options ?? []), ...REVIEW_CARD_REASONS[card.kind]];
      if (chosen.some((reason) => typeof reason !== "string" || !options.includes(reason))) {
        invalidAnswer(`${field}.reasons`, "にこのカードの候補にない指摘が含まれています。");
      }
      const comment = item.note === undefined ? undefined
        : string(item.note, `${field}.note`, 300, { allowEmpty: true }).trim() || undefined;
      if (verdict === "fix") {
        if (!chosen.length && !comment) invalidAnswer(field, "には指摘の候補か文を指定してください。");
      } else if (chosen.length || comment) {
        invalidAnswer(field, "の候補と文は指摘のときだけ指定できます。");
      }
      answers.set(cardId, {
        cardId, verdict,
        ...(chosen.length ? { reasons: [...new Set(options)].filter((reason) => chosen.includes(reason)) } : {}),
        ...(comment ? { note: comment } : {}),
      });
    }
    return {
      requestId,
      answers: deck.cards.map(({ id }) => answers.get(id) ?? { cardId: id, verdict: "skip" }),
      ...(note ? { note } : {}),
    };
  } catch (error) {
    if (error instanceof ReviewCardsError && error.code === "invalid_card") {
      throw new ReviewCardsError("invalid_answer", "確認カードの答えを確認してください。", error.hint);
    }
    throw error;
  }
}

export function reviewFixLines(deck: ReviewDeck, answers: readonly ReviewAnswer[]): string[] {
  const titles = new Map(deck.cards.map((card) => [card.id, card.title]));
  return answers.filter(({ verdict }) => verdict === "fix").map(({ cardId, reasons, note }) => {
    const detail = [reasons?.join(" / "), note].filter(Boolean).join(" — ").replace(/\r?\n/g, "\n  ");
    return `- [${cardId}] ${titles.get(cardId)}: ${detail}`;
  });
}

export function formatReviewResult(
  deck: ReviewDeck, answers: readonly ReviewAnswer[], note?: string,
): string {
  const fixes = answers.filter((answer) => answer.verdict === "fix");
  const oks = answers.filter((answer) => answer.verdict === "ok");
  const skips = answers.filter((answer) => answer.verdict === "skip");
  const lines: string[] = [];
  if (oks.length === deck.cards.length) {
    lines.push("全部 OK です。");
  } else {
    const counts = [`OK ${oks.length}`, `指摘 ${fixes.length}`];
    if (skips.length) counts.push(`未確認 ${skips.length}`);
    lines.push(`確認カードの結果です（${deck.cards.length} 枚: ${counts.join("・")}）。`);
    if (fixes.length) {
      lines.push("", "指摘", ...reviewFixLines(deck, fixes));
    }
    if (oks.length || skips.length) lines.push("");
    if (oks.length) lines.push(`OK: ${oks.map(({ cardId }) => cardId).join(", ")}`);
    if (skips.length) lines.push(`未確認: ${skips.map(({ cardId }) => cardId).join(", ")}`);
  }
  if (note) lines.push("", "ほかに伝えること:", note);
  if (fixes.length) {
    lines.push("", "指摘のカードを直したら、同じ id でもう一度 tailii-host review put で出してください。直したことで見た目が変わったほかのカードも出してください。");
  }
  if (oks.length !== deck.cards.length) lines.push(`詳しい形: tailii-host review show ${deck.deckId} --json`);
  return lines.join("\n");
}
