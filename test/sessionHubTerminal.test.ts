// 会話の端末を Web クライアントのターミナルで開いている間の、hub の振る舞い（docs/web-terminal.md 8.7・8.8）。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeHubServerLine, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { PanePreviewPump } from "../src/hub/panePreviewPump.js";
import { controlMessageCallbackWriter } from "../src/hub/hubDaemon.js";
import { SessionHub, type ChatInjectContext, type SessionHubOptions } from "../src/hub/sessionHub.js";
import { RESTORE_SIZE_DELAY_MS, TERMINAL_DRAFT_MS } from "../src/hub/terminalHolds.js";
import { readHeartbeat } from "../src/sessions/heartbeat.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

let hub: SessionHub;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { hub.close(); vi.useRealTimers(); });

function start(options: Partial<SessionHubOptions> = {}) {
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
  const heartbeatDir = makeTempDir("hub-terminal");
  hub = new SessionHub({ runner: async () => ok(""), heartbeatDir, metadataStore, timeoutSeconds: 1800, ...options });
  const connect = () => {
    const client = {}, received: HubServerMessage[] = [];
    hub.registerClient(client, (line) => received.push(decodeHubServerLine(line)!));
    return { client, received, send: (message: object) => hub.handleClientMessage(client, JSON.stringify(message)) };
  };
  const app = connect(), terminal = connect();
  terminal.send({ type: "terminal_hold_begin", session: "work" });
  const chat = (id: string, text = id) =>
    app.send({ type: "chat_send", id, session: "work", clientMessageId: id, text });
  const typing = () => terminal.received.flatMap((message) => message.type === "terminal_typing" ? [message] : []);
  /** `tailii-host terminal` と同じように、止めたと答える。 */
  const answerPauses = () => { terminal.send({ type: "terminal_hold_paused", session: "work", id: typing().at(-1)!.id }); };
  const accepted = () => app.received.flatMap((message) => message.type === "chat_send_result" ? [`${message.id} ${message.status}`] : []);
  return { app, terminal, chat, typing, answerPauses, accepted, heartbeatDir, connect };
}

it("端末で書いている途中に届いた発言は、送るか消すか、10 秒打たなくなるまで待つ", async () => {
  let empty = false;
  const chatInjector = vi.fn(() => Promise.resolve());
  const terminalComposerEmpty = vi.fn(() => Promise.resolve(empty));
  const { app, terminal, chat, accepted } = start({ chatInjector, terminalComposerEmpty });
  terminal.send({ type: "terminal_hold_input", session: "work" });
  chat("one");
  await vi.advanceTimersByTimeAsync(500);
  chat("two");
  await vi.advanceTimersByTimeAsync(4_500);
  expect(chatInjector).not.toHaveBeenCalled();
  // 後から何通来ても、画面を見直すのは 1 秒に 1 回。
  expect(terminalComposerEmpty).toHaveBeenCalledTimes(5);
  // アプリには「送信待ち」と見せる。
  expect(app.received).toContainEqual(expect.objectContaining({ type: "pending_message_state", clientMessageId: "one", state: "held" }));
  empty = true;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(accepted()).toEqual(["one accepted", "two accepted"]);
  // 書きかけのまま席を離れたら、10 秒で今までどおりに送る。
  empty = false;
  terminal.send({ type: "terminal_hold_input", session: "work" });
  chat("three");
  await vi.advanceTimersByTimeAsync(TERMINAL_DRAFT_MS - 1_000);
  expect(chatInjector).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(accepted().at(-1)).toBe("three accepted");
});

it("打ち込む直前に端末の手を止め、止まってから打ち、終わったら再開させる", async () => {
  const order: string[] = [];
  let finish = () => {};
  const chatInjector = async (text: string, _session: string, context: ChatInjectContext) => {
    order.push("wait");
    await context.beforeTyping!();
    order.push(text);
    await new Promise<void>((resolve) => { finish = resolve; });
  };
  const { chat, typing, answerPauses, accepted } = start({ chatInjector });
  chat("one");
  await vi.advanceTimersByTimeAsync(0);
  expect(typing()).toEqual([{ type: "terminal_typing", session: "work", on: true, id: 1 }]);
  expect(order).toEqual(["wait"]);
  answerPauses();
  await vi.advanceTimersByTimeAsync(0);
  expect(order).toEqual(["wait", "one"]);
  expect(typing()).toHaveLength(1);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(accepted()).toEqual(["one accepted"]);
  expect(typing().at(-1)).toEqual({ type: "terminal_typing", session: "work", on: false, id: 1 });
});

