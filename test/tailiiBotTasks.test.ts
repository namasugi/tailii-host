import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TailiiBotStore } from "../src/tailiiBot/store.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { TaskStore } from "../src/tasks/store.js";
import { defaultTaskPromptAppendixSettings, defaultTaskSettings } from "../src/tasks/types.js";
import { projectA, projectB, task, taskMemoryStore } from "./taskFixtures.js";

const cleanup: (() => Promise<unknown>)[] = [];
const app = (requestId: string) => ({ origin: "app" as const, requestId });
const resolveProject = async (cwd: string) => cwd === projectA.path ? projectA : cwd === projectB.path ? projectB : undefined;
async function setupBots() {
  const temp = await mkdtemp(join(tmpdir(), "tailii-bot-tests-"));
  cleanup.unshift(() => rm(temp, { recursive: true, force: true }));
  const bots = new TailiiBotStore(join(temp, "bots"));
  const bot = bots.save({ name: "A", authority: "delegate", execution: { method: "claude" } });
  return { bots, bot, temp };
}
async function open(options: Parameters<typeof TaskQueue.open>[0]) {
  const queue = await TaskQueue.open({ resolveProject, ...options });
  cleanup.unshift(async () => {
    queue.beginShutdown();
    await queue.finishShutdown(50);
  });
  return queue;
}
afterEach(async () => {
  for (const finish of cleanup.splice(0)) await finish();
});

it("担当の bot からのミッション提案を原子的に下書き保存し、一括登録後も別プロジェクトのワークツリーを引き継がない", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const queue = await open({ store, tailiiBots: bots });
  for (const projectPath of [projectA.path, projectB.path]) {
    expect(await queue.setSettings(app(projectPath), { assignment: { projectPath, botId: bot.id } })).toMatchObject({ ok: true });
  }
  const parent = { botId: bot.id, sessionId: "chat-a", projectPath: projectA.path, action: "task_propose" as const };
  const payload = {
    requestId: "request-1", mission: { name: "公開", purpose: "ホストとアプリを公開する" },
    proposals: [
      { key: "a", cwd: projectA.path, title: "ホスト", prompt: "ホストを用意する" },
      { key: "b", cwd: projectB.path, title: "アプリ", prompt: "アプリを用意する", after: ["a"] },
    ],
  };
  const invalid = await queue.handleTailiiBotTasks({ ...parent, data: { ...payload, proposals: [
    payload.proposals[0], { ...payload.proposals[1], after: ["missing"] },
  ] } });
  expect(invalid).toMatchObject({ ok: false });
  expect(await store.readTasks()).toEqual([]);
  const result = await queue.handleTailiiBotTasks({ ...parent, data: payload });
  expect(result.ok).toBe(true);
  const rows = await store.readTasks();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ status: "draft", confirmation: "manager", proposedByBotName: "A" });
  expect(rows[1]).toMatchObject({ status: "draft", missionName: "公開", crossProjectDependencyIds: [rows[0]!.id] });
  expect(rows[1]!.inheritWorktreeFrom).toBeUndefined();
  expect(await queue.handleTailiiBotTasks({ ...parent, data: payload })).toMatchObject({ ok: true, repeated: true });
  expect(await queue.action(app("submit"), rows[0]!.id, "register_proposals", { taskIds: rows.map(({ id }) => id) }))
    .toMatchObject({ ok: true });
  const mission = rows[0]!.missionId;
  expect(await queue.list(app("list"), projectA.path, undefined, mission)).toMatchObject({
    ok: true, missions: [{ id: mission, status: "active", totalCount: 2 }], tasks: [{ status: "queued" }, { status: "queued" }],
  });
  expect(await queue.put(app("detach"), { taskId: rows[0]!.id, task: { missionId: null } }))
    .toMatchObject({ ok: false, error: "invalid_dependency" });

  expect(await queue.action(app("cancel-a"), rows[0]!.id, "cancel")).toMatchObject({ ok: true });
  expect(await queue.action(app("archive-a"), rows[0]!.id, "archive")).toMatchObject({ ok: true });
  expect(await queue.action(app("cancel-b"), rows[1]!.id, "cancel")).toMatchObject({ ok: true });
  expect(await queue.action(app("archive-b"), rows[1]!.id, "archive")).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(bots.notices(0)).toMatchObject([{ kind: "mission", title: "公開" }]));
  expect(await queue.list(app("list-closed"), projectA.path)).toMatchObject({
    ok: true, missions: [{ id: mission, status: "closed", completedCount: 0, totalCount: 2 }],
  });
});

