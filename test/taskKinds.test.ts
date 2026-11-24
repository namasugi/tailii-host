import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { decodeTaskSettings, summarizeTask } from "../src/protocol/taskValues.js";
import { parseBotProposal } from "../src/tasks/missions.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { managerProposals, reviewJob } from "../src/tasks/reviews.js";
import { planTaskSchedules, prepareTaskSchedule } from "../src/tasks/schedules.js";
import { TaskStore } from "../src/tasks/store.js";
import { taskInstructions } from "../src/tasks/text.js";
import {
  DEFAULT_TASK_KIND_INSTRUCTIONS, defaultTaskKindSettings, defaultTaskSettings, STANDARD_TASK_PROMPT_TEMPLATE, TASK_KINDS,
  type TaskKindSettings, type TaskOperationContext, type TaskSettings,
} from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const context = (requestId: string, origin: TaskOperationContext["origin"] = "app"): TaskOperationContext => ({ origin, requestId });
const standard = STANDARD_TASK_PROMPT_TEMPLATE;
const putTask = { cwd: projectA.path, prompt: "接続が切れる原因を探す" };
const codex = { id: "codex", name: "Codex", execution: { method: "codex" as const, permissionMode: "acceptEdits" as const } };
const cheap = { id: "cheap", name: "安い", execution: { method: "claude" as const, model: "haiku", permissionMode: "default" as const } };

function kinds(change: (entry: TaskKindSettings) => TaskKindSettings = (entry) => entry): TaskKindSettings[] {
  return defaultTaskKindSettings().map(change);
}

function settings(fields: Partial<TaskSettings> = {}): TaskSettings {
  return {
    ...defaultTaskSettings(), defaultProjectLimit: 2, presets: [codex, cheap], defaultPresetId: "codex",
    promptAppendix: { templates: [standard, { id: "report", name: "報告", text: "結果だけ報告" }], defaultTemplateId: standard.id, appendToNewTasks: true },
    ...fields,
  };
}

async function open(initial: TaskSettings = settings()) {
  let id = 0;
  const store = taskMemoryStore([], initial);
  const queue = await TaskQueue.open({ store, newId: () => `q-${++id}`, resolveProject: async () => projectA });
  queues.push(queue);
  return { queue, store };
}

afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
});

