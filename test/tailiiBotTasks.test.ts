import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { runTailiiBotOnce } from "../src/tasks/botRun.js";
import { botCommandError, handleTailiiBotCommand } from "../src/tailiiBot/service.js";
import { TailiiBotStore } from "../src/tailiiBot/store.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { missionScopes, taskMissionRows } from "../src/tasks/missions.js";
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

it("会話コマンドの曖昧な段をタスク管理の題とミッション名で示す", async () => {
  const { bots, bot } = await setupBots();
  const rows = [
    task("one", { title: "ホストの公開", missionId: "release", missionName: "公開" }),
    task("two", { title: "アプリの公開", missionId: "release", missionName: "公開", project: projectB, cwd: projectB.path }),
    task("three", { missionId: "verify", missionName: "確認" }),
    task("four", { missionId: "verify", missionName: "確認", project: projectB, cwd: projectB.path }),
  ];
  const queue = await open({ store: taskMemoryStore(rows), tailiiBots: bots });
  const [release, verify] = taskMissionRows(rows);
  const { token } = bots.linkConversation({ botId: bot.id, sessionId: "scope-test", provider: "claude",
    scopes: [...missionScopes(projectA.path, release, "one"), ...missionScopes(projectB.path, release, "two"),
      ...missionScopes(projectA.path, verify).filter((scope) => scope.kind === "mission")] });
  const run = (scope: string) => handleTailiiBotCommand(token, "items", { scope }, { store: bots, tasks: queue }).catch(botCommandError);
  await expect(run("task")).resolves.toEqual({ error: "scope_ambiguous", candidates: ["ホストの公開", "アプリの公開"] });
  await expect(run("mission")).resolves.toEqual({ error: "scope_ambiguous", candidates: ["公開", "確認"] });
  await expect(run("projectMission")).resolves.toEqual({ error: "scope_ambiguous", candidates: ["公開（a）", "公開（b）"] });

  const local = bots.linkConversation({ botId: bot.id, sessionId: "local-scope-test", provider: "claude",
    scopes: [...missionScopes(projectA.path, release), ...missionScopes(projectB.path, release)]
      .filter((scope) => scope.kind === "projectMission") });
  await expect(handleTailiiBotCommand(local.token, "items", { scope: "mission" }, { store: bots, tasks: queue }).catch(botCommandError))
    .resolves.toEqual({ error: "scope_ambiguous", candidates: ["公開（a）", "公開（b）"] });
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

it.each([false, true])("閉じるタスクの記憶とルールを分け、ルールは確認を経てから有効にする（説明付き: %s）", async (withProse) => {
  const { bots, bot } = await setupBots();
  const main = { kind: "main" } as const;
  const project = { kind: "project", id: projectA.path } as const;
  const closed = { kind: "task", id: "closed" } as const;
  const source = { kind: "user" } as const;
  bots.putItem(bot.id, { scope: main, kind: "rule", scene: "always", text: "メインの常設ルール", source });
  bots.putItem(bot.id, { scope: project, kind: "rule", scene: "always", text: "プロジェクトの常設ルール", source });
  bots.putItem(bot.id, { scope: project, kind: "rule", scene: "scheduled", text: "プロジェクトの予定専用ルール", source });
  bots.putItem(bot.id, { scope: project, kind: "memory", text: "プロジェクトの既存記憶", source });
  const memory = bots.putItem(bot.id, { scope: closed, kind: "memory", text: "タスクで決めた記憶", source });
  const rule = bots.putItem(bot.id, { scope: closed, kind: "rule", scene: "review", text: "タスクで決めたルール", source });
  bots.finishWeekly(bot.id, []);
  const report = JSON.stringify({
    memory: [{ scope: project, text: "プロジェクトに残す記憶", durable: true, derivedFrom: [memory.id] }],
    rules: [{ scope: project, text: "プロジェクトに残すルール", scene: "review" },
      { scope: main, text: "メインに入れてはいけないルール", scene: "always" }],
  });
  const runTailiiBot = vi.fn<typeof runTailiiBotOnce>().mockResolvedValue({
    kind: "success", text: withProse ? [
      '元の応答は {"status": 200} でした。',
      "```json",
      report,
      "```",
      '補足の例は {"rules":[]} です。',
    ].join("\n") : report,
  });
  const queue = await open({ store: taskMemoryStore([task(closed.id, { status: "completed" })], {
    ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }],
  }), tailiiBots: bots, runTailiiBot });

  expect(await queue.action(app("archive"), closed.id, "archive")).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(bots.items(bot.id, closed)).toEqual([]));
  expect(runTailiiBot).toHaveBeenCalledOnce();
  const { instructions, prompt: data, schema } = runTailiiBot.mock.calls[0]![0];
  expect(instructions).toContain("メインの常設ルール");
  expect(instructions).toContain("プロジェクトの常設ルール");
  expect(instructions).not.toContain(memory.text);
  expect(instructions).not.toContain(rule.text);
  expect(instructions + data).not.toContain("プロジェクトの予定専用ルール");
  expect(data).toContain("プロジェクトの既存記憶");
  expect(JSON.parse(data!.split("\n").at(-1)!)).toMatchObject({
    items: expect.arrayContaining([{ ...rule, projectPath: projectA.path }, { ...memory, projectPath: projectA.path }]),
    destinations: [project],
  });
  expect(schema).toMatchObject({ required: ["memory", "rules"] });
  expect(bots.items(bot.id, project)).toContainEqual(expect.objectContaining({
    kind: "memory", text: "プロジェクトに残す記憶", derivedFrom: [memory.id],
  }));
  expect(bots.prompt(bot.id, [project], "review")).not.toContain("プロジェクトに残すルール");
  const proposals = bots.proposals(bot.id);
  expect(proposals).toMatchObject([{ kind: "rule", scope: project, text: "プロジェクトに残すルール", scene: "review" }]);
  bots.resolveProposal(bot.id, proposals[0]!.id, "approve");
  expect(bots.prompt(bot.id, [project], "review")).toContain("プロジェクトに残すルール");
});