it("閉じたミッションの完了タスクを差し戻すと同じミッションが再開する", async () => {
  const { bots } = await setupBots();
  const missionId = "rework-mission";
  const endedAtMs = Date.now() - 1_000;
  const mission = { missionId, missionName: "公開", missionClosed: true, status: "completed", endedAtMs, attempt: 1 } as const;
  const store = taskMemoryStore([task("rework", mission), task("still-done", mission)]);
  const queue = await open({ store, tailiiBots: bots });
  expect(await queue.list(app("before"), projectA.path)).toMatchObject({
    ok: true, missions: [{ id: missionId, status: "closed", completedCount: 2, totalCount: 2 }],
  });
  expect(await queue.action(app("reopen"), "rework", "reopen", { reviewAttempt: 1, note: "出力を修正してください" }))
    .toMatchObject({ ok: true, task: { id: "rework", missionId, status: "queued" } });
  expect(await queue.list(app("after"), projectA.path)).toMatchObject({
    ok: true, missions: [{ id: missionId, status: "active", completedCount: 1, totalCount: 2 }],
    tasks: [{ id: "rework", status: "queued" }, { id: "still-done", status: "completed" }],
  });
});

it("実行枠を使わず、利用枠の代わりの実行先へ移って判断し、壊れた記憶を無視する", async () => {
  const { bots, bot } = await setupBots();
  bots.save({ id: bot.id, persona: "Respond in English.", fallbackExecution: { method: "codex" } }, true);
  const now = Date.now();
  const store = taskMemoryStore([
    task("finished", { title: "Update the button style", prompt: "Update the button style and run `npm test`.",
      result: { replyText: "テスト全 12 件が通過しました。" }, outcome: "success", status: "attention", confirmation: "manager",
      attention: { code: "manager_review", sinceMs: now - 61_000 }, attempt: 1 }),
    task("finished-ja", { title: "通知文面を整える", prompt: "通知文面を整えてください。",
      result: { replyText: "All localization tests passed." }, outcome: "success", status: "attention", confirmation: "manager",
      attention: { code: "manager_review", sinceMs: now - 61_000 }, attempt: 1 }),
    task("still-running", { status: "running", attempt: 1 }),
  ], { ...defaultTaskSettings(), globalLimit: 1, projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }] });
  const runTailiiBot = vi.fn(async () => ({
    kind: "success" as const,
    text: JSON.stringify({ reviews: [
      { id: "finished", verdict: "pass", note: "All 12 checks passed in `npm test`." },
      { id: "finished-ja", verdict: "pass", note: "翻訳テストはすべて成功しました。" },
    ], memory: "壊れた記憶" }),
  }));
  const queue = await open({ store, tailiiBots: bots, runTailiiBot, claudePlanWaits: () => [now + 60_000] });
  await vi.waitFor(async () => expect(await queue.detail(app("finished"), "finished")).toMatchObject({
    ok: true, task: { status: "completed", reviewBotId: bot.id, reviewNote: "All 12 checks passed in `npm test`." },
  }));
  expect(await queue.detail(app("finished-ja"), "finished-ja")).toMatchObject({
    ok: true, task: { status: "completed", reviewBotId: bot.id, reviewNote: "翻訳テストはすべて成功しました。" },
  });
  expect(runTailiiBot).toHaveBeenCalledTimes(1);
  expect(runTailiiBot).toHaveBeenCalledWith(expect.objectContaining({
    execution: { method: "codex" },
    prompt: expect.stringMatching(/Respond in English[\s\S]*Update the button style and run[\s\S]*テスト全 12 件が通過しました。[\s\S]*通知文面を整えてください。[\s\S]*All localization tests passed\.[\s\S]*各項目[^\n]*note[^\n]*対応するタスクの instructions[^\n]*の言語/),
  }));
  expect(runTailiiBot).toHaveBeenCalledWith(expect.objectContaining({
    prompt: expect.stringContaining('"id":"タスクID","verdict":"pass|redo|ask","note":'),
  }));
  expect(store.tasks.map(({ id }) => id)).toEqual(["finished", "finished-ja", "still-running"]);
  expect(bots.items(bot.id)).toEqual([]);
});

