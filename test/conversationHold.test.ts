import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubLink } from "../src/hub/hubClient.js";
import type { HubClientMessage, HubServerMessage } from "../src/hub/hubProtocol.js";
import { ConversationHold, MAX_PAUSE_MS } from "../src/terminal/conversationHold.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function start() {
  const sent: HubClientMessage[] = [], paused: boolean[] = [];
  /** 送り始めていた操作が、端末へ届くまで。 */
  let settled = Promise.resolve();
  const link: HubLink = { onMessage: null, onReconnect: null, send: (message) => { sent.push(message); return true; }, close: vi.fn() };
  const hold = new ConversationHold({ session: "work", onPause: (on) => { paused.push(on); return settled; }, connect: () => Promise.resolve(link) });
  await vi.advanceTimersByTimeAsync(0);
  const connected = () => link.onReconnect!({ bootId: "b", disconnectedAtMs: null });
  const receive = (message: HubServerMessage) => link.onMessage!(message);
  return { hold, link, sent, paused, connected, receive, slow: (until: Promise<void>) => { settled = until; } };
}

it("つながるたびに開いていることを伝え、打っている間は 1 秒に 1 回まで知らせる", async () => {
  const { hold, sent, connected } = await start();
  connected();
  expect(sent).toEqual([{ type: "terminal_hold_begin", session: "work" }]);
  hold.typed();
  hold.typed();
  await vi.advanceTimersByTimeAsync(999);
  hold.typed();
  expect(sent.slice(1)).toEqual([{ type: "terminal_hold_input", session: "work" }]);
  await vi.advanceTimersByTimeAsync(1);
  hold.typed();
  expect(sent).toHaveLength(3);
  // つなぎ直した hub（入れ替わった hub）へは、打ってからの時間も伝える。
  await vi.advanceTimersByTimeAsync(2_500);
  connected();
  expect(sent.at(-1)).toEqual({ type: "terminal_hold_begin", session: "work", idleMs: 2_500 });
});

it("hub が打ち込む間は止め、止めたことを答える", async () => {
  const { hold, sent, paused, connected, receive } = await start();
  connected();
  hold.typed();
  await vi.advanceTimersByTimeAsync(40);
  receive({ type: "terminal_typing", session: "other", on: true, id: 1 });
  expect(paused).toEqual([]);
  receive({ type: "terminal_typing", session: "work", on: true, id: 7 });
  expect(paused).toEqual([true]);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent.at(-1)).toEqual({ type: "terminal_hold_paused", session: "work", id: 7, idleMs: 40 });
  receive({ type: "terminal_typing", session: "work", on: false, id: 7 });
  await vi.advanceTimersByTimeAsync(MAX_PAUSE_MS);
  expect(paused).toEqual([true, false]);
});

it("送り始めていた操作があれば、届いてから答える", async () => {
  const { sent, receive, slow } = await start();
  let arrive = () => {};
  slow(new Promise((resolve) => { arrive = resolve; }));
  receive({ type: "terminal_typing", session: "work", on: true, id: 1 });
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toEqual([]);
  arrive();
  await vi.advanceTimersByTimeAsync(0);
  expect(sent).toEqual([{ type: "terminal_hold_paused", session: "work", id: 1 }]);
});

it("終わりの知らせが来なくても、接続が切れるか 20 秒たてば再開する", async () => {
  const { link, paused, receive } = await start();
  receive({ type: "terminal_typing", session: "work", on: true, id: 1 });
  link.onDisconnect!();
  expect(paused).toEqual([true, false]);
  receive({ type: "terminal_typing", session: "work", on: true, id: 2 });
  await vi.advanceTimersByTimeAsync(MAX_PAUSE_MS);
  expect(paused).toEqual([true, false, true, false]);
});

it("閉じたら接続を切る。つながる前に閉じても残さない", async () => {
  const { hold, link } = await start();
  hold.close();
  expect(link.close).toHaveBeenCalledTimes(1);
  const late: HubLink = { onMessage: null, onReconnect: null, send: () => true, close: vi.fn() };
  let connect = (_link: HubLink) => {};
  const early = new ConversationHold({ session: "work", onPause: () => Promise.resolve(), connect: () => new Promise((resolve) => { connect = resolve; }) });
  early.typed();
  early.close();
  connect(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.close).toHaveBeenCalledTimes(1);
  expect(late.onReconnect).toBeNull();
});
