import { expect, it } from "vitest";
import type { ConversationHoldOptions } from "../src/terminal/conversationHold.js";
import { TerminalConnection } from "../src/terminal/terminalConnection.js";
import type { TerminalServerMessage, TerminalSize, TerminalTabKind } from "../src/terminal/terminalProtocol.js";
import { TerminalInputQueue } from "../src/terminal/terminalInputQueue.js";
import { describeForeground, TerminalError, type TerminalAttachment, type TerminalEvents, type TerminalHost, type TerminalTarget } from "../src/terminal/terminalHost.js";
import { makeTempDir } from "./helpers.js";

/** 送られた操作を順に控える、偽の端末。 */
class FakeTerminal implements TerminalTarget {
  attached: { size: TerminalSize; events: TerminalEvents; take: boolean }[] = [];
  calls: string[] = [];
  open = 0;
  ended = false;
  closing: Promise<void> = Promise.resolve();
  constructor(readonly id: string, readonly kind: TerminalTabKind, private readonly name = "zsh") {}
  attach(size: TerminalSize, events: TerminalEvents, take: boolean): TerminalAttachment {
    this.attached.push({ size, events, take });
    this.open += 1;
    const log = (call: string) => { this.calls.push(call); };
    const input = new TerminalInputQueue({ maybeCodex: () => false, log });
    input.connect();
    const send = (call: string) => input.push(() => log(call));
    return {
      resize: (next) => log(`resize ${next.cols}x${next.rows}`),
      text: (d) => send(`text ${d}`),
      paste: (d) => send(`paste ${d}`),
      key: (k, m, n) => send(`key ${Object.keys(m).join("+")} ${k} ${n}`),
      mouse: (a, b, x, y, m) => send(`mouse ${a} ${b} ${x} ${y} ${m}`),
      wheel: (dir, n, x, y) => send(`wheel ${dir} ${n} ${x} ${y}`),
      holdInput: (on) => input.hold(on),
      history: (from, count) => Promise.resolve({ from, rows: Array.from({ length: count }, (_, i) => `${this.id}${from + i}`) }),
      pause: () => log("pause"),
      resume: () => log("resume"),
      close: async () => { await input.flush(); await this.closing; this.open -= 1; },
    };
  }
  title = () => Promise.resolve(this.name);
  end = () => { this.ended = true; return Promise.resolve(); };
  get last() { return this.attached.at(-1)!; }
  frame(d: string, full = false, readOnly = false) { this.last.events.frame({ full, w: 80, h: 24, d, readOnly }); }
}

function start(terminals: FakeTerminal[], options: { create?: () => Promise<TerminalTarget>; agyTarget?: TerminalHost["agyTarget"] } & Partial<ConstructorParameters<typeof TerminalConnection>[0]> = {}) {
  const sent: TerminalServerMessage[] = [];
  const requests: Parameters<TerminalHost["targets"]>[0][] = [];
  let made = 0;
  const host: TerminalHost = {
    targets: (request) => { requests.push(request); return Promise.resolve(terminals.filter((each) => !each.ended)); },
    agyTarget: options.agyTarget,
    createShell: options.create ?? (() => {
      const shell = new FakeTerminal(`new${++made}`, "shell");
      terminals.push(shell);
      return Promise.resolve(shell);
    }),
  };
  const connection = new TerminalConnection({ host, send: (message) => sent.push(message), holdConversation: options.holdConversation });
  const send = (message: unknown) => connection.receive(JSON.stringify(message));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const cwd = makeTempDir("tc");
  const open = async (more: object = {}) => { send({ t: "open", v: 1, cwd, cols: 80, rows: 24, ...more }); await settle(); };
  const of = <T extends TerminalServerMessage["t"]>(t: T) => sent.filter((each): each is Extract<TerminalServerMessage, { t: T }> => each.t === t);
  return { sent, requests, connection, send, settle, open, of, terminals, cwd };
}

