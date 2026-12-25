// 本物の tmux（隔離したサーバー）で、端末のつなぎ方を確かめる。tmux が無い環境では飛ばす。
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeMacAttachedProbe } from "../src/approval/hook.js";
import { defaultTmuxPath, processTmuxCommandRunner, tmuxInstalled } from "../src/backend/tmux.js";
import { attachedSessions } from "../src/hub/reaper.js";
import type { TerminalAttachment, TerminalFrame, TerminalState, TerminalTarget } from "../src/terminal/terminalHost.js";
import { listTmuxTerminalShells, TmuxTerminalHost } from "../src/terminal/tmuxTerminalHost.js";
import { makeTempDir, makeTempStore } from "./helpers.js";

const tmux = (...args: string[]): string => execFileSync(defaultTmuxPath(), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 5 });

/** つないだ画面 1 つ。届いた差分を重ねて、いま見えている文字を持つ。 */
class View {
  rows: string[] = [];
  frames: TerminalFrame[] = [];
  states: TerminalState[] = [];
  closed: string[] = [];
  readonly pane: TerminalAttachment;
  constructor(target: TerminalTarget, size = { cols: 80, rows: 24 }, take = false) {
    this.pane = target.attach(size, {
      frame: (frame) => this.receive(frame), state: (state) => this.states.push(state), closed: (reason) => this.closed.push(reason),
    }, take);
    views.push(this);
  }
  private receive(frame: TerminalFrame): void {
    this.frames.push(frame);
    if (frame.full) this.rows = Array.from({ length: frame.h }, () => "");
    const [, ...parts] = frame.d.split(/\x1b\[(\d+);1H(?=\x1b\[K|[^\x1b])/);
    for (let i = 0; i < parts.length; i += 2) {
      this.rows[Number(parts[i]) - 1] = parts[i + 1]!.replace(/\x1b\[[\d;:?]*[A-Za-z]|\x1b\[\d q/g, "");
    }
  }
  get text(): string { return this.rows.join("\n"); }
  get last(): TerminalFrame { return this.frames.at(-1)!; }
  shows(text: string): Promise<void> { return until(() => expect(this.text).toContain(text)); }
}

let views: View[] = [];
let count = 0;
const host = new TmuxTerminalHost({ store: makeTempStore() });

/** 会話のかわりのセッションを作る。 */
async function session(command = "/bin/sh"): Promise<{ name: string; target: TerminalTarget }> {
  const name = `web-${++count}`;
  tmux("new-session", "-d", "-s", name, command);
  const [target] = await host.targets({ cwd: "/", session: name });
  return { name, target: target! };
}
const windowSize = (name: string) => tmux("display-message", "-p", "-t", `=${name}:`, "#{window_width}x#{window_height}");

describe.skipIf(!tmuxInstalled())("本物の tmux の端末", () => {
  beforeAll(() => { tmux("-f", "/dev/null", "new-session", "-d", "-s", "keep", "sleep 600"); });
  afterEach(async () => {
    await Promise.all(views.map((view) => view.pane.close()));
    views = [];
  });
  afterAll(() => { tmux("kill-server"); });

  it("シェルを作り、打った文字・前面のプログラム・履歴・終わりが届く", async () => {
    const cwd = fs.realpathSync(makeTempDir("tm"));
    const shell = new View(await host.createShell(cwd));
    await until(() => expect(shell.states.at(-1)).toMatchObject({ hist: 0, shell: true }));
    expect(shell.last).toMatchObject({ w: 80, h: 24, readOnly: false });
    shell.pane.text("pwd; echo あ⏺い; sleep 0.4\r");
    await shell.shows(`${cwd}\nあ⏺い`);
    await until(() => expect(shell.states.at(-1)).toMatchObject({ shell: false, title: "sleep" }));
    await until(() => expect(shell.states.at(-1)).toMatchObject({ shell: true }));
    shell.pane.text("clear; seq 1 100\r");
    await shell.shows("\n100\n");
    const { hist } = shell.states.at(-1)!;
    const { from, rows } = await shell.pane.history(hist - 3, 10);
    expect([from, rows.length, Number(rows[2]) - Number(rows[0])]).toEqual([hist - 3, 3, 2]);
    expect(shell.rows[0]).toBe(String(Number(rows[2]) + 1));
    shell.pane.text("exit\r");
    await until(() => expect(shell.closed).toEqual(["exited"]));
    expect(await host.targets({ cwd, session: undefined })).toEqual([]);
  });

  it("画面の大きさに合わせ、離れた後は作ったときの大きさに戻せる", async () => {
    const { name, target } = await session();
    const view = new View(target, { cols: 100, rows: 30 });
    await until(() => expect(view.last).toMatchObject({ w: 100, h: 30 }));
    view.pane.resize({ cols: 50, rows: 20 });
    await until(() => expect(view.last).toMatchObject({ w: 50, h: 20, full: true }));
    // つないでいる間は、戻さない。
    await host.restoreConversationSize(name);
    expect(windowSize(name)).toBe("50x20");
    await view.pane.close();
    await until(() => expect(tmux("list-clients")).toBe(""));
    await host.restoreConversationSize(name);
    expect(windowSize(name)).toBe("80x24");
    // 戻した後も、次につないだ画面の大きさになる。
    const again = new View(target, { cols: 60, rows: 22 });
    await until(() => expect(again.last).toMatchObject({ w: 60, h: 22 }));
  });

  it("後から開いた画面は見るだけになり、引き取ると入れ替わる", async () => {
    const { name, target } = await session();
    const first = new View(target, { cols: 90, rows: 25 });
    await until(() => expect(first.last).toMatchObject({ w: 90, h: 25 }));
    const second = new View(target, { cols: 60, rows: 21 });
    await until(() => expect(second.frames).not.toHaveLength(0));
    second.pane.text("echo wrong\r");
    first.pane.text("echo from-first\r");
    await second.shows("\nfrom-first\n");
    expect(second.last).toMatchObject({ w: 90, h: 25, readOnly: true });
    const taker = new View(target, { cols: 60, rows: 21 }, true);
    await until(() => expect(taker.last).toMatchObject({ w: 60, h: 21, readOnly: false }));
    await until(() => expect(first.last).toMatchObject({ w: 60, h: 21, readOnly: true }));
    first.pane.text("echo wrong\r");
    taker.pane.text("echo from-taker\r");
    await first.shows("\nfrom-taker\n");
    await second.shows("\nfrom-taker\n");
    expect(taker.text).not.toContain("wrong");
    expect([first, second, taker].flatMap((view) => view.closed)).toEqual([]);
    tmux("kill-session", "-t", `=${name}`);
    await until(() => expect([first, second, taker].map((view) => view.closed)).toEqual([["exited"], ["exited"], ["exited"]]));
    const gone = new View(target);
    await until(() => expect(gone.closed).toEqual(["gone"]));
  });

  /** 受け取ったものをそのままファイルに書くプログラムを開く。`setup` は、始めに出す並び。 */
  async function recorder(setup = ""): Promise<{ view: View; received: (end: string) => Promise<string> }> {
    const file = path.join(makeTempDir("tm"), "received");
    fs.writeFileSync(file, "");
    const program = `process.stdin.setRawMode(true); process.stdin.on("data", (d) => require("fs").appendFileSync(${JSON.stringify(file)}, d)); console.log("${setup}ready")`;
    const view = new View((await session(`'${process.execPath}' -e '${program}'`)).target);
    await view.shows("ready");
    return {
      view,
      received: async (end) => {
        await until(() => expect(fs.readFileSync(file, "utf8").endsWith(end)).toBe(true));
        return fs.readFileSync(file, "utf8");
      },
    };
  }

  it.each([["区別しない", ""], ["区別する", "\\x1b[>4;1m"], ["すべて区別する", "\\x1b[>4;2m"]])("キーの組み合わせを%sプログラムにも、名前の字が打たれずに届く", async (_, setup) => {
    tmux("set-option", "-s", "extended-keys", "on");
    const { view, received } = await recorder(setup);
    const keys = [
      "enter", "tab", "backspace", "space", "esc", "up", "down", "left", "right", "home", "end", "insert", "delete", "pageup", "pagedown",
      ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`), ..."az09`!@#$%^&*()=+[]{}\\;:'\",.<>/?~_あ",
    ];
    const sent: string[] = [];
    for (let bits = 0; bits < 8; bits++) {
      const modifiers = { ctrl: (bits & 1) > 0, alt: (bits & 2) > 0, shift: (bits & 4) > 0 };
      for (const key of keys) {
        view.pane.key(key, modifiers, 1);
        view.pane.text("|");
        sent.push(`${modifiers.ctrl ? "ctrl+" : ""}${modifiers.alt ? "alt+" : ""}${modifiers.shift ? "shift+" : ""}${key}`);
      }
    }
    view.pane.text("END");
    const parts = (await received("END")).split("|").slice(0, -1);
    expect(parts).toHaveLength(sent.length);
    const got = new Map(sent.map((name, index) => [name, parts[index]!]));
    expect([...got].filter(([, bytes]) => bytes === "" || bytes.includes("-"))).toEqual([]);
    if (setup === "") expect(Object.fromEntries(["enter", "esc", "ctrl+esc", "shift+tab", "ctrl+backspace", "alt+a", "alt+shift+a", "ctrl+a", "shift+up", "ctrl+right", "f5", "delete", "'", "\\", ";"]
      .map((name) => [name, got.get(name)]))).toEqual({
      enter: "\r", esc: "\x1b", "ctrl+esc": "\x1b", "shift+tab": "\x1b[Z", "ctrl+backspace": "\b", "alt+a": "\x1ba", "alt+shift+a": "\x1bA", "ctrl+a": "\x01",
      "shift+up": "\x1b[1;2A", "ctrl+right": "\x1b[1;5C", f5: "\x1b[15~", delete: "\x1b[3~", "'": "'", "\\": "\\", ";": ";",
    });
  });

  it("貼り付けは、頼んでいるプログラムへ括弧付きで、中身を変えずに届く", async () => {
    const { view, received } = await recorder("\\x1b[?2004h");
    const body = `1 行め\n\t"引用" 'x' $HOME \`cmd\` #{pane_id} ; \\\\ 🎉\n${"長い行 ".repeat(5_000)}`;
    view.pane.paste(body);
    expect(await received("\x1b[201~")).toBe(`\x1b[200~${body.replaceAll("\n", "\r")}\x1b[201~`);
    expect(tmux("list-buffers")).toBe("");
  });

  it("流れ続ける出力を止めたら、止まった後の画面が届く", async () => {
    const { target } = await session();
    const view = new View(target);
    await until(() => expect(view.states).not.toHaveLength(0));
    view.pane.text("yes 流れる\r");
    await view.shows("流れる\n流れる\n流れる");
    await new Promise((resolve) => setTimeout(resolve, 300));
    view.pane.key("c", { ctrl: true }, 1);
    view.pane.text("echo end-$((40+2))\r");
    await view.shows("end-42");
  });

  it("ホストの端末で履歴をさかのぼっていても、打った文字はプログラムへ届く", async () => {
    const { name, target } = await session();
    const view = new View(target);
    await until(() => expect(view.states).not.toHaveLength(0));
    tmux("copy-mode", "-t", `=${name}:`);
    await new Promise((resolve) => setTimeout(resolve, 60));
    view.pane.text("echo back-$((40+2))\r");
    await view.shows("back-42");
  });

  it("開いている会話は片付けから守るが、ホストの端末を見ているとはみなさない", async () => {
    const { name, target } = await session();
    const view = new View(target), run = processTmuxCommandRunner(), watched = makeMacAttachedProbe(run);
    await until(() => expect(view.frames).not.toHaveLength(0));
    expect((await attachedSessions(run)).has(name)).toBe(true);
    expect(await watched(name)).toBeNull();
    const client = spawn(defaultTmuxPath(), ["-C", "attach-session", "-t", `=${name}`], { env: { ...process.env, TERM: "xterm" }, stdio: ["pipe", "ignore", "ignore"] });
    try {
      await vi.waitFor(async () => expect(await watched(name)).toBe("mac-attached"), { timeout: 5_000 });
    } finally {
      client.stdin.end();
    }
  });

  it("裏に回したもの・止めたものが残っているシェルは、使用中とみなす", async () => {
    const target = await host.createShell(fs.realpathSync(makeTempDir("tm")));
    const { pane, states } = new View(target);
    const front = (shell: boolean) => until(() => expect(states.at(-1)).toMatchObject({ shell }));
    const busy = async () => (await listTmuxTerminalShells()).find(({ name }) => name === target.id)?.busy;
    const becomes = (expected: boolean) => expect.poll(busy, { timeout: 5_000 }).toBe(expected);
    await front(true);
    await becomes(false);
    pane.text("sleep 300 &\r");
    await becomes(true);
    pane.text("kill %1\r");
    await becomes(false);
    pane.text("sleep 301\r");
    await front(false);
    pane.key("z", { ctrl: true }, 1);
    await front(true);
    expect(await busy()).toBe(true);
    pane.text("kill -9 %%\r");
    await becomes(false);
  });

  it("終わったときに別のセッションへ移す設定でも、ほかの会話を見せない", async () => {
    const { target } = await session("sleep 0.5");
    tmux("set-option", "-g", "detach-on-destroy", "off");
    try {
      const view = new View(target);
      await until(() => expect(view.closed).toEqual(["exited"]));
      expect(view.frames.every((frame) => !frame.d.includes("sleep 600"))).toBe(true);
    } finally {
      tmux("set-option", "-g", "-u", "detach-on-destroy");
    }
  });
});
