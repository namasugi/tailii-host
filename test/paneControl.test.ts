import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { defaultApprovalsBase, writePendingApproval } from "../src/approval/approvalMailbox.js";
import { AgyPaneControl } from "../src/backend/agyPaneControl.js";
import { matchingHerdrCursor, observeHerdrCursor, parseHerdrObservedCursor } from "../src/backend/herdrPaneCursor.js";
import { encodePaneControlKey } from "../src/backend/paneControl.js";
import { HerdrSessionManager } from "../src/backend/herdr.js";
import { CompositeSessionBackend } from "../src/backend/sessionBackend.js";
import { tmuxInstalled, TmuxSessionManager } from "../src/backend/tmux.js";
import { paneControlText } from "../src/engine/handlers/paneControl.js";
import { decodeControlMessage, encodeControlMessage, type ControlMessage, type PaneControlKey } from "../src/protocol.js";
import { makeTempDir, makeTempStore, ok, startEngine } from "./helpers.js";

const session = "work";
const viewport = " 始めますか？\n   ◆ 続ける\n     戻る\n";
const tmuxState = ["80", "24", "80", "24", "2", "1", "1", "block", "0", "0", "2000", "0", "0", "0", "0", "0", "", "0", "0", "/dev/ttys002"].join("|");
const tmuxHeader = `200|$1|%3|201|${session}|${tmuxState}\n`;
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/pane/${name}.ansi`, import.meta.url), "utf8");

function setup(afterSend?: (screen: { ansi: string; header: string; foreground: string }) => void) {
  const store = makeTempStore();
  const homeDir = makeTempDir("pane-control-home");
  store.put({ name: session, cwd: "/workspace", createdAt: 1, tmuxPaneId: "%3" });
  const screen = { ansi: viewport, header: tmuxHeader, foreground: "claude" };
  const runner = vi.fn(async (args: string[], _input?: string) => {
    if (args[0] === "display-message") return ok(screen.header + screen.ansi);
    if (!args.includes("if-shell")) return ok();
    afterSend?.(screen);
    return ok("tailii-pane-control-sent\n");
  });
  const tmux = new TmuxSessionManager({ store, runner, paneControlForeground: async () => [
    { pid: 501, program: screen.foreground },
  ] });
  const engine = startEngine({ sessionManager: tmux, metadataStore: store, homeDir });
  let id = 0;
  function request(key?: PaneControlKey, frameId?: string, name = session, returnFrame?: true): void {
    engine.writeLine(encodeControlMessage({ type: "pane_control", v: 1, id: String(++id), session: name, key, frameId, returnFrame }));
  }
  const next = async (): Promise<Extract<ControlMessage, { type: "pane_control_result" }>> => {
    const result = decodeControlMessage(await engine.lines.nextOfType("pane_control_result"));
    if (result.type !== "pane_control_result") throw new Error("missing pane control result");
    return result;
  };
  async function getFrame(): Promise<string> {
    request();
    const result = await next();
    expect(result.ok).toBe(true);
    expect(result.frameId).toBeTypeOf("string");
    return result.frameId!;
  }
  return { store, homeDir, screen, runner, engine, request, next, getFrame };
}

it("打鍵は同じ接続の最新フレームから一度だけ送れる", async () => {
  const app = setup();
  let sent = "";
  app.engine.output.on("data", (chunk) => { sent += String(chunk); });
  try {
    expect(decodeControlMessage(await app.engine.lines.nextOfType("channel_hello"))).toMatchObject({ paneControl: 2 });
    app.request();
    const first = await app.next();
    expect(first).toMatchObject({ ok: true, text: viewport, cursor: { x: 2, y: 1, on: true }, paneControlKeys: 1 });
    const second = await app.getFrame();
    expect(first.frameId).not.toBe(second);
    app.request("Enter", first.frameId);
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_stale" });
    const current = await app.getFrame();
    app.request("Enter", current);
    expect(await app.next()).toEqual({ type: "pane_control_result", v: 2, id: "5", session, ok: true });
    app.request("Enter", current);
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_stale" });
    const writes = app.runner.mock.calls.flatMap(([args]) => args[0] === "if-shell" ? [args] : []);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(expect.arrayContaining(["%3", expect.stringContaining("send-keys -t %3 Enter")]));
    expect(sent).not.toContain("pane_control_begin_result");
  } finally { await app.engine.teardown(); }
});

it("更新された画面を打鍵の応答に載せ、発行したフレームも同じ照合と使い切りの規則に従う", async () => {
  const updated = "  始めますか？\n     続ける\n   ◆ 戻る\n";
  const app = setup((screen) => { screen.ansi = updated; });
  try {
    const old = await app.getFrame();
    app.request("Down", old, session, true);
    const next = await app.next();
    expect(next).toMatchObject({ ok: true, text: updated, frameId: expect.any(String), paneControlKeys: 1 });
    expect(next.frameId).not.toBe(old);
    app.request("Up", next.frameId, session, true);
    expect(await app.next()).toEqual({ type: "pane_control_result", v: 2, id: "3", session, ok: true });
    app.request("Up", next.frameId, session, true);
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_stale" });
    expect(app.runner.mock.calls.filter(([args]) => args.includes("if-shell"))).toHaveLength(2);
  } finally { await app.engine.teardown(); }
});

it.each(["protected", "different process"])("送信後の %s 画面は返さず、打鍵の成功だけを返す", async (change) => {
  const app = setup((screen) => {
    if (change === "protected") screen.ansi = "Paste your authentication code\n";
    else {
      screen.ansi = "Other conversation\n";
      screen.header = tmuxHeader.replace("|201|", "|202|");
    }
  });
  try {
    app.request("Down", await app.getFrame(), session, true);
    expect(await app.next()).toEqual({ type: "pane_control_result", v: 2, id: "2", session, ok: true });
    expect(app.runner.mock.calls.filter(([args]) => args.includes("if-shell"))).toHaveLength(1);
  } finally { await app.engine.teardown(); }
});

it("複数の横矢印を一度の打鍵で送り、古い画面や設問へは送らない", async () => {
  const app = setup((screen) => { screen.ansi = "───\n❯ 日本語\x1b[7mの\x1b[0m入力\n───\n"; });
  let id = 0;
  const move = async (frameId: string, repeatCount: number) => {
    app.engine.writeLine(encodeControlMessage({ type: "pane_control", v: 2, id: `move-${++id}`,
      session, key: "Left", repeatCount, frameId, returnFrame: true }));
    return app.next();
  };
  try {
    app.screen.ansi = "───\n❯ 日本語の入力\x1b[7m \x1b[0m\n───\n";
    app.request();
    const frame = await app.next();
    expect(frame.paneControlMove).toBe(1);
    expect(await move(frame.frameId!, 128)).toMatchObject({ ok: true, paneControlMove: 1, frameId: expect.any(String) });
    expect(await move(frame.frameId!, 128)).toMatchObject({ ok: false, error: "pane_control_stale" });
    app.screen.ansi = fixture("question-dialog-multiselect-2.1.345");
    expect(await move(await app.getFrame(), 2)).toMatchObject({ ok: false, error: "pane_control_approval" });
    const sends = app.runner.mock.calls.filter(([args]) => args[0] === "if-shell");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[0].at(-1)).toBe("send-keys -t %3 --" + " 'Left'".repeat(128) + " ; display-message -p tailii-pane-control-sent");
  } finally { await app.engine.teardown(); }
});

it.each(["colour", "process", "session", "other agent"])("色、実行世代、所属が変わったら一打鍵も送らない (%s)", async (change) => {
  const app = setup();
  try {
    const frame = await app.getFrame();
    if (change === "colour") app.screen.ansi = "\x1b[38;5;8m" + viewport;
    if (change === "process") app.screen.header = tmuxHeader.replace("|201|", "|202|");
    if (change === "session") app.screen.header = tmuxHeader.replace("|work|", "|unrelated|");
    if (change === "other agent") app.screen.foreground = "codex";
    app.request("Down", frame);
    expect(await app.next()).toMatchObject({ ok: false });
    expect(app.runner.mock.calls.some(([args]) => args[0] === "if-shell")).toBe(false);
  } finally { await app.engine.teardown(); }
});

it("API、Antigravity、メタデータの無い名前の画面は収容先に問い合わせない", async () => {
  const app = setup();
  try {
    app.store.put({ name: "api", cwd: "/workspace", createdAt: 1, executionRoute: "api" });
    app.store.put({ name: "agy", cwd: "/workspace", createdAt: 1, agent: "agy" });
    for (const name of ["api", "agy", "unrelated"]) {
      app.request(undefined, undefined, name);
      expect(await app.next()).toMatchObject({ session: name, ok: false, error: "pane_control_unavailable" });
    }
    expect(app.runner).not.toHaveBeenCalled();
  } finally { await app.engine.teardown(); }
});

it("ログイン、所属、折り返し表示、ANSI conceal の機密を返さない", async () => {
  const app = setup();
  try {
    for (const ansi of [fixture("login-method-dialog-2.1.345"), fixture("cd-trust-dialog-2.1.345"), "This session belongs to another\norganization\n",
      "Paste your authentication\ncode\n", "\x1b[8mhidden\x1b[0m", "\x1b[08mhidden\x1b[0m"]) {
      app.screen.ansi = ansi;
      app.request();
      const result = await app.next();
      expect(result).toMatchObject({ ok: false, error: "pane_control_protected" });
      expect(result).not.toHaveProperty("text");
      expect(result).not.toHaveProperty("frameId");
    }
    app.screen.ansi = "\x1b[38;2;8;12;30m" + viewport + "\x1b[38;5;8m";
    app.request();
    expect(await app.next()).toMatchObject({ ok: true, text: viewport });
  } finally { await app.engine.teardown(); }
});

it("Claude のシェルモードに残っているコマンドは確定しない", async () => {
  const app = setup();
  try {
    app.screen.ansi = fixture("shell-mode");
    app.request("Enter", await app.getFrame());
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_protected" });
    expect(app.runner.mock.calls.some(([args]) => args[0] === "if-shell")).toBe(false);
  } finally { await app.engine.teardown(); }
});

it("認証元や課金経路が切り替わる画面を返さず、既に表示したフレームからも確定しない", async () => {
  const app = setup();
  const environmentKey = [
    "Detected a custom API key in your environment",
    "ANTHROPIC_API_KEY: sk-ant-...",
    "Do you want to use this API key?",
    " ❯ 1. Yes",
    "   2. No",
  ].join("\n");
  try {
    const before = await app.getFrame();
    app.screen.ansi = environmentKey;
    app.request("Enter", before);
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_protected" });
    for (const ansi of [
      environmentKey, "Detected a custom\nAPI key in your environment", "Do you want to use this\nAPI key?",
      "ANTHROPIC_API_KEY: sk-ant-…", "OPENAI_API_KEY=••••3840", "Change billing account?\n ❯ Confirm",
      "Enable extra\nusage to keep working?\n ❯ Yes", "Would you like to use this billing account?",
      "Switch to a different organization?\n ❯ Yes", "Continue with ChatGPT",
      "https://example.invalid/finish?user_code=-ABC", "https://example.invalid/codex/device",
    ]) {
      app.screen.ansi = ansi;
      app.request();
      expect(await app.next()).toEqual({
        type: "pane_control_result", v: 2, id: expect.any(String), session, ok: false, error: "pane_control_protected",
      });
    }
    app.screen.ansi = "How many tokens were used?\n   API key usage for this session\n";
    app.request();
    expect(await app.next()).toMatchObject({ ok: true, text: app.screen.ansi });
    expect(app.runner.mock.calls.some(([args]) => args[0] === "if-shell")).toBe(false);
  } finally { await app.engine.teardown(); }
});

it("制御文字列は取り除き、空白と文字を保つ。超過した画面は切り詰めない", async () => {
  expect(paneControlText("  \x1b]8;;https://example.invalid/masked\x1b\\青\x1b]8;;\x1b\\\r\n\x1bPprivate\x1b\\ \x0eqx\x0f\x07\n"))
    .toBe("  青\n ─│\n");
  const app = setup();
  try {
    app.screen.header = tmuxHeader.replace("|2|1|1|block", "|77|1|0|block");
    app.screen.ansi = "\x0eq\x1b[31mq\x0f\x1b[0m\n❯\u00a0\x1b[7m \x1b[0m\n";
    app.request();
    expect(await app.next()).toMatchObject({
      ok: true, text: "──\n❯\u00a0 \n", ansi: "─\x1b[31m─\x1b[0m\n❯\u00a0\x1b[7m \x1b[0m\n",
      cursor: { x: 77, y: 1, on: false },
    });
    app.screen.ansi = "横".repeat(32 * 1024);
    app.request();
    const limit = await app.next();
    expect(limit).toMatchObject({ ok: false, error: "pane_control_too_large" });
    expect(limit).not.toHaveProperty("text");
    expect(limit).not.toHaveProperty("frameId");
  } finally { await app.engine.teardown(); }
});

it("通常のツール承認・プランは操作でき、既存の承認待ちと色だけの選択は確定しない", async () => {
  const app = setup();
  try {
    for (const file of ["approval-dialog-2.1.345", "plan-approval-2.1.337-tmux-120x40"]) {
      app.screen.ansi = fixture(file);
      app.request("Enter", await app.getFrame());
      expect(await app.next()).toMatchObject({ ok: true });
    }
    app.screen.ansi = fixture("approval-dialog-2.1.345").replaceAll("❯", " ");
    app.request("Enter", await app.getFrame());
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_unclear" });
    app.screen.ansi = fixture("approval-dialog-2.1.345");
    writePendingApproval({ session, id: "pending", tool: "Write", summary: "example", cwd: "/workspace", pid: process.pid, atMs: Date.now() },
      defaultApprovalsBase(app.homeDir));
    app.request("Enter", await app.getFrame());
    expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_approval" });
    expect(app.runner.mock.calls.filter(([args]) => args[0] === "if-shell")).toHaveLength(2);
  } finally { await app.engine.teardown(); }
});

it("herdr は収容先を限定し可視範囲を読み、端末 ID が一致した pane にだけ生の Enter を送る", async () => {
  const store = makeTempStore();
  store.put({ name: session, cwd: "/workspace", createdAt: 1, backend: "herdr", herdrSession: "other",
    herdrPaneId: "w1:p2", herdrTerminalId: "term_work", agent: "codex" });
  const pane = { pane_id: "w3:p4", terminal_id: "term_work", scroll: { offset_from_bottom: 0, viewport_rows: 24 }, revision: 2 };
  const unrelated = { pane_id: "w1:p2", terminal_id: "term_other", label: session };
  let live = pane;
  const wrap = (fields: Record<string, unknown>) => ok(JSON.stringify({ result: fields }));
  let program = "codex";
  const runner = vi.fn(async (args: string[]) => {
    switch (args[1]) {
      case "list": return wrap({ panes: [unrelated, pane] });
      case "process-info": return wrap({ process_info: { shell_pid: 80, foreground_processes: [{ pid: 81, name: program }] } });
      case "read": return ok(viewport);
      case "get": return wrap({ pane: live });
      default: return ok();
    }
  });
  const runnerFor = vi.fn(() => runner);
  const tmuxRunner = vi.fn(async () => ok());
  const tmux = new TmuxSessionManager({ store, runner: tmuxRunner });
  const herdr = new HerdrSessionManager({ store, runnerFor });
  const backend = new CompositeSessionBackend({ store, tmux, herdr });
  const capture = await backend.capturePaneControl(session);
  expect(capture?.ansi).toBe(viewport);
  expect(await capture?.send("Enter")).toBe(true);
  expect(runnerFor.mock.calls.map(([name]) => name)).toEqual(["other"]);
  expect(runner.mock.calls.map(([args]) => args)).toEqual([
    ["pane", "list"], ["pane", "process-info", "--pane", "w3:p4"], ["pane", "read", "w3:p4", "--source", "visible", "--format", "ansi"],
    ["pane", "get", "w3:p4"], ["pane", "send-text", "w3:p4", "\r"],
  ]);
  expect(tmuxRunner).not.toHaveBeenCalled();
  for (const key of ["Space", "Left", "Right", "Tab", "Backspace"] as const) {
    expect(await (await backend.capturePaneControl(session))?.send(key)).toBe(true);
    expect(runner.mock.calls.at(-1)?.[0]).toEqual(["pane", "send-keys", "w3:p4", key]);
  }
  live = { ...pane, revision: 15 };
  expect((await backend.capturePaneControl(session))?.screenState).toBe(capture?.screenState);
  program = "zsh";
  expect(await capture?.send("Left", () => true, 1)).toBe(false);
  expect(runner.mock.calls.at(-1)?.[0]).toEqual(["pane", "process-info", "--pane", "w3:p4"]);
  program = "codex";
  live = { ...pane, terminal_id: "term_replaced" };
  expect(await backend.capturePaneControl(session)).toBeNull();
  expect(runner.mock.calls.filter(([args]) => args[1] === "send-text")).toHaveLength(1);
});

it("複数選択には新しいキーを一打ずつ送り、承認と権限の変更には Space を送らない", async () => {
  const app = setup();
  const keys = ["Space", "Left", "Right", "Tab"] as const;
  try {
    app.screen.ansi = fixture("question-dialog-multiselect-2.1.345");
    for (const key of keys) {
      app.request(key, await app.getFrame());
      expect(await app.next()).toMatchObject({ ok: true });
    }
    for (const ansi of [fixture("plan-approval-2.1.337-tmux-120x40"), fixture("approval-dialog-2.1.345"),
      "Change permissions?\n❯ Full access\nPress Space to select\n"]) {
      app.screen.ansi = ansi;
      app.request("Space", await app.getFrame());
      expect(await app.next()).toMatchObject({ ok: false, error: "pane_control_approval" });
    }
    const writes = app.runner.mock.calls.filter(([args]) => args[0] === "if-shell");
    expect(writes).toHaveLength(keys.length);
    for (const [index, key] of keys.entries()) expect(writes[index]?.[0]?.at(-1)).toContain(`send-keys -t %3 ${key} ;`);
  } finally { await app.engine.teardown(); }
});

it("新しい封筒を往復し、許可していないキーやフレームが無い打鍵を受けない", () => {
  const lines = readFileSync(new URL("../protocol/pane-control-v1.ndjson", import.meta.url), "utf8").trim().split("\n");
  for (const line of lines) expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
  const request = (fields: Record<string, unknown>) => JSON.stringify({ type: "pane_control", v: 1, id: "invalid", session, ...fields });
  expect(() => decodeControlMessage(request({ key: "C-c", frameId: "frame-1" }))).toThrow();
  expect(() => decodeControlMessage(request({ key: "Space Enter", frameId: "frame-1" }))).toThrow();
  expect(() => decodeControlMessage(request({ key: "Enter" }))).toThrow();
  expect(() => decodeControlMessage(request({ frameId: "frame-1" }))).toThrow();
  expect(() => decodeControlMessage(request({ returnFrame: true }))).toThrow();
  expect(() => decodeControlMessage(request({ key: "Left", frameId: "frame-1", returnFrame: false }))).toThrow();
  expect(() => decodeControlMessage(request({ closeAgy: true, agySessionId: "some-id", frameId: "frame-1", returnFrame: true }))).toThrow();
  for (const repeatCount of [null, "2", true, 0, 1, 2.5, 129, 512]) {
    expect(() => decodeControlMessage(request({ key: "Left", frameId: "frame-1", repeatCount }))).toThrow();
  }
  expect(() => decodeControlMessage(request({ key: "Enter", frameId: "frame-1", repeatCount: 2 }))).toThrow();
  expect(() => decodeControlMessage(request({ key: "Right", frameId: "frame-1", repeatCount: 2, modifiers: 1 }))).toThrow();
  expect(() => decodeControlMessage(request({ input: "a", frameId: "frame-1", repeatCount: 2 }))).toThrow();
  for (const input of ["", "x".repeat(4097), "青".repeat(1366), "A\tB", "A\nB", "A\x9fB", "A\u2028B", "A\ud800"]) {
    expect(() => decodeControlMessage(request({ frameId: "frame-1", input }))).toThrow();
  }
  expect(() => decodeControlMessage(request({ frameId: "frame-1", input: "x", key: "Enter" }))).toThrow();
  expect(() => decodeControlMessage(request({ frameId: "frame-1", closeAgy: true }))).toThrow();
  expect(() => decodeControlMessage(request({ frameId: "frame-1", closeAgy: true, agySessionId: "id", openAgy: true }))).toThrow();
  expect(() => decodeControlMessage(request({ agySessionId: "id", openAgy: false }))).toThrow();
  expect(() => decodeControlMessage(request({ typed: true }))).toThrow();
  expect(() => decodeControlMessage(request({ input: "x", frameId: "frame-1", typed: false }))).toThrow();
  for (const modifiers of [0, 8, null, 2.5, "4"]) {
    expect(() => decodeControlMessage(request({ key: "Left", frameId: "frame-1", modifiers }))).toThrow();
  }
  for (const input of ["xy", "日", "👩", "\x1b", "\t", "\n"]) {
    expect(() => decodeControlMessage(request({ input, frameId: "frame-1", modifiers: 4, typed: true }))).toThrow();
  }
  expect(() => decodeControlMessage(request({ input: "c", frameId: "frame-1", modifiers: 4 }))).toThrow();
  expect(() => decodeControlMessage(request({ agySessionId: "id", openAgy: true, modifiers: 1 }))).toThrow();
  expect(() => decodeControlMessage(request({ agySessionId: "id", closeAgy: true, frameId: "frame-1", modifiers: 1 }))).toThrow();
  const result = (fields: Record<string, unknown>) => JSON.stringify({ type: "pane_control_result", v: 2, id: "cursor", session, ok: true, ...fields });
  for (const cursor of [null, { x: -1, y: 0, on: true }, { x: 1.5, y: 0, on: true }, { x: 1, y: 4, on: true },
    { x: 1, y: 0, on: 1 }]) {
    expect(() => decodeControlMessage(result({ text: "> ", frameId: "frame-1", cursor }))).toThrow();
  }
  expect(() => decodeControlMessage(result({ cursor: { x: 1, y: 0, on: true } }))).toThrow();
  expect(() => decodeControlMessage(result({ paneControlKeys: 1 }))).toThrow();
  expect(() => decodeControlMessage(result({ paneControlMove: 1 }))).toThrow();
  expect(() => decodeControlMessage(result({ text: "> ", frameId: "frame-1", paneControlKeys: 0 }))).toThrow();
});


it("配色は SGR のみに絞り、履歴件数の変化で平文と配色が同じ画面を失効させない", async () => {
  const app = setup();
  try {
    app.screen.ansi = "\x1b]0;hidden\x07\x1b[32m緑\x1b[0m\n\x1b[2J> ";
    app.request();
    const styled = await app.next();
    expect(styled).toMatchObject({ ok: true, text: "緑\n> ", ansi: "\x1b[32m緑\x1b[0m\n> " });
    app.screen.header = tmuxHeader.replace("block|0|0|2000", "block|0|6|2000");
    app.request("Up", styled.frameId);
    expect(await app.next()).toMatchObject({ ok: true });

    app.request("Backspace", await app.getFrame());
    expect(await app.next()).toMatchObject({ ok: true });
    expect(app.runner.mock.calls.some(([args]) => args.at(-1)?.includes("send-keys -t %3 BSpace"))).toBe(true);
  } finally { await app.engine.teardown(); }
});

it("通常会話で本文は stdin でリテラル入力し、承認やシェルモードへ送らない", async () => {
  const app = setup();
  const type = (input: string, frameId: string) => app.engine.writeLine(encodeControlMessage({
    type: "pane_control", v: 2, id: "literal", session, input, frameId,
  }));
  try {
    const input = "日本語👩‍💻 ; Enter #{pane_id}";
    type(input, await app.getFrame());
    expect(await app.next()).toMatchObject({ id: "literal", ok: true });
    const paste = app.runner.mock.calls.find(([args]) => args[0] === "load-buffer");
    expect(paste?.[1]).toBe(input);
    expect(paste?.[0].join(" ")).not.toContain(input);
    expect(paste?.[0].join(" ")).toContain("paste-buffer -p -d");
    const frameId = await app.getFrame();
    app.engine.writeLine(encodeControlMessage({
      type: "pane_control", v: 1, id: "typed", session, input, frameId, typed: true,
    }));
    expect(await app.next()).toMatchObject({ id: "typed", ok: true });
    const typed = app.runner.mock.calls.find(([args]) => args.some((arg) => arg.startsWith("paste-buffer -d")));
    expect(typed?.[1]).toBe(input);
    expect(typed?.[0].join(" ")).not.toContain(input);
    for (const file of ["approval-dialog-2.1.345", "shell-mode"]) {
      app.screen.ansi = fixture(file);
      const frameId = await app.getFrame();
      app.engine.writeLine(encodeControlMessage({
        type: "pane_control", v: 2, id: "typed-protected", session, input, frameId, typed: true,
      }));
      expect(await app.next()).toMatchObject({ ok: false });
    }
    expect(app.runner.mock.calls.filter(([args]) => args[0] === "load-buffer")).toHaveLength(2);
  } finally { await app.engine.teardown(); }
});

it("agy 専用端末は明示時のみ起動し、同じ実体で文字・キー・終了を一度ずつ扱う", async () => {
  const store = makeTempStore();
  const homeDir = makeTempDir("agy-pane-home");
  const cwd = makeTempDir("agy-pane-work");
  const agySessionId = "deafbeef-1212-4343-8585-123456789abc";
  const name = "agy-work";
  const dedicated = `tailii-agy-${agySessionId}`;
  store.put({ name, cwd, agent: "agy", providerSessionId: agySessionId, createdAt: 1 });
  let running = false;
  let pid = 201;
  let foreground = 201;
  let launchPid = 201;
  const runner = vi.fn(async (args: string[], _input?: string) => {
    expect(args.slice(0, 4)).toEqual(["-L", "tailii-agy", "-f", "/dev/null"]);
    if (args[4] === "list-sessions") return running ? ok(`${dedicated}\n`)
      : { exitCode: 1, stdout: "", stderr: "no server running on test socket" };
    if (args[4] === "new-session") { running = true; return ok(""); }
    if (!running) return { exitCode: 1, stdout: "", stderr: "" };
    if (args[4] === "list-panes") return ok("%3\n");
    if (args[4] === "display-message") {
      const owner = runner.mock.calls.find(([argv]) => argv[4] === "new-session")?.[0].at(-1)?.replace("#{pane_pid}", String(launchPid));
      return ok(`200|$1|%3|${pid}|${owner}|${dedicated}|0|0|agy|1|1|${tmuxState}\n${viewport}`);
    }
    if (args.some((arg) => arg.includes("kill-pane"))) running = false;
    return ok("tailii-agy-pane-operated\n");
  });
  const tmuxRunner = vi.fn(async () => ok(""));
  const tmux = new TmuxSessionManager({ store, runner: tmuxRunner });
  const agyPane = new AgyPaneControl(store, {
    runner, executable: () => "/usr/local/bin/agy", foreground: async () => [{ pid: foreground, program: "agy" }],
  });
  const backend = new CompositeSessionBackend({ store, tmux, herdr: tmux, agyPane });
  const engine = startEngine({ sessionManager: backend, metadataStore: store, homeDir });
  type Operation = Partial<Extract<ControlMessage, { type: "pane_control" }>>;
  const request = async (fields: Operation = {}) => {
    engine.writeLine(encodeControlMessage({ type: "pane_control", v: 2, id: "agy", session: name, agySessionId, ...fields }));
    const result = decodeControlMessage(await engine.lines.nextOfType("pane_control_result"));
    if (result.type !== "pane_control_result") throw new Error("missing pane control result");
    return result;
  };
  try {
    expect(decodeControlMessage(await engine.lines.nextOfType("channel_hello")))
      .toMatchObject({ paneControl: tmuxInstalled() ? 4 : 2 });
    expect(await request({ agySessionId: "deafbeef-1212-4343-8585-123456789abd", openAgy: true }))
      .toMatchObject({ ok: false, error: "pane_control_unavailable" });
    expect(runner).not.toHaveBeenCalled();
    expect(await request()).toMatchObject({ ok: false, error: "pane_control_unavailable" });
    expect(runner.mock.calls.some(([args]) => args[4] === "new-session")).toBe(false);
    const opened = await request({ openAgy: true });
    expect(opened).toMatchObject({ ok: true, text: viewport, cursor: { x: 2, y: 1, on: true } });
    const started = runner.mock.calls.find(([args]) => args[4] === "new-session")?.[0];
    expect(started).toEqual(expect.arrayContaining([dedicated, "/usr/local/bin/agy", agySessionId]));
    expect(started?.some((arg) => arg.endsWith(cwd.split("/").at(-1)! + "/"))).toBe(true);
    const web = await agyPane.capture(name, agySessionId, false);
    expect(web?.target).toBe("%3");
    expect(web?.tmuxGuard).toContain("#{s/^.//:pane_id}");
    expect(web?.tmuxGuard).toContain(",200|$1|3|201|");
    expect(web?.tmuxGuard).not.toContain("%3");
    expect(await request({ input: "青 ; #{pane_id}", frameId: opened.frameId, typed: true })).toMatchObject({ ok: true });
    expect(await request({ key: "Enter", frameId: opened.frameId })).toMatchObject({ error: "pane_control_stale" });
    const reopened = await request({ openAgy: true });
    expect(runner.mock.calls.filter(([args]) => args[4] === "new-session")).toHaveLength(1);

    // 別のプロセスの前面や、同じ名前の再起動後の画面へ送らない。
    foreground = 330;
    expect(await request({ key: "Up", frameId: reopened.frameId })).toMatchObject({ ok: false });
    foreground = pid;
    const old = await request();
    pid = foreground = 202;
    expect(await agyPane.capture(name, agySessionId, false)).toBeNull();
    launchPid = pid;
    expect(await request({ key: "Up", frameId: old.frameId })).toMatchObject({ error: "pane_control_stale" });

    expect(await request({ key: "Backspace", frameId: (await request()).frameId })).toMatchObject({ ok: true });
    expect(await request({ key: "Left", repeatCount: 3, frameId: (await request()).frameId })).toMatchObject({ ok: true });
    expect(runner.mock.calls.some(([args]) => args.at(-1)?.includes("send-keys -t %3 -- 'Left' 'Left' 'Left'"))).toBe(true);
    expect(await request({ key: "End", modifiers: 1, frameId: (await request()).frameId })).toMatchObject({ ok: true });
    expect(runner.mock.calls.some(([args]) => args.at(-1)?.includes("send-keys -t %3 -- 'S-End'"))).toBe(true);
    expect(await request({ closeAgy: true, frameId: (await request()).frameId })).toMatchObject({ ok: true });
    expect(await request()).toMatchObject({ error: "pane_control_unavailable" });
    const paste = runner.mock.calls.filter(([args]) => args[4] === "load-buffer");
    expect(paste).toHaveLength(1);
    expect(paste[0]?.[1]).toBe("青 ; #{pane_id}");
    expect(paste[0]?.[0].join(" ")).not.toContain("青 ; #{pane_id}");
    expect(paste[0]?.[0].some((arg) => arg.startsWith("paste-buffer -d"))).toBe(true);
    expect(runner.mock.calls.some(([args]) => args.at(-1)?.includes("send-keys -t %3 BSpace"))).toBe(true);
    expect(tmuxRunner).not.toHaveBeenCalled();
    expect(store.get(name)?.providerSessionId).toBe(agySessionId);
  } finally { await engine.teardown(); }
});

it("tmux がカーソルを隠している表示とカーソル位置が不明な表示を区別する", async () => {
  const app = setup();
  try {
    app.screen.header = tmuxHeader.replace("|2|1|1|block", "|2|1|0|block");
    app.request();
    expect(await app.next()).toMatchObject({ ok: true, cursor: { x: 2, y: 1, on: false } });
    app.screen.header = tmuxHeader.replace("|2|1|1|block", "||1||block");
    app.request();
    expect(await app.next()).not.toHaveProperty("cursor");
    app.screen.header = tmuxHeader.replace("|2|1|1|block", "|2|23|1|block");
    app.request();
    expect(await app.next()).toMatchObject({ ok: true, text: viewport + "\n".repeat(20), cursor: { x: 2, y: 23, on: true } });
  } finally { await app.engine.teardown(); }
});

it("herdr observe の最初の全画面から一致した pane.read へだけカーソルを添える", () => {
  const rowData = "\x1b[2J\x1b[1;1H\x1b[0;38;5;1;49mREADY\x1b[0;39;49m   \x1b[2;1H> abc   \x1b[3;1H        ";
  const fullFrame = rowData + "\x1b[0m\x1b[2;4H\x1b[?25h\x1b[?2026l\x1b[2;4H\x1b[?25h";
  const asLine = (ansi: string, full = true) => Buffer.from(JSON.stringify({
    type: "terminal.frame", full, width: 8, height: 3, bytes: Buffer.from(ansi).toString("base64"),
  }));
  const observed = parseHerdrObservedCursor(asLine(fullFrame));
  expect(matchingHerdrCursor(observed, "\x1b[0m\x1b[38;5;1mREADY\x1b[0m\r\n> abc", 3)).toEqual({ x: 3, y: 1, on: true });
  expect(matchingHerdrCursor(observed, "READY\n> abd", 3)).toBeUndefined();
  expect(matchingHerdrCursor(observed, "READY\n> abc", 4)).toBeUndefined();
  expect(parseHerdrObservedCursor(asLine(fullFrame, false))).toBeUndefined();
  const bar = fullFrame.replace("\x1b[2;4H\x1b[?25h", "\x1b[2;4H\x1b[5 q\x1b[?25h");
  expect(parseHerdrObservedCursor(asLine(bar))?.cursor).toEqual({ x: 3, y: 1, on: true });
  const adjusted = fullFrame.replace("> abc", "›\x1b[2;2H a·\x1b[2;5Hc");
  expect(matchingHerdrCursor(parseHerdrObservedCursor(asLine(adjusted)), "READY\n› a·c", 3))
    .toEqual({ x: 3, y: 1, on: true });
  expect(parseHerdrObservedCursor(asLine(adjusted.replace("[2;5H", "[2;1H")))).toBeUndefined();
  expect(parseHerdrObservedCursor(asLine(adjusted.replace("[2;5H", "[3;5H")))).toBeUndefined();
  expect(parseHerdrObservedCursor(asLine(rowData + "\x1b[0m\x1b[?25l\x1b[?2026l"))).toBeUndefined();
  const hidden = parseHerdrObservedCursor(asLine(fullFrame.replaceAll("?25h", "?25l")));
  expect(matchingHerdrCursor(hidden, "READY\n> abc", 3)).toEqual({ x: 3, y: 1, on: false });
  const blank = parseHerdrObservedCursor(asLine(fullFrame.replaceAll("[2;4H", "[3;4H")));
  expect(matchingHerdrCursor(blank, "READY\n> abc", 3)).toEqual({ x: 3, y: 2, on: true });
});

it("herdr の文面が同じでも観測できたカーソルの位置が変われば打鍵を止める", async () => {
  const store = makeTempStore();
  store.put({ name: session, cwd: "/workspace", createdAt: 1, backend: "herdr", herdrSession: "example",
    herdrPaneId: "w1:p1", herdrTerminalId: "term_work", agent: "codex" });
  const pane = { pane_id: "w1:p1", terminal_id: "term_work", scroll: { offset_from_bottom: 0, viewport_rows: 2 } };
  const text = "READY\n> abc";
  const wrap = (fields: Record<string, unknown>) => ok(JSON.stringify({ result: fields }));
  const run = vi.fn(async (args: string[]) => {
    switch (args[1]) {
      case "list": return wrap({ panes: [pane] });
      case "process-info": return wrap({ process_info: { shell_pid: 80, foreground_processes: [{ pid: 81, name: "codex" }] } });
      case "read": return ok(text);
      case "get": return wrap({ pane });
      default: return ok("");
    }
  });
  let x: number | undefined = 2;
  const cursorObserver = vi.fn(async () => x === undefined ? undefined :
    { cursor: { x, y: 1, on: true }, rows: text.split("\n"), height: 2 });
  const backend = new HerdrSessionManager({ store, runner: run, paneCursorObserver: cursorObserver });
  const engine = startEngine({ sessionManager: backend, metadataStore: store, homeDir: makeTempDir("herdr-cursor") });
  const request = async (frameId?: string) => {
    engine.writeLine(encodeControlMessage({ type: "pane_control", v: 2, id: "herdr", session,
      ...(frameId === undefined ? {} : { key: "Left", frameId }),
    }));
    const result = decodeControlMessage(await engine.lines.nextOfType("pane_control_result"));
    if (result.type !== "pane_control_result") throw new Error("missing pane control result");
    return result;
  };
  try {
    const old = await request();
    expect(old).toMatchObject({ ok: true, cursor: { x: 2, y: 1, on: true } });
    expect(cursorObserver).toHaveBeenCalledWith("example", "term_work");
    x = 3;
    expect(await request(old.frameId)).toMatchObject({ error: "pane_control_stale" });
    expect(run.mock.calls.some(([args]) => args[1] === "send-keys")).toBe(false);
    const fresh = await request();
    x = undefined;
    expect(await request(fresh.frameId)).toMatchObject({ ok: true });
    expect(run.mock.calls.some(([args]) => args[1] === "send-keys")).toBe(true);
  } finally { await engine.teardown(); }
});

it("herdr observe の初回画面が遅れても通常の取得時間内ならカーソルを使う", async () => {
  const stub = `${makeTempDir("herdr-cursor-delay")}/observer`;
  const bytes = Buffer.from("\x1b[2J\x1b[1;1H> input \x1b[0m\x1b[1;3H\x1b[?25h\x1b[?2026l").toString("base64");
  const frame = JSON.stringify({ type: "terminal.frame", full: true, width: 8, height: 1, bytes });
  writeFileSync(stub, `#!/bin/sh\nsleep 0.4\nprintf '%s\\n' '${frame}'\n`, { mode: 0o700 });

  const observed = await observeHerdrCursor(stub, process.env, "test", "term_test");
  expect(matchingHerdrCursor(observed, "> input", 1)).toEqual({ x: 2, y: 0, on: true });
});


