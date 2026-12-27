import { describe, expect, it } from "vitest";
import { herdrKeySend, mouseSequence, tmuxKeySend, wheelSequence } from "../src/terminal/terminalKeys.js";
import { clampTerminalSize, decodeTerminalMessage } from "../src/terminal/terminalProtocol.js";
import {
  isTerminalShellName,
  isTerminalShellOf,
  newTerminalShellName,
  terminalShellFolderMark,
} from "../src/terminal/terminalShellName.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir } from "./helpers.js";

const decode = (message: unknown) => decodeTerminalMessage(JSON.stringify(message));

describe("ターミナルの 1 行を読む", () => {
  it("open は版・フォルダ・大きさを必須にし、残りは省ける", () => {
    expect(decode({ t: "open", v: 1, cwd: "/w", cols: 80, rows: 24 })).toEqual({ t: "open", cwd: "/w", cols: 80, rows: 24, resume: false });
    expect(decode({ t: "open", v: 1, cwd: "/w", cols: 80, rows: 24, session: "s", tab: "t", resume: true, more: 1 }))
      .toEqual({ t: "open", cwd: "/w", cols: 80, rows: 24, session: "s", tab: "t", resume: true });
    expect(decode({ t: "open", v: 2, cwd: "/w", cols: 80, rows: 24 })).toBe("invalid");
    expect(decode({ t: "open", v: 1, cols: 80, rows: 24 })).toBe("invalid");
    expect(decode({ t: "open", v: 1, cwd: "/w", cols: "80", rows: 24 })).toBe("invalid");
  });

  it("Antigravity 起動は会話名・UUID・会話タブの指定がそろった初回だけ受け取る", () => {
    const agySessionId = "aabbccdd-0011-2233-4455-66778899aabb";
    const open = { t: "open", v: 1, cwd: "/w", cols: 80, rows: 24, session: "agy-a", tab: "conversation", agySessionId };
    expect(decode({ ...open, openAgy: true })).toMatchObject({ agySessionId, openAgy: true });
    expect(decode({ ...open, resume: true })).toMatchObject({ agySessionId, resume: true });
    for (const extra of [{ session: undefined }, { agySessionId: "the-wrong-id" }, { resume: true }, { tab: "shell" }]) {
      expect(decode({ ...open, openAgy: true, ...extra })).toBe("invalid");
    }
  });

  it("数は決めた範囲に収める", () => {
    expect(decode({ t: "resize", cols: 9999, rows: 0 })).toEqual({ t: "resize", cols: 500, rows: 1 });
    expect(decode({ t: "key", k: "left", n: 9999 })).toEqual({ t: "key", k: "left", m: {}, n: 400 });
    expect(decode({ t: "wheel", dir: "up", n: 99, x: 1.8, y: -4 })).toEqual({ t: "wheel", dir: "up", n: 12, x: 1, y: 0 });
    expect(decode({ t: "mouse", a: "down", b: "left", x: 3, y: 4, m: 99 })).toEqual({ t: "mouse", a: "down", b: "left", x: 3, y: 4, m: 7 });
  });

  it("修飾キーは true のものだけを受け取る", () => {
    expect(decode({ t: "key", k: "c", m: { ctrl: true, shift: 1, meta: true } })).toEqual({ t: "key", k: "c", m: { ctrl: true }, n: 1 });
  });

  it("知らない種類は読み飛ばし、欄の足りないものは断る", () => {
    expect(decode({ t: "future", a: 1 })).toBeNull();
    for (const bad of [{ t: "text" }, { t: "key", k: "" }, { t: "end" }, { t: "select", tab: "x" }, { t: "mouse", a: "tap", b: "left", x: 0, y: 0 },
      { t: "wheel", dir: "left", x: 0, y: 0 }, { t: "history", from: 1 }, { t: "ack" }, [], 3]) {
      expect(decode(bad)).toBe("invalid");
    }
    expect(decodeTerminalMessage("{")).toBe("invalid");
  });

  it("会話の端末は 44 桁 20 行、シェルは 20 桁 4 行より小さくしない", () => {
    expect(clampTerminalSize({ cols: 10, rows: 2 }, "conversation")).toEqual({ cols: 44, rows: 20 });
    expect(clampTerminalSize({ cols: 10, rows: 2 }, "shell")).toEqual({ cols: 20, rows: 4 });
    expect(clampTerminalSize({ cols: 136, rows: 47 }, "conversation")).toEqual({ cols: 136, rows: 47 });
  });
});

