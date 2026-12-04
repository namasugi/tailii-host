export const REVIEW_CARD_REASONS = {
  look: ["位置・ずれ", "余白・大きさ", "色・コントラスト", "文字が切れる", "想定と違う"],
  text: ["言い回し", "長い", "用語が違う", "内容が誤り"],
  change: ["範囲が広い", "足りない", "不要な変更", "場所が違う"],
  behavior: ["動かない", "遅い・カクつく", "順番が違う", "想定と違う"],
  decision: ["別の案がいい", "理由が弱い", "保留にしたい"],
} as const;

export type ReviewCardKind = keyof typeof REVIEW_CARD_REASONS;
export type ReviewDeckState = "open" | "answered" | "superseded" | "dismissed";
export type ReviewCardShow =
  | { type: "text"; text: string; label?: string }
  | { type: "diff"; patch: string; truncated?: true; label?: string }
  | { type: "image"; path: string; bytes: number; mime: string; width: number; height: number; label?: string }
  | { type: "video"; path: string; bytes: number; mime: string; label?: string }
  | { type: "html"; path: string; bytes: number; mime: string; width?: number; label?: string }
  | { type: "url"; url: string; width?: number; label?: string };

export interface ReviewConversation {
  conversation: string;
  conversationId: string;
  cwd: string;
  title?: string;
  taskId?: string;
  attempt?: number;
  active?: boolean;
  codexThreadId?: string;
}

export interface ReviewCard {
  id: string;
  kind: ReviewCardKind;
  title: string;
  ask: string;
  show: ReviewCardShow[];
  before?: ReviewCardShow;
  options?: string[];
  refs?: string[];
}

export interface ReviewDeckSummary {
  deckId: string;
  conversation: string;
  conversationId: string;
  taskId?: string;
  attempt?: number;
  title: string;
  state: ReviewDeckState;
  createdAt: string;
  updatedAt: string;
  cards: number;
  carried?: number;
  ok?: number;
  fix?: number;
}

export interface TaskReviewDeck {
  deckId: string;
  cards: number;
  state: ReviewDeckState;
  carried?: number;
  ok?: number;
  fix?: number;
}

export interface ReviewPreviousDeck {
  deckId: string;
  cards: { cardId: string; answer?: ReviewAnswer; show: ReviewCardShow[] }[];
  ok: { cardId: string; title: string }[];
}

export interface ReviewDeck extends Omit<ReviewDeckSummary, "cards"> {
  cards: ReviewCard[];
  result?: ReviewResult;
  previous?: ReviewPreviousDeck;
}

export interface ReviewAnswer {
  cardId: string;
  verdict: "ok" | "fix" | "skip";
  reasons?: string[];
  note?: string;
}

export interface ReviewResult {
  requestId: string;
  answers: ReviewAnswer[];
  note?: string;
  text: string;
  answeredAt: string;
}

export class ReviewCardsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly candidates?: string[],
  ) {
    super(message);
    this.name = "ReviewCardsError";
  }
}

// 送信経路へまだ渡していないと分かる場合に限り使う。
export class ReviewDeliveryNotStarted extends ReviewCardsError {}

export function summarizeReviewDeck(deck: ReviewDeck): ReviewDeckSummary {
  const { cards, result, previous: _previous, ...summary } = deck;
  const counts = result && {
    ok: result.answers.filter((answer) => answer.verdict === "ok").length,
    fix: result.answers.filter((answer) => answer.verdict === "fix").length,
  };
  return { ...summary, cards: cards.length, ...counts };
}
