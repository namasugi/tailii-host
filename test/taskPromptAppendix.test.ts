import { afterEach, describe, expect, it } from "vitest";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { decodeTaskSettings, describeTask, summarizeTask } from "../src/protocol/taskValues.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { planTaskSchedules, prepareTaskSchedule } from "../src/tasks/schedules.js";
import { composeTaskPrompt, taskInstructions } from "../src/tasks/text.js";
import {
  defaultTaskPromptAppendixSettings, defaultTaskSettings, STANDARD_TASK_PROMPT_TEMPLATE, type TaskOperationContext, type TaskSettings,
} from "../src/tasks/types.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const context = (requestId: string, origin: TaskOperationContext["origin"] = "app"): TaskOperationContext => ({ origin, requestId });
const standard = STANDARD_TASK_PROMPT_TEMPLATE;
const putTask = { cwd: projectA.path, prompt: "通知を直す" };

function settingsWith(appendToNewTasks: boolean): TaskSettings {
  return { ...defaultTaskSettings(), promptAppendix: {
    templates: [standard, { id: "report", name: "報告", text: "結果だけ報告" }], defaultTemplateId: standard.id, appendToNewTasks,
  } };
}

async function open(settings: TaskSettings = defaultTaskSettings()) {
  let id = 0;
  const store = taskMemoryStore([], settings);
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

describe("指示文の末尾に付ける文言", () => {
  it("本文の後ろに空行を挟んで足し、空の本文・空の文言・同じ文言で終わる本文には足さない", () => {
    expect(standard.text.startsWith("実装後、私に聞かずに次まで進めてください。\n1. ")).toBe(true);
    expect(composeTaskPrompt("直す \n\n", { text: " 最後にコミット\n" })).toBe("直す\n\n最後にコミット");
    expect(composeTaskPrompt("直す", undefined)).toBe("直す");
    expect(composeTaskPrompt("直す", { text: " " })).toBe("直す");
    expect(composeTaskPrompt(" \n", { text: "最後にコミット" })).toBe(" \n");
    expect(composeTaskPrompt("最後にコミット", { text: "最後にコミット" })).toBe("最後にコミット");
    expect(composeTaskPrompt("直す\n\n最後にコミット", { text: "最後にコミット" })).toBe("直す\n\n最後にコミット");
    expect(composeTaskPrompt("直して最後にコミット", { text: "最後にコミット" })).toBe("直して最後にコミット\n\n最後にコミット");
    expect(taskInstructions(task("a", { prompt: "直す", promptAppendix: { text: "報告する" } }))).toBe("直す\n\n報告する");
  });

  it("既定では新しいタスクに付けず、設定をオンにすると指定の無い新規に規定メッセージを写す", async () => {
    const { queue, store } = await open();
    const list = await queue.list(context("list"), projectA.path);
    expect(list).toMatchObject({ ok: true, settings: { promptAppendix: defaultTaskPromptAppendixSettings() } });
    expect(await queue.put(context("plain"), { task: putTask })).toMatchObject({ ok: true });
    expect(store.tasks[0]?.promptAppendix).toBeUndefined();

    const enabled = await queue.setSettings(context("on"), { promptAppendix: settingsWith(true).promptAppendix! });
    expect(enabled).toMatchObject({ ok: true, settings: { promptAppendix: { appendToNewTasks: true } } });
    for (const origin of ["app", "command", "manager"] as const) {
      const saved = await queue.put(context(`default-${origin}`, origin), { task: putTask });
      expect(saved).toMatchObject({ ok: true, task: { promptAppendix: { text: standard.text, templateId: standard.id } } });
    }
    // 登録後にテンプレートを変えても、登録済みのタスクの写しは変わらない。
    await queue.setSettings(context("edit-template"), { promptAppendix: {
      templates: [{ ...standard, text: "書き換えた文言" }], defaultTemplateId: standard.id, appendToNewTasks: true,
    } });
    expect(store.tasks[1]?.promptAppendix?.text).toBe(standard.text);
    expect(describeTask(store.tasks[1]!)).toMatchObject({ prompt: "通知を直す", promptAppendix: { text: standard.text } });
    expect(summarizeTask(store.tasks[1]!)).toMatchObject({ promptPreview: "通知を直す", promptAppendix: { templateId: standard.id } });
  });

  it("テンプレートの選択・その場の文言・付けない指定・編集での保持と解除", async () => {
    const { queue, store } = await open(settingsWith(true));
    expect(await queue.put(context("template"), { task: { ...putTask, promptAppendix: { templateId: "report" } } }))
      .toMatchObject({ ok: true, task: { promptAppendix: { text: "結果だけ報告", templateId: "report" } } });
    expect(await queue.put(context("text"), { task: { ...putTask, promptAppendix: { text: "このタスクだけ", templateId: "report" } } }))
      .toMatchObject({ ok: true, task: { promptAppendix: { text: "このタスクだけ", templateId: "report" } } });
    const none = await queue.put(context("none"), { task: { ...putTask, promptAppendix: null } });
    expect(none).toMatchObject({ ok: true });
    expect(none).not.toHaveProperty("task.promptAppendix");
    expect(await queue.put(context("missing"), { task: { ...putTask, promptAppendix: { templateId: "gone" } } }))
      .toEqual({ ok: false, error: "prompt_template_not_found" });

    expect(await queue.put(context("keep"), { taskId: "q-1", task: { title: "題名だけ変える" } }))
      .toMatchObject({ ok: true, task: { promptAppendix: { text: "結果だけ報告" } } });
    const cleared = await queue.put(context("clear"), { taskId: "q-1", task: { promptAppendix: null } });
    expect(cleared).not.toHaveProperty("task.promptAppendix");
    expect(store.tasks[0]?.promptAppendix).toBeUndefined();
    // 付けないで登録したものは、編集で省略しても規定メッセージを足さない。
    expect(await queue.put(context("still-none"), { taskId: "q-3", task: { title: "変更" } })).not.toHaveProperty("task.promptAppendix");
  });

  it("本文が空の下書きにも写しを残し、本文を書いて登録したときに足す", async () => {
    const { queue, store } = await open(settingsWith(true));
    expect(await queue.put(context("draft"), { draft: true, task: { cwd: projectA.path, prompt: "" } }))
      .toMatchObject({ ok: true, task: { status: "draft", promptAppendix: { templateId: standard.id } } });
    expect(await queue.put(context("register"), { taskId: "q-1", draft: false, task: { prompt: "あとで書いた" } }))
      .toMatchObject({ ok: true, task: { status: "queued" } });
    expect(taskInstructions(store.tasks[0]!)).toBe(`あとで書いた\n\n${standard.text}`);
  });

  it("壊れた設定を断る", async () => {
    const { queue } = await open();
    const base = defaultTaskPromptAppendixSettings();
    for (const promptAppendix of [
      { ...base, defaultTemplateId: "missing" },
      { ...base, templates: [standard, standard] },
      { ...base, templates: [{ id: "a", name: " ", text: "本文" }], defaultTemplateId: null },
      { ...base, templates: [{ id: "a", name: "名前", text: "あ".repeat(4_001) }], defaultTemplateId: null },
    ]) {
      expect(await queue.setSettings(context(JSON.stringify(promptAppendix).slice(0, 40)), { promptAppendix }))
        .toEqual({ ok: false, error: "invalid_settings" });
    }
    const trimmed = await queue.setSettings(context("trim"), { promptAppendix: {
      templates: [{ id: "a", name: " 報告 ", text: " 結果だけ\n" }], defaultTemplateId: null, appendToNewTasks: true,
    } });
    expect(trimmed).toMatchObject({ ok: true, settings: { promptAppendix: { templates: [{ id: "a", name: "報告", text: "結果だけ" }] } } });
    // 規定が無ければ、オンでも何も付けない。
    expect(await queue.put(context("no-default"), { task: putTask })).not.toHaveProperty("task.promptAppendix");
  });

  it("繰り返し予定は写しを保存し、編集で省略すれば保ち、各回のタスクへ引き継ぐ", () => {
    const settings = settingsWith(true);
    const base = { id: "s", context: context("schedule"), project: projectA, cwd: projectA.path, settings, nowMs: 0 };
    const created = prepareTaskSchedule({ ...base, fields: { prompt: "定期確認", rule: { frequency: "daily", hour: 9, minute: 0 } } });
    if (!created.ok) throw new Error(created.error);
    expect(created.schedule.promptAppendix).toEqual({ text: standard.text, templateId: standard.id });

    const none = prepareTaskSchedule({ ...base, previous: created.schedule, fields: { promptAppendix: null } });
    if (!none.ok) throw new Error(none.error);
    expect(none.schedule.promptAppendix).toBeUndefined();
    const keptNone = prepareTaskSchedule({ ...base, previous: none.schedule, fields: { title: "題名" } });
    if (!keptNone.ok) throw new Error(keptNone.error);
    expect(keptNone.schedule.promptAppendix).toBeUndefined();
    const report = prepareTaskSchedule({ ...base, previous: none.schedule, fields: { promptAppendix: { templateId: "report" } } });
    if (!report.ok) throw new Error(report.error);
    const kept = prepareTaskSchedule({ ...base, previous: report.schedule, fields: { title: "題名" } });
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.schedule.promptAppendix).toEqual({ text: "結果だけ報告", templateId: "report" });

    const due = { ...kept.schedule, nextAtMs: 1 };
    const planned = planTaskSchedules([due, { ...keptNone.schedule, id: "plain", nextAtMs: 1 }], [], settings, 2);
    expect(planned.tasks.map((entry) => entry.promptAppendix)).toEqual([{ text: "結果だけ報告", templateId: "report" }, undefined]);
  });

  it("ワイヤーで付けない指定を保ち、旧 hub の設定に既定値を補わない", () => {
    const put = decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "a", task: { prompt: "直す", promptAppendix: null } }));
    expect(JSON.parse(encodeControlMessage(put))).toMatchObject({ task: { promptAppendix: null } });
    const chosen = decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "b",
      task: { prompt: "直す", promptAppendix: { text: " 足す ", templateId: "report", future: 1 } } }));
    expect(chosen).toMatchObject({ task: { promptAppendix: { text: "足す", templateId: "report" } } });
    expect(() => decodeControlMessage(JSON.stringify({ v: 1, type: "task_put", id: "c", task: { promptAppendix: {} } })))
      .toThrow("missing-field: promptAppendix");
    const schedule = decodeControlMessage(JSON.stringify({ v: 1, type: "task_schedule_put", id: "d", schedule: { promptAppendix: null } }));
    expect(schedule).toMatchObject({ schedule: { promptAppendix: null } });

    const { promptAppendix: _omitted, ...older } = defaultTaskSettings();
    expect(decodeTaskSettings(older)).not.toHaveProperty("promptAppendix");
    expect(decodeTaskSettings(defaultTaskSettings()).promptAppendix).toEqual(defaultTaskPromptAppendixSettings());
  });
});