describe("キーを herdr へ送る形に直す", () => {
  it("修飾の無いふつうのキーは、打った文字と同じ口で送る", () => {
    expect(herdrKeySend("enter", {}, 1)).toEqual({ text: "\r" });
    expect(herdrKeySend("backspace", {}, 3)).toEqual({ text: "\x7f\x7f\x7f" });
    expect(herdrKeySend("y", {}, 1)).toEqual({ text: "y" });
  });

  it("矢印・F キー・修飾つきは名前で送る", () => {
    expect(herdrKeySend("left", {}, 2)).toEqual({ names: ["Left", "Left"] });
    expect(herdrKeySend("f5", {}, 1)).toEqual({ names: ["F5"] });
    expect(herdrKeySend("c", { ctrl: true }, 1)).toEqual({ names: ["ctrl+c"] });
    expect(herdrKeySend("right", { shift: true, ctrl: true, alt: true }, 1)).toEqual({ names: ["ctrl+alt+shift+Right"] });
    expect(herdrKeySend("tab", { shift: true }, 1)).toEqual({ names: ["shift+tab"] });
  });

  it("herdr が名前を受け付けないキーは、修飾の番号を付けた生の並びで送る", () => {
    expect(herdrKeySend("home", {}, 1)).toEqual({ text: "\x1b[H" });
    expect(herdrKeySend("delete", {}, 2)).toEqual({ text: "\x1b[3~\x1b[3~" });
    expect(herdrKeySend("pagedown", { shift: true }, 1)).toEqual({ text: "\x1b[6;2~" });
    expect(herdrKeySend("end", { ctrl: true }, 1)).toEqual({ text: "\x1b[1;5F" });
  });

  it("「+」は名前にできないので文字で送り、知らない名前は送らない", () => {
    expect(herdrKeySend("+", { alt: true }, 1)).toEqual({ text: "\x1b+" });
    expect(herdrKeySend("+", { ctrl: true }, 1)).toEqual({ text: "+" });
    expect(herdrKeySend("hyper", {}, 1)).toBeNull();
    expect(herdrKeySend("\x07", { ctrl: true }, 1)).toBeNull();
  });
});

