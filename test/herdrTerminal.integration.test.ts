// 偽の herdr を子プロセスとして起こし、1 本の端末のつなぎ方（操作・見るだけ・つなぎ直し・間引き）を確かめる。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HerdrCommandResult } from "../src/backend/herdr.js";
import { HerdrTerminal, parseHerdrForeground, type HerdrTerminalOptions } from "../src/terminal/herdrTerminal.js";
import { TerminalConnection } from "../src/terminal/terminalConnection.js";
import type { TerminalFrame, TerminalState } from "../src/terminal/terminalHost.js";
import type { TerminalServerMessage } from "../src/terminal/terminalProtocol.js";
import { makeTempDir } from "./helpers.js";

/** 偽の herdr。起動するたびにテストへつながり、テストの書いた行を画面として流す。終わり方もテストが決める。 */
const FAKE_HERDR = `
const net = require("node:net");
const socket = net.connect(process.env.FAKE_SOCKET ?? __dirname + "/fake.sock");
socket.write(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
process.stdin.pipe(socket, { end: false });
process.stdin.on("end", () => { if (process.argv.includes("control")) process.exit(0); });
socket.on("data", (chunk) => {
  const text = chunk.toString();
  const exit = /^EXIT (\\d+)$/m.exec(text);
  if (exit === null) process.stdout.write(text);
  else process.stdout.write(text.slice(0, exit.index), () => process.exit(Number(exit[1])));
});
`;

class Run {
  lines: string[] = [];
  gone = false;
  constructor(readonly pid: number, readonly args: string[], private readonly socket: net.Socket) {}
  get mode() { return this.args[4]; }
  frame(d: string, full = false) {
    this.socket.write(JSON.stringify({ type: "terminal.frame", full, width: 80, height: 24, bytes: Buffer.from(d).toString("base64") }) + "\n");
  }
  closed(reason: string) {
    this.socket.write(JSON.stringify({ type: "terminal.closed", reason }) + "\nEXIT 0\n");
  }
  exit(code: number) { this.socket.write(`EXIT ${code}\n`); }
  get sent() { return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>); }
}

let runs: Run[];
let server: net.Server;
let directory: string;
let terminal: HerdrTerminal | undefined;
let commands: string[][];
let answer: (args: string[]) => Partial<HerdrCommandResult> | Promise<Partial<HerdrCommandResult>>;
let frames: TerminalFrame[];
let states: TerminalState[];
let closed: string[];