describe("タスクの種別", () => {
  it("7 つの種別の初期値を設定に載せる", async () => {
    expect(defaultTaskKindSettings().map(({ id }) => id)).toEqual([...TASK_KINDS]);
    expect(defaultTaskKindSettings()).toEqual([
      { id: "feature", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.feature },
      { id: "fix", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.fix },
      { id: "improve", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.improve },
      { id: "cleanup", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.cleanup, confirmation: "self" },
      { id: "investigate", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.investigate, appendixTemplateId: null, createWorktree: false, codexSandbox: "read-only" },
      { id: "design", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.design, appendixTemplateId: null },
      { id: "upstream", instruction: DEFAULT_TASK_KIND_INSTRUCTIONS.upstream },
    ]);
    const { queue } = await open(defaultTaskSettings());
    expect(await queue.list(context("list"), projectA.path)).toMatchObject({ ok: true, settings: { kinds: defaultTaskKindSettings() } });
  });

  it("新規の調査は、要求に無い欄だけを種別の既定で埋め、種別の指示を写す", async () => {
    const { queue, store } = await open();
    const saved = await queue.put(context("investigate"), { task: { ...putTask, kind: "investigate" } });
    expect(saved).toMatchObject({ ok: true, task: {
      kind: "investigate", kindInstruction: DEFAULT_TASK_KIND_INSTRUCTIONS.investigate, createWorktree: false,
      execution: { method: "codex", codexSandbox: "read-only" },
    } });
    expect(saved).not.toHaveProperty("task.promptAppendix");
    expect(taskInstructions(store.tasks[0]!)).toBe(`${putTask.prompt}\n\n${DEFAULT_TASK_KIND_INSTRUCTIONS.investigate}`);

    // 利用者が選んだ欄（「Codex 設定を使用」を含む）は種別で上書きしない。
    const chosen = await queue.put(context("chosen"), { task: { ...putTask, kind: "investigate", createWorktree: true,
      execution: { method: "codex", permissionMode: "acceptEdits" }, promptAppendix: { templateId: "report" }, kindInstruction: " このタスクだけ " } });
    expect(chosen).toMatchObject({ ok: true, task: { createWorktree: true, promptAppendix: { text: "結果だけ報告" }, kindInstruction: "このタスクだけ" } });
    expect(store.tasks[1]!.execution).toEqual({ method: "codex", permissionMode: "acceptEdits" });
    expect(taskInstructions(store.tasks[1]!)).toBe(`${putTask.prompt}\n\nこのタスクだけ\n\n結果だけ報告`);

    const none = await queue.put(context("no-instruction"), { task: { ...putTask, kind: "fix", kindInstruction: null } });
    expect(none).toMatchObject({ ok: true, task: { kind: "fix", promptAppendix: { templateId: standard.id } } });
    expect(none).not.toHaveProperty("task.kindInstruction");
    // 種別なしは今と同じ動き。
    const plain = await queue.put(context("plain"), { task: putTask });
    expect(plain).toMatchObject({ ok: true, task: { createWorktree: true, promptAppendix: { templateId: standard.id } } });
    expect(plain).not.toHaveProperty("task.kind");
  });

  it("整理は確認を自分にし、種別のプリセットをプロジェクトの既定より先に当てる", async () => {
    const { queue } = await open(settings({
      projectOverrides: [{ projectPath: projectA.path, defaultPresetId: "codex" }],
      kinds: kinds((entry) => entry.id === "cleanup" ? { ...entry, presetId: "cheap" } : entry),
    }));
    expect(await queue.put(context("cleanup"), { task: { ...putTask, kind: "cleanup" } }))
      .toMatchObject({ ok: true, task: { confirmation: "self", execution: { method: "claude", model: "haiku" } } });
    expect(await queue.put(context("explicit"), { task: { ...putTask, kind: "cleanup", confirmation: "none", presetId: "codex" } }))
      .toMatchObject({ ok: true, task: { confirmation: "none", execution: { method: "codex" } } });
    expect(await queue.put(context("feature"), { task: { ...putTask, kind: "feature" } }))
      .toMatchObject({ ok: true, task: { confirmation: "none", execution: { method: "codex" } } });
  });

  it("git でない作業フォルダでは種別のワークツリーを使わない", async () => {
    let id = 0;
    const store = taskMemoryStore([], settings({ kinds: kinds((entry) => ({ ...entry, createWorktree: true })) }));
    const queue = await TaskQueue.open({ store, newId: () => `d-${++id}`, resolveProject: async () => ({ path: "/notes", kind: "directory" }) });
    queues.push(queue);
    expect(await queue.put(context("dir"), { task: { cwd: "/notes", prompt: "まとめる", kind: "feature" } }))
      .toMatchObject({ ok: true, task: { createWorktree: false } });
  });

  it("編集で種別を変えたときは種別と種別の指示だけを変え、外すと指示も外す", async () => {
    const { queue, store } = await open();
    await queue.put(context("create"), { task: { ...putTask, kind: "investigate" } });
    const before = structuredClone(store.tasks[0]!);
    expect(await queue.put(context("title"), { taskId: "q-1", task: { title: "題名" } }))
      .toMatchObject({ ok: true, task: { kind: "investigate", kindInstruction: DEFAULT_TASK_KIND_INSTRUCTIONS.investigate } });
    const changed = await queue.put(context("to-fix"), { taskId: "q-1", task: { kind: "fix" } });
    expect(changed).toMatchObject({ ok: true, task: { kind: "fix", kindInstruction: DEFAULT_TASK_KIND_INSTRUCTIONS.fix } });
    const after = store.tasks[0]!;
    expect({ execution: after.execution, createWorktree: after.createWorktree, confirmation: after.confirmation, promptAppendix: after.promptAppendix })
      .toEqual({ execution: before.execution, createWorktree: before.createWorktree, confirmation: before.confirmation, promptAppendix: before.promptAppendix });
    const removed = await queue.put(context("remove"), { taskId: "q-1", task: { kind: null } });
    expect(removed).not.toHaveProperty("task.kind");
    expect(removed).not.toHaveProperty("task.kindInstruction");
    expect(await queue.put(context("orphan"), { taskId: "q-1", task: { kindInstruction: "種別なしの指示" } }))
      .toEqual({ ok: false, error: "invalid_task" });
    expect(await queue.put(context("unknown"), { task: { ...putTask, kind: "chore" as never } })).toEqual({ ok: false, error: "invalid_task" });
  });

  it("設定の変更を検証し、参照の切れた種別を断る", async () => {
    const { queue } = await open();
    const edited = kinds((entry) => entry.id === "design" ? { ...entry, instruction: " 下絵だけ ", presetId: "cheap", appendixTemplateId: "report" } : entry);
    expect(await queue.setSettings(context("ok"), { kinds: edited }))
      .toMatchObject({ ok: true, settings: { kinds: expect.arrayContaining([expect.objectContaining({ id: "design", instruction: "下絵だけ" })]) } });
    for (const [name, patch] of [
      ["short", { kinds: edited.slice(1) }],
      ["duplicate", { kinds: [...edited.slice(1), edited[1]!] }],
      ["unknown", { kinds: [...edited.slice(1), { id: "chore", instruction: "" }] }],
      ["long", { kinds: kinds((entry) => ({ ...entry, instruction: "あ".repeat(4_001) })) }],
      ["template", { kinds: kinds((entry) => ({ ...entry, appendixTemplateId: "gone" })) }],
      ["preset", { kinds: kinds((entry) => ({ ...entry, presetId: "gone" })) }],
      ["delete-preset", { presets: [codex] }],
      ["delete-template", { promptAppendix: { templates: [standard], defaultTemplateId: standard.id, appendToNewTasks: true } }],
    ] as const) {
      expect(await queue.setSettings(context(name), patch as never), name).toEqual({ ok: false, error: "invalid_settings" });
    }
    // 消すときに参照する種別の欄も同じ要求で変えれば受け付ける。
    expect(await queue.setSettings(context("delete-both"), { presets: [codex], kinds: kinds() })).toMatchObject({ ok: true });
    // 空の指示は足さない。
    await queue.setSettings(context("empty"), { kinds: kinds((entry) => ({ ...entry, instruction: "" })) });
    expect(await queue.put(context("empty-put"), { task: { ...putTask, kind: "fix" } })).not.toHaveProperty("task.kindInstruction");
  });

  it("保存済みの設定は、種別が無ければ既定で補い、知らない ID を捨てて足りない ID を補う", async () => {
    const dir = await makeTempDir("tailii-task-kinds-");
    const disk = new TaskStore({ dir, log: () => {} });
    const { kinds: _kinds, ...older } = defaultTaskSettings();
    await writeFile(join(dir, "settings.json"), JSON.stringify(older));
    expect((await disk.readSettings()).kinds).toEqual(defaultTaskKindSettings());
    await writeFile(join(dir, "settings.json"), JSON.stringify({ ...older,
      kinds: [{ id: "fix", instruction: "原因から" }, { id: "future", instruction: "新しい種別" }] }));
    const read = await disk.readSettings();
    expect(read.kinds).toHaveLength(7);
    expect(read.kinds?.find(({ id }) => id === "fix")).toEqual({ id: "fix", instruction: "原因から" });
    expect(read.kinds?.find(({ id }) => id === "investigate")).toEqual(defaultTaskKindSettings()[4]);
  });

  it("繰り返し予定は登録時に既定を当てて写しを保存し、各回のタスクへ引き継ぐ", () => {
    const base = { id: "s", context: context("schedule"), project: projectA, cwd: projectA.path, settings: settings(), nowMs: 0 };
    const created = prepareTaskSchedule({ ...base, fields: { prompt: "毎朝の調査", kind: "investigate", rule: { frequency: "daily", hour: 9, minute: 0 } } });
    if (!created.ok) throw new Error(created.error);
    expect(created.schedule).toMatchObject({ kind: "investigate", kindInstruction: DEFAULT_TASK_KIND_INSTRUCTIONS.investigate,
      createWorktree: false, presetId: "codex", execution: { codexSandbox: "read-only" } });
    expect(created.schedule.promptAppendix).toBeUndefined();

    const kept = prepareTaskSchedule({ ...base, previous: { ...created.schedule, kindInstruction: "書き換えた指示" }, fields: { title: "題名" } });
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.schedule.kindInstruction).toBe("書き換えた指示");
    const changed = prepareTaskSchedule({ ...base, previous: kept.schedule, fields: { kind: "fix" } });
    if (!changed.ok) throw new Error(changed.error);
    expect(changed.schedule).toMatchObject({ kind: "fix", kindInstruction: DEFAULT_TASK_KIND_INSTRUCTIONS.fix, createWorktree: false,
      execution: { codexSandbox: "read-only" } });
    expect(changed.schedule.promptAppendix).toBeUndefined();
    const removed = prepareTaskSchedule({ ...base, previous: changed.schedule, fields: { kind: null } });
    if (!removed.ok) throw new Error(removed.error);
    expect(removed.schedule.kind).toBeUndefined();
    expect(removed.schedule.kindInstruction).toBeUndefined();

    // 各回は予定の写しを使い、後で設定を書き換えても変わらない。
    const later = settings({ kinds: kinds((entry) => ({ ...entry, instruction: "新しい指示" })) });
    const planned = planTaskSchedules([{ ...kept.schedule, nextAtMs: 1 }], [], later, 2);
    expect(planned.tasks[0]).toMatchObject({ kind: "investigate", kindInstruction: "書き換えた指示", createWorktree: false });
  });

  it("確認・検証に種別の名前と指示を渡し、提案の種別を読む（知らない値は種別なし）", () => {
    const target = task("t", { kind: "cleanup", kindInstruction: "見える動きは変えない", status: "attention", result: { replyPreview: "済み" } });
    const job = reviewJob([target], [target], settings({ manager: { enabled: true, authority: "propose", whenUnavailable: "self" } }), 0, "manager");
    const items = JSON.parse(job!.prompt.split("\n").find((line) => line.startsWith("[{"))!) as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ kind: "整理", instructions: "作業してください\n\n見える動きは変えない" });
    const consult = reviewJob([target], [target], settings({ manager: { enabled: true, authority: "propose", whenUnavailable: "self" } }), 0, "manager", "r", "分けて");
    expect(consult!.prompt).toContain("investigate（調査: ");

    const reply = JSON.stringify({ message: "分けました", proposals: [
      { key: "a", title: "調べる", prompt: "原因を調べる", after: [], priority: "medium", kind: "investigate" },
      { key: "b", title: "直す", prompt: "直す", after: ["a"], priority: "high", kind: "chore" },
    ] });
    expect(managerProposals(task("m", { result: { replyText: reply } })).map(({ kind }) => kind)).toEqual(["investigate", undefined]);
    expect(parseBotProposal({ requestId: "r", proposals: [{ key: "a", title: "設計", prompt: "書く", kind: "design" }, { key: "b", title: "x", prompt: "y", kind: 3 }] })
      ?.proposals.map(({ kind }) => kind)).toEqual(["design", undefined]);
  });

  it("送る文は本文・種別の指示・末尾の文言の順で、本文がすでに末尾の文言で終わるときはその前へ入れる", () => {
    expect(taskInstructions({ prompt: "直す\n", kindInstruction: "原因から", promptAppendix: { text: "報告" } })).toBe("直す\n\n原因から\n\n報告");
    expect(taskInstructions({ prompt: "直す\n\n報告", kindInstruction: "原因から", promptAppendix: { text: "報告" } })).toBe("直す\n\n原因から\n\n報告");
    expect(taskInstructions({ prompt: "直す\n\n原因から", kindInstruction: "原因から" })).toBe("直す\n\n原因から");
    expect(taskInstructions({ prompt: " ", kindInstruction: "原因から" })).toBe(" ");
    expect(taskInstructions({ prompt: "報告", kindInstruction: "原因から", promptAppendix: { text: "報告" } })).toBe("報告");
  });

  it("ワイヤーで種別を運び、旧 hub の設定に既定値を補わない", () => {
    const put = decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "a", task: { kind: null, kindInstruction: null } }));
    expect(JSON.parse(encodeControlMessage(put))).toMatchObject({ task: { kind: null, kindInstruction: null } });
    expect(decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "b", task: { kind: "fix", kindInstruction: " 原因から " } })))
      .toMatchObject({ task: { kind: "fix", kindInstruction: "原因から" } });
    expect(() => decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "c", task: { kind: "chore" } }))).toThrow("kind");
    expect(() => decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "d", task: { kindInstruction: " " } }))).toThrow("kindInstruction");
    expect(decodeControlMessage(JSON.stringify({ v: 1, type: "task_schedule_put", id: "e", schedule: { kind: "design" } })))
      .toMatchObject({ schedule: { kind: "design" } });
    expect(summarizeTask(task("s", { kind: "upstream", kindInstruction: "変更履歴から" }))).toMatchObject({ kind: "upstream", kindInstruction: "変更履歴から" });

    const { kinds: _omitted, ...older } = defaultTaskSettings();
    expect(decodeTaskSettings(older)).not.toHaveProperty("kinds");
    expect(decodeTaskSettings(defaultTaskSettings()).kinds).toEqual(defaultTaskKindSettings());
  });
});