it("開くと会話のタブを先に選び、名前つきの一覧を返す", async () => {
  const talk = new FakeTerminal("conversation", "conversation", "claude"), shell = new FakeTerminal("sh1", "shell", "vim");
  const page = start([talk, shell]);
  await page.open({ session: "web-1", cols: 30, rows: 10 });
  expect(page.requests).toEqual([{ cwd: page.cwd, session: "web-1" }]);
  // 会話の端末は、枠が小さくても 44 桁 20 行を割らない。
  expect(talk.last).toMatchObject({ size: { cols: 44, rows: 20 }, take: false });
  expect(page.of("tabs").at(-1)).toEqual({
    t: "tabs", current: "conversation",
    list: [{ id: "conversation", kind: "conversation", title: "" }, { id: "sh1", kind: "shell", title: "vim" }],
  });
  talk.last.events.state({ hist: 0, max: 1000, shell: false, title: "claude" });
  expect(page.of("tabs").at(-1)!.list[0]!.title).toBe("claude");
});

it("明示した Antigravity の会話端末とフォルダのシェルを同じ一覧に出す", async () => {
  const agySessionId = "aabbccdd-0011-2233-4455-66778899aabb";
  const talk = new FakeTerminal("conversation", "conversation", "agy"), shell = new FakeTerminal("sh1", "shell");
  const launches: boolean[] = [];
  const page = start([shell], { agyTarget: async (name, id, open, current) => {
    expect([name, id, current()]).toEqual(["agy-a", agySessionId, true]);
    launches.push(open);
    return talk;
  } });
  await page.open({ session: "agy-a", agySessionId, tab: "conversation", openAgy: true });
  expect(page.requests[0]?.session).toBeUndefined();
  expect(page.of("tabs").at(-1)?.list.map(({ id }) => id)).toEqual(["conversation", "sh1"]);
  expect(talk.open).toBe(1);
  page.send({ t: "select", tab: "sh1", cols: 80, rows: 24 });
  await page.settle();
  page.send({ t: "new", cols: 80, rows: 24 });
  await page.settle();
  expect(launches).toEqual([true]);
});

it("Antigravity の会話端末を見失っても、打鍵をシェルへ流さず、シェルは選べる", async () => {
  const agySessionId = "aabbccdd-0011-2233-4455-66778899aabb";
  const shell = new FakeTerminal("sh1", "shell");
  const launches: boolean[] = [];
  const page = start([shell], { agyTarget: async (_name, _id, open) => { launches.push(open); return null; } });
  await page.open({ session: "agy-a", agySessionId, tab: "conversation", resume: true });
  page.send({ t: "text", d: "開き直している間" });
  expect(page.of("error").at(-1)?.code).toBe("backend_failed");
  expect(shell.attached).toHaveLength(0);
  page.send({ t: "select", tab: "sh1", cols: 80, rows: 24 });
  await page.settle();
  page.send({ t: "select", tab: "conversation", cols: 80, rows: 24 });
  page.send({ t: "text", d: "切替の間" });
  await page.settle();
  expect(shell.calls).toEqual([]);
  expect(launches).toEqual([false, false]);
});

it("端末が 1 つも無ければシェルを作り、フォルダが無ければ断る", async () => {
  const page = start([]);
  await page.open();
  expect(page.of("tabs").at(-1)).toMatchObject({ current: "new1", list: [{ id: "new1", kind: "shell" }] });
  const lost = start([]);
  await lost.open({ cwd: "/nonexistent/tailii" });
  expect(lost.sent).toEqual([{ t: "error", code: "cwd_missing", message: expect.any(String) }]);
});

it("つなぎ直しで元のタブが無くなっていたら、ほかを選ばずに終わりを知らせる", async () => {
  const shell = new FakeTerminal("sh1", "shell");
  const page = start([shell]);
  await page.open({ tab: "gone", resume: true });
  expect(shell.attached).toHaveLength(0);
  expect(page.sent.map((each) => each.t)).toEqual(["tabs", "closed"]);
  expect(page.of("closed")).toEqual([{ t: "closed", tab: "gone", reason: "gone" }]);
  page.send({ t: "select", tab: "gone too", cols: 60, rows: 20 });
  await page.settle();
  expect(page.of("closed").at(-1)).toEqual({ t: "closed", tab: "gone too", reason: "gone" });
  // 戻りたいタブは、無いと言い切れるかを確かめてもらえるように伝える。
  expect(page.requests.map(({ tab }) => tab)).toEqual(["gone", "gone too"]);
  // 続けて新しいシェルを開ける。
  page.send({ t: "new", cols: 60, rows: 20 });
  await page.settle();
  expect(page.of("tabs").at(-1)!.current).toBe("new1");
});