it("新しいキーと修飾キーを端末へ送り、保護画面や以前のフレームへは送らない", async () => {
  const app = setup();
  type Request = Extract<ControlMessage, { type: "pane_control" }>;
  const send = async (fields: Partial<Request>, frameId?: string) => {
    app.engine.writeLine(encodeControlMessage({ type: "pane_control", v: 2, id: "extended", session,
      frameId: frameId ?? await app.getFrame(), ...fields }));
    return app.next();
  };
  try {
    const operations = [
      [{ key: "Home" }, "-- 'Home'"],
      [{ key: "PageDown" }, "-- 'NPage'"],
      [{ key: "F12" }, "-- 'F12'"],
      [{ key: "Left", modifiers: 3 }, "-- 'M-S-Left'"],
      [{ key: "Tab", modifiers: 1 }, "-H 1b 5b 5a"],
      [{ key: "Enter", modifiers: 1 }, "-H 1b 0d"],
      [{ input: "c", typed: true, modifiers: 4 }, "-H 03"],
      [{ input: "a", typed: true, modifiers: 2 }, "-H 1b 61"],
    ] satisfies [Partial<Request>, string][];
    for (const [request, command] of operations) {
      expect(await send(request)).toMatchObject({ ok: true });
      expect(app.runner.mock.calls.at(-1)?.[0].at(-1)).toContain(command);
    }
    for (const unsupported of [
      { key: "Enter", modifiers: 4 }, { input: "m", typed: true, modifiers: 4 },
      { key: "Space", modifiers: 1 }, { key: "Tab", modifiers: 5 },
    ] satisfies Partial<Request>[]) {
      expect(await send(unsupported)).toMatchObject({ error: "pane_control_unsupported_key" });
    }
    const old = await app.getFrame();
    app.screen.ansi += "\nChanged";
    expect(await send({ key: "Home" }, old)).toMatchObject({ error: "pane_control_stale" });
    for (const file of ["approval-dialog-2.1.345", "shell-mode"]) {
      app.screen.ansi = fixture(file);
      expect(await send({ key: "Enter", modifiers: 1 })).toMatchObject({ ok: false });
    }
    expect(app.runner.mock.calls.filter(([args]) => args[0] === "if-shell")).toHaveLength(operations.length);
  } finally { await app.engine.teardown(); }
});

