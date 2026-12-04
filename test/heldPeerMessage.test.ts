// heldPeerMessage.test.ts — ほかの会話から届いて保留されたメッセージの転写（held-peer-message）。
// フィクスチャは Claude Code 2.1.332 の実測。注記のみの pane と、権限モードの食い違いの確認画面を使う。
// 返事のないまま期限が切れた注記と、その前後の画面は 2.1.334 の実測（held-message-expired.jsonl ほか）。

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  HELD_DIALOG_DELIVER,
  HELD_DIALOG_DENY,
  heldMessageAlwaysSelection,
  heldPeerExpiredNoticeText,
  heldPeerNoticeText,
  parseHeldPeerExpiredNotice,
  parseHeldPeerNotice,
  screenShowsHeldMessageDialog,
} from "../src/shared/heldPeerMessage.js";
import { createSystemNoticeContext, systemNoticeText } from "../src/shared/systemNotice.js";
import { cancelChoiceDialog, classifySubmitFrame } from "../src/backend/tmux.js";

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

/** 実測の transcript（2.1.334）: 保留の注記と、5 分後の期限切れの注記の 2 行。 */
const expiredRecords = (): Array<Record<string, unknown>> =>
  readFileSync(new URL("./fixtures/held-message-expired.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("期限切れの注記（2.1.333〜）", () => {
  test("実測の transcript: 保留の注記に続いて、期限切れの注記も日本語にする", () => {
    const records = expiredRecords();
    expect(records.map((rec) => [rec["type"], rec["subtype"], rec["level"]])).toEqual([
      ["system", "informational", "warning"],
      ["system", "informational", "warning"],
    ]);
    const ctx = createSystemNoticeContext();
    const [held, expired] = records.map((rec) => systemNoticeText(rec, ctx));
    expect(held).toContain("Claude にはまだ届いていません。送り主とこの会話の権限モードが違うためです。");
    expect(expired).toBe(
      "⇄ ほかの会話から保留されていたメッセージは、返事がないまま期限が切れたため捨てられました。" +
      "Claude には届いていません。送り主が同じホストの Claude Code の会話なら、届かなかったことが送り主に伝わります。" +
      "必要なら、送り主の会話に送り直しを頼んでください。" +
      "待つ時間は、ホストの /config の「Dialog expiry」で延ばせます。",
    );
    expect(expired).not.toContain("A held message");
  });

  test("設定の案内の 1 文が無い形（--settings・環境変数で待つ時間を決めたとき）", () => {
    const notice = parseHeldPeerExpiredNotice("A held message was dropped because nobody answered in time.");
    expect(notice).toEqual({ showsConfigHint: false });
    const text = heldPeerExpiredNoticeText(notice!);
    expect(text).toContain("返事がないまま期限が切れたため捨てられました。");
    expect(text).not.toContain("Dialog expiry");
  });

  test("ほかの文は期限切れの注記として読まない", () => {
    expect(parseHeldPeerExpiredNotice("That held message wasn't delivered: cross-session messaging was turned off")).toBeNull();
    expect(parseHeldPeerExpiredNotice("Held peer message — from uds:/x — not delivered to Claude (1 held).")).toBeNull();
  });

  test("期限切れの後の画面（実測）は確認画面ではなく、送信の門番も止めない", () => {
    expect(screenShowsHeldMessageDialog(fixture("held-message-dialog-2.1.334-120x40.ansi"))).toBe(true);
    const after = fixture("held-message-expired-120x40.ansi");
    expect(screenShowsHeldMessageDialog(after)).toBe(false);
    expect(classifySubmitFrame(after)).not.toBe("dialog");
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

describe("いつも届ける場合の確認画面（2.1.333 の実測）", () => {
  test.each([
    ["120x40", 0],
    ["80x24", 0],
    ["60x14", 0],
    ["40x14", 0],
    ["120x40-manual", 0],
    ["120x40-session", 1],
  ])("%s の画面とカーソルを読み、本文の送信を止める", (size, selected) => {
    const screen = fixture(`held-message-always-confirm-2.1.333-${size}.ansi`);
    expect(heldMessageAlwaysSelection(screen)?.selected).toBe(selected);
    expect(screenShowsHeldMessageDialog(screen)).toBe(true);
    expect(classifySubmitFrame(screen)).toBe("dialog");
  });

  test.each(["120x40", "60x14"])("すべての会話向けの確認画面 %s でも本文を打たない", (size) => {
    const screen = fixture(`held-message-always-global-confirm-2.1.333-${size}.ansi`);
    expect(heldMessageAlwaysSelection(screen)).toBeNull();
    expect(screenShowsHeldMessageDialog(screen)).toBe(true);
    expect(classifySubmitFrame(screen)).toBe("dialog");
  });

  test.each(["dialog", "always-confirm"])("スクリーンリーダー向けの %s も送信を止める", (stage) => {
    const screen = fixture(`held-message-${stage}-2.1.333-120x40-ax.ansi`);
    expect(heldMessageAlwaysSelection(screen)).toBeNull();
    expect(screenShowsHeldMessageDialog(screen)).toBe(true);
    expect(classifySubmitFrame(screen)).toBe("dialog");
  });

  test("選択肢を閉じて送る経路も Esc を打たない", async () => {
    const screen = fixture("held-message-always-confirm-2.1.333-120x40.ansi");
    const outcome = await cancelChoiceDialog({
      screen,
      capture: async () => screen,
      sendEscape: async () => { throw new Error("確認中に Esc が送られた"); },
      detect: () => true,
      pollMs: 0,
      maxPolls: 0,
    });
    expect(outcome).toBe("absent");
  });

  test("権限モード変更で自動配送を一時停止した注記を transcript で日本語にする", () => {
    const record = {
      type: "system", subtype: "informational", level: "warning",
      content: "Always deliver is paused because this session now runs commands without asking. " +
        "The next held message will ask you again. It comes back on when this session asks before acting.",
    };
    expect(systemNoticeText(record)).toBe(
      "⇄ この会話が確認なしでコマンドを実行するモードに切り替わったため、「いつも届ける」を一時停止しました。" +
      "次にメッセージが保留されたときは、届けるかどうかを改めて確認します。" +
      "実行前に確認するモードに戻ると、自動配送が再開します。",
    );
    const screen = fixture("held-message-always-paused-2.1.333-120x40.ansi");
    expect(screenShowsHeldMessageDialog(screen)).toBe(false);
    expect(classifySubmitFrame(screen)).toBe("submitted");
  });
});