it("タブを替えている間に打った文字は、替えた先へ順番どおりに入る", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  let release = () => {};
  a.closing = new Promise((resolve) => { release = resolve; });
  page.send({ t: "text", d: "1" });
  page.send({ t: "select", tab: "b", cols: 60, rows: 20 });
  page.send({ t: "text", d: "2" });
  page.send({ t: "key", k: "c", m: { ctrl: true } });
  await page.settle();
  expect(b.attached).toHaveLength(0);
  release();
  await page.settle();
  page.send({ t: "text", d: "3" });
  expect(a.calls).toEqual(["text 1"]);
  expect(b.calls).toEqual(["text 2", "key ctrl c 1", "text 3"]);
  expect([a.open, b.open]).toEqual([0, 1]);
});

it("同じタブを選び直したら大きさだけを合わせ、引き取りのときはつなぎ直す", async () => {
  const a = new FakeTerminal("a", "shell");
  const page = start([a]);
  await page.open();
  page.send({ t: "select", tab: "a", cols: 50, rows: 30 });
  await page.settle();
  expect(a.calls).toEqual(["resize 50x30"]);
  page.send({ t: "select", tab: "a", cols: 50, rows: 30, take: true });
  await page.settle();
  expect(a.attached.map((each) => each.take)).toEqual([false, true]);
  expect(a.open).toBe(1);
});

it("前のタブから遅れて届いた画面と終わりは捨てる", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  const old = a.last.events;
  page.send({ t: "select", tab: "b", cols: 80, rows: 24 });
  await page.settle();
  old.frame({ full: false, w: 80, h: 24, d: "x", readOnly: false });
  old.closed("exited");
  expect(page.of("frame")).toEqual([]);
  expect(page.of("closed")).toEqual([]);
});

it("画面には番号を振り、返事の無い分が 16KB を超えたら止めて、返事が来たら続ける", async () => {
  const a = new FakeTerminal("a", "shell");
  const page = start([a]);
  await page.open();
  a.frame("x".repeat(10_000), true);
  a.frame("x".repeat(6_000), false, true);
  expect(page.of("frame").map(({ i, full, ro }) => ({ i, full, ro }))).toEqual([{ i: 1, full: true, ro: undefined }, { i: 2, full: false, ro: true }]);
  expect(a.calls).toEqual([]);
  a.frame("x".repeat(1_000));
  expect(a.calls).toEqual(["pause"]);
  page.send({ t: "ack", i: 1 });
  expect(a.calls).toEqual(["pause", "resume"]);
  page.send({ t: "ack", i: 3 });
  expect(a.calls).toEqual(["pause", "resume"]);
});

it("シェルが終わったら一覧から外し、会話のタブは終わらせない", async () => {
  const talk = new FakeTerminal("conversation", "conversation"), shell = new FakeTerminal("sh1", "shell");
  const page = start([talk, shell]);
  await page.open({ tab: "sh1" });
  shell.last.events.closed("exited");
  expect(page.sent.slice(-2)).toEqual([
    { t: "closed", tab: "sh1", reason: "exited" },
    { t: "tabs", current: null, list: [expect.objectContaining({ id: "conversation" })] },
  ]);
  // 終わった後の打鍵はどこにも届かない。
  page.send({ t: "text", d: "x" });
  expect(shell.calls).toEqual([]);
  page.send({ t: "end", tab: "conversation" });
  await page.settle();
  expect(talk.ended).toBe(false);
});

it("端末ごと終わらせると、つないでいた接続を外してから終わらせる", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  page.send({ t: "end", tab: "a" });
  await page.settle();
  expect([a.ended, a.open]).toEqual([true, 0]);
  expect(page.of("tabs").at(-1)).toMatchObject({ current: null, list: [{ id: "b" }] });
});

it("終わらせられなかったシェルは一覧に戻し、また選べる", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  a.end = b.end = () => Promise.reject(new TerminalError("backend_failed", "動いていません"));
  const page = start([a, b]);
  await page.open();
  for (const [tab, current] of [["b", "a"], ["a", null]] as const) {
    page.sent.length = 0;
    page.send({ t: "end", tab });
    await page.settle();
    // ページは、終わらせると同時に一覧から外している。
    expect(page.of("tabs")).toEqual([{ t: "tabs", current, list: [expect.objectContaining({ id: "a" }), expect.objectContaining({ id: "b" })] }]);
    expect(page.of("error")).toEqual([{ t: "error", code: "backend_failed", message: "動いていません" }]);
  }
  page.send({ t: "select", tab: "a", cols: 80, rows: 24 });
  page.send({ t: "text", d: "x" });
  await page.settle();
  expect([a.calls, a.open]).toEqual([["text x"], 1]);
});