describe("キーを tmux へ送る形に直す", () => {
  const send = (keys: string, { extendedKeys = false, agent = false } = {}, count = 1) => {
    const held = keys.split("+"), key = held.pop()!;
    return tmuxKeySend(key, Object.fromEntries(held.map((name) => [name, true])), count, { extendedKeys, agent });
  };

  it("矢印や F キーは、修飾つきでも名前で送る", () => {
    expect(send("up")).toEqual({ names: ["Up"] });
    expect(send("shift+pagedown", {}, 2)).toEqual({ names: ["S-NPage", "S-NPage"] });
    expect(send("ctrl+alt+shift+right")).toEqual({ names: ["C-M-S-Right"] });
    expect(send("f5", { extendedKeys: true })).toEqual({ names: ["F5"] });
    for (const unknown of ["hyper", "\x07", "ctrl+\x07"]) expect([send(unknown), send(unknown, { extendedKeys: true })]).toEqual([null, null]);
  });

  it("文字と Enter・Tab・⌫・Space・Esc は、昔ながらの並びにして送る", () => {
    expect(send("enter", {}, 2)).toEqual({ text: "\r\r" });
    const text = (keys: string) => (send(keys) as { text: string }).text;
    expect(["y", "shift+y", "alt+y", "alt+shift+y", "ctrl+y", "ctrl+alt+shift+y", "alt+あ"].map(text)).toEqual(["y", "Y", "\x1by", "\x1bY", "\x19", "\x1b\x19", "\x1bあ"]);
    expect(["ctrl+[", "ctrl+2", "ctrl+/", "ctrl+?", "ctrl+space", "ctrl+backspace", "ctrl+esc", "ctrl+enter", "ctrl+tab"].map(text))
      .toEqual(["\x1b", "\0", "\x1f", "\x7f", "\0", "\b", "\x1b", "\r", "\t"]);
    expect(["shift+tab", "alt+enter", "alt+backspace", "alt+esc", "shift+space"].map(text)).toEqual(["\x1b[Z", "\x1b\r", "\x1b\x7f", "\x1b\x1b", " "]);
    // 割り当ての無い字は、Ctrl を押していないのと同じ。
    expect(["ctrl+1", "ctrl+$", "ctrl+;", "ctrl+あ"].map(text)).toEqual(["1", "$", ";", "あ"]);
  });

  it("組み合わせを区別するプログラムには、名前で渡して区別できる並びにさせる", () => {
    const names = (keys: string) => send(keys, { extendedKeys: true });
    expect(names("ctrl+backspace")).toEqual({ names: ["C-BSpace"] });
    expect(names("ctrl+shift+a")).toEqual({ names: ["C-S-a"] });
    expect(names("alt+shift+a")).toEqual({ names: ["M-A"] });
    expect(names("shift+tab")).toEqual({ names: ["BTab"] });
    expect(names("shift+enter")).toEqual({ names: ["S-Enter"] });
    expect(names("a")).toEqual({ text: "a" });
  });

  it("Shift+Enter は、Claude Code と Codex へは改行になる Alt+Enter の並びで送る", () => {
    for (const extendedKeys of [false, true]) expect(send("shift+enter", { extendedKeys, agent: true })).toEqual({ text: "\x1b\r" });
    expect(send("shift+enter")).toEqual({ text: "\r" });
  });

  it("マウスは、中のプログラムが選んだ書き方の並びにする", () => {
    expect(mouseSequence("down", "left", 0, 4, 0, true)).toBe("\x1b[<0;1;5M");
    expect(mouseSequence("drag", "right", 9, 4, 5, true)).toBe("\x1b[<54;10;5M");
    expect(mouseSequence("up", "middle", 9, 4, 0, true)).toBe("\x1b[<1;10;5m");
    expect(mouseSequence("down", "left", 0, 0, 0, false)).toBe("\x1b[M !!");
    expect(mouseSequence("up", "left", 0, 0, 4, false)).toBe("\x1b[M3!!");
    expect(wheelSequence("up", 1, 2, true)).toBe("\x1b[<64;2;3M");
    expect(wheelSequence("down", 1, 2, false)).toBe("\x1b[Ma\"#");
    // 昔の書き方では、遠くの桁を表せない。
    expect(mouseSequence("down", "left", 223, 0, 0, false)).toBe("");
  });
});

describe("足したシェルの名札", () => {
  it("フォルダの実パスから作り、リンク経由でも同じフォルダと分かる", () => {
    const root = fs.realpathSync(makeTempDir("tsh"));
    const real = path.join(root, "real"), link = path.join(root, "link");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    const name = newTerminalShellName(link);
    expect(name).toMatch(/^tailii-sh-[0-9a-f]{8}-[0-9a-f]{4}$/);
    expect(isTerminalShellName(name)).toBe(true);
    expect(isTerminalShellOf(name, real)).toBe(true);
    expect(isTerminalShellOf(name, root)).toBe(false);
    expect(terminalShellFolderMark(`${real}/`)).toBe(terminalShellFolderMark(link));
  });

  it("会話名やほかの名前とは取り違えない", () => {
    for (const other of ["web-1a2b3c4d", "s-20261224-113106", "tailii-sh-xyz", "tailii-sh-6757de59-da4e-1", ""]) {
      expect(isTerminalShellName(other)).toBe(false);
    }
  });
});
