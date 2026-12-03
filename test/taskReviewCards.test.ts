import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverableTaskText } from "../src/commands/chat/chatCommand.js";
import type { ReviewCardsRequest } from "../src/commands/reviewCommand.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { TaskHubRelay } from "../src/hub/taskRelay.js";
import { ReviewCardsRelay } from "../src/hub/reviewCardsRelay.js";
import type { ReviewAnswer } from "../src/reviewCards/types.js";
import { ReviewCardsStore } from "../src/reviewCards/store.js";
import { taskLaunchPlan } from "../src/tasks/conversation.js";
import { TaskLifecycle } from "../src/tasks/lifecycle.js";
import type { PushEventInput } from "../src/push/pushDispatcher.js";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import { taskLaunchInstructions } from "../src/tasks/text.js";
import { DEFAULT_TASK_AUTO_MERGE, defaultTaskSettings, type Task } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { task, taskMemoryStore } from "./taskFixtures.js";

const context = (requestId: string) => ({ origin: "app" as const, requestId });
const name = "work";
const conversationId = "conversation-id";
const attempt = 2;
const target = { sessionName: name, sessionId: conversationId, attempt, confirmation: "self" as const };
const heading = { id: "heading", kind: "text", title: "保存のボタン", ask: "保存の動作は伝わりますか。",
  show: [{ type: "text", text: "保存する" }] };
const extra = { ...heading, id: "extra", title: "閉じるボタン" };
const fix = { cardId: "heading", verdict: "fix", note: "短くしてください" } as const;
const allOk: ReviewAnswer[] = [{ cardId: "heading", verdict: "ok" }, { cardId: "extra", verdict: "ok" }];