const pane = (hist: number, label?: string) =>
  ({ stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p1", label, scroll: { max_offset_from_bottom: hist, viewport_rows: 24 } } } }) });
const failure = (code: string) => ({ exitCode: 1, stderr: JSON.stringify({ error: { code, message: "" } }) });
const foreground = (...names: string[]) => ({
  stdout: JSON.stringify({ result: { process_info: { shell_pid: 42, foreground_processes: names.map((name) => ({ name, argv0: name })) } } }),
});

beforeEach(async () => {
  directory = makeTempDir("ht");
  runs = [];
  commands = [];
  frames = [];
  states = [];
  closed = [];
  answer = (args) => args[1] === "get" ? pane(0) : args[1] === "process-info" ? foreground("zsh") : {};
  fs.writeFileSync(path.join(directory, "fake.cjs"), FAKE_HERDR);
  fs.writeFileSync(path.join(directory, "herdr"), `#!/bin/sh\nexec "${process.execPath}" "${directory}/fake.cjs" "$@"\n`, { mode: 0o755 });
  server = net.createServer((socket) => {
    let run: Run | undefined, rest = "";
    socket.on("data", (chunk) => {
      const parts = (rest + chunk.toString()).split("\n");
      rest = parts.pop()!;
      for (const line of parts) {
        if (run === undefined) {
          const { pid, args } = JSON.parse(line) as { pid: number; args: string[] };
          runs.push(run = new Run(pid, args, socket));
        } else {
          run.lines.push(line);
        }
      }
    });
    socket.on("close", () => { if (run !== undefined) run.gone = true; });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(path.join(directory, "fake.sock"), resolve));
});

afterEach(async () => {
  await terminal?.close();
  terminal = undefined;
  await new Promise((resolve) => server.close(resolve));
});

function attach(options: Partial<HerdrTerminalOptions> = {}): HerdrTerminal {
  terminal = new HerdrTerminal({
    herdrPath: path.join(directory, "herdr"), herdrSession: "s", paneId: "w1:p1", owns: () => true, size: { cols: 80, rows: 24 }, take: false,
    events: { frame: (frame) => frames.push(frame), state: (state) => states.push(state), closed: (reason) => closed.push(reason) },
    run: async (args) => { commands.push(args); return { exitCode: 0, stdout: "", stderr: "", ...await answer(args) }; },
    socketPath: null, readSize: () => Promise.resolve({ cols: 100, rows: 30 }),
    ...options,
  });
  return terminal;
}
const run = (index: number) => vi.waitFor(() => { expect(runs.length).toBeGreaterThan(index); return runs[index]!; }, 5_000);
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 5 });

it("画面と状態を渡し、同じ状態は 2 度知らせない", async () => {
  attach();
  const first = await run(0);
  expect(first.args).toEqual(["--session", "s", "terminal", "session", "control", "w1:p1", "--cols", "80", "--rows", "24"]);
  first.frame("全部", true);
  first.frame("続き");
  await until(() => expect(frames).toHaveLength(2));
  expect(frames).toEqual([
    { full: true, w: 80, h: 24, d: "全部", readOnly: false },
    { full: false, w: 80, h: 24, d: "続き", readOnly: false },
  ]);
  await until(() => expect(commands.filter((args) => args[1] === "process-info").length).toBeGreaterThan(1));
  expect(states).toEqual([{ hist: 0, max: 1000, shell: true, title: "zsh" }]);
});

it("文字と名前つきのキーは口が違っても、打った順に入る", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  answer = async (args) => { if (args[1] === "send-keys") await held; return {}; };
  const pane1 = attach();
  const first = await run(0);
  first.frame("$", true);
  pane1.text("a");
  pane1.key("left", {}, 2);
  pane1.key("up", { ctrl: true }, 1);
  pane1.text("b");
  pane1.key("right", {}, 1);
  pane1.paste("x\ny\x1b[201~z");
  pane1.mouse("down", "left", 3, 4, 0);
  await until(() => expect(first.lines).toHaveLength(1));
  await until(() => expect(commands.filter((args) => args[1] === "send-keys")).toHaveLength(1));
  expect(first.sent).toEqual([{ type: "terminal.input", text: "a" }]);
  release();
  await until(() => expect(first.lines).toHaveLength(4));
  expect(first.sent.slice(1)).toEqual([
    { type: "terminal.input", text: "b" },
    { type: "terminal.input", text: "\x1b[200~x\ryz\x1b[201~" },
    { type: "terminal.mouse", action: "down", button: "left", column: 3, row: 4, modifiers: 0 },
  ]);
  // 続けて押したキーは 1 回の命令にまとめる。
  expect(commands.filter((args) => args[1] === "send-keys")).toEqual([
    ["pane", "send-keys", "w1:p1", "Left", "Left", "ctrl+Up"], ["pane", "send-keys", "w1:p1", "Right"],
  ]);
});

it("ほかの画面が操作していたら、その大きさで見るだけにし、打鍵は送らない", async () => {
  const pane1 = attach();
  (await run(0)).closed("terminal attach failed: terminal term_1 already has an attached client; retry with --takeover");
  const watching = await run(1);
  expect(watching.args.slice(3)).toEqual(["session", "observe", "w1:p1", "--cols", "100", "--rows", "30"]);
  watching.frame("見える", true);
  await until(() => expect(frames).toEqual([expect.objectContaining({ d: "見える", readOnly: true })]));
  pane1.text("x");
  pane1.key("up", {}, 1);
  pane1.resize({ cols: 50, rows: 20 });
  await pane1.close();
  expect(watching.lines).toEqual([]);
  expect(commands.some((args) => args[1] === "send-keys")).toBe(false);
  await until(() => expect(watching.gone).toBe(true));
});

it("引き取りを頼まれたときだけ --takeover を付け、取られたら見るだけに替わる", async () => {
  attach({ take: true });
  const first = await run(0);
  expect(first.args.at(-1)).toBe("--takeover");
  first.frame("操作", true);
  first.closed("terminal attach taken over");
  expect((await run(1)).mode).toBe("observe");
  expect(closed).toEqual([]);
});