it("手を止めるまでの間に書き始めていたら、打たずに見送り、書き終えてから 1 回だけ送る", async () => {
  let empty = true;
  const typed: string[] = [];
  const chatInjector = async (text: string, _session: string, context: ChatInjectContext) => {
    await context.beforeTyping!();
    typed.push(text);
  };
  const { terminal, chat, typing, accepted } = start({ chatInjector, terminalComposerEmpty: () => Promise.resolve(empty) });
  chat("one");
  empty = false;
  terminal.send({ type: "terminal_hold_paused", session: "work", id: 1, idleMs: 20 });
  await vi.advanceTimersByTimeAsync(3_000);
  expect([typed, accepted()]).toEqual([[], []]);
  // 見送ったら、端末はすぐ打てるようにする。
  expect(typing().map(({ on }) => on)).toEqual([true, false]);
  empty = true;
  await vi.advanceTimersByTimeAsync(1_000);
  terminal.send({ type: "terminal_hold_paused", session: "work", id: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect([typed, accepted()]).toEqual([["one"], ["one accepted"]]);
});

it("設問の回答・作業フォルダの変更・今すぐ送信の間も、端末の手を止める", async () => {
  const order: string[] = [];
  const { app, typing, answerPauses } = start({
    questionInjector: () => { order.push("answer"); return Promise.resolve(); },
    sendNowInjector: (_session, onSent) => {
      order.push("send-now");
      onSent();
      return new Promise((resolve) => setTimeout(() => resolve({ status: "sent" }), 5_000));
    },
  });
  const questions = [{ question: "どれ?", header: "選択", multiSelect: false, options: [{ label: "A", description: "" }] }];
  hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "q1", questions });
  app.send({ type: "question_answer_submit", id: "a1", session: "work", questionId: "q1", answers: [{ questionIndex: 0, selected: ["A"] }] });
  await vi.advanceTimersByTimeAsync(0);
  expect(order).toEqual([]);
  answerPauses();
  await vi.advanceTimersByTimeAsync(0);
  expect(order).toEqual(["answer"]);
  expect(typing().map(({ on }) => on)).toEqual([true, false]);

  // engine が端末へ打ち始めるのは、返事を受けてから。
  app.send({ type: "workdir_change_begin", id: "w1", session: "work", token: "t1" });
  const begun = () => app.received.some((message) => message.type === "workdir_change_begin_result");
  await vi.advanceTimersByTimeAsync(0);
  expect(begun()).toBe(false);
  answerPauses();
  await vi.advanceTimersByTimeAsync(0);
  expect(begun()).toBe(true);
  expect(typing().at(-1)!.on).toBe(true);
  app.send({ type: "workdir_change_end", session: "work", token: "t1" });
  expect(typing().at(-1)!.on).toBe(false);

  app.send({ type: "chat_send_now", id: "n1", session: "work" });
  await vi.advanceTimersByTimeAsync(0);
  expect(order).toEqual(["answer"]);
  answerPauses();
  await vi.advanceTimersByTimeAsync(0);
  // キーを送った後の確かめ（数秒）の間は、もう打てる。
  expect(order).toEqual(["answer", "send-now"]);
  expect(typing().at(-1)).toMatchObject({ on: false, id: 3 });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(typing()).toHaveLength(6);
});

it("開いている間は放置の自動終了にかけず、閉じて 15 秒たったら大きさを戻す", async () => {
  let now = 100;
  const restoreTerminalSize = vi.fn(() => Promise.resolve());
  const { terminal, heartbeatDir } = start({ now: () => now, restoreTerminalSize });
  expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ ts: 100 });
  now = 160;
  await hub.tick();
  expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ ts: 160 });
  hub.unregisterClient(terminal.client);
  now = 220;
  await hub.tick();
  expect(readHeartbeat(heartbeatDir, "work")).toMatchObject({ ts: 160 });
  await vi.advanceTimersByTimeAsync(RESTORE_SIZE_DELAY_MS);
  expect(restoreTerminalSize).toHaveBeenCalledExactlyOnceWith("work");
});

it("開いている間は、書きかけの文を「送信されていない文字」と知らせず、読み返している位置も動かさない", async () => {
  const rule = "─".repeat(40), ansi = [rule, "❯ 書きかけ", rule, "  ⏵⏵ auto mode on"].join("\n");
  const arm = vi.spyOn(PanePreviewPump.prototype, "armJumpToLatest");
  const { app, terminal } = start({
    previewPumpFactory: (write, _mode, _poll, _usage, isIdle, isForeground) => new PanePreviewPump({
      writer: controlMessageCallbackWriter(write), capture: async () => "static",
      captureInputPreview: async () => ({ ansi, residueText: "書きかけ" }),
      pollIntervalMs: 10, suggestionIntervalMs: 20, residueStableMs: 20, isIdle, isForeground,
    }),
  });
  const residue = () => app.received.filter((message) =>
    message.type === "conversation_pane_preview" && message.payload.type === "input_residue" && message.payload.text !== "");
  const reopen = () => [false, true].forEach((preview) => app.send({ type: "conversation_subscribe", session: "work", preview }));
  app.send({ type: "conversation_subscribe", session: "work", preview: true });
  await vi.advanceTimersByTimeAsync(1_000);
  reopen();
  expect(residue()).toEqual([]);
  expect(arm).not.toHaveBeenCalled();
  hub.unregisterClient(terminal.client);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(residue()).toHaveLength(1);
  reopen();
  expect(arm).toHaveBeenCalledTimes(1);
  arm.mockRestore();
});