it("複数プロジェクトにまたがるミッションにルールだけがあれば見直し、材料のない段では bot を起こさない", async () => {
  const { bots, bot, temp } = await setupBots();
  const mission = { kind: "mission", id: "release" } as const;
  const source = { kind: "user" } as const;
  const rule = bots.putItem(bot.id, { scope: mission, kind: "rule", scene: "always", text: "両方で続けるルール", source });
  bots.finishWeekly(bot.id, []);
  const destinations = [projectA, projectB].map(({ path }) => ({ kind: "project", id: path }));
  const existingRules = destinations.map(({ id }) => bots.putItem(bot.id, {
    scope: { kind: "project", id }, kind: "rule", text: "プロジェクト固有の進め方", source,
  }));
  const rules = destinations.map((scope, index) => ({ scope, text: `プロジェクト ${index + 1} の手順に合わせたルール`, scene: "always" }));
  const runTailiiBot = vi.fn<typeof runTailiiBotOnce>().mockResolvedValue({
    kind: "success", text: JSON.stringify({ rules, memory: [{ scope: destinations[0], text: "元になる記憶がない" }] }),
  });
  const store = new TaskStore({ dir: join(temp, "tasks") });
  await store.writeTasks([task("a", { missionId: mission.id, status: "completed" }),
    task("b", { missionId: mission.id, status: "completed", project: projectB, cwd: projectB.path })]);
  await store.writeSettings({
    ...defaultTaskSettings(), projectOverrides: [projectA, projectB].map(({ path }) => ({ projectPath: path, tailiiBotId: bot.id })),
  });
  await open({ store, tailiiBots: bots, runTailiiBot });

  await vi.waitFor(async () => expect(await store.readMissions()).toMatchObject({ closed: [mission.id], closingScopes: [] }));
  expect(bots.items(bot.id, mission)).toEqual([]);
  expect(runTailiiBot).toHaveBeenCalledOnce();
  const { instructions, prompt } = runTailiiBot.mock.calls[0]![0];
  for (const [index, item] of existingRules.entries()) {
    expect(instructions).toContain(JSON.stringify({
      scope: "project", id: item.id, rule: item.text, projectPath: destinations[index]!.id,
    }));
  }
  const data = prompt.split("\n").at(-1)!;
  expect(JSON.parse(data)).toMatchObject({ items: [{ id: rule.id, scope: mission, text: rule.text }], destinations: expect.arrayContaining(destinations) });
  expect(bots.proposals(bot.id)).toMatchObject(rules.map((entry) => ({ ...entry, kind: "rule" })));
  expect(bots.items(bot.id).filter(({ kind }) => kind === "memory")).toEqual([]);
});

