// Stop フックがターンの終わりを止めたときに会話ログへ残る行（review-cards 15.3）。
//
// Tailii の Stop フックは、確認カードを出し忘れたターンを 1 回だけ `{"decision":"block","reason":…}` で続けさせる。
// Claude Code（2.1.353 実測）はそのとき会話ログへ次の 3 行を書く:
//   - `type: "user"`・`isMeta: true`・元の発話と同じ `promptId`・本文 `Stop hook feedback:\n<reason>`
//   - `type: "attachment"`（`attachment.type: "hook_blocking_error"`・`hookEvent: "Stop"`）
//   - `type: "system"`・`subtype: "stop_hook_summary"`
// 1 行目は user 行なので、そのままでは利用者の発話・新しいターンの始まりに数えられ、発話の吹き出しにも出る。
// どれも利用者の発話ではなく、ターンも続いている（同じ promptId）ので、会話ログでは出さず境界にも数えない。

const STOP_HOOK_FEEDBACK_PREFIX = "Stop hook feedback:";

/** user 行の本文（文字列か text ブロックの連結）。 */
function userBody(record: Record<string, unknown>): string {
  const message = record["message"];
  if (typeof message !== "object" || message === null) return "";
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => typeof block === "object" && block !== null &&
    (block as Record<string, unknown>)["type"] === "text" && typeof (block as Record<string, unknown>)["text"] === "string"
    ? (block as Record<string, unknown>)["text"] as string : "").join("");
}

/** Stop フックが止めたときの user 行（`isMeta` で本文が `Stop hook feedback:` から始まる）か。 */
export function isStopHookFeedbackRecord(record: Record<string, unknown>): boolean {
  if (record["type"] !== "user" || record["isMeta"] !== true) return false;
  return userBody(record).trimStart().startsWith(STOP_HOOK_FEEDBACK_PREFIX);
}