it("中のプログラムの終了と、無い端末を区別して知らせる", async () => {
  attach();
  (await run(0)).closed("terminal term_1 exited");
  await until(() => expect(closed).toEqual(["exited"]));
  attach();
  (await run(1)).closed("terminal session control failed: terminal target w1:p1 not found");
  await until(() => expect(closed).toEqual(["exited", "gone"]));
});

it("理由を告げずに切れたら、端末がまだあるときだけつなぎ直す", async () => {
  attach();
  (await run(0)).exit(1);
  const second = await run(1);
  expect(second.mode).toBe("control");
  second.frame("戻った", true);
  await until(() => expect(frames).toHaveLength(1));
  answer = () => failure("pane_not_found");
  second.exit(1);
  await until(() => expect(closed).toEqual(["gone"]));
  expect(runs).toHaveLength(2);
});

it("herdr を入れ替えている間は待ち、戻ったら同じ端末へつなぎ直す", async () => {
  attach({ owns: ({ label }) => label === "tailii-sh-1" });
  answer = () => failure("server_not_running");
  (await run(0)).closed("server is shutting down");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(closed).toEqual([]);
  answer = (args) => args[1] === "get" ? pane(0, "tailii-sh-1") : {};
  const second = await run(1);
  second.frame("戻った", true);
  await until(() => expect(frames).toHaveLength(1));
  expect(closed).toEqual([]);
  // 入れ替えの間に番号が振り直されて、別の端末のものになった。
  answer = (args) => args[1] === "get" ? pane(0, "tailii-sh-2") : {};
  second.closed("server is shutting down");
  await until(() => expect(closed).toEqual(["gone"]));
  expect(runs).toHaveLength(2);
});

const keysSent = () => commands.filter((args) => args[1] === "send-keys").map((args) => args.slice(3));

