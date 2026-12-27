// tmux の返事を手で作り、1 本の端末のつなぎ方（操作する側の決め方・大きさ・読む間隔・履歴の番号）を確かめる。
// 本物の tmux とのやりとりは tmuxTerminal.integration.test.ts。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalFrame, TerminalState } from "../src/terminal/terminalHost.js";
import type { TmuxControlEvents, TmuxReply } from "../src/terminal/tmuxControl.js";
import { TMUX_STATUS_FORMAT } from "../src/terminal/tmuxScreen.js";
import { parseTtyForeground, TmuxTerminal, type TmuxTerminalOptions } from "../src/terminal/tmuxTerminal.js";

const FIELDS = TMUX_STATUS_FORMAT.slice(2, -1).split("}|#{");
let status: Record<string, string | number>;
/** 画面。行数が、そのまま pane の高さになる。 */
let screen: string[];
let history: string[];
/** `list-clients` の答え。`ME` は、いまの接続に置き替わる。 */
let clients: string[];
/** 命令ごとの答えの差し替え。 */
let override: (command: string) => TmuxReply | undefined;
let paneLeft: boolean;

class Connection {
  ended = false;
  closed = false;
  /** もう終わっていて、送った命令は実行されない（切れたと知らされるまで、返事も無い）。 */
  dead = false;
  private readonly unanswered: (() => void)[] = [];
  readonly sent: string[] = [];
  constructor(readonly pid: number, readonly events: TmuxControlEvents) {}
  run(...commands: string[]): Promise<TmuxReply[]> {
    if (this.ended) return Promise.resolve([]);
    if (this.dead) return new Promise((resolve) => { this.unanswered.push(() => resolve([])); });
    this.sent.push(commands.join(" ; "));
    const replies: TmuxReply[] = [];
    for (const command of commands) {
      const reply = override(command) ?? { ok: true, lines: this.answer(command) };
      replies.push(reply);
      if (!reply.ok) break;
    }
    return Promise.resolve(replies);
  }
  private answer(command: string): string[] {
    if (command.startsWith("list-clients")) return clients.map((line) => line.replace("ME", String(this.pid)));
    if (command.includes("#{pane_width}")) return [FIELDS.map((name) => (name === "pane_height" ? screen.length : status[name]) ?? "").join("|")];
    if (command.includes("#{w:")) return [[...command.matchAll(/#\{l:(.)\}/gu)].map(() => 1).join(",")];
    const range = /-S (-?\d+) -E (-?\d+)/.exec(command);
    if (range !== null) return history.slice(history.length + Number(range[1]), history.length + Number(range[2]) + 1);
    return command.startsWith("capture-pane") ? screen : [];
  }
  close(): Promise<void> {
    this.ended = this.closed = true;
    return Promise.resolve();
  }
  /** tmux の側から切れる。 */
  drop(detached: boolean): void {
    this.ended = true;
    for (const giveUp of this.unanswered) giveUp();
    this.events.ended(detached, "");
  }
  changed(bytes = 10): void { this.events.output("%1", bytes); }
  /** 画面を読むほかに送った命令。 */
  get operations(): string[] { return this.sent.filter((line) => !/^(list-clients|display-message|refresh-client -A)/.test(line)); }
}

let connections: Connection[];
let frames: TerminalFrame[];
let states: TerminalState[];
let closed: string[];
let terminal: TmuxTerminal | undefined;

beforeEach(() => {
  status = {
    pane_width: 80, window_width: 80, window_height: 24, cursor_x: 0, cursor_y: 0, cursor_flag: 1, cursor_shape: "default",
    history_size: 0, history_limit: 2000, pane_key_mode: "VT10x", pane_tty: "/dev/tty1",
  };
  screen = ["$"];
  history = [];
  clients = ["100 ME tailii-terminal attached,control-mode client-me"];
  override = () => undefined;
  paneLeft = true;
  connections = [];
  frames = [];
  states = [];
  closed = [];
});
afterEach(async () => { await terminal?.close(); });

function attach(options: Partial<TmuxTerminalOptions> = {}): TmuxTerminal {
  return terminal = new TmuxTerminal({
    session: "s", paneId: "%1", size: { cols: 80, rows: 24 }, take: false, conversation: false,
    events: { frame: (frame) => frames.push(frame), state: (state) => states.push(state), closed: (reason) => closed.push(reason) },
    connect: (events) => { const made = new Connection(500 + connections.length, events); connections.push(made); return made; },
    run: () => Promise.resolve({ exitCode: 0, stdout: paneLeft ? "%1 s\n" : " \n", stderr: "" }),
    readForeground: () => Promise.resolve(["zsh"]),
    ...options,
  });
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 3_000, interval: 2 });
const shown = (count: number) => until(() => expect(frames).toHaveLength(count));
/** 画面を変えて、届くまで待つ。 */
async function update(lines: string[], over: typeof status = {}): Promise<void> {
  const count = frames.length;
  screen = lines;
  Object.assign(status, over);
  connections.at(-1)!.changed();
  await shown(count + 1);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const SIZE = "switch-client -t '=s' ; refresh-client -C 80x24";
const hex = (text: string) => Buffer.from(text).toString("hex").replace(/..(?=.)/g, "$& ");
const typed = (text: string) => `send-keys -t '%1' -H ${hex(text)}`;

it("大きさを合わせてから全画面を渡し、後は変わった行だけを渡す", async () => {
  attach();
  await shown(1);
  expect(connections[0]!.operations).toEqual([SIZE]);
  expect(frames[0]).toEqual({ full: true, w: 80, h: 1, d: "\x1b[0m\x1b[H\x1b[2J\x1b[1;1H$\x1b[?25h\x1b[2 q\x1b[1;1H", readOnly: false });
  await until(() => expect(states).toEqual([{ hist: 0, max: 1, shell: true, title: "zsh" }]));
  await update(["$ a"], { cursor_x: 3 });
  expect(frames[1]).toMatchObject({ full: false, d: "\x1b[1;1H\x1b[K$ a\x1b[1;4H" });
  // 変わっていなければ送らない。大きさが変わったら全画面。
  connections[0]!.changed();
  await settle();
  expect(frames).toHaveLength(2);
  await update(["$ a", ""]);
  expect(frames[2]).toMatchObject({ full: true, h: 2 });
});

it("Antigravity の打鍵は専用 pane の世代チェックと合わせて、標準入力で送る", async () => {
  const condition = "#{==:#{pane_id},%1}";
  override = (command) => command.includes(condition) ? { ok: true, lines: ["1"] } : undefined;
  const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "tailii-agy-web-input\n", stderr: "" });
  const verifyForeground = vi.fn().mockResolvedValue(true);
  const pane = attach({ guard: { format: condition, verifyForeground }, run });
  await shown(1);
  pane.text("a");
  await until(() => expect(run).toHaveBeenCalledWith(["source-file", "-"],
    expect.stringContaining("tailii-agy-web-input")));
  expect(run.mock.calls[0]?.[1]).toContain(condition);
  expect(run.mock.calls[0]?.[1]).toContain("-H 61");
  verifyForeground.mockResolvedValue(false);
  pane.paste("switch");
  await until(() => expect(closed).toEqual(["exited"]));
  expect(run).toHaveBeenCalledTimes(1);
});

it("最初の画面を読むまでに届いた操作は、読んだ後に順に送る", async () => {
  status["mouse_any_flag"] = 1;
  const pane = attach();
  pane.resize({ cols: 100, rows: 30 });
  pane.text("a");
  pane.key("left", {}, 2);
  pane.mouse("down", "left", 1, 1, 0);
  await shown(1);
  await until(() => expect(connections[0]!.operations).toHaveLength(5));
  expect(connections[0]!.operations).toEqual([
    "switch-client -t '=s' ; refresh-client -C 100x30", "switch-client -t '=s' ; refresh-client -C 100x30",
    typed("a"), "send-keys -t '%1' -- 'Left' 'Left'", typed("\x1b[M \"\""),
  ]);
});

it("最初の画面を読むまでに離れても、届いていた操作は渡してから切る", async () => {
  const pane = attach();
  pane.text("make\r");
  await pane.close();
  expect(connections[0]!.operations).toEqual([SIZE, typed("make\r")]);
  expect(connections[0]!.closed).toBe(true);
});

it("画面を読めないまま離れるときは、待ち続けない", async () => {
  const pane = attach({ connect: (events) => {
    const made = new Connection(500, events);
    made.run = () => new Promise(() => {});
    connections.push(made);
    return made;
  } });
  pane.text("a");
  const started = performance.now();
  await pane.close();
  expect(performance.now() - started).toBeLessThan(2_500);
  expect(connections[0]!.closed).toBe(true);
});

it("先につないだ画面が操作していれば見るだけにし、引き取りを頼まれたら切り離す", async () => {
  clients.push("100 400 tailii-terminal attached,control-mode client-400", "90 401 xterm-256color attached,focused /dev/ttys9");
  const watching = attach();
  await shown(1);
  expect(frames[0]!.readOnly).toBe(true);
  watching.text("x");
  watching.resize({ cols: 50, rows: 20 });
  expect(connections[0]!.operations).toEqual(["refresh-client -f ignore-size"]);
  await watching.close();
  attach({ take: true });
  await shown(2);
  expect(connections[1]!.operations).toEqual(["detach-client -t 'client-400'", SIZE]);
  expect(frames[1]!.readOnly).toBe(false);
});

it("見るだけの画面・後からつないだ画面・ほかの端末には、操作をゆずらない", async () => {
  clients.push("90 400 tailii-terminal attached,control-mode,ignore-size client-400", "101 401 tailii-terminal attached client-401",
    "100 900 tailii-terminal attached client-900", "90 402 xterm-256color attached /dev/ttys9");
  attach();
  await shown(1);
  expect(frames[0]!.readOnly).toBe(false);
});

it("ほかの画面に引き取られたら、見るだけでつなぎ直す", async () => {
  const pane = attach();
  await shown(1);
  connections[0]!.drop(true);
  await shown(2);
  expect(connections[1]!.operations).toEqual(["refresh-client -f ignore-size"]);
  expect(frames[1]).toMatchObject({ full: true, readOnly: true });
  pane.text("x");
  expect(connections[1]!.operations).toHaveLength(1);
  // 理由を告げずに切れたのなら、操作する側に戻る。
  connections[1]!.drop(false);
  await shown(3);
  expect(frames[2]!.readOnly).toBe(false);
  expect(closed).toEqual([]);
});

it("つなぎ直している間に打った分は、戻ってから順に届ける", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const pane = attach({ run: () => held.then(() => ({ exitCode: 0, stdout: "%1 s\n", stderr: "" })) });
  await shown(1);
  connections[0]!.drop(false);
  pane.text("rm a");
  pane.key("left", {}, 1);
  pane.text("b");
  release();
  await shown(2);
  await until(() => expect(connections[1]!.operations).toEqual([SIZE, typed("rm a"), "send-keys -t '%1' -- 'Left'", typed("b")]));
});

