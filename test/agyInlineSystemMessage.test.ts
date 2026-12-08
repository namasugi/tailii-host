// agyInlineSystemMessage.test.ts — 応答の本文に混ざって届くシステムの知らせを除く

import { describe, expect, it } from "vitest";
import { AgyAssistantTextGuard, stripAgyInlineSystemMessages } from "../src/agy/agyInlineSystemMessage.js";

// agy 1.5.26 + gemini-4-neon の会話ログにあった形（中身は伏せた）。
const REPLY = "全 266 本の生成を完了しました。\n\n完了次第、最終レビューと結果をご報告します。";
const INLINE =
  "\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n" +
  "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T09:00:46Z sender=00000000-0000-4000-8000-000000000000/task-391 " +
  "priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 600s: make test\n</SYSTEM_MESSAGE>";

function streamed(text: string, pieces: number[]): string {
  const guard = new AgyAssistantTextGuard();
  let out = "";
  let at = 0;
  for (const end of [...pieces, text.length]) {
    out += guard.push(text.slice(at, end));
    at = end;
  }
  return out + guard.flush();
}

describe("stripAgyInlineSystemMessages", () => {
  it("応答の後ろの `user` とシステムの知らせを除く", () => {
    expect(stripAgyInlineSystemMessages(REPLY + INLINE)).toBe(REPLY);
  });

  it("知らせの後ろに本文が続けば、そこからまた出す。知らせが複数でも順に除く", () => {
    expect(stripAgyInlineSystemMessages(`${REPLY}${INLINE}\n続けて確認します。`)).toBe(`${REPLY}\n続けて確認します。`);
    expect(stripAgyInlineSystemMessages(`前${INLINE}\n中${INLINE}`)).toBe("前\n中");
  });

  it("前置きの無い形も除く。閉じタグが来ないまま終わったら、そこまでを除く", () => {
    expect(stripAgyInlineSystemMessages("終わりました。\nuser\n<SYSTEM_MESSAGE>\n[Message] …\n</SYSTEM_MESSAGE>")).toBe("終わりました。");
    expect(stripAgyInlineSystemMessages("終わりました。\nuser\n<SYSTEM_MESSAGE>\n[Message] …")).toBe("終わりました。");
  });

  it("発言がまるごと知らせなら空になる", () => {
    expect(stripAgyInlineSystemMessages(INLINE.slice(1))).toBe("");
    expect(stripAgyInlineSystemMessages(INLINE)).toBe("");
  });

  it("`user` だけの行や、文中のタグの話はそのまま残す", () => {
    const tables = "テーブルは次の 2 つです。\nuser\nposts";
    expect(stripAgyInlineSystemMessages(tables)).toBe(tables);
    const explain = "agy は知らせを `<SYSTEM_MESSAGE>` で囲んで渡します。\nuser の発言とは別です。";
    expect(stripAgyInlineSystemMessages(explain)).toBe(explain);
  });
});

describe("AgyAssistantTextGuard", () => {
  it("差分の切れ目がどこでも、つないだ結果は完成した本文から切ったものと同じ", () => {
    for (const text of [REPLY + INLINE, INLINE.slice(1), `前${INLINE}\n中${INLINE}\n後`, "表:\nuser\nposts\n", "末尾が改行\n", REPLY]) {
      const expected = stripAgyInlineSystemMessages(text);
      for (let split = 0; split <= text.length; split += 1) {
        expect(streamed(text, [split])).toBe(expected);
      }
      // 1 文字ずつ届く場合
      expect(streamed(text, Array.from({ length: text.length }, (_, index) => index))).toBe(expected);
    }
  });

  it("知らせの始まり・終わりかもしれない末尾だけを持ち、関係の無い文はすぐ出す", () => {
    const guard = new AgyAssistantTextGuard();
    expect(guard.push("完了しました。\nus")).toBe("完了しました。");
    expect(guard.push("er\nThe following is a <SYSTEM_")).toBe("");
    expect(guard.push("MESSAGE> not actually sent")).toBe("");
    expect(guard.isCut).toBe(true);
    expect(guard.push("\n<SYSTEM_MESSAGE>…</SYSTEM_")).toBe("");
    expect(guard.push("MESSAGE>\n続き")).toBe("\n続き");
    expect(guard.isCut).toBe(false);
    expect(guard.flush()).toBe("");
  });

  it("持っていた末尾が知らせでなかったら、次の差分と一緒に出す。発言の終わりでは持っていた分を返す", () => {
    const guard = new AgyAssistantTextGuard();
    expect(guard.push("一覧:\nuser")).toBe("一覧:");
    expect(guard.push("\nposts")).toBe("\nuser\nposts");
    expect(guard.push("\n")).toBe("");
    expect(guard.flush()).toBe("\n");
  });

  it("flush の後は次の発言として使える（切った状態も戻る）", () => {
    const guard = new AgyAssistantTextGuard();
    guard.push(REPLY + INLINE);
    expect(guard.flush()).toBe("");
    expect(guard.isCut).toBe(false);
    expect(guard.push("次の発言")).toBe("次の発言");
    expect(guard.flush()).toBe("");
  });
});
