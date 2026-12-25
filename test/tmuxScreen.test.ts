import { describe, expect, it } from "vitest";
import {
  drawTmuxScreen, glyphWidthFormat, parseTmuxStatus, TMUX_STATUS_FORMAT, tmuxRows, unknownGlyphs, type TmuxPicture,
} from "../src/terminal/tmuxScreen.js";

const none = new Map<string, number>();
const rows = (...lines: string[]) => tmuxRows(lines, none);

describe("tmux の行を、1 行ずつ閉じた形に直す", () => {
  it("見た目は前の行から続くので、行の頭で付け直して終わりで外す", () => {
    expect(rows("\x1b[1m\x1b[31mred", "still", "\x1b[0mplain", "none")).toEqual([
      "\x1b[1m\x1b[31mred\x1b[0m", "\x1b[1;31mstill\x1b[0m", "\x1b[1;31m\x1b[0mplain", "none",
    ]);
  });

  it("色は種類ごとに最後の指定だけを続け、256 色と 24 ビットの数を別の指定と取り違えない", () => {
    const next = (line: string) => rows(line, "x")[1];
    expect(next("\x1b[38;5;4;48;2;1;4;9m")).toBe("\x1b[38;5;4;48;2;1;4;9mx\x1b[0m");
    expect(next("\x1b[31m\x1b[38;5;200m\x1b[92m")).toBe("\x1b[92mx\x1b[0m");
    expect(next("\x1b[4:3m\x1b[58;2;1;2;3m\x1b[44m")).toBe("\x1b[4:3;58;2;1;2;3;44mx\x1b[0m");
    expect(next("\x1b[31;42;58;5;9m\x1b[39m\x1b[49m\x1b[59m")).toBe("x");
    expect(next("\x1b[31;1m\x1b[m")).toBe("x");
    expect(next("\x1b[31m\x1b[0;32m")).toBe("\x1b[32mx\x1b[0m");
  });

  it("昔の罫線の字を直し、切り替えが行をまたいでも続ける", () => {
    expect(rows("\x0elqqk\x0f x", "\x0ex", "x\x0fx")).toEqual(["┌──┐ x", "│", "│x"]);
  });

  it("右端の空白は、見た目が付いていなければ落とす", () => {
    expect(rows("abc   ", "   ", "\x1b[44m  ", "a\x1b[41m \x1b[0m  ")).toEqual(["abc", "", "\x1b[44m  \x1b[0m", "\x1b[44ma\x1b[41m \x1b[0m"]);
  });

  it("幅の見立てが分かれる字の後ろに、次の桁を書き添える", () => {
    const widths = new Map([["⏺", 1], ["⚠", 1], ["🎉", 2], ["👩", 2], ["💻", 2], ["❤", 1], ["🔥", 2], ["🇯", 1], ["🇵", 1], ["👍", 2], ["✊", 2], ["🏽", 2], ["\u0301", 0], ["\u200d", 0]]);
    const width = (glyph: string) => Number(/\x1b\[(\d+)G$/.exec(tmuxRows([glyph], widths)[0]!)?.[1]) - 1;
    expect(tmuxRows(["あ ⏺ x"], widths)).toEqual(["あ ⏺\x1b[5G x"]);
    expect(tmuxRows(["\x1b]8;;https://example.com\x1b\\⏺\x1b]8;;\x1b\\y"], widths))
      .toEqual(["\x1b]8;;https://example.com\x1b\\⏺\x1b[2G\x1b]8;;\x1b\\y"]);
    // 色つきの印・つないだ絵文字・国旗・肌の色は、前の字に重なる。
    for (const [glyph, columns] of [["⚠", 1], ["⚠️", 2], ["👩‍💻", 2], ["❤️‍🔥", 2], ["❤‍🔥", 1], ["🇯🇵", 2], ["👍🏽", 2], ["e\u0301", 1], ["あ\ufe0f", 2]] as const) {
      expect([glyph, width(glyph)]).toEqual([glyph, columns]);
    }
    // 肌の色を重ねない絵文字では、色の四角が別の字になる。
    expect(width("✊🏽")).toBe(4);
  });

  it("幅を聞くのは、どこでも同じ幅とは言い切れない字だけ", () => {
    const lines = ["abc あ漢ア─│é\x1b[31m", "⏺ ⏺ 🎉"];
    expect(unknownGlyphs(lines, none)).toEqual(["⏺", "🎉"]);
    expect(unknownGlyphs(lines, new Map([["⏺", 1]]))).toEqual(["🎉"]);
    expect(glyphWidthFormat(["⏺", "🎉"])).toBe("#{w:#{l:⏺}},#{w:#{l:🎉}}");
  });
});

describe("tmux の画面を送る形にする", () => {
  const cursor = { x: 1, y: 0, on: true, shape: 2 };
  const picture = (lines: string[], over: Partial<TmuxPicture["cursor"]> = {}): TmuxPicture => ({ rows: lines, cursor: { ...cursor, ...over } });

  it("初めは全画面、後は変わった行だけを、消してから書く", () => {
    const before = picture(["ab", "", "cd"]);
    expect(drawTmuxScreen(before, null)).toBe("\x1b[0m\x1b[H\x1b[2J\x1b[1;1Hab\x1b[3;1Hcd\x1b[?25h\x1b[2 q\x1b[1;2H");
    expect(drawTmuxScreen(picture(["ab", "x", ""]), before)).toBe("\x1b[2;1H\x1b[Kx\x1b[3;1H\x1b[K\x1b[1;2H");
  });

  it("カーソルだけの変化も送り、何も変わっていなければ何も送らない", () => {
    const before = picture(["ab"]);
    expect(drawTmuxScreen(picture(["ab"]), before)).toBe("");
    expect(drawTmuxScreen(picture(["ab"], { x: 0 }), before)).toBe("\x1b[1;1H");
    expect(drawTmuxScreen(picture(["ab"], { on: false, shape: 6 }), before)).toBe("\x1b[?25l\x1b[6 q\x1b[1;2H");
  });
});

describe("tmux の状態を読む", () => {
  const names = TMUX_STATUS_FORMAT.slice(2, -1).split("}|#{");
  const parse = (values: Record<string, string | number>) => {
    const all: Record<string, string | number> = { pane_width: 80, pane_height: 24, window_width: 80, window_height: 25, ...values };
    return parseTmuxStatus(names.map((name) => all[name] ?? "").join("|"));
  };

  it("大きさ・カーソル・履歴を読み、画面の外のカーソルは端に寄せる", () => {
    expect(parse({ cursor_x: 80, cursor_y: 3, cursor_flag: 1, cursor_shape: "bar", history_size: 12, history_limit: 2000, pane_tty: "/dev/ttys001" })).toMatchObject({
      cols: 80, rows: 24, windowCols: 80, windowRows: 25, cursor: { x: 79, y: 3, on: true, shape: 6 },
      alternate: false, historySize: 12, historyLimit: 2000, mouse: null, drawing: false, inMode: false, dead: false, tty: "/dev/ttys001",
    });
    expect(parse({ cursor_shape: "underline" })!.cursor).toMatchObject({ on: false, shape: 4 });
    expect(parse({ cursor_shape: "default" })!.cursor.shape).toBe(2);
  });

  it("中のプログラムが頼んでいるマウスと鍵の形を読む", () => {
    expect(parse({ mouse_any_flag: 1 })!.mouse).toEqual({ drag: false, sgr: false });
    expect(parse({ mouse_any_flag: 1, mouse_button_flag: 1, mouse_sgr_flag: 1 })!.mouse).toEqual({ drag: true, sgr: true });
    expect(parse({ mouse_any_flag: 1, mouse_all_flag: 1 })!.mouse).toEqual({ drag: true, sgr: false });
    expect(["VT10x", "Ext 1", "Ext 2", ""].map((mode) => parse({ pane_key_mode: mode })!.extendedKeys)).toEqual([false, true, true, false]);
  });

  it("端末がもう無ければ、値がすべて空で返る", () => {
    expect(parse({ pane_width: "", pane_height: "" })).toBeNull();
    expect(parseTmuxStatus(undefined)).toBeNull();
  });
});