it("切れたと知らされる前に打って実行されなかった分も、つなぎ直してから順に届ける", async () => {
  const pane = attach();
  await shown(1);
  connections[0]!.dead = true;
  pane.text("a");
  pane.text("b");
  await settle();
  connections[0]!.drop(false);
  await shown(2);
  await until(() => expect(connections[1]!.operations).toEqual([SIZE, typed("a"), typed("b")]));
});

it.each([
  ["Codex へは", ["codex"]], ["前面のプログラムを読めないときも", []],
])("%s、つなぐ途中とつなぎ直している間に打った文字と Enter を、間を空けて届ける", async (_name, programs) => {
  const pane = attach({ readForeground: () => Promise.resolve(programs) });
  for (const [index, text] of ["a", "b"].entries()) {
    // まとめて届くと、Codex は Enter を貼り付けの中の改行とみなす。始めは、前面が Codex かをまだ知らない。
    pane.text(text);
    pane.key("enter", {}, 1);
    await until(() => expect(connections[index]?.operations.slice(1)).toEqual([typed(text)]));
    const at = performance.now();
    await until(() => expect(connections[index]!.operations.slice(1)).toEqual([typed(text), typed("\r")]));
    expect(performance.now() - at).toBeGreaterThan(100);
    if (index === 0) connections[0]!.drop(false);
  }
});