it("英語の非構造化応答は判断理由に使わず、日本語の案内で本人確認に戻す", async () => {
  const { bots, bot } = await setupBots();
  const now = Date.now();
  const store = taskMemoryStore([
    task("english-review", { prompt: "Check the release notes.", outcome: "success", status: "attention",
      confirmation: "manager", attention: { code: "manager_review", sinceMs: now - 61_000 }, attempt: 1 }),
  ], { ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }] });
  const runTailiiBot = vi.fn(async () => ({ kind: "success" as const, text: "The release notes need approval." }));
  const queue = await open({ store, tailiiBots: bots, runTailiiBot });
  await vi.waitFor(async () => expect(await queue.detail(app("fallback-language"), "english-review")).toMatchObject({
    ok: true, task: { status: "attention", attention: { code: "self_review" }, reviewNote: "bot の判断を受け取れませんでした。" },
  }));
  expect(runTailiiBot).toHaveBeenCalledTimes(2);
});

it("担当を外したときは稼働中の一回きりの判断を止め、失敗したタスクも利用者に戻す", async () => {
  const { bots, bot } = await setupBots();
  const store = taskMemoryStore([
    task("finished", { outcome: "error", status: "attention", confirmation: "manager",
      attention: { code: "manager_review", sinceMs: Date.now() - 61_000 }, attempt: 1 }),
  ], { ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }] });
  const runTailiiBot = vi.fn<NonNullable<Parameters<typeof TaskQueue.open>[0]["runTailiiBot"]>>(
    ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true })),
  );
  const queue = await open({ store, tailiiBots: bots, runTailiiBot });
  await vi.waitFor(() => expect(runTailiiBot).toHaveBeenCalledTimes(1));
  expect(await queue.setSettings(app("remove"), { assignment: { projectPath: projectA.path, botId: null } })).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await queue.detail(app("finished"), "finished")).toMatchObject({
    ok: true, task: { status: "attention", attention: { code: "self_review" } },
  }));
  expect(runTailiiBot.mock.calls[0]![0].signal.aborted).toBe(true);
});

it("プロジェクトなしの予定を bot の配下に保存し、空の作業先で結果を作って一度だけ知らせる", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const push = vi.fn();
  const runTailiiBot = vi.fn(async () => ({
    kind: "success" as const, text: JSON.stringify({ message: "止まっているタスクはありません。" }),
  }));
  const queue = await open({ store, tailiiBots: bots, runTailiiBot, sendBotNotice: push });
  // 末尾の文言を新しいタスクに付ける設定でも、bot に頼む予定には付けない。
  expect(await queue.setSettings(app("appendix"), { promptAppendix: { ...defaultTaskPromptAppendixSettings(), appendToNewTasks: true } }))
    .toMatchObject({ ok: true });
  const next = new Date(Date.now() + 120_000);
  const response = await queue.putSchedule(app("schedule"), { schedule: { tailiiBotId: bot.id, title: "朝の確認", prompt: "止まった予定を報告",
    rule: { frequency: "daily", hour: next.getHours(), minute: next.getMinutes() } } });
  expect(response).toMatchObject({ ok: true, schedule: { tailiiBotId: bot.id, projectless: true } });
  expect(response).not.toHaveProperty("schedule.promptAppendix");
  expect(await store.readSchedules()).toEqual([]);
  const [schedule] = await store.readBotSchedules(bots.root, bot.id);
  expect(await queue.list(app("schedule-list"), undefined, bot.id)).toMatchObject({ ok: true, schedules: [{ id: schedule!.id }] });
  queue.beginShutdown();
  await queue.finishShutdown(50);
  await store.writeBotSchedules(bots.root, bot.id, [{ ...schedule!, nextAtMs: Date.now() - 100 }]);
  await open({ store, tailiiBots: bots, runTailiiBot, sendBotNotice: push });
  await vi.waitFor(() => expect(bots.notices(0)).toMatchObject([{ kind: "schedule", title: "朝の確認" }]));
  expect(runTailiiBot).toHaveBeenCalledOnce();
  expect(runTailiiBot).toHaveBeenCalledWith(expect.objectContaining({ cwd: undefined }));
  expect(push).toHaveBeenCalledOnce();
  expect((await store.readBotSchedules(bots.root, bot.id))[0]).toMatchObject({ lastResult: { kind: "completed" } });
});