it("作れなかった理由を返し、そのあとも操作できる", async () => {
  const a = new FakeTerminal("a", "shell");
  const page = start([a], { create: () => Promise.reject(new TerminalError("shell_limit", "8 個まで")) });
  await page.open();
  page.send({ t: "new", cols: 80, rows: 24 });
  page.send({ t: "text", d: "x" });
  await page.settle();
  expect(page.of("error")).toEqual([{ t: "error", code: "shell_limit", message: "8 個まで" }]);
  expect(a.calls).toEqual(["text x"]);
});

it("開く前の操作と形の違う 1 通は断り、疎通の確認にはいつでも答える", async () => {
  const page = start([new FakeTerminal("a", "shell")]);
  page.send({ t: "ping", i: 5 });
  page.send({ t: "text", d: "x" });
  page.send({ t: "text" });
  page.send({ t: "future" });
  page.connection.receive("  ");
  expect(page.sent).toEqual([{ t: "pong", i: 5 }, ...[1, 2].map(() => ({ t: "error", code: "bad_request", message: expect.any(String) }))]);
  await page.open();
  await page.open();
  expect(page.of("error")).toHaveLength(3);
});

it("履歴は今のタブの分だけ返す", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  page.send({ t: "history", from: 3, count: 2 });
  await page.settle();
  expect(page.of("history")).toEqual([{ t: "history", tab: "a", from: 3, rows: ["a3", "a4"] }]);
  page.send({ t: "history", from: 3, count: 2 });
  page.send({ t: "select", tab: "b", cols: 80, rows: 24 });
  await page.settle();
  expect(page.of("history").every((each) => each.tab === "a")).toBe(true);
});

it("閉じるときは、並んでいる操作を届けてから端末を離れる", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  page.send({ t: "select", tab: "b", cols: 80, rows: 24 });
  page.send({ t: "text", d: "x" });
  page.send({ t: "key", k: "enter" });
  const closing = page.connection.close();
  // 閉じ始めた後の操作は受けない。
  page.send({ t: "text", d: "y" });
  await closing;
  expect(b.calls).toEqual(["text x", "key  enter 1"]);
  expect([a.open, b.open]).toEqual([0, 0]);
  const count = page.sent.length;
  page.send({ t: "ping", i: 1 });
  expect(page.sent).toHaveLength(count);
});

it("届けるものが無ければ、閉じ始めた後につなぐことはしない", async () => {
  const a = new FakeTerminal("a", "shell"), b = new FakeTerminal("b", "shell");
  const page = start([a, b]);
  await page.open();
  page.send({ t: "select", tab: "b", cols: 80, rows: 24 });
  await page.connection.close();
  expect([a.open, b.attached.length]).toEqual([0, 0]);
});

it("閉じている途中でもう 1 度閉じても、届け終えるまで待つ", async () => {
  const talk = new FakeTerminal("conversation", "conversation");
  const { holds, holdConversation } = holding();
  const page = start([talk], { holdConversation });
  await page.open({ session: "web-1" });
  holds[0]!.onPause(true);
  page.send({ t: "text", d: "a" });
  void page.connection.close();
  setTimeout(() => { void holds[0]!.onPause(false); }, 60);
  // 入力が終わった後に、止める合図も来たとき。
  await page.connection.close();
  expect([talk.calls, talk.open]).toEqual([["text a"], 0]);
});

it("前面がシェルだけのときをプロンプトとし、名前は先に並ぶプログラムから選ぶ", () => {
  expect(describeForeground(["-zsh"])).toEqual({ shell: true, title: "zsh" });
  expect(describeForeground(["less", "sleep"])).toEqual({ shell: false, title: "less" });
  expect(describeForeground(["bash", "make", "zsh"])).toEqual({ shell: false, title: "make" });
  expect(describeForeground(["/opt/homebrew/bin/fish"])).toEqual({ shell: true, title: "fish" });
  expect(describeForeground([])).toEqual({ shell: false, title: "" });
  // Claude Code と Codex は、補助のプログラムと同じ組で動く。
  expect(describeForeground(["zsh", "claude", "node", "caffeinate"])).toEqual({ shell: false, title: "claude" });
  expect(describeForeground(["node", "/opt/bin/codex", "node"])).toEqual({ shell: false, title: "codex" });
});

