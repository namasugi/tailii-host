// heldPeerMessage.test.ts — ほかの会話から届いて保留されたメッセージの転写（held-peer-message）。
// フィクスチャは Claude Code 2.1.332 の実測。注記のみの pane と、権限モードの食い違いの確認画面を使う。

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  HELD_DIALOG_DELIVER,
  HELD_DIALOG_DENY,
  heldPeerNoticeText,
  parseHeldPeerNotice,
  screenShowsHeldMessageDialog,
} from "../src/shared/heldPeerMessage.js";
import { createSystemNoticeContext, systemNoticeText } from "../src/shared/systemNotice.js";
import { classifySubmitFrame } from "../src/backend/tmux.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/pane/${name}`, import.meta.url), "utf8");

/** 実測の transcript の本文（設定の hold。2.1.332）。 */
const REAL_HOLD_CONTENT =
  "Held peer message — from uds:/tmp/cc-socks/9042.sock [verified pid 9042] (peer claims name: ほかの会話から保留されたメッセージを iPhone に知らせる); " +
  "preview: «Test message for capturing the held-message screen; please reply with OK only.» — not delivered to Claude (1 held). " +
  "Your \"crossSessionInbound\" setting is \"hold\"; set it to \"accept\" to deliver held messages.";

describe("parseHeldPeerNotice", () => {
  test("実測の注記から送り主・名乗り・プレビュー・件数・原因を読む", () => {
    expect(parseHeldPeerNotice(REAL_HOLD_CONTENT)).toEqual({
      address: "uds:/tmp/cc-socks/9042.sock",
      claimedName: "ほかの会話から保留されたメッセージを iPhone に知らせる",
      preview: "Test message for capturing the held-message screen; please reply with OK only.",
      heldCount: 1,
      cause: "explicit-setting",
      reason: "Your \"crossSessionInbound\" setting is \"hold\"; set it to \"accept\" to deliver held messages.",
    });
  });

  test("長い本文の要約・名乗りの無い送り主・プレビュー無しも読む", () => {
    const long = parseHeldPeerNotice(
      "Held peer message — from uds:/tmp/cc-socks/1.sock; preview: «first line»…[3 lines, 412 chars total — expand to review before approving]" +
      " — not delivered to Claude (2 held). The sender did not attest its permission mode and this session bypasses prompts. " +
      "Review it below, or set \"crossSessionInbound\" to \"accept\".",
    );
    expect(long).toMatchObject({
      address: "uds:/tmp/cc-socks/1.sock", claimedName: null, preview: "first line", heldCount: 2, cause: "no-mode-asserted",
    });
    const bare = parseHeldPeerNotice(
      "Held peer message — from an unidentified session — not delivered to Claude (1 held). It will be delivered once the session finishes starting up.",
    );
    expect(bare).toMatchObject({ address: "an unidentified session", claimedName: null, preview: null, cause: "mode-unknown" });
  });

  test("名乗りやプレビューに区切りの文字が入っていても崩れない", () => {
    const parsed = parseHeldPeerNotice(
      "Held peer message — from uds:/tmp/cc-socks/2.sock (peer claims name: a (b) — c); preview: «x » — y» — not delivered to Claude (1 held). " +
      "The sending session's permission mode class doesn't match this session's. Review it below, or set \"crossSessionInbound\" to \"accept\".",
    );
    expect(parsed).toMatchObject({ claimedName: "a (b) — c", preview: "x » — y", cause: "mode-mismatch" });
  });

  test("未知の理由は unknown・形の違う行は null", () => {
    expect(parseHeldPeerNotice(
      "Held peer message — from uds:/x — not delivered to Claude (1 held). Something new.",
    )).toMatchObject({ cause: "unknown", reason: "Something new." });
    expect(parseHeldPeerNotice("Remote Control disconnected — /login")).toBeNull();
    expect(parseHeldPeerNotice("Held peer message — from uds:/x")).toBeNull();
  });
});

