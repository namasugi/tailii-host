import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TerminalInputQueue } from "../src/terminal/terminalInputQueue.js";

let queue: TerminalInputQueue;
let sent: string[];
let codex: boolean;
let logged: string[];

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  logged = [];
  codex = false;
  queue = new TerminalInputQueue({ maybeCodex: () => codex, log: (message) => logged.push(message) });
});
afterEach(() => { vi.useRealTimers(); });

const text = (name: string) => queue.push(() => { sent.push(name); }, "text");
const enter = () => queue.push(() => { sent.push("⏎"); }, "enter");
/** 時間のかかる送り方。返り値を呼ぶと届く。 */
function slowKeys(...names: string[]): (error?: Error) => void {
  let settle = (_error?: Error) => {};
  queue.pushKeys(names, (all) => {
    sent.push(all.join("+"));
    return new Promise((resolve, reject) => { settle = (error) => error === undefined ? resolve() : reject(error); });
  });
  return (error) => settle(error);
}
const settled = () => vi.advanceTimersByTimeAsync(0);

it("受け取れるようになるまで待たせ、順に送る。切れている間も待たせる", () => {
  text("a");
  enter();
  expect(sent).toEqual([]);
  queue.connect();
  expect(sent).toEqual(["a", "⏎"]);
  text("b");
  expect(sent).toHaveLength(3);
  queue.disconnect();
  text("c");
  text("d");
  expect(sent).toHaveLength(3);
  queue.connect();
  expect(sent.slice(3)).toEqual(["c", "d"]);
});

it("時間のかかるものが届くまで次を待たせ、続けて待っているキーは 1 回にまとめる", async () => {
  queue.connect();
  const arrived = slowKeys("Left");
  slowKeys("Up");
  slowKeys("Down", "Down");
  text("a");
  const last = slowKeys("Right");
  expect(sent).toEqual(["Left"]);
  arrived();
  await settled();
  expect(sent).toEqual(["Left", "Up+Down+Down"]);
  // 届けている途中で切れたら、残りはつなぎ直してから送る。
  queue.disconnect();
  last();
  await settled();
  expect(sent).toHaveLength(2);
});

it("送れなくても、残りは送る", async () => {
  queue.connect();
  const arrived = slowKeys("Left");
  text("a");
  arrived(new Error("時間切れ"));
  await settled();
  expect(sent).toEqual(["Left", "a"]);
  expect(logged).toEqual([expect.stringContaining("時間切れ")]);
});

it("つなぎ先が終わっていて渡せなかったものは、つなぎ直してから、続きより先に送り直す", async () => {
  let alive = false;
  queue.connect();
  queue.push(() => { sent.push(alive ? "a" : "渡せない"); return Promise.resolve(alive); }, "text");
  text("b");
  await settled();
  expect(sent).toEqual(["渡せない"]);
  alive = true;
  queue.disconnect();
  text("c");
  queue.connect();
  await settled();
  expect(sent.slice(1)).toEqual(["a", "b", "c"]);
});

it("前の接続で渡せなかったと後から分かっても、いまの接続は止めない", async () => {
  let fail = () => {};
  let tries = 0;
  queue.connect();
  queue.push(() => {
    if (++tries === 1) return new Promise((resolve) => { fail = () => resolve(false); });
    sent.push("a");
  }, "text");
  text("b");
  queue.disconnect();
  queue.connect();
  fail();
  await settled();
  expect(sent).toEqual(["a", "b"]);
});

it("止めている間は待たせ、止めたと言えるのは、送り始めていた分が届いてから", async () => {
  queue.connect();
  const arrived = slowKeys("Left");
  let stopped = false;
  void queue.hold(true).then(() => { stopped = true; });
  text("a");
  await settled();
  expect(stopped).toBe(false);
  arrived();
  await settled();
  expect([stopped, sent]).toEqual([true, ["Left"]]);
  // つなぎ直しても、止めている間は送らない。
  queue.disconnect();
  queue.connect();
  expect(sent).toHaveLength(1);
  void queue.hold(false);
  expect(sent).toEqual(["Left", "a"]);
});

it("Codex へは、文字の直後の Enter を間を空けて送る。後の入力も追い越さない", async () => {
  codex = true;
  text("a");
  enter();
  await vi.advanceTimersByTimeAsync(1_000);
  // 間は、打ったときではなく、文字を送ったときから空ける。
  queue.connect();
  text("b");
  enter();
  text("c");
  expect(sent).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(149);
  expect(sent).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual(["a", "⏎", "b"]);
  await vi.advanceTimersByTimeAsync(150);
  expect(sent.slice(3)).toEqual(["⏎", "c"]);
  // 文字の後でなければ、すぐに送る。
  await vi.advanceTimersByTimeAsync(150);
  enter();
  expect(sent.slice(5)).toEqual(["⏎"]);
  // 待たせている Enter ごと捨てたら、次は待たせない。
  text("d");
  enter();
  queue.clear();
  text("e");
  expect(sent.slice(6)).toEqual(["d", "e"]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sent).toHaveLength(8);
});

it("Codex への間は、文字が届いてから数える", async () => {
  codex = true;
  queue.connect();
  queue.push(() => {
    sent.push("a");
    return new Promise((resolve) => { setTimeout(resolve, 400); });
  }, "text");
  enter();
  await vi.advanceTimersByTimeAsync(549);
  expect(sent).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual(["a", "⏎"]);
});

it("離れるときは送り終えるまで待ち、2 秒で送れなければ残りを捨てる", async () => {
  codex = true;
  queue.connect();
  text("a");
  enter();
  let done = false;
  void queue.flush().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(100);
  expect([sent, done]).toEqual([["a"], false]);
  await vi.advanceTimersByTimeAsync(100);
  expect([sent, done]).toEqual([["a", "⏎"], true]);
  void queue.hold(true);
  text("b");
  done = false;
  void queue.flush().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(1_900);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(done).toBe(true);
  void queue.hold(false);
  expect(sent).toHaveLength(2);
});