/** hub との打ち合わせの代わり。 */
function holding() {
  const holds: (ConversationHoldOptions & { typed: number; closed: boolean })[] = [];
  const holdConversation = (options: ConversationHoldOptions) => {
    const hold = { ...options, typed: 0, closed: false };
    holds.push(hold);
    return { typed: () => { hold.typed += 1; }, close: () => { hold.closed = true; void hold.onPause(false); } };
  };
  return { holds, holdConversation };
}

it("hub が会話へ打ち込んでいる間の入力は、ためておいて打ち終えてから順に届ける", async () => {
  const talk = new FakeTerminal("conversation", "conversation", "claude");
  const { holds, holdConversation } = holding();
  const page = start([talk], { holdConversation });
  await page.open({ session: "web-1" });
  expect(holds).toMatchObject([{ session: "web-1" }]);
  page.send({ t: "text", d: "a" });
  page.send({ t: "wheel", dir: "up", n: 1, x: 0, y: 0 });
  // 利用者が文を書いているかを見るので、ホイールは数えない。
  expect(holds[0]!.typed).toBe(1);
  holds[0]!.onPause(true);
  page.send({ t: "text", d: "b" });
  page.send({ t: "key", k: "enter" });
  page.send({ t: "wheel", dir: "down", n: 2, x: 0, y: 0 });
  page.send({ t: "resize", cols: 90, rows: 30 });
  expect(holds[0]!.typed).toBe(3);
  expect(talk.calls).toEqual(["text a", "wheel up 1 0 0", "resize 90x30"]);
  holds[0]!.onPause(false);
  holds[0]!.onPause(false);
  page.send({ t: "text", d: "c" });
  expect(talk.calls.slice(3)).toEqual(["text b", "key  enter 1", "wheel down 2 0 0", "text c"]);
  expect(page.of("hold")).toEqual([{ t: "hold", on: true }, { t: "hold", on: false }]);
});

it("会話の端末を離れるときは、ためた入力を届け終えてから hub に伝える", async () => {
  const talk = new FakeTerminal("conversation", "conversation"), shell = new FakeTerminal("sh1", "shell");
  const { holds, holdConversation } = holding();
  const page = start([talk, shell], { holdConversation });
  await page.open({ session: "web-1" });
  holds[0]!.onPause(true);
  page.send({ t: "text", d: "a" });
  page.send({ t: "select", tab: "sh1", cols: 60, rows: 20 });
  page.send({ t: "text", d: "b" });
  await page.settle();
  expect([talk.calls, holds[0]!.closed, shell.attached.length]).toEqual([[], false, 0]);
  holds[0]!.onPause(false);
  await expect.poll(() => shell.calls).toEqual(["text b"]);
  expect([talk.calls, holds[0]!.closed]).toEqual([["text a"], true]);
  // シェルでは hub と打ち合わせない。帯も残さない。
  expect(holds).toHaveLength(1);
  expect(page.of("hold").at(-1)).toEqual({ t: "hold", on: false });
  // 会話の端末が終わったときも、hub に伝える。
  page.send({ t: "select", tab: "conversation", cols: 60, rows: 20 });
  await expect.poll(() => holds.length).toBe(2);
  talk.last.events.closed("exited");
  expect(holds[1]!.closed).toBe(true);
});

it("hub の打ち込みが 2 秒たっても終わらなければ、ためた入力を捨てて離れる", async () => {
  const talk = new FakeTerminal("conversation", "conversation");
  const { holds, holdConversation } = holding();
  const page = start([talk], { holdConversation });
  await page.open({ session: "web-1" });
  holds[0]!.onPause(true);
  page.send({ t: "text", d: "a" });
  const started = Date.now();
  await page.connection.close();
  expect(Date.now() - started).toBeGreaterThan(1_500);
  // 打ち込みの途中に混ぜると、送る文が壊れる。
  expect([talk.calls, holds[0]!.closed, talk.open]).toEqual([[], true, 0]);
});