it("中のプログラムの終了と、無い端末を区別して知らせる", async () => {
  attach();
  await shown(1);
  paneLeft = false;
  connections[0]!.drop(true);
  await until(() => expect(closed).toEqual(["exited"]));
  attach();
  connections[1]!.drop(false);
  await until(() => expect(closed).toEqual(["exited", "gone"]));
  expect(connections).toHaveLength(2);
});

it("終わったときに別のセッションへ移されても、その画面を見せない", async () => {
  attach();
  await shown(1);
  connections[0]!.events.notice("session-changed", "$0 s");
  screen = ["ほかの会話"];
  connections[0]!.events.notice("session-changed", "$1 other");
  await until(() => expect(closed).toEqual(["exited"]));
  expect(connections[0]!.closed).toBe(true);
  expect(frames).toHaveLength(1);
});

it("pane が無くなったら、画面を読んだときに気づく", async () => {
  attach();
  await shown(1);
  override = (command) => command.startsWith("capture-pane") ? { ok: false, lines: ["can't find pane: %1"] } : undefined;
  connections[0]!.changed();
  await until(() => expect(closed).toEqual(["exited"]));
});

it("ほかの端末が大きさを変えていたら、打つ前に取り返す。変わらない設定では繰り返さない", async () => {
  const pane = attach();
  await shown(1);
  await update(["$ b"], { window_width: 80, window_height: 23 });
  pane.text("a");
  pane.text("b");
  await until(() => expect(connections[0]!.operations.slice(1)).toEqual([SIZE, typed("a"), typed("b")]));
  // 取り返せたら、間に何も打っていなくても、次に変えられたときにまた取り返す。
  await update(["$ c"], { window_height: 24 });
  await update(["$ d"], { window_height: 23 });
  pane.text("d");
  expect(connections[0]!.operations.slice(4)).toEqual([SIZE, typed("d")]);
});