it("つなぎ直している間に打った分は、操作する側に戻ってから順に届ける", async () => {
  const pane1 = attach();
  const first = await run(0);
  first.frame("$", true);
  await until(() => expect(frames).toHaveLength(1));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = false;
  const before = answer;
  answer = async (args) => {
    if (args[1] !== "get") return before(args);
    asked = true;
    await held;
    return pane(0);
  };
  first.exit(1);
  await until(() => expect(asked).toBe(true));
  // 途中だけが落ちると、欠けた命令が実行される。
  pane1.text("rm a");
  pane1.key("left", {}, 1);
  pane1.text("b");
  release();
  const second = await run(1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([second.lines, keysSent()]).toEqual([[], []]);
  second.frame("$", true);
  await until(() => expect(second.sent).toEqual([{ type: "terminal.input", text: "rm a" }, { type: "terminal.input", text: "b" }]));
  expect(keysSent()).toEqual([["Left"]]);
});

it("切れたと知らされる前に打って書けなかった分も、つなぎ直してから順に届ける", async () => {
  const pane1 = attach();
  const first = await run(0);
  first.frame("$", true);
  await until(() => expect(frames).toHaveLength(1));
  process.kill(first.pid, "SIGKILL");
  // 終わるまで、ほかの処理を挟まずに待つ。終わりの知らせはまだ届いていない。
  while (!execFileSync("ps", ["-o", "stat=", "-p", String(first.pid)], { encoding: "utf8" }).includes("Z"));
  pane1.text("a");
  pane1.text("b");
  const second = await run(1);
  pane1.text("c");
  second.frame("$", true);
  await until(() => expect(second.sent.map(({ text }) => text)).toEqual(["a", "b", "c"]));
});

it("つなぎ直したら中のプログラムが替わっていたとき、新しい画面が届くまでに打った分は渡さない", async () => {
  const pane1 = attach();
  const first = await run(0);
  first.frame("claude", true);
  await until(() => expect(states).toHaveLength(1));
  const before = answer;
  answer = () => failure("server_not_running");
  first.closed("server is shutting down");
  await until(() => expect(first.gone).toBe(true));
  // Claude Code に宛てた文を、入れ替わったシェルが命令として実行してはいけない。
  pane1.text("rm -rf build を消して");
  pane1.key("up", {}, 1);
  pane1.text("\r");
  answer = async (args) => {
    const got = await before(args);
    return args[1] === "process-info" ? { stdout: got.stdout!.replace('"shell_pid":42', '"shell_pid":43') } : got;
  };
  const second = await run(1);
  pane1.key("left", {}, 1);
  second.frame("$", true);
  await until(() => expect(frames).toHaveLength(2));
  pane1.key("right", {}, 1);
  pane1.text("ls");
  await until(() => expect(second.sent).toEqual([{ type: "terminal.input", text: "ls" }]));
  expect(keysSent()).toEqual([["Right"]]);
});

it("中のプログラムが同じか確かめられなかったときも、つなぎ直しの間に打った分は渡さない", async () => {
  answer = (args) => args[1] === "get" ? pane(0) : { exitCode: 1 };
  const pane1 = attach();
  const first = await run(0);
  first.frame("claude", true);
  await until(() => expect(frames).toHaveLength(1));
  first.closed("server is shutting down");
  await until(() => expect(first.gone).toBe(true));
  pane1.text("rm -rf build を消して\r");
  const second = await run(1);
  second.frame("$", true);
  await until(() => expect(frames).toHaveLength(2));
  pane1.text("ls");
  await until(() => expect(second.sent.at(-1)).toEqual({ type: "terminal.input", text: "ls" }));
  expect(second.lines).toHaveLength(1);
});

/** 会話の端末を、ページからの操作を受ける側から通して開く。 */
function openConversation() {
  const sent: TerminalServerMessage[] = [];
  let pause = (_on: boolean) => Promise.resolve();
  const connection = new TerminalConnection({
    host: {
      targets: () => Promise.resolve([{
        id: "conversation", kind: "conversation", attach: (size, events) => attach({ size, events }),
        title: () => Promise.resolve(""), end: () => Promise.resolve(),
      }]),
      createShell: () => Promise.reject(new Error("作らない")),
    },
    send: (message) => sent.push(message),
    holdConversation: (options) => { pause = options.onPause; return { typed: () => {}, close: () => {} }; },
  });
  const type = (...messages: object[]) => { for (const message of messages) connection.receive(JSON.stringify(message)); };
  type({ t: "open", v: 1, cwd: directory, session: "web-1", cols: 80, rows: 24 });
  const of = (t: TerminalServerMessage["t"]) => sent.filter((message) => message.t === t);
  return { of, type, pause: (on: boolean) => { void pause(on); } };
}

it("Codex の会話でつなぎ直している間に打った文字と Enter も、間を空けて届ける", async () => {
  answer = (args) => args[1] === "get" ? pane(0) : args[1] === "process-info" ? foreground("codex") : {};
  const page = openConversation();
  const first = await run(0);
  first.frame("›", true);
  await until(() => expect(page.of("state")).toHaveLength(1));
  first.exit(1);
  await until(() => expect(first.gone).toBe(true));
  // まとめて届くと、Codex は Enter を貼り付けの中の改行とみなす。
  page.type({ t: "text", d: "直して" }, { t: "key", k: "enter" });
  const second = await run(1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  second.frame("›", true);
  await until(() => expect(second.lines).not.toHaveLength(0));
  const at = performance.now();
  expect(second.sent).toEqual([{ type: "terminal.input", text: "直して" }]);
  await until(() => expect(second.sent.slice(1)).toEqual([{ type: "terminal.input", text: "\r" }]));
  expect(performance.now() - at).toBeGreaterThan(100);
});

it("前面のプログラムを読めなかったときも、Codex かもしれないので Enter の間を空ける", async () => {
  answer = (args) => args[1] === "get" ? pane(0) : {};
  const pane1 = attach();
  const first = await run(0);
  first.frame("›", true);
  await until(() => expect(states).toEqual([expect.objectContaining({ title: "" })]));
  pane1.text("a");
  pane1.key("enter", {}, 1);
  await until(() => expect(first.lines).not.toHaveLength(0));
  const at = performance.now();
  await until(() => expect(first.lines).toHaveLength(2));
  expect(performance.now() - at).toBeGreaterThan(100);
});

it("つなぎ直している間に打った分は、戻っても、hub が会話へ打ち込んでいる間は渡さない", async () => {
  const page = openConversation();
  const first = await run(0);
  first.frame("$", true);
  await until(() => expect(page.of("frame")).toHaveLength(1));
  first.exit(1);
  await until(() => expect(first.gone).toBe(true));
  page.type({ t: "text", d: "a" }, { t: "key", k: "left" });
  page.pause(true);
  const second = await run(1);
  second.frame("$", true);
  await until(() => expect(page.of("frame")).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // 混ざると、アプリから送る文の途中に入る。
  expect([second.lines, keysSent()]).toEqual([[], []]);
  page.pause(false);
  await until(() => expect([second.sent, keysSent()]).toEqual([[{ type: "terminal.input", text: "a" }], [["Left"]]]));
});

it("つないだらほかの画面が操作していたとき・端末が無くなっていたときは、待たせていた分をまとめて捨てる", async () => {
  const type = (pane1: HerdrTerminal) => { pane1.key("up", {}, 1); pane1.key("enter", {}, 1); };
  type(attach());
  (await run(0)).closed("terminal attach failed: terminal term_1 already has an attached client; retry with --takeover");
  (await run(1)).frame("見える", true);
  await until(() => expect(frames).toHaveLength(1));
  await terminal!.close();

  const pane1 = attach({ owns: ({ label }) => label === "tailii-sh-1" });
  (await run(2)).frame("$", true);
  await until(() => expect(frames).toHaveLength(2));
  // 入れ替えの間に番号が振り直されて、別の端末のものになった。
  answer = (args) => args[1] === "get" ? pane(0, "tailii-sh-2") : {};
  runs[2]!.exit(1);
  await until(() => expect(runs[2]!.gone).toBe(true));
  type(pane1);
  await until(() => expect(closed).toEqual(["gone"]));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(keysSent()).toEqual([]);
});

it("最初の画面が届く前に離れても、打った分は届けてから切る", async () => {
  const pane1 = attach();
  pane1.text("make");
  pane1.key("enter", {}, 1);
  const closing = pane1.close();
  const first = await run(0);
  first.frame("$", true);
  await closing;
  await until(() => expect(first.gone).toBe(true));
  expect(first.sent).toEqual([{ type: "terminal.input", text: "make" }, { type: "terminal.input", text: "\r" }]);
});

it("離れるまでに渡しきれなかった分は、残りをまとめて捨てる", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  answer = async (args) => { if (args[1] === "send-keys") await held; return {}; };
  const pane1 = attach();
  const first = await run(0);
  first.frame("$", true);
  pane1.key("left", {}, 1);
  pane1.text("a");
  pane1.key("right", {}, 1);
  await pane1.close();
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([first.lines, keysSent()]).toEqual([[], [["Left"]]]);
});

it("止めている間の画面は捨て、続けるときは全画面をもらい直す", async () => {
  const pane1 = attach();
  const first = await run(0);
  first.frame("1", true);
  await until(() => expect(frames).toHaveLength(1));
  pane1.pause();
  first.frame("2");
  first.frame("3");
  await new Promise((resolve) => setTimeout(resolve, 50));
  pane1.resume();
  await until(() => expect(first.sent).toEqual([{ type: "terminal.resize", cols: 80, rows: 24 }]));
  // 頼む前に流れていた差分は、前の画面が無いので出さない。
  first.frame("4");
  first.frame("5", true);
  first.frame("6");
  await until(() => expect(frames.map((frame) => frame.d)).toEqual(["1", "5", "6"]));
  // 何も捨てていなければ、もらい直さない。
  pane1.pause();
  pane1.resume();
  first.frame("7");
  await until(() => expect(frames.at(-1)!.d).toBe("7"));
  expect(first.lines).toHaveLength(1);
});

it("全画面が返ってこなければ、つなぎ直して出す", async () => {
  const pane1 = attach();
  const first = await run(0);
  first.frame("1", true);
  await until(() => expect(frames).toHaveLength(1));
  pane1.pause();
  first.frame("2");
  await new Promise((resolve) => setTimeout(resolve, 50));
  pane1.resume();
  const second = await run(1);
  expect(second.args.at(-1)).toBe("--takeover");
  // つなぎ終える前に送ると、口の違う文字とキーの順が入れ替わる。
  pane1.text("a");
  pane1.key("left", {}, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([second.lines, keysSent()]).toEqual([[], []]);
  second.frame("3", true);
  await until(() => expect(frames.map((frame) => frame.d)).toEqual(["1", "3"]));
  await until(() => expect([second.sent, keysSent()]).toEqual([[{ type: "terminal.input", text: "a" }], [["Left"]]]));
  await until(() => expect(first.gone).toBe(true));
  expect(closed).toEqual([]);
});

it("履歴の行数は知らせで追い、行き違いのホイールで動いた表示位置を戻す", async () => {
  const socketPath = path.join(directory, "h.sock");
  const sockets: net.Socket[] = [];
  const asked: unknown[] = [];
  const events = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("data", (chunk) => {
      asked.push(JSON.parse(chunk.toString()));
      socket.write(JSON.stringify({ id: "tailii-terminal", result: { type: "subscription_started" } }) + "\n");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => events.listen(socketPath, resolve));
  try {
    const pane1 = attach({ socketPath });
    const first = await run(0);
    await until(() => expect(asked).toEqual([{
      id: "tailii-terminal", method: "events.subscribe", params: { subscriptions: [{ type: "pane.scroll_changed", pane_id: "w1:p1" }] },
    }]));
    first.frame("$", true);
    pane1.wheel("up", 2, 5, 6);
    await until(() => expect(first.lines).toHaveLength(2));
    expect(first.sent[0]).toEqual({ type: "terminal.scroll", direction: "up", lines: 1, source: "wheel", column: 5, row: 6 });
    const scroll = (offset: number) => sockets[0]!.write(JSON.stringify({
      event: "pane.scroll_changed", data: { pane_id: "w1:p1", scroll: { max_offset_from_bottom: 178, offset_from_bottom: offset, viewport_rows: 24 } },
    }) + "\n");
    scroll(2);
    await until(() => expect(first.sent.at(-1)).toMatchObject({ direction: "down", lines: 2 }));
    await until(() => expect(states.at(-1)).toMatchObject({ hist: 178 }));
    // さかのぼれる行がある画面では、ホイールを送らない（全員の表示位置が動く）。
    pane1.wheel("up", 1, 0, 0);
    pane1.text("x");
    await until(() => expect(first.sent.at(-1)).toEqual({ type: "terminal.input", text: "x" }));
    expect(first.lines).toHaveLength(4);
  } finally {
    await terminal?.close();
    await new Promise((resolve) => events.close(resolve));
  }
});

it("履歴は画面の行を除いて、頼まれた範囲だけを返す", async () => {
  const total = 40, rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `行${from + i}`);
  let hist = 30;
  answer = (args) => {
    if (args[1] === "get") return pane(hist);
    if (args[1] !== "read") return {};
    const count = Number(args[args.indexOf("--lines") + 1]);
    return { stdout: (args[4] === "visible" ? rows(hist, total) : rows(Math.max(0, total - count), total)).join("\n") };
  };
  const pane1 = attach({ size: { cols: 80, rows: 10 } });
  expect(await pane1.history(5, 3)).toEqual({ from: 5, rows: ["行5", "行6", "行7"] });
  expect(await pane1.history(28, 10)).toEqual({ from: 28, rows: ["行28", "行29"] });
  expect(await pane1.history(30, 10)).toEqual({ from: 30, rows: [] });
  // 読める上限より上は返せない。
  const limited = answer;
  hist = 5_000;
  answer = (args) => args[1] === "read"
    ? { stdout: Array.from({ length: args[4] === "visible" ? 10 : 1_000 }, (_, i) => `${i}`).join("\n") } : limited(args);
  expect(await pane1.history(4_008, 4)).toEqual({ from: 4_010, rows: ["0", "1"] });
  expect(await pane1.history(100, 2)).toEqual({ from: 100, rows: [] });
});

it("実行ファイル名が版番号のプログラムは、起動したときの名前で見せる", () => {
  expect(parseHerdrForeground(JSON.stringify({ result: { process_info: {
    shell_pid: 7, foreground_processes: [{ name: "2.1.357", argv0: "claude" }, { name: "zsh", argv0: "-zsh" }],
  } } }))).toEqual({ names: ["claude", "zsh"], shellPid: 7 });
  expect(parseHerdrForeground("")).toEqual({ names: [], shellPid: null });
});

it("前面のプログラムは、起動した本体を先頭に、あとは古い順に並べる", () => {
  // 番号は一巡して小さくなることがある。
  expect(parseHerdrForeground(JSON.stringify({ result: { process_info: {
    shell_pid: 7, foreground_process_group_id: 99_000,
    foreground_processes: [{ name: "esbuild", pid: 130 }, { name: "node", pid: 120 }, { name: "npm", pid: 99_000 }],
  } } })).names).toEqual(["npm", "node", "esbuild"]);
});
