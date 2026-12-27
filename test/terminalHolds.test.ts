import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PANE_CONTROL_FRAME_TTL_MS, PANE_CONTROL_LEASE_MS } from "../src/hub/hubProtocol.js";
import { RESTORE_SIZE_DELAY_MS, TERMINAL_DRAFT_MS, TerminalHolds } from "../src/hub/terminalHolds.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function start() {
  const sent: [name: string, message: unknown][] = [];
  const restored: string[] = [];
  const reads: number[] = [];
  let composer: () => Promise<boolean> = () => Promise.resolve(true);
  const holds = new TerminalHolds({
    nowMs: () => Date.now(),
    send: (client, message) => { sent.push([(client as { name: string }).name, message]); },
    composerEmpty: () => { reads.push(Date.now()); return composer(); },
    restoreSize: (session) => { restored.push(session); return Promise.resolve(); },
  });
  return { holds, sent, restored, reads, composer: (next: typeof composer) => { composer = next; } };
}

const page = { name: "page" }, phone = { name: "phone" };
const typing = (on: boolean, id: number) => ({ type: "terminal_typing", session: "work", on, id });
const settled = async (promise: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void promise.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  return done;
};

it("書きかけとみなすのは、最後に打ってから 10 秒までで、入力欄が空だと言い切れないとき", async () => {
  const { holds, reads, composer } = start();
  composer(() => Promise.resolve(false));
  holds.begin(page, "work", undefined);
  // 開いただけでは待たせない。画面も読まない。
  expect(await holds.draftInProgress("work")).toBe(false);
  expect(reads).toEqual([]);
  holds.input(page, "work");
  const typedAt = Date.now();
  const checked = holds.draftInProgress("work");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await checked).toBe(true);
  // 打った文字が画面に出るのを待ってから読む。
  expect(reads).toEqual([typedAt + 300]);
  composer(() => Promise.resolve(true));
  expect(await holds.draftInProgress("work")).toBe(false);
  composer(() => Promise.reject(new Error("読めない")));
  expect(await holds.draftInProgress("work")).toBe(true);
  // 電波が途切れて接続が切れても、書きかけは書きかけ。
  holds.dropClient(page);
  expect(await holds.draftInProgress("work")).toBe(true);
  await vi.advanceTimersByTimeAsync(TERMINAL_DRAFT_MS);
  expect(holds.typedRecently("work")).toBe(false);
  expect(await holds.draftInProgress("work")).toBe(false);
});

it("開いていない接続の打鍵は数えず、つなぎ直しでは打ってからの時間を引き継ぐ", () => {
  const { holds } = start();
  holds.input(page, "work");
  expect(holds.typedRecently("work")).toBe(false);
  holds.begin(page, "work", 4_000);
  expect(holds.typedRecently("work")).toBe(true);
  vi.advanceTimersByTime(TERMINAL_DRAFT_MS - 4_000);
  expect(holds.typedRecently("work")).toBe(false);
});

it("打ち込みの間は開いている端末を全部止め、返事がそろってから始め、終わったら 1 回だけ再開を知らせる", async () => {
  const { holds, sent } = start();
  holds.begin(page, "work", undefined);
  holds.begin(phone, "work", undefined);
  const first = holds.pause("work"), second = holds.pause("work");
  expect(sent).toEqual([["page", typing(true, 1)], ["phone", typing(true, 1)]]);
  holds.paused(page, "work", 1, undefined);
  expect(await settled(first.ready!)).toBe(false);
  holds.paused(phone, "work", 1, 100);
  // 100ms 前に打っていたので、画面に出るまでの残りを待つ。
  expect(await settled(first.ready!)).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(await settled(Promise.all([first.ready, second.ready]))).toBe(true);
  first.resume();
  first.resume();
  expect(sent).toHaveLength(2);
  second.resume();
  expect(sent.slice(2)).toEqual([["page", typing(false, 1)], ["phone", typing(false, 1)]]);
  // 前の打ち込みへの返事は、次の打ち込みの返事に数えない。
  const next = holds.pause("work");
  holds.paused(page, "work", 1, undefined);
  holds.paused(phone, "work", 2, undefined);
  expect(await settled(next.ready!)).toBe(false);
  // 答えない端末は 1 秒で見切る。
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await settled(next.ready!)).toBe(true);
});