it("ホストの端末で履歴をさかのぼっている間は、先に抜けさせる", async () => {
  status["pane_in_mode"] = 1;
  const pane = attach();
  await shown(1);
  pane.key("up", {}, 1);
  expect(connections[0]!.operations.slice(1)).toEqual(["copy-mode -t '%1' -q", "send-keys -t '%1' -- 'Up'"]);
});

it("貼り付けは、改行の形を揃えて控えから渡す", async () => {
  const pane = attach();
  await shown(1);
  pane.paste("a\n'b\x1b[201~あ");
  pane.paste("");
  expect(connections[0]!.operations.slice(1)).toEqual([
    `set-buffer -b tailii-paste-${process.pid} "a\\015\\047b\\343\\201\\202" ; paste-buffer -t '%1' -d -p -b tailii-paste-${process.pid}`,
  ]);
});

it("長い文字は分けて送る", async () => {
  const pane = attach();
  await shown(1);
  pane.text("あ".repeat(700));
  const parts = connections[0]!.operations.at(-1)!.split(" ; ");
  expect(parts).toHaveLength(3);
  expect(Buffer.from(parts.map((part) => part.split(" -H ")[1]).join(" ").replaceAll(" ", ""), "hex").toString()).toBe("あ".repeat(700));
});

it("マウスとホイールは、中のプログラムが頼んでいる分だけを渡す", async () => {
  const pane = attach();
  await shown(1);
  const last = () => connections[0]!.operations.slice(1);
  pane.mouse("down", "left", 0, 0, 0);
  pane.wheel("up", 2, 0, 0);
  expect(last()).toEqual([]);
  // マウスを受け取らない全画面アプリ（less など）は、矢印で動かす。
  await update(["less"], { alternate_on: 1 });
  pane.wheel("down", 2, 0, 0);
  expect(last()).toEqual(["send-keys -t '%1' Down Down"]);
  await update(["vim"], { mouse_any_flag: 1, mouse_sgr_flag: 1 });
  pane.wheel("up", 2, 0, 0);
  pane.mouse("drag", "left", 0, 0, 0);
  expect(last().slice(1)).toEqual([typed("\x1b[<64;1;1M\x1b[<64;1;1M")]);
  await update(["claude"], { mouse_button_flag: 1 });
  pane.mouse("drag", "left", 0, 0, 0);
  expect(last().slice(2)).toEqual([typed("\x1b[<32;1;1M")]);
});