it("登録したタスクが終わると未登録の提案を切り離し、やり直しても完了通知を再送しない", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const working = task("working", { status: "running", attempt: 1, missionId: "mission", missionName: "公開", missionPurpose: "公開する" });
  const draft = task("later", { status: "draft", missionId: working.missionId, missionName: working.missionName });
  await store.writeTasks([working, draft]);
  await store.writeSettings({ ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }] });
  const push = vi.fn();
  const queue = await open({ store, tailiiBots: bots, sendBotNotice: push });
  expect(await queue.applySessionEvent(working.id, 1, { type: "complete" })).toBe(true);
  await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
  const later = await queue.detail(app("draft"), draft.id);
  expect(later).toMatchObject({ ok: true, task: { status: "draft" } });
  expect(later.ok && later.task.missionId).toBeUndefined();
  expect(await queue.action(app("redo"), working.id, "retry")).toMatchObject({ ok: true, task: { status: "queued" } });
  expect(await queue.list(app("active"), projectA.path)).toMatchObject({ ok: true, missions: [{ status: "active" }] });
  await queue.updateSessionTask(working.id, 1, (row) => ({ ...row, status: "running" }));
  expect(await queue.applySessionEvent(working.id, 1, { type: "complete" })).toBe(true);
  await vi.waitFor(async () => expect(await queue.list(app("closed"), projectA.path)).toMatchObject({
    ok: true, missions: [{ status: "closed" }],
  }));
  expect(push).toHaveBeenCalledOnce();
});