const fixtures: { root: string; close(): Promise<void> }[] = [];
afterEach(async () => {
  const opened = fixtures.splice(0);
  for (const fixture of opened) await fixture.close();
  for (const root of new Set(opened.map((fixture) => fixture.root))) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function setup(fields: Partial<Task> = {}, queueOptions: Partial<TaskQueueOptions> = {},
  options: { conversationAlive?: () => boolean; reopenCompletedTask?: ConstructorParameters<typeof ReviewCardsRelay>[0]["reopenCompletedTask"] } = {}) {
  const root = makeTempDir("task-review-cards");
  const cwd = join(root, "worktree");
  await mkdir(cwd);
  const project = { path: cwd, kind: "directory" as const };
  const now = Date.now();
  const taskRow = task("work", { ...target, cwd, project, status: "attention", createWorktree: false,
    startedAtMs: now - 2_000, endedAtMs: now - 1_000, attention: { code: "self_review", sinceMs: now - 1_000 },
    reviewCards: true, ...fields });
  const memory = taskMemoryStore([taskRow], { ...defaultTaskSettings(), paused: true });
  const store = new ReviewCardsStore(join(root, "cards"));
  const lifecycle = new TaskLifecycle({
    probe: async () => ({ state: "idle", exists: true, recorded: true, replied: false }),
    metadata: async () => undefined, live: () => ({ running: false }), record: () => {},
  });
  const queue = await TaskQueue.open({
    store: memory, reviewCards: store, resolveProject: async () => project,
    onTransition: (before, after) => lifecycle.committed(before, after),
    ...queueOptions,
  });
  lifecycle.attach(queue);
  fixtures.push({ root, async close() { lifecycle.close(); queue.beginShutdown(); await queue.finishShutdown(10); } });
  const send = vi.fn(async () => {});
  const relay = new ReviewCardsRelay({ store, taskOwner: (session, id) => queue.reviewCardOwner(session, id),
    titleFor: () => null, listSessions: async () => [{ name, cwd, providerSessionId: conversationId, alive: options.conversationAlive?.() ?? true }],
    hub: { submitReviewAnswer: send }, reopenCompletedTask: options.reopenCompletedTask });
  const putRequest = (cards: unknown[], add?: boolean): ReviewCardsRequest =>
    ({ type: "review_cards_request", v: 1, id: "cli-put", op: "put", conversation: name, cwd, add, input: { cards } });
  async function put(cards: unknown[] = [heading, extra], add?: boolean) {
    const result = await relay.handleCli(putRequest(cards, add));
    if (!result.ok || !("deckId" in result)) throw new Error(JSON.stringify(result));
    return result.deckId;
  }
  return { root, cwd, queue, memory, store, relay, lifecycle, taskRow, now, putRequest, put, send };
}

describe("タスクの確認カード", () => {
  it("ワイヤー経由で確認待ちの元の会話に一度だけ頼み、完了したカードを同じ試行で確認する", async () => {
    let time = Date.now();
    let occupied = true;
    let release!: () => void;
    const deliver = vi.fn<NonNullable<TaskQueueOptions["deliverReviewCards"]>>(() =>
      new Promise<string | undefined>((resolve) => { release = () => resolve(undefined); }));
    const f = await setup({ reviewCards: false }, {
      deliverReviewCards: deliver, reviewCardsOccupied: () => occupied,
      clock: { now: () => time, timer: () => () => {} },
    });
    const relay = new TaskHubRelay();
    relay.attach(f.queue);
    const request = async (id: string, reviewAttempt = attempt) => {
      const write = vi.fn<(line: string) => void>();
      await relay.handle({}, write, { type: "task_queue_request", id, payload: {
        type: "task_action", v: 1, id, taskId: "work", action: "request_review_cards", reviewAttempt,
      } });
      return decodeHubServerLine(write.mock.calls[0]![0]);
    };
    expect(await f.queue.list(context("list"), f.cwd)).toMatchObject({
      supportsTaskReviewCardRequests: true, tasks: [{ canRequestReviewCards: true }],
    });
    expect(await request("stale", attempt - 1)).toMatchObject({ payload: { ok: false, error: "invalid_state" } });
    const first = request("ask");
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ ...target, status: "attention", endedAtMs: f.taskRow.endedAtMs });
    const duplicate = request("ask");
    expect(await request("double-tap")).toMatchObject({ payload: { ok: false, error: "review_cards_session_busy" } });
    expect(await f.queue.action(context("too-soon"), "work", "approve")).toEqual({ ok: false, error: "review_cards_session_busy" });
    release();
    const success = { payload: { ok: true, task: { status: "attention", attempt, reviewCardsCreating: true } } };
    expect(await first).toMatchObject(success);
    expect(await duplicate).toMatchObject(success);
    expect(deliver).toHaveBeenCalledTimes(1);
    const deckId = await f.put();
    f.lifecycle.receive({ session: name, conversationId, atMs: time, event: { type: "turn_started" } });
    f.lifecycle.receive({ session: name, conversationId, atMs: time + 1, event: { type: "turn_ended", outcome: "completed" } });
    await f.queue.reconcileReviewCardRequests();
    expect(await f.queue.detail(context("generating"), "work")).toMatchObject({ task: { attempt, reviewCardsCreating: true } });
    expect(await f.queue.detail(context("generating"), "work")).not.toHaveProperty("task.reviewDeck");
    occupied = false;
    await f.queue.reconcileReviewCardRequests();
    time += 5_000;
    await f.queue.reconcileReviewCardRequests();
    expect(await f.queue.detail(context("ready"), "work")).toMatchObject({ task: {
      status: "attention", attempt, endedAtMs: f.taskRow.endedAtMs, reviewDeck: { deckId },
    } });
    expect(await request("existing")).toMatchObject({ payload: { ok: false, error: "invalid_state" } });
    expect(await f.queue.action(context("approved"), "work", "approve", { deckId, cardAnswers: allOk, reviewAttempt: attempt }))
      .toMatchObject({ ok: true, task: { status: "completed", attempt } });
  });

  it.each(["completed", "acknowledged"] as const)("完了状態 %s で追加したカードは再起動後も会話に答えられる", async (status) => {
    const f = await setup({ status, confirmation: "none", attention: undefined }, {
      deliverReviewCards: async () => undefined,
    });
    expect(await f.queue.action(context("ask"), "work", "request_review_cards", { reviewAttempt: attempt }))
      .toMatchObject({ ok: true, task: { status, reviewCardsCreating: true } });
    const deckId = await f.put();
    const before = f.memory.tasks[0]!;
    let time = Date.now();
    const deliver = vi.fn(async () => undefined);
    const restarted = await TaskQueue.open({
      store: f.memory, reviewCards: f.store, deliverReviewCards: deliver, reviewCardsOccupied: () => false,
      clock: { now: () => time, timer: () => () => {} },
    });
    fixtures.push({ root: f.root, async close() { restarted.beginShutdown(); await restarted.finishShutdown(10); } });
    expect(await restarted.action(context("ask"), "work", "request_review_cards", { reviewAttempt: attempt }))
      .toMatchObject({ ok: true, task: { status, reviewCardsCreating: true } });
    expect(deliver).not.toHaveBeenCalled();
    await restarted.reconcileReviewCardRequests();
    time += 5_000;
    await restarted.reconcileReviewCardRequests();
    expect(await restarted.detail(context("late"), "work")).toMatchObject({ task: { status, attempt, reviewDeck: { deckId, state: "open" } } });
    expect(await f.relay.handleApp({}, { type: "review_cards_answer", v: 1, requestId: "answer-late", deckId, answers: allOk }))
      .toMatchObject({ ok: true });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await restarted.detail(context("answered"), "work")).toMatchObject({ task: {
      status, attempt, endedAtMs: before.endedAtMs, reviewDeck: { deckId, state: "answered", ok: 2 },
    } });
  });

  it("閉じた完了済み会話を、保持した元の会話 ID で開いて回答を送る", async () => {
    let time = Date.now();
    const reopen = vi.fn(async () => ({ session: name, cwd: "/resumed", agent: "claude" as const }));
    const f = await setup({ status: "completed", attention: undefined }, {
      deliverReviewCards: async () => undefined, reviewCardsOccupied: () => false,
      clock: { now: () => time, timer: () => () => {} },
    }, { conversationAlive: () => false, reopenCompletedTask: reopen });
    await f.queue.action(context("ask"), "work", "request_review_cards", { reviewAttempt: attempt });
    const deckId = await f.put();
    const answer = { type: "review_cards_answer", v: 1, requestId: "answer", deckId, answers: allOk } as const;
    expect(await f.relay.handleApp({}, answer)).toMatchObject({ ok: false, error: { code: "deck_busy" } });
    expect(reopen).not.toHaveBeenCalled();
    await f.queue.reconcileReviewCardRequests();
    time += 5_000;
    await f.queue.reconcileReviewCardRequests();
    expect(f.queue.completedReviewCardTask("work", conversationId, attempt - 1)).toBeUndefined();
    expect(f.queue.completedReviewCardTask("work", conversationId, attempt)).toMatchObject({ status: "completed" });
    expect(await f.relay.handleApp({}, answer)).toMatchObject({ ok: true });
    expect(reopen).toHaveBeenCalledWith("work", conversationId, attempt);
    expect(f.send).toHaveBeenCalledWith({ session: name, conversationId, cwd: "/resumed", agent: "claude" },
      expect.objectContaining({ deckId, retrying: false }));
  });

  it("既知の配送失敗はすぐ再依頼でき、配送不明は再送せず会話が落ち着いてから新規依頼できる", async () => {
    let time = Date.now();
    const deliver = vi.fn<NonNullable<TaskQueueOptions["deliverReviewCards"]>>(async () => undefined)
      .mockResolvedValueOnce("review_cards_delivery_failed").mockResolvedValueOnce("review_cards_delivery_unknown");
    const f = await setup({}, {
      deliverReviewCards: deliver, reviewCardsOccupied: () => false,
      clock: { now: () => time, timer: () => () => {} },
    });
    const ask = (id: string) => f.queue.action(context(id), "work", "request_review_cards", { reviewAttempt: attempt });
    expect(await ask("failed")).toEqual({ ok: false, error: "review_cards_delivery_failed" });
    expect(await f.queue.detail(context("again"), "work")).toMatchObject({ task: { canRequestReviewCards: true } });
    expect(await ask("unknown")).toEqual({ ok: false, error: "review_cards_delivery_unknown" });
    expect(await ask("unknown")).toMatchObject({ ok: true, task: { reviewCardsCreating: true } });
    expect(deliver).toHaveBeenCalledTimes(2);
    await f.queue.reconcileReviewCardRequests();
    time += 5_000;
    await f.queue.reconcileReviewCardRequests();
    expect(await ask("unknown")).toMatchObject({ ok: true, task: { status: "attention", attempt, canRequestReviewCards: true } });
    expect(await ask("new")).toMatchObject({ ok: true, task: { status: "attention", attempt, reviewCardsCreating: true } });
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it("既定を作成時に写し、明示・編集・リセットと従来の欄なしを区別する", async () => {
    const f = await setup({ status: "draft", reviewCards: undefined });
    const projectPath = f.taskRow.project.path;
    const patch = (reviewCards: boolean | null) =>
      f.queue.setSettings(context("settings"), { projectReviewCards: { projectPath, reviewCards } });
    expect(await patch(true)).toMatchObject({ ok: true, settings: { projectOverrides: [{ reviewCards: true }] } });
    const put = (requestId: string, reviewCards?: boolean, taskId?: string) =>
      f.queue.put(context(requestId), { taskId, draft: true, task: { cwd: f.cwd, prompt: "内容", reviewCards } });
    expect(await put("edit-old", undefined, "work")).toMatchObject({ ok: true, task: { reviewCards: false } });
    const enabled = await put("inherited");
    const disabled = await put("explicit", false);
    expect(enabled).toMatchObject({ ok: true, task: { reviewCards: true } });
    expect(disabled).toMatchObject({ ok: true, task: { reviewCards: false } });
    if (!enabled.ok || !disabled.ok) throw new Error("登録失敗");
    expect(await f.queue.setSettings(context("old-client"), { projectOverrides: [] }))
      .toMatchObject({ ok: true, settings: { projectOverrides: [{ reviewCards: true }] } });
    expect(await patch(null)).toMatchObject({ ok: true, settings: { projectOverrides: [] } });
    expect(await put("preserve", undefined, enabled.task.id)).toMatchObject({ ok: true, task: { reviewCards: true } });
    expect(await f.queue.put(context("reset"), { taskId: enabled.task.id, draft: true, task: { reviewCards: null } }))
      .toMatchObject({ ok: true, task: { reviewCards: false } });
  });

  it("確認を待つタスクの一覧・詳細・通知に枚数を出し、全部 OK で答えと完了を保存する", async () => {
    const sendNotice = vi.fn<(event: PushEventInput) => void>();
    const f = await setup({ status: "running", attention: undefined, endedAtMs: undefined }, {
      notifications: { store: { readNoticeState: async () => null, writeNoticeState: async () => {} }, send: sendNotice },
    });
    const deckId = await f.put([heading]);
    expect(await f.put([extra], true)).toBe(deckId);
    expect(await f.queue.list(context("working"), f.cwd)).toMatchObject({ supportsTaskReviewCards: true, tasks: [{ status: "running" }] });
    expect(await f.queue.applySessionEvent("work", attempt, { type: "complete" })).toBe(true);
    expect(await f.queue.list(context("list"), f.cwd)).toMatchObject({
      tasks: [{ reviewDeck: { deckId, cards: 2, state: "open" } }],
    });
    expect(await f.queue.detail(context("detail"), "work")).toMatchObject({ task: { reviewDeck: { deckId, cards: 2 } } });
    expect(sendNotice).toHaveBeenCalledWith(expect.objectContaining({
      kind: "task_attention", taskReason: "self_review", body: "タスクが完了し、確認を待っています。 確認カード 2 枚",
    }));

    expect(await f.relay.handleApp({}, { type: "review_cards_answer", v: 1, requestId: "chat", deckId, answers: allOk }))
      .toMatchObject({ ok: false, error: { code: "task_review_required" } });
    expect(f.send).not.toHaveBeenCalled();
    const action = (reviewAttempt: number, cardAnswers: ReviewAnswer[]) =>
      f.queue.action(context("approve"), "work", "approve", { deckId, reviewAttempt, cardAnswers });
    expect(await action(attempt - 1, allOk)).toEqual({ ok: false, error: "stale_deck" });
    expect(await action(attempt, [allOk[0]!])).toEqual({ ok: false, error: "invalid_answer" });
    expect(await action(attempt, [{ cardId: "wrong", verdict: "ok" }])).toEqual({ ok: false, error: "invalid_answer" });
    expect(f.store.get(deckId)).toMatchObject({ state: "open" });
    f.memory.failTasks = true;
    expect(await action(attempt, allOk)).toEqual({ ok: false, error: "storage_failed" });
    expect(f.store.get(deckId)).toMatchObject({ state: "open", result: undefined });
    f.memory.failTasks = false;

    expect(await action(attempt, allOk)).toMatchObject({ ok: true, task: { status: "completed", confirmedBy: "self" } });
    expect(await action(attempt, allOk)).toEqual({ ok: false, error: "stale_deck" });
    expect(await f.queue.detail(context("approved"), "work")).toMatchObject({
      task: { reviewDeck: { deckId, cards: 2, state: "answered", ok: 2, fix: 0 } },
    });
    await f.store.reconcileTasks();
    expect(new ReviewCardsStore(f.store.root).get(deckId)).toMatchObject({ state: "answered", result: { answers: allOk } });
  });

  it("カードで完了した後だけ自動取り込みへ進む", async () => {
    const deliverMerge = vi.fn<NonNullable<TaskQueueOptions["deliverMerge"]>>(async () => undefined);
    const f = await setup({ status: "running", attention: undefined, endedAtMs: undefined, createWorktree: true,
      project: { path: "/test-project", kind: "git" }, autoMerge: { ...DEFAULT_TASK_AUTO_MERGE, enabled: true } }, {
      readMerge: async () => ({ merge: { target: "main", aheadCount: 1 }, git: { uncommitted: 0, unmergedCommits: 1 } }),
      deliverMerge,
    });
    const deckId = await f.put();
    expect(await f.queue.applySessionEvent("work", attempt, { type: "complete" })).toBe(true);
    expect(deliverMerge).not.toHaveBeenCalled();
    expect(await f.queue.action(context("complete"), "work", "approve", { deckId, reviewAttempt: attempt, cardAnswers: allOk }))
      .toMatchObject({ ok: true, task: { status: "completed" } });
    await vi.waitFor(() => expect(deliverMerge).toHaveBeenCalledTimes(1));
    const [_task, request, deliveryId] = deliverMerge.mock.calls[0]!;
    expect(request).toMatchObject({ target: "main", endAfter: true });
    await f.queue.finishMerge(name, deliveryId, { target: "main", aheadCount: 0, state: "merged" });
    expect(f.store.get(deckId)?.result?.answers).toEqual(allOk);
  });

  it("指摘だけで差し戻し、以前の HTML と OK の題を同じ会話の次の試行に結び付ける", async () => {
    const f = await setup();
    const html = "<html><body>前回の画面</body></html>";
    await writeFile(join(f.cwd, "first.html"), html);
    const deckId = await f.put([{
      ...heading, show: [{ type: "html", path: "first.html" }, { type: "url", url: "http://localhost:5173" }],
    }, extra]);
    const cardAnswers = [fix, allOk[1]!];
    // 確認カードから差し戻すときも、シートで選び直した権限を保存する。
    expect(await f.queue.action(context("fix"), "work", "reopen", { deckId, cardAnswers, reviewAttempt: attempt, permissionMode: "acceptEdits" }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    const next = f.memory.tasks[0]!;
    expect(next.execution.permissionMode).toBe("acceptEdits");
    expect(next.reviewInstruction).toMatch(/^利用者からの指摘を確認し、作業を修正してください。\n確認カードの結果です/);
    expect(next.reviewInstruction).toContain("OK: extra");
    expect(next.reviewHistory?.at(-1)).toMatchObject({ note: "指摘\n- [heading] 保存のボタン: 短くしてください", verdict: "redo", by: "user" });
    expect(taskLaunchInstructions(next, taskLaunchPlan(next))).toMatch(/tailii-host review put --conversation .* --json[\s\S]*同じ id で出し直し/);

    await rm(join(f.cwd, "first.html"));
    expect(await f.queue.updateSessionTask("work", attempt, (row) => ({ ...row, attempt: attempt + 1, status: "running" }))).toBe(true);
    const reissued = await f.put([heading]);
    const detail = await f.relay.handleApp({}, { type: "review_cards_get_request", v: 1, id: "card", deckId: reissued });
    expect(detail).toMatchObject({ deck: { carried: 1, previous: {
      deckId, cards: [{ cardId: "heading", answer: fix, show: [{ type: "html" }] }],
      ok: [{ cardId: "extra", title: "閉じるボタン" }],
    } } });
    if (detail.type !== "review_cards_get_response") throw new Error("detail");
    const previous = detail.deck?.previous?.cards[0]?.show;
    expect(previous).toHaveLength(1);
    const snapshot = previous?.[0];
    if (snapshot?.type !== "html") throw new Error("snapshot");
    expect(await readFile(snapshot.path, "utf8")).toBe(html);
    expect(f.store.openHtml(deckId, snapshot.path)).toBeDefined();
    expect(f.store.openHtml(reissued, snapshot.path)).toBeUndefined();
  });

  it("従来の完了を通し、普通の発話で試行が進んだときも古い答えを拒む", async () => {
    const f = await setup();
    const old = await f.put();
    const inputAtMs = f.now - 300;
    f.lifecycle.receive({
      session: name, conversationId, atMs: inputAtMs + 100, feedbackText: "直接送り直す",
      reviewGeneration: JSON.stringify(["work", attempt, f.taskRow.endedAtMs]),
      event: { type: "review_feedback_delivered", inputAtMs, clientMessageId: "chat-reopen" },
    });
    await vi.waitFor(() => expect(f.memory.tasks[0]?.attempt).toBe(attempt + 1));
    expect(f.store.currentOpen(conversationId)).toBeUndefined();
    expect(f.store.get(old)?.state).toBe("superseded");
    expect(await f.queue.action(context("late"), "work", "approve", { reviewAttempt: attempt, deckId: old, cardAnswers: allOk }))
      .toEqual({ ok: false, error: "stale_deck" });

    const current = await f.put();
    expect(await f.queue.applySessionEvent("work", attempt + 1, { type: "complete" })).toBe(true);
    expect(await f.queue.action(context("plain"), "work", "approve")).toMatchObject({ ok: true, task: { status: "completed" } });
    expect(f.store.get(current)?.state).toBe("superseded");
  });

  it("再起動で確定済みの答えと片付けを回復し、同じ会話の普通のカードを残す", async () => {
    const f = await setup();
    const deckId = await f.put();
    expect(await f.queue.action(context("send"), "work", "approve", { deckId, reviewAttempt: attempt, cardAnswers: allOk }))
      .toMatchObject({ ok: true });
    // 索引の確定前に止まっても、別インスタンスがタスクの保存を読むと結果を復元する。
    const newStore = new ReviewCardsStore(f.store.root);
    expect(newStore.get(deckId)?.state).toBe("open");
    const open = async () => {
      const queue = await TaskQueue.open({ store: f.memory, reviewCards: newStore });
      fixtures.push({ root: f.root, async close() { queue.beginShutdown(); await queue.finishShutdown(10); } });
      return queue;
    };
    const restarted = await open();
    expect(newStore.get(deckId)).toMatchObject({ state: "answered", result: { answers: allOk } });
    const ordinary = await f.put([heading]);
    expect(newStore.get(ordinary)?.taskId).toBeUndefined();

    f.memory.failTasks = true;
    expect(await restarted.action(context("archive-failed"), "work", "archive")).toEqual({ ok: false, error: "storage_failed" });
    await newStore.reconcileTasks();
    expect(newStore.get(deckId)?.state).toBe("answered");
    f.memory.failTasks = false;
    expect(await restarted.action(context("archive"), "work", "archive")).toMatchObject({ ok: true });
    expect(newStore.get(deckId)?.state).toBe("answered");
    await open();
    expect(newStore.get(deckId)).toBeUndefined();
    expect(newStore.get(ordinary)?.state).toBe("open");
  });

  it("確認なしの普通のカードを会話に送れ、担当が利用者へ回したカードはタスクに出す", async () => {
    const ordinary = await setup({ status: "running", attention: undefined, confirmation: "none" });
    const deckId = await ordinary.put([heading]);
    expect(ordinary.store.get(deckId)?.taskId).toBeUndefined();
    expect(await ordinary.relay.handleApp({}, { type: "review_cards_answer", v: 1, requestId: "chat", deckId, answers: [allOk[0]!] }))
      .toMatchObject({ ok: true });
    expect(ordinary.send).toHaveBeenCalledTimes(1);

    const managed = await setup({ confirmation: "manager", status: "running", attention: undefined });
    const managedDeck = await managed.put([heading]);
    expect((await managed.queue.detail(context("before-manager"), "work"))).not.toHaveProperty("task.reviewDeck");
    expect(await managed.queue.updateSessionTask("work", attempt, (row) => ({ ...row, status: "attention", attention: {
      code: "self_review", sinceMs: Date.now(),
    } }))).toBe(true);
    expect(await managed.queue.detail(context("after-manager"), "work")).toMatchObject({ task: { reviewDeck: { deckId: managedDeck } } });
    expect(await managed.queue.action(context("redo"), "work", "reopen", { deckId: managedDeck, reviewAttempt: attempt, cardAnswers: [fix] }))
      .toMatchObject({ ok: true });
    const next = managed.memory.tasks[0]!;
    expect(taskLaunchInstructions(next, taskLaunchPlan(next))).toContain("同じ id で出し直してください");
  });

  it("試行が変わったカードの登録を検査し、より新しい組を古い試行で入れ替えない", async () => {
    const f = await setup();
    const deckId = await f.put();
    const original = f.store.put.bind(f.store);
    vi.spyOn(f.store, "put").mockImplementationOnce(async (...args) => {
      await f.queue.updateSessionTask("work", attempt, (row) => ({ ...row, attempt: attempt + 1, status: "running" }));
      return original(...args);
    });
    expect(await f.relay.handleCli(f.putRequest([heading])))
      .toMatchObject({ ok: false, error: { code: "stale_deck" } });
    expect(f.store.get(deckId)?.state).toBe("superseded");
    const newer = await f.put();
    expect(f.store.currentOpen(conversationId)).toMatchObject({ deckId: newer, attempt: attempt + 1 });
  });

  it("タスクと種類と定型文の後に指示を出し、確認なしと API 単発には足さない", () => {
    const base = task("instructions", { confirmation: "self", reviewCards: true, prompt: "内容", kindInstruction: "種別の指示",
      promptAppendix: { text: "定型文" } });
    const launch = (row: Task) => taskLaunchInstructions(row, taskLaunchPlan(row));
    expect(launch(base)).toMatch(/^内容\n\n種別の指示\n\n定型文\n\n作業が終わったら/);
    expect(launch({ ...base, confirmation: "none" })).toBe("内容\n\n種別の指示\n\n定型文");
    expect(launch({ ...base, confirmation: "manager" })).not.toContain("確認カード");
    expect(launch({ ...base, execution: {
      method: "api_single", provider: "claude", model: "model", budgetCents: 10,
    } })).not.toContain("確認カード");
  });

  it("複数の長い指摘と 2,000 字の補足を分けて受け、再開の本文をファイル参照にする", async () => {
    const f = await setup();
    const cards = Array.from({ length: 12 }, (_, n) => ({ ...heading, id: `heading-${n}` }));
    const deckId = await f.put(cards);
    const note = "補".repeat(2_000);
    const cardAnswers = cards.map(({ id }) => ({ cardId: id, verdict: "fix" as const, note: "修".repeat(250) }));
    expect(await f.queue.action(context("long"), "work", "reopen", { reviewAttempt: attempt, deckId, note, cardAnswers }))
      .toMatchObject({ ok: true });
    const row = f.memory.tasks[0]!;
    const text = taskLaunchInstructions(row, taskLaunchPlan(row));
    vi.spyOn(os, "homedir").mockReturnValue(f.root);
    const reference = await deliverableTaskText(text, "task-review-test-" + f.root);
    const file = reference.split("ください: ")[1];
    if (!file) throw new Error("参照ファイルがない");
    try {
      expect(await readFile(file, "utf8")).toBe(text);
      expect(text).toContain(note);
      expect(text).toContain("[heading-11]");
      expect(row.reviewHistory?.at(-1)?.note.length).toBe(2_000);
    } finally { await rm(file, { force: true }); }
  });
});