it("Shift+Enter は、会話の端末と、前面が Claude Code か Codex のシェルで改行にする", async () => {
  const pane = attach({ conversation: true });
  await shown(1);
  pane.key("enter", { shift: true }, 1);
  expect(connections[0]!.operations.at(-1)).toBe(typed("\x1b\r"));
  await pane.close();
  for (const [program, sent] of [["codex", typed("\x1b\r")], ["vim", typed("\r")]] as const) {
    states = [];
    const shell = attach({ readForeground: () => Promise.resolve([program]) });
    await until(() => expect(states).toHaveLength(1));
    shell.key("enter", { shift: true }, 1);
    expect(connections.at(-1)!.operations.at(-1)).toBe(sent);
    await shell.close();
  }
});

it("止めている間は読まず、続けるときに最新の画面を 1 枚だけ渡す", async () => {
  const pane = attach();
  await shown(1);
  pane.pause();
  const reads = connections[0]!.sent.length;
  for (const text of ["1", "2", "3"]) { screen = [text]; connections[0]!.changed(); }
  await settle();
  expect(connections[0]!.sent).toHaveLength(reads);
  pane.resume();
  await shown(2);
  expect(frames[1]!.d).toContain("3");
  // 止めている間に何も変わっていなければ、読み直さない。
  pane.pause();
  const after = connections[0]!.sent.length;
  pane.resume();
  await settle();
  expect(connections[0]!.sent).toHaveLength(after);
});

it("大量の出力は配らせず、次に読むときに戻す", async () => {
  const pane = attach();
  await shown(1);
  pane.pause();
  connections[0]!.changed(70_000);
  connections[0]!.changed(70_000);
  expect(connections[0]!.sent.filter((line) => line.includes("-A"))).toEqual(["refresh-client -A '%1:pause'"]);
  screen = ["最後"];
  pane.resume();
  await shown(2);
  expect(connections[0]!.sent.at(-1)).toMatch(/^refresh-client -A '%1:continue' ; display-message .* ; capture-pane/);
  // ほかの pane の出力では読まない。
  const reads = connections[0]!.sent.length;
  connections[0]!.events.output("%2", 90_000);
  await settle();
  expect(connections[0]!.sent).toHaveLength(reads);
});

it("描き替えの途中の画面は、終わるまで待つ。終わらなければ出す", async () => {
  attach();
  await shown(1);
  status["synchronized_output_flag"] = 1;
  screen = ["半分"];
  connections[0]!.changed();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(frames).toHaveLength(1);
  status["synchronized_output_flag"] = 0;
  screen = ["全部"];
  await shown(2);
  expect(frames[1]!.d).toContain("全部");
  status["synchronized_output_flag"] = 1;
  await update(["止まった"]);
  expect(frames[2]!.d).toContain("止まった");
});