it("二度とも判断を読めなければ待つ設定で翌日まで待ち、再起動で試行回数を増やさない", async () => {
  const { bots, bot, temp } = await setupBots();
  bots.save({ id: bot.id, whenUnavailable: "wait" });
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const now = Date.now();
  await store.writeTasks([
    task("finished", { outcome: "success", status: "attention", confirmation: "manager",
      attention: { code: "manager_review", sinceMs: now - 61_000 }, attempt: 1 }),
  ]);
  await store.writeSettings({ ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }] });
  const runTailiiBot = vi.fn(async () => ({ kind: "success" as const, text: "JSON ではない応答" }));
  const queue = await open({ store, tailiiBots: bots, runTailiiBot });
  await vi.waitFor(async () => expect((await store.readTasks())[0]).toMatchObject({
    status: "attention", attention: { code: "manager_review" }, reviewRetryAtMs: expect.any(Number),
  }));
  expect((await store.readTasks())[0]!.reviewRetryAtMs).toBeGreaterThan(now + 23 * 3600_000);
  expect(runTailiiBot).toHaveBeenCalledTimes(2);
  queue.beginShutdown();
  await queue.finishShutdown(50);
  const restarted = await open({ store, tailiiBots: bots, runTailiiBot });
  expect(await restarted.detail(app("waiting"), "finished")).toMatchObject({
    ok: true, task: { status: "attention", attention: { code: "manager_review" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(runTailiiBot).toHaveBeenCalledTimes(2);
});

it("bot 未登録・別プロジェクト担当・同じプロジェクト担当でも通常のタスクと繰り返しを動かせる", async () => {
  const temp = await mkdtemp(join(tmpdir(), "tailii-bot-availability-"));
  cleanup.unshift(() => rm(temp, { recursive: true, force: true }));
  const bots = new TailiiBotStore(join(temp, "bots"));
  const store = new TaskStore({ dir: join(temp, "tasks") });
  let now = new Date(2026, 0, 1, 8, 59, 0).getTime();
  const queue = await open({
    store, tailiiBots: bots,
    clock: { ...systemTaskClock, now: () => now },
    runSingle: async (task) => ({ kind: "finished", result: { replyText: task.prompt } }),
  });
  const execution = { method: "api_single", provider: "openai", model: "gpt-6-luna",
    permissionMode: "default", budgetCents: 10 } as const;
  let managerDraft: string | undefined;
  for (const stage of ["missing", "other_project", "assigned", "deleted"] as const) {
    if (stage === "other_project") {
      const bot = bots.save({ name: "Test bot", execution: { method: "claude" } });
      expect(await queue.setSettings(app("assign-other"), { assignment: { projectPath: projectB.path, botId: bot.id } })).toMatchObject({ ok: true });
    } else if (stage === "assigned") {
      expect(await queue.setSettings(app("assign-current"), { assignment: { projectPath: projectA.path, botId: bots.list()[0]!.id } })).toMatchObject({ ok: true });
    } else if (stage === "deleted") {
      bots.delete(bots.list()[0]!.id);
      await queue.refreshBotAssignments();
      expect(await queue.put(app("edit-after-delete"), { taskId: managerDraft, task: { title: "編集" } }))
        .toMatchObject({ ok: true, task: { confirmation: "self" } });
    }
    const automatic = { cwd: projectA.path, execution, prompt: `通常タスク ${stage}` };
    const explicit = await queue.put(app(`review-${stage}`), { draft: true, task: { ...automatic, confirmation: "manager" } });
    expect(explicit).toMatchObject(stage === "assigned"
      ? { ok: true, task: { confirmation: "manager" } } : { ok: false, error: "manager_disabled" });
    if (explicit.ok) managerDraft = explicit.task.id;
    const botSchedule = await queue.putSchedule(app(`bot-schedule-${stage}`), { schedule: {
      cwd: projectA.path, prompt: "bot への予定", tailiiBotId: bots.list()[0]?.id ?? "missing-bot",
      rule: { frequency: "daily", hour: 9, minute: 0 }, enabled: false,
    } });
    expect(botSchedule).toMatchObject(stage === "assigned"
      ? { ok: true } : { ok: false, error: "bot_not_found" });
    const result = await queue.put(app(`task-${stage}`), { task: { ...automatic, confirmation: "none" } });
    expect(result).toMatchObject({ ok: true, task: { confirmation: "none" } });
    const schedule = await queue.putSchedule(app(`schedule-${stage}`), { schedule: {
      ...automatic, prompt: `繰り返し ${stage}`, rule: { frequency: "daily", hour: 9, minute: 0 },
    } });
    expect(schedule).toMatchObject({ ok: true, schedule: { enabled: true } });
  }
  now += 60_000;
  queue.reconsider();
  await vi.waitFor(async () => {
    const tasks = await store.readTasks();
    expect(tasks.filter((row) => row.prompt.startsWith("通常タスク") && row.status === "completed")).toHaveLength(4);
    expect(tasks.filter((row) => row.scheduleId !== undefined && row.status === "completed")).toHaveLength(4);
    expect(tasks.filter((row) => row.scheduleId !== undefined).every((row) => row.confirmation === "none")).toBe(true);
  });
});

it("プロジェクトで明示した外部エージェントの判断を bot 未登録でも受け付ける", async () => {
  const temp = await mkdtemp(join(tmpdir(), "tailii-bot-external-"));
  cleanup.unshift(() => rm(temp, { recursive: true, force: true }));
  const bots = new TailiiBotStore(join(temp, "bots"));
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const settings = defaultTaskSettings();
  settings.projectOverrides = [{ projectPath: projectA.path,
    manager: { enabled: true, external: true, authority: "propose", whenUnavailable: "self" } }];
  await store.writeSettings(settings);
  const queue = await open({ store, tailiiBots: bots });
  expect(await queue.put(app("external-review"), { draft: true,
    task: { cwd: projectA.path, prompt: "外部に判断を頼む", confirmation: "manager" } }))
    .toMatchObject({ ok: true, task: { confirmation: "manager" } });
  expect(await queue.put(app("wrong-project"), { draft: true,
    task: { cwd: projectB.path, prompt: "別のプロジェクト", confirmation: "manager" } }))
    .toMatchObject({ ok: false, error: "manager_disabled" });
});

it("bot の task_list は終わったタスクを直近 20 件と総数だけ返し、続きは目印で読める", async () => {
  const { bots, bot } = await setupBots();
  const now = Date.now();
  const ended = Array.from({ length: 45 }, (_, i) => task(`done-${String(i).padStart(2, "0")}`, {
    status: i % 2 === 0 ? "completed" : "failed", endedAtMs: now - 100_000 + i * 1000,
  }));
  const queue = await open({ store: taskMemoryStore([task("draft", { status: "draft" }), ...ended]), tailiiBots: bots });
  const input = { botId: bot.id, sessionId: "chat-a", projectPath: projectA.path, action: "task_list" as const };
  const first = await queue.handleTailiiBotTasks({ ...input, data: {} });
  expect(first).toMatchObject({ ok: true, endedTotal: 45, endedHasMore: true });
  const rows = (first as { tasks: { id: string; endedAtMs?: number }[] }).tasks;
  expect(rows.map(({ id }) => id)).toEqual(["draft", ...ended.slice(25).reverse().map(({ id }) => id)]);
  const last = rows.at(-1)!;
  const more = await queue.handleTailiiBotTasks({ ...input,
    data: { endedLimit: 1_000, endedBefore: { endedAtMs: last.endedAtMs, id: last.id } } });
  expect(more).toMatchObject({ ok: true, endedTotal: 45, endedHasMore: false });
  expect((more as { tasks: { id: string }[] }).tasks.map(({ id }) => id)).toEqual(ended.slice(0, 25).reverse().map(({ id }) => id));
  expect(await queue.handleTailiiBotTasks({ ...input, data: { endedLimit: 0 } }))
    .toEqual({ ok: false, error: "invalid_task_list_request" });
});

it("ミッションの札の「このプロジェクト」の数は、終わったタスクを区切っても host が全件で数える", async () => {
  const { bots } = await setupBots();
  const now = Date.now();
  const member = (id: string, fields: Parameters<typeof task>[1]) => task(id, { missionId: "m", missionName: "公開", ...fields });
  const rows = [
    member("draft", { status: "draft" }), member("running", { status: "running" }),
    ...Array.from({ length: 60 }, (_, i) => member(`done-${i}`, { status: "completed", endedAtMs: now - 100_000 + i })),
    ...Array.from({ length: 5 }, (_, i) => task(`other-${i}`, { status: "completed", endedAtMs: now - i })),
    member("elsewhere", { status: "queued", project: projectB, cwd: projectB.path }),
  ];
  const queue = await open({ store: taskMemoryStore(rows), tailiiBots: bots });
  const result = await queue.list(app("list"), projectA.path, undefined, undefined, { endedLimit: 10 });
  if (!result.ok) throw new Error(result.error);
  expect(result.tasks.filter(({ status }) => status === "completed")).toHaveLength(10);
  expect(result.missions).toMatchObject([{ id: "m", projectTotalCount: 61, projectCompletedCount: 60 }]);
});

it("bot の task_list のミッションの taskIds には、渡していない終わったタスクを載せない", async () => {
  const { bots, bot } = await setupBots();
  const now = Date.now();
  const rows = [task("open", { status: "running", missionId: "m", missionName: "公開" }),
    ...Array.from({ length: 30 }, (_, i) => task(`done-${i}`, { status: "completed", endedAtMs: now - 100_000 + i, missionId: "m", missionName: "公開" }))];
  const queue = await open({ store: taskMemoryStore(rows), tailiiBots: bots });
  const result = await queue.handleTailiiBotTasks({ botId: bot.id, sessionId: "chat", projectPath: projectA.path, action: "task_list", data: {} });
  const missions = (result as { missions: { taskIds: string[]; completedCount: number }[] }).missions;
  expect(missions[0]?.taskIds).toHaveLength(21);
  expect(missions[0]?.taskIds).toContain("open");
  expect(missions[0]?.completedCount).toBe(30);
});