it("herdr の拡張キーは既存のキー名と安全な端末バイトだけを使う", () => {
  expect(encodePaneControlKey("herdr", "Home", 0)).toEqual({ text: "\x1b[H" });
  expect(encodePaneControlKey("herdr", "PageUp", 1)).toEqual({ text: "\x1b[5;2~" });
  expect(encodePaneControlKey("herdr", "Right", 4)).toEqual({ names: ["ctrl+Right"] });
  expect(encodePaneControlKey("herdr", "F3", 2)).toEqual({ names: ["alt+F3"] });
  expect(encodePaneControlKey("herdr", "Tab", 1)).toEqual({ text: "\x1b[Z" });
  expect(encodePaneControlKey("herdr", "Enter", 1)).toEqual({ text: "\x1b\r" });
  expect(encodePaneControlKey("herdr", "Enter", 5)).toBeNull();
  expect(encodePaneControlKey("herdr", "c", 4)).toEqual({ names: ["ctrl+c"] });
  expect(encodePaneControlKey("tmux", "c", 4, true)).toEqual({ names: ["C-c"] });
  expect(encodePaneControlKey("herdr", "1", 4)).toBeNull();
  for (const backend of ["herdr", "tmux"] as const) {
    expect(encodePaneControlKey(backend, "Space", 1, true)).toBeNull();
    expect(encodePaneControlKey(backend, " ", 1, true)).toBeNull();
    expect(encodePaneControlKey(backend, "Tab", 5, true)).toBeNull();
    expect(encodePaneControlKey(backend, "Tab", 3, true)).toEqual({ text: "\x1b\x1b[Z" });
    expect(encodePaneControlKey(backend, "Space", 4, true)).toEqual({ text: "\0" });
  }
});