describe("heldPeerNoticeText", () => {
  test("設定の hold: 届かない理由と設定の変え方を出す", () => {
    const notice = parseHeldPeerNotice(REAL_HOLD_CONTENT);
    expect(notice).not.toBeNull();
    expect(heldPeerNoticeText(notice!)).toBe(
      "⇄ ほかの会話「ほかの会話から保留されたメッセージを iPhone に知らせる」からのメッセージ" +
      "「Test message for capturing the held-message screen; please reply with OK only.」が保留されています。" +
      "Claude にはまだ届いていません。" +
      "設定 crossSessionInbound が hold のためです。届けるには、ホストの設定で crossSessionInbound を accept にしてください。",
    );
  });

  test("権限モードの食い違い: 確認のカードで選ぶよう案内する", () => {
    const text = heldPeerNoticeText({
      address: "uds:/x", claimedName: null, preview: null, heldCount: 1, cause: "mode-mismatch", reason: "",
    });
    expect(text).toBe(
      "⇄ ほかの会話からのメッセージが保留されています。Claude にはまだ届いていません。" +
      "送り主とこの会話の権限モードが違うためです。届けるか捨てるかを、確認のカードで選んでください（選ばないと既定では 5 分で捨てられます）。",
    );
  });

  test("長いプレビューは切る", () => {
    const text = heldPeerNoticeText({
      address: "uds:/x", claimedName: "n", preview: "あ".repeat(200), heldCount: 1, cause: "mode-unknown", reason: "",
    });
    expect(text).toContain(`「${"あ".repeat(80)}…」`);
    expect(text).toContain("会話の起動が終わると届きます。");
  });
});

describe("systemNoticeText: 保留の注記", () => {
  test("実測の system 行を日本語の注記へ（汎用 warning の英語 200 字切りにしない）", () => {
    const rec = { type: "system", subtype: "informational", level: "warning", content: REAL_HOLD_CONTENT };
    const ctx = createSystemNoticeContext();
    const text = systemNoticeText(rec, ctx);
    expect(text?.startsWith("⇄ ほかの会話「")).toBe(true);
    expect(text).not.toContain("Held peer message");
    // 同じ本文がもう 1 件保留されても（別のメッセージ）それぞれ出す。
    expect(systemNoticeText(rec, ctx)).toBe(text);
  });
});

describe("screenShowsHeldMessageDialog", () => {
  const dialog = fixture("held-message-dialog-120x40.ansi");

  test.each(["120x40", "80x24", "60x14", "60x14-deliver"])(
    "%s の確認画面（実測）を見分け、送信の門番はダイアログとして扱う",
    (size) => {
      const screen = fixture(`held-message-dialog-${size}.ansi`);
      expect(screenShowsHeldMessageDialog(screen)).toBe(true);
      expect(classifySubmitFrame(screen)).toBe("dialog");
    },
  );

  test("注記の行だけ（設定の hold・実測）は確認画面ではない", () => {
    const notice = fixture("held-peer-notice-hold.ansi");
    expect(screenShowsHeldMessageDialog(notice)).toBe(false);
    expect(classifySubmitFrame(notice)).not.toBe("dialog");
  });

  test("本文の引用（カーソル無し・並びが崩れている・見出し無し）では真にしない", () => {
    expect(screenShowsHeldMessageDialog(dialog.replace(`❯ ${HELD_DIALOG_DENY}`, `  ${HELD_DIALOG_DENY}`))).toBe(false);
    expect(screenShowsHeldMessageDialog(
      dialog.replace(`${HELD_DIALOG_DENY}\n`, `${HELD_DIALOG_DENY}\n     something else\n`),
    )).toBe(false);
    expect(screenShowsHeldMessageDialog(dialog.replace(`   ${HELD_DIALOG_DELIVER}`, ` ❯ ${HELD_DIALOG_DELIVER}`))).toBe(false);
    expect(screenShowsHeldMessageDialog(dialog.replace(
      HELD_DIALOG_DENY, "Deny — drop it and tell the sender it\n   was declined",
    ))).toBe(false);
    expect(screenShowsHeldMessageDialog(dialog.replace("Held message from another session", "Some other title"))).toBe(false);
  });
});
