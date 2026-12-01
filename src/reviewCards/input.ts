import { isAbsolute, relative, resolve } from "node:path";
import { gitDiff } from "../services/gitService.js";
import { snapshotMedia, type ReviewMediaContext } from "./media.js";
import { REVIEW_CARD_REASONS, ReviewCardsError, type ReviewCard, type ReviewCardKind, type ReviewCardShow } from "./types.js";

export const MAX_REVIEW_CARDS = 24;
const MAX_PATCH_CHARACTERS = 20_000;
const ID = /^[a-zA-Z0-9-]{1,40}$/;

export function invalidCard(field: string, reason: string): never {
  throw new ReviewCardsError("invalid_card", "確認カードの内容を確認してください。", `${field} ${reason}`);
}

export function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidCard(field, "はオブジェクトで指定してください。");
  return value as Record<string, unknown>;
}

export function string(value: unknown, field: string, max: number, options?: { singleLine?: boolean; allowEmpty?: boolean }): string {
  if (typeof value !== "string" || (!options?.allowEmpty && !value.trim()) || value.includes("\0")) {
    invalidCard(field, "は文字列で指定してください。");
  }
  if ([...value].length > max) invalidCard(field, `は ${max} 字までです。`);
  if (options?.singleLine && /[\r\n\u0085\u2028\u2029]/.test(value)) invalidCard(field, "は 1 行で指定してください。");
  return value;
}

function optionalStrings(
  value: unknown, field: string, maxItems: number, maxChars: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) invalidCard(field, `は ${maxItems} 件までの配列で指定してください。`);
  return value.map((item, index) => string(item, `${field}[${index}]`, maxChars, { singleLine: true }));
}

function renderWidth(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4096) {
    invalidCard(field, "は 1〜4096 の整数で指定してください。");
  }
  return value;
}

function localUrl(value: unknown, field: string): string {
  const url = string(value, field, 4096, { singleLine: true });
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?=[/?#]|$)/i.test(url) || /[\s\\]/.test(url)) {
    invalidCard(field, "にはポート付きの HTTP ループバック URL を指定してください。");
  }
  try {
    const parsed = new URL(url);
    if (parsed.port === "0") invalidCard(field, "には有効なポート番号を指定してください。");
  } catch {
    invalidCard(field, "には有効なポート番号を指定してください。");
  }
  return url;
}

function truncatePatch(patch: string, gitTruncated = false): { patch: string; truncated?: true } {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!gitTruncated && lines.length <= 200 && patch.length <= MAX_PATCH_CHARACTERS) return { patch };
  const prefix = lines.slice(0, 200).join("\n").slice(0, MAX_PATCH_CHARACTERS);
  return { patch: prefix.replace(/[\uD800-\uDBFF]$/, ""), truncated: true };
}

async function resolveDiff(
  item: Record<string, unknown>, field: string, cwd: string,
): Promise<{ patch: string; truncated?: true }> {
  if (item.patch !== undefined) {
    if (item.file !== undefined || item.range !== undefined) invalidCard(field, "は patch か file と range のどちらかを指定してください。");
    return truncatePatch(string(item.patch, `${field}.patch`, 200_000));
  }
  const file = string(item.file, `${field}.file`, 4096, { singleLine: true });
  const range = item.range;
  if (range !== "working" && range !== "staged") invalidCard(`${field}.range`, "は working か staged を指定してください。");
  const path = relative(cwd, resolve(cwd, file));
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path) || path.startsWith(":") || /[*?\[]/.test(path)) {
    invalidCard(`${field}.file`, "は作業フォルダ内の 1 ファイルを指定してください。");
  }
  const diff = await gitDiff(cwd, { file: path, staged: range === "staged" });
  if (!diff.isRepo || !diff.diff) invalidCard(`${field}.file`, "の差分が見つかりません。");
  return truncatePatch(diff.diff, diff.truncated);
}

async function resolveShow(
  source: unknown, field: string, context: ReviewMediaContext,
): Promise<ReviewCardShow> {
  const item = record(source, field);
  const label = item.label === undefined ? undefined : string(item.label, `${field}.label`, 60, { singleLine: true });
  switch (item.type) {
    case "text":
      return { type: item.type, text: string(item.text, `${field}.text`, 2000), label };
    case "diff":
      return { type: item.type, ...await resolveDiff(item, field, context.cwd), label };
    case "url":
      return { type: item.type, url: localUrl(item.url, `${field}.url`), width: renderWidth(item.width, `${field}.width`), label };
    case "image":
    case "video":
    case "html": {
      const path = string(item.path, `${field}.path`, 4096);
      const width = item.type === "html" ? renderWidth(item.width, `${field}.width`) : undefined;
      return { ...await snapshotMedia(item.type, path, `${field}.path`, context, width), label };
    }
    default:
      return invalidCard(`${field}.type`, "は image・text・diff・video・html・url のどれかを指定してください。");
  }
}

export async function prepareReviewCards(
  value: unknown, context: ReviewMediaContext, existing: readonly ReviewCard[],
): Promise<{ title?: string; cards: ReviewCard[] }> {
  const deck = record(value, "deck");
  const title = deck.title === undefined ? undefined : string(deck.title, "title", 60, { singleLine: true });
  if (!Array.isArray(deck.cards) || deck.cards.length < 1 || deck.cards.length + existing.length > MAX_REVIEW_CARDS) {
    invalidCard("cards", `は 1 組につき 1〜${MAX_REVIEW_CARDS} 枚までです。`);
  }

  const ids = new Set(existing.map((card) => card.id));
  const rawCards = deck.cards.map((item, index) => {
    const field = `cards[${index}]`;
    const card = record(item, field);
    const id = card.id;
    if (id !== undefined) {
      if (typeof id !== "string" || !ID.test(id)) invalidCard(`${field}.id`, "は半角英数字と - の 1〜40 字で指定してください。");
      if (ids.has(id)) invalidCard(`${field}.id`, "が同じ組で重複しています。");
      ids.add(id);
    }
    return { card, field, id: id as string | undefined };
  });

  const cards: ReviewCard[] = [];
  let next = existing.length + 1;
  for (const { card, field, id } of rawCards) {
    if (typeof card.kind !== "string" || !Object.hasOwn(REVIEW_CARD_REASONS, card.kind)) {
      invalidCard(`${field}.kind`, "は look・text・change・behavior・decision のどれかを指定してください。");
    }
    const title = string(card.title, `${field}.title`, 60, { singleLine: true });
    const ask = string(card.ask, `${field}.ask`, 200);
    if (!Array.isArray(card.show) || card.show.length < 1 || card.show.length > 4) {
      invalidCard(`${field}.show`, "は 1〜4 件で指定してください。");
    }
    const options = optionalStrings(card.options, `${field}.options`, 4, 30);
    const refs = optionalStrings(card.refs, `${field}.refs`, 4, 4096);
    refs?.forEach((ref, index) => {
      if (!/^.+:[1-9]\d*$/.test(ref)) invalidCard(`${field}.refs[${index}]`, "は パス:行 で指定してください。");
    });
    let cardId = id;
    if (cardId === undefined) {
      while (ids.has(`c${next}`)) next++;
      cardId = `c${next++}`;
      ids.add(cardId);
    }
    const show: ReviewCardShow[] = [];
    for (const [index, source] of card.show.entries()) {
      show.push(await resolveShow(source, `${field}.show[${index}]`, context));
    }
    const before = card.before === undefined ? undefined : await resolveShow(card.before, `${field}.before`, context);
    cards.push({ id: cardId, kind: card.kind as ReviewCardKind, title, ask, show, before, options, refs });
  }
  return { title, cards };
}