it("待っている端末の接続が切れたら先へ進み、打ち込みの途中で開いた端末にも知らせる", async () => {
  const { holds, sent } = start();
  holds.begin(page, "work", undefined);
  const paused = holds.pause("work");
  holds.dropClient(page);
  expect(await settled(paused.ready!)).toBe(true);
  holds.begin(phone, "work", undefined);
  expect(sent.at(-1)).toEqual(["phone", typing(true, 1)]);
  paused.resume();
  expect(sent.at(-1)).toEqual(["phone", typing(false, 1)]);
});

it("端末を開いていない会話では何も待たず、何も残さない", () => {
  const { holds, sent } = start();
  const paused = holds.pause("work");
  expect(paused.ready).toBeNull();
  paused.resume();
  expect(sent).toEqual([]);
  expect(holds.openSessions()).toEqual([]);
  expect(Reflect.get(holds, "sessions").size).toBe(0);
});

it("一打鍵の間は同じ会話だけを調停し、他接続が古い画面を使うことを防ぐ", async () => {
  const { holds } = start();
  const captured = Date.now();
  expect(holds.beginManualInput(phone, "work", "first", captured)).toBe(captured + PANE_CONTROL_LEASE_MS);
  expect(holds.beginManualInput(page, "work", "second", captured)).toBeUndefined();
  const work = holds.pause("work");
  const other = holds.pause("other");
  expect(other.ready).toBeNull();
  other.resume();
  expect(await settled(work.ready!)).toBe(false);
  holds.endManualInput(page, "work", "first");
  expect(await settled(work.ready!)).toBe(false);
  holds.endManualInput(phone, "work", "first");
  expect(await settled(work.ready!)).toBe(true);
  work.resume();
  expect(holds.beginManualInput(page, "work", "second", captured)).toBeUndefined();
  // 同じ接続での打鍵直後の取得を、同じミリ秒でも受け付ける。
  expect(holds.beginManualInput(phone, "work", "refresh", captured)).toBeDefined();
  holds.endManualInput(phone, "work", "refresh");
  vi.advanceTimersByTime(1);
  expect(holds.beginManualInput(page, "work", "second", Date.now())).toBeDefined();
  holds.dropClient(page);
  expect(Reflect.get(holds, "manualInputs").get("work")).not.toHaveProperty("client");
  expect(holds.beginManualInput(phone, "work", "old", captured)).toBeUndefined();
});

it("押さえは接続断・期限で外し、開いている端末や先行入力には譲る", async () => {
  const { holds } = start();
  const captured = Date.now();
  holds.begin(page, "work", undefined);
  expect(holds.beginManualInput(phone, "work", "first", captured)).toBeUndefined();
  holds.dropClient(page);
  const injection = holds.pause("work");
  expect(holds.beginManualInput(phone, "work", "first", captured)).toBeUndefined();
  injection.resume();
  expect(holds.beginManualInput(phone, "work", "first", captured)).toBeDefined();
  const next = holds.pause("work");
  await vi.advanceTimersByTimeAsync(PANE_CONTROL_LEASE_MS);
  expect(await settled(next.ready!)).toBe(true);
  next.resume();
  vi.advanceTimersByTime(PANE_CONTROL_FRAME_TTL_MS + 1);
  expect(holds.beginManualInput(phone, "work", "stale", captured)).toBeUndefined();
  expect(holds.beginManualInput(phone, "work", "current", Date.now())).toBeDefined();
  holds.close();
});

it("最後の端末を閉じて 15 秒たったら大きさを戻す。開き直したら戻さず、打ち込みの間は延ばす", async () => {
  const { holds, restored } = start();
  holds.begin(page, "work", undefined);
  holds.begin(phone, "work", undefined);
  holds.dropClient(page);
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS);
  expect(holds.openSessions()).toEqual(["work"]);
  holds.dropClient(phone);
  expect(holds.openSessions()).toEqual([]);
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS - 1);
  holds.begin(phone, "work", undefined);
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS * 2);
  expect(restored).toEqual([]);
  holds.dropClient(phone);
  const paused = holds.pause("work");
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS);
  expect(restored).toEqual([]);
  paused.resume();
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS);
  expect(restored).toEqual(["work"]);
  expect(Reflect.get(holds, "sessions").size).toBe(0);
  // hub が終わるときは、戻す予定も捨てる。
  holds.begin(page, "work", undefined);
  holds.dropClient(page);
  holds.close();
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS);
  expect(restored).toEqual(["work"]);
});