it("履歴は、先頭を 0 とした番号で、読める分だけを返す", async () => {
  history = Array.from({ length: 300 }, (_, i) => `行 ${i}`);
  status["history_size"] = 300;
  const pane = attach();
  await shown(1);
  await until(() => expect(states.at(-1)).toMatchObject({ hist: 300, max: 301 }));
  expect(await pane.history(290, 100)).toEqual({ from: 290, rows: Array.from({ length: 10 }, (_, i) => `行 ${290 + i}`) });
  expect((await pane.history(0, 2)).rows).toEqual(["行 0", "行 1"]);
  expect(await pane.history(300, 5)).toEqual({ from: 300, rows: [] });
  await update(["vim"], { alternate_on: 1 });
  expect(await pane.history(0, 5)).toEqual({ from: 0, rows: [] });
  await until(() => expect(states.at(-1)).toMatchObject({ hist: 0 }));
});

it("読んでいる間に流れた行は、番号を合わせて返す", async () => {
  history = Array.from({ length: 10 }, (_, i) => `行 ${i}`);
  status["history_size"] = 10;
  const pane = attach();
  await shown(1);
  let grow = 1;
  override = (command) => {
    if (command.includes("#{pane_width}") && grow-- > 0) {
      history.push(`行 ${history.length}`);
      status["history_size"] = history.length;
    }
    return undefined;
  };
  expect(await pane.history(4, 2)).toEqual({ from: 4, rows: ["行 4", "行 5"] });
  // 流れ続けていれば、ずれた番号のまま返す（中身と番号は合っている）。
  grow = 100;
  const { from, rows } = await pane.history(4, 2);
  expect(rows).toEqual([`行 ${from}`, `行 ${from + 1}`]);
});

it("上限に達した履歴は行数を据え置き、まとめて捨てられても番号を画面の側から数える", async () => {
  Object.assign(status, { history_size: 1999 });
  history = Array.from({ length: 1999 }, (_, i) => `行 ${i}`);
  const pane = attach();
  await shown(1);
  const last = () => states.at(-1);
  await until(() => expect(last()).toMatchObject({ hist: 1999, max: 2000 }));
  // 1 割を捨てた。
  history = history.slice(199);
  await update(["$ x"], { history_size: 1800 });
  await until(() => expect(last()).toMatchObject({ hist: 2000, max: 1801 }));
  expect((await pane.history(1998, 5)).rows).toEqual(["行 1997", "行 1998"]);
  // 読めない上の分は、読める所から返す。
  expect((await pane.history(0, 300)).from).toBe(200);
  // 消したら数え直す。
  history = [];
  await update(["$"], { history_size: 0 });
  await until(() => expect(last()).toMatchObject({ hist: 0, max: 1 }));
});

it("画面を縦に伸ばして履歴が減っても、上限に達したとはみなさない", async () => {
  Object.assign(status, { history_size: 1950 });
  attach();
  await shown(1);
  await update(["$", ""], { history_size: 1940 });
  await until(() => expect(states.at(-1)).toMatchObject({ hist: 1940 }));
});

it("前面の組だけを、起動した本体を先頭に、あとは古い順に並べる", () => {
  const listed = [" 7001  7001 99010 -zsh", "  120 99010 99010 node", "99010 99010 99010 npm run dev", "  130 99010 99010 esbuild ", "99020 99020 99010 vim", ""];
  expect(parseTtyForeground(listed.join("\n"))).toEqual([
    { pid: 99010, program: "npm run dev" }, { pid: 120, program: "node" }, { pid: 130, program: "esbuild" },
  ]);
  expect(parseTtyForeground(" 7001 7001 -1 zsh\n")).toEqual([]);
  expect(parseTtyForeground("")).toEqual([]);
});

it("離れるときは、送った分が届いてから切る", async () => {
  const pane = attach();
  await shown(1);
  pane.text("x");
  await pane.close();
  expect(connections[0]!.sent.at(-1)).toBe(typed("x"));
  expect(connections[0]!.closed).toBe(true);
  connections[0]!.changed();
  await settle();
  expect(frames).toHaveLength(1);
  expect(closed).toEqual([]);
});