it.each(["JSON", "説明付きオブジェクト", "説明付き配列"])("代わりの実行先へ移って判断し、壊れた記憶を無視する（%s）", async (format) => {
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
  const reviews = [
    { id: "finished", verdict: "pass", note: "All 12 checks passed in `npm test`." },
    { id: "finished-ja", verdict: "pass", note: "翻訳テストはすべて成功しました。" },
  ];
  const report = JSON.stringify(format === "説明付き配列" ? reviews : { reviews, memory: "壊れた記憶" });
  const runTailiiBot = vi.fn(async () => ({
    kind: "success" as const,
    text: format === "JSON" ? report : [
      '元の応答は {"status": 200} でした。',
      report,
      '以上です。参照一覧は []、説明用の例は {"reviews":[{"id":"finished","verdict":"pass"}]} です。',
    ].join("\n"),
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
    instructions: expect.stringMatching(/Respond in English[\s\S]*各項目[^\n]*note[^\n]*対応するタスクの instructions[^\n]*の言語/),
    prompt: expect.stringMatching(/Update the button style and run[\s\S]*テスト全 12 件が通過しました。[\s\S]*通知文面を整えてください。[\s\S]*All localization tests passed\./),
  }));
  expect(runTailiiBot).toHaveBeenCalledWith(expect.objectContaining({
    instructions: expect.stringContaining('"id":"タスクID","verdict":"pass|redo|ask","note":'),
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

it.each([false, true])("プロジェクトなしの予定を空の作業先で実行して一度だけ知らせる（説明付き: %s）", async (withProse) => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const push = vi.fn();
  const message = '止まっているタスクはありません。参照は {A} と "B" です。';
  const report = JSON.stringify({ message });
  const runTailiiBot = vi.fn(async () => ({
    kind: "success" as const,
    text: withProse ? [
      '比較対象は {"message":"以前の報告"} です。',
      '閉じていない括弧 { を含む説明です。',
      `前の応答の引用は " の位置で切れました。 ${report}`,
      '補足データは {"status": 200, "nested":{"message":"説明用"}} でした。',
    ].join("\n") : report,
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
  await vi.waitFor(() => expect(bots.notices(0)).toMatchObject([{
    kind: "schedule", title: "朝の確認", body: message,
  }]));
  expect(runTailiiBot).toHaveBeenCalledOnce();
  expect(runTailiiBot).toHaveBeenCalledWith(expect.objectContaining({ cwd: undefined }));
  expect(push).toHaveBeenCalledOnce();
  expect((await store.readBotSchedules(bots.root, bot.id))[0]).toMatchObject({ lastResult: { kind: "completed" } });
});

it("週ごとの見直しでは決まった欄のある応答から重複した記憶をまとめる", async () => {
  const { bots, bot } = await setupBots();
  const scope = { kind: "main" } as const;
  const source = { kind: "user" } as const;
  bots.save({ id: bot.id, persona: "短く明快に話します。" });
  const rule = bots.putItem(bot.id, { scope, kind: "rule", text: "週ごとの点検の対象になるルール", source });
  const first = bots.putItem(bot.id, { scope, kind: "memory", text: "公開前にテストを回す", source });
  const second = bots.putItem(bot.id, { scope, kind: "memory", text: "公開の前にはテストを実行する", source });
  const merged = "公開する前にテストを実行する";
  const runTailiiBot = vi.fn<typeof runTailiiBotOnce>().mockResolvedValue({
    kind: "success",
    text: [
      '元の応答は {"status": 200} でした。',
      JSON.stringify({ merges: [{ scope, text: merged, itemIds: [first.id, second.id] }] }, null, 2),
      '閉じる見直しの形式は {"rules":[]} です。',
    ].join("\n"),
  });
  await open({ store: taskMemoryStore([]), tailiiBots: bots, runTailiiBot });
  await vi.waitFor(() => expect(bots.items(bot.id, scope).filter(({ kind }) => kind === "memory"))
    .toMatchObject([{ text: merged }]));
  expect(runTailiiBot).toHaveBeenCalledOnce();
  const { instructions, prompt, schema } = runTailiiBot.mock.calls[0]![0];
  expect(instructions).toContain("週ごとの見直し");
  expect(instructions).toContain("短く明快に話します。");
  expect(instructions).not.toContain(rule.text);
  expect(instructions).not.toContain(first.text);
  expect(prompt).toContain(rule.text);
  expect(prompt).toContain(first.text);
  expect(schema).toMatchObject({ required: ["memory", "conflicts", "merges"] });
  expect(bots.weeklyDue(bot.id)).toBe(false);
});

it("通常タスクの実行ボットは担当外も選べ、省略で維持し、null で解除する", async () => {
  const { bots, bot, temp } = await setupBots();
  const selected = bots.save({ name: "B", authority: "propose", execution: { method: "claude" } });
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const queue = await open({ store, tailiiBots: bots });
  await queue.setSettings(app("assign"), { assignment: { projectPath: projectA.path, botId: bot.id } });
  const fields = { cwd: projectA.path, prompt: "通常のタスク", executionBotId: selected.id };
  const put = await queue.put(app("put"), { draft: true, task: fields });
  expect(put).toMatchObject({ ok: true, task: { executionBotId: selected.id } });
  if (!put.ok) throw new Error(put.error);
  const taskId = put.task.id;
  expect((await store.readTasks())[0]?.executionBotId).toBe(selected.id);
  expect(queue.executionBotConversationContext(taskId)).toEqual({
    botId: selected.id, projectPath: projectA.path, ownerAtStart: false, taskTitle: "通常のタスク",
    scopes: [{ kind: "main" }, { kind: "project", id: projectA.path }, { kind: "task", id: taskId }],
  });
  expect(await queue.put(app("old-editor"), { taskId, task: { prompt: "編集後" } }))
    .toMatchObject({ ok: true, task: { executionBotId: selected.id } });
  expect(await queue.put(app("missing"), { taskId, task: { executionBotId: "missing" } }))
    .toEqual({ ok: false, error: "bot_not_found" });
  expect(await queue.put(app("invalid-method"), { taskId, task: { execution: { method: "codex", permissionMode: "default" } } }))
    .toEqual({ ok: false, error: "provider_consent_required" });
  const single = { method: "api_single" as const, provider: "openai" as const, model: "gpt-6-luna",
    permissionMode: "default" as const, budgetCents: 100, timeoutSeconds: 60 };
  expect(await queue.put(app("single"), { taskId, task: { execution: single } }))
    .toEqual({ ok: false, error: "execution_bot_requires_conversation" });
  const cleared = await queue.put(app("clear"), { taskId, task: { execution: single, executionBotId: null } });
  expect(cleared).toMatchObject({ ok: true });
  expect(cleared).not.toHaveProperty("task.executionBotId");
  const oldClient = await queue.put(app("legacy-client"), { draft: true, task: { cwd: projectA.path, prompt: "旧アプリ" } });
  expect(oldClient).toMatchObject({ ok: true });
  expect(oldClient).not.toHaveProperty("task.executionBotId");
});

it("タスクの相談では保存済み実行ボットとタスクの所属を使う", async () => {
  const { bots, bot } = await setupBots();
  const selected = bots.save({ name: "B", authority: "propose", execution: { method: "claude" } });
  const ownTask = task("own", { status: "draft", executionBotId: selected.id, missionId: "release", missionName: "公開準備",
    cwd: `${projectA.path}/subdirectory`, reviewNote: "確認済み" });
  const unassignedTask = task("unassigned", { status: "draft", executionBotId: selected.id, project: projectB, cwd: projectB.path });
  const legacyTask = task("legacy", { status: "draft" });
  const queue = await open({ tailiiBots: bots, store: taskMemoryStore([ownTask, unassignedTask, legacyTask], {
    ...defaultTaskSettings(), projectOverrides: [{ projectPath: projectA.path, tailiiBotId: bot.id }],
  }) });

  const executionContext = queue.executionBotConversationContext(ownTask.id);
  expect(executionContext?.scopes.map(({ kind }) => kind)).toEqual(["main", "project", "projectMission", "task"]);
  expect(executionContext).toMatchObject({ ownerAtStart: false, missionName: "公開準備", taskTitle: ownTask.title });
  expect(queue.botConversationContext(projectA.path, ownTask.id, "unrelated")).toEqual({
    assignedBotId: bot.id, missionName: "公開準備", taskTitle: ownTask.title,
    context: { botId: selected.id, scopes: executionContext?.scopes, cwd: ownTask.cwd, reviewNote: ownTask.reviewNote },
  });
  expect(queue.botConversationContext(projectB.path, unassignedTask.id)).toMatchObject({ context: { botId: selected.id } });
  expect(queue.botConversationContext(projectB.path, ownTask.id)).not.toHaveProperty("context");
  expect(queue.botConversationContext(projectA.path, "missing")).not.toHaveProperty("context");
  expect(queue.botConversationContext(projectA.path, legacyTask.id, "release").context?.scopes.map(({ kind }) => kind))
    .toEqual(["main", "project", "task"]);
  expect(queue.botConversationContext(projectA.path, legacyTask.id)).toMatchObject({ assignedBotId: bot.id, context: { botId: bot.id } });
  expect(queue.botConversationContext(projectA.path, undefined, "release")).toEqual({
    assignedBotId: bot.id, missionName: "公開準備", context: expect.objectContaining({ botId: bot.id }),
  });
  expect(queue.botConversationContext(projectA.path)).toEqual({ assignedBotId: bot.id });
  expect(queue.botConversationContext(projectB.path)).toEqual({});
  bots.delete(selected.id);
  expect(queue.botConversationContext(projectA.path, ownTask.id)).not.toHaveProperty("context");
});

it("プロジェクトなしの旧予定は通常リストへ表示でき、再保存後は選んだボットの通常タスクを作る", async () => {
  const { bots, bot, temp } = await setupBots();
  const selected = bots.save({ name: "B", authority: "delegate", execution: { method: "claude" } });
  const store = new TaskStore({ dir: join(temp, "tasks") });
  let now = new Date(2026, 0, 1, 8, 59).getTime();
  const clock = { ...systemTaskClock, now: () => now };
  const rule = { frequency: "daily" as const, hour: 9, minute: 0 };
  const queue = await open({ store, tailiiBots: bots, clock });
  const original = await queue.putSchedule(app("legacy"), { schedule: { tailiiBotId: bot.id, prompt: "確認", rule, missed: "skip" } });
  expect(original).toMatchObject({ ok: true });
  if (!original.ok) throw new Error(original.error);
  const { scheduleId } = original;
  expect(await queue.putSchedule(app("old-editor"), { scheduleId, schedule: { enabled: false } }))
    .toMatchObject({ ok: true, schedule: { enabled: false, tailiiBotId: bot.id, projectless: true } });
  expect(await queue.putSchedule(app("old-editor-resume"), { scheduleId, schedule: { enabled: true } }))
    .toMatchObject({ ok: true, schedule: { enabled: true, tailiiBotId: bot.id, projectless: true } });
  const [staleLegacy] = await store.readBotSchedules(bots.root, bot.id);
  expect(await queue.list(app("old-list"))).toMatchObject({ ok: true, schedules: [] });
  expect(await queue.list(app("new-list"), undefined, undefined, undefined, { supportsTaskExecutionBot: true }))
    .toMatchObject({ ok: true, supportsTaskExecutionBot: true, schedules: [{ id: scheduleId, projectless: true, tailiiBotId: bot.id }] });
  expect(await queue.putSchedule(app("missing-cwd"), { scheduleId, schedule: { executionBotId: selected.id } }))
    .toEqual({ ok: false, error: "invalid_cwd" });
  const converted = await queue.putSchedule(app("convert"), { scheduleId, schedule: {
    cwd: projectA.path, executionBotId: selected.id, execution: { method: "claude", permissionMode: "acceptEdits" },
  } });
  expect(converted).toMatchObject({ ok: true, scheduleId, schedule: { rule, missed: "skip",
    nextAtMs: original.schedule?.nextAtMs, executionBotId: selected.id, execution: { permissionMode: "acceptEdits" } } });
  expect(converted).not.toHaveProperty("schedule.tailiiBotId");
  expect(converted).not.toHaveProperty("schedule.projectless");
  expect(await store.readBotSchedules(bots.root, bot.id)).toEqual([]);
  expect(await queue.list(app("project-list"), projectA.path)).toMatchObject({ ok: true, schedules: [{ id: scheduleId }] });
  queue.beginShutdown();
  await queue.finishShutdown(50);
  // 移動先の保存後、旧ファイルを消す前にホストが停止した状態を再現する。
  await store.writeBotSchedules(bots.root, bot.id, [staleLegacy!]);
  now += 60_000;
  const runTailiiBot = vi.fn();
  await open({ store, tailiiBots: bots, clock, runTailiiBot });
  expect(await store.readBotSchedules(bots.root, bot.id)).toEqual([]);
  await vi.waitFor(async () => expect((await store.readTasks())[0]).toMatchObject({
    scheduleId, executionBotId: selected.id, execution: { method: "claude", permissionMode: "acceptEdits" },
  }));
  expect(runTailiiBot).not.toHaveBeenCalled();
});

it("旧予定は bot を削除した後も停止でき、再開と編集は拒否する", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const queue = await open({ store, tailiiBots: bots });
  const result = await queue.putSchedule(app("legacy"), { schedule: {
    tailiiBotId: bot.id, prompt: "確認", rule: { frequency: "daily", hour: 9, minute: 0 },
  } });
  if (!result.ok) throw new Error(result.error);
  const { scheduleId } = result;
  bots.delete(bot.id);
  expect(await queue.putSchedule(app("stop"), { scheduleId, schedule: { enabled: false } }))
    .toMatchObject({ ok: true, schedule: { enabled: false, disabledReason: "bot_unassigned" } });
  expect(await queue.putSchedule(app("resume"), { scheduleId, schedule: { enabled: true } }))
    .toEqual({ ok: false, error: "bot_not_found" });
  expect(await queue.putSchedule(app("edit"), { scheduleId, schedule: { enabled: false, prompt: "編集" } }))
    .toEqual({ ok: false, error: "bot_not_found" });
});

it.each(["移行時", "起動時"])("%sに旧ファイルを掃除できなくても、削除まで移行先を採用する", async (failure) => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  const clock = { ...systemTaskClock, now: () => new Date(2026, 0, 1, 8, 59).getTime() };
  const oldQueue = await open({ store, tailiiBots: bots, clock });
  const original = await oldQueue.putSchedule(app("legacy"), { schedule: {
    tailiiBotId: bot.id, prompt: "確認", rule: { frequency: "daily", hour: 9, minute: 0 },
  } });
  if (!original.ok) throw new Error(original.error);
  const [staleLegacy] = await store.readBotSchedules(bots.root, bot.id);
  const cleanupWrite = vi.spyOn(store, "writeBotSchedules");
  const failCleanup = () => cleanupWrite.mockRejectedValue(new Error("旧ファイルの書き込み失敗"));
  if (failure === "移行時") failCleanup();
  expect(await oldQueue.putSchedule(app("convert"), { scheduleId: original.scheduleId, schedule: {
    cwd: projectA.path, executionBotId: bot.id,
  } })).toMatchObject({ ok: true });
  let queue = oldQueue;
  if (failure === "起動時") {
    oldQueue.beginShutdown();
    await oldQueue.finishShutdown(50);
    await store.writeBotSchedules(bots.root, bot.id, [staleLegacy!]);
    failCleanup();
    queue = await open({ store, tailiiBots: bots, clock });
  }
  expect(await store.readBotSchedules(bots.root, bot.id)).toMatchObject([{ id: original.scheduleId }]);
  expect(await queue.list(app("legacy-list"), undefined, bot.id)).toMatchObject({ ok: true, schedules: [] });
  expect(await queue.putSchedule(app("edit"), { scheduleId: original.scheduleId, schedule: { title: "編集" } }))
    .toMatchObject({ ok: true, schedule: { title: "編集", executionBotId: bot.id } });
  expect(await queue.removeSchedule(app("blocked-delete"), original.scheduleId)).toEqual({ ok: false, error: "storage_failed" });
  expect(await store.readSchedules()).toMatchObject([{ id: original.scheduleId, title: "編集" }]);
  cleanupWrite.mockRestore();
  expect(await queue.removeSchedule(app("delete"), original.scheduleId)).toMatchObject({ ok: true });
  expect(await store.readSchedules()).toEqual([]);
  expect(await store.readBotSchedules(bots.root, bot.id)).toEqual([]);
});

it("実行中の旧予定を移行すると、その回を中止して次回の通常タスクの時刻を保つ", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  let now = new Date(2026, 0, 1, 8, 59).getTime();
  const clock = { ...systemTaskClock, now: () => now };
  const oldQueue = await open({ store, tailiiBots: bots, clock });
  const original = await oldQueue.putSchedule(app("legacy"), { schedule: {
    tailiiBotId: bot.id, prompt: "確認", rule: { frequency: "daily", hour: 9, minute: 0 },
  } });
  if (!original.ok) throw new Error(original.error);
  oldQueue.beginShutdown();
  await oldQueue.finishShutdown(50);

  now += 60_000;
  const runTailiiBot = vi.fn<NonNullable<Parameters<typeof TaskQueue.open>[0]["runTailiiBot"]>>(
    ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true })),
  );
  const queue = await open({ store, tailiiBots: bots, clock, runTailiiBot });
  await vi.waitFor(() => expect(runTailiiBot).toHaveBeenCalledOnce());
  const [running] = await store.readBotSchedules(bots.root, bot.id);
  expect(running).toMatchObject({ activeBotOccurrenceMs: now, lastResult: { kind: "queued" } });

  const converted = await queue.putSchedule(app("convert"), { scheduleId: original.scheduleId, schedule: {
    cwd: projectA.path, executionBotId: bot.id,
  } });
  expect(converted).toMatchObject({ ok: true, schedule: { executionBotId: bot.id, nextAtMs: running!.nextAtMs,
    lastResult: { kind: "cancelled", atMs: now } } });
  expect(runTailiiBot.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(await store.readBotSchedules(bots.root, bot.id)).toEqual([]);
  expect((await store.readSchedules())[0]?.activeBotOccurrenceMs).toBeUndefined();
  expect(bots.notices(0)).toEqual([]);
});

it("保存済みのプロジェクト付き bot の予定をプロジェクトのフォルダで実行する", async () => {
  const { bots, bot, temp } = await setupBots();
  const store = new TaskStore({ dir: join(temp, "tasks") });
  let now = new Date(2026, 0, 1, 8, 59).getTime();
  const clock = { ...systemTaskClock, now: () => now };
  const runTailiiBot = vi.fn<typeof runTailiiBotOnce>().mockResolvedValue({
    kind: "success", text: '{"message":"以前の結果"}',
    structured: {
      message: "確認しました。", mission: null,
      proposals: [{ key: "follow-up", cwd: null, title: "続き", prompt: "確認する", after: [], priority: "medium", kind: null }],
    },
  });
  const queue = await open({ store, tailiiBots: bots, clock, runTailiiBot });
  expect(await queue.setSettings(app("assign"), { assignment: { projectPath: projectA.path, botId: bot.id } }))
    .toMatchObject({ ok: true });
  expect(await queue.putSchedule(app("schedule"), { schedule: {
    cwd: projectA.path, tailiiBotId: bot.id, title: "朝の確認", prompt: "プロジェクトを確認",
    rule: { frequency: "daily", hour: 9, minute: 0 },
  } })).toMatchObject({ ok: true });
  queue.beginShutdown();
  await queue.finishShutdown(50);

  now = new Date(2026, 0, 1, 9, 0).getTime();
  await open({ store, tailiiBots: bots, clock, runTailiiBot });
  await vi.waitFor(async () => expect(await store.readSchedules()).toMatchObject([{ lastResult: { kind: "completed" } }]));
  expect(runTailiiBot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: projectA.path }));
  const { instructions, prompt, schema } = runTailiiBot.mock.calls[0]![0];
  expect(instructions).toContain("プロジェクトを確認");
  expect(prompt).not.toContain("プロジェクトを確認");
  expect(schema).toMatchObject({ required: expect.arrayContaining(["message", "proposals", "mission"]) });
  expect(await store.readTasks()).toMatchObject([{ title: "続き", status: "draft", project: projectA }]);
  expect(bots.notices(0)).toMatchObject([{ kind: "schedule", body: "確認しました。" }]);
});

it("ほかの bot に聞くときは会話のプロジェクトのフォルダを渡す", async () => {
  const { bots, bot } = await setupBots();
  const runTailiiBot = vi.fn(async () => ({ kind: "success" as const, text: "確認しました。" }));
  const queue = await open({ store: taskMemoryStore([]), tailiiBots: bots, runTailiiBot });

  expect(await queue.runBotRequest(bot.id, "プロジェクトを確認", projectA.path))
    .toEqual({ kind: "success", text: "確認しました。" });
  expect(await queue.runBotRequest(bot.id, "全体を確認")).toEqual({ kind: "success", text: "確認しました。" });
  expect(runTailiiBot).toHaveBeenNthCalledWith(1, expect.objectContaining({
    cwd: projectA.path, instructions: expect.stringContaining("独立した短い回答"),
    prompt: expect.stringContaining("プロジェクトを確認"), schema: undefined,
  }));
  expect(runTailiiBot).toHaveBeenNthCalledWith(2, expect.objectContaining({ cwd: undefined }));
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
