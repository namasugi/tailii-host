import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskQueue, type TaskQueueOptions } from "../src/tasks/queue.js";
import { systemTaskClock, type TaskConversationPort } from "../src/tasks/driver.js";
import { TaskStore } from "../src/tasks/store.js";
import { nextTaskScheduleMs, planTaskSchedules } from "../src/tasks/schedules.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import type { StoredTaskSchedule, TaskSchedulePatch } from "../src/tasks/scheduleTypes.js";
import type { TaskNoticeState } from "../src/tasks/notifications.js";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectA, projectB, task, taskMemoryStore } from "./taskFixtures.js";

const start = new Date(2026, 0, 1, 8, 59, 50).getTime();
const daily = { frequency: "daily", hour: 9, minute: 0 } as const;
const dayMs = 86_400_000;
const context = (requestId: string) => ({ origin: "app" as const, requestId });
const queues = new Set<TaskQueue>();

function scheduleStore() {
  const memory = Object.assign(taskMemoryStore(), {
    schedules: [] as StoredTaskSchedule[],
    notices: null as TaskNoticeState | null,
    failSchedules: false,
    async readSchedules() { return structuredClone(memory.schedules); },
    async writeSchedules(next: readonly StoredTaskSchedule[]) {
      if (memory.failSchedules) throw new Error("予定保存失敗");
      memory.schedules = structuredClone([...next]);
    },
    async readNoticeState() { return structuredClone(memory.notices); },
    async writeNoticeState(next: TaskNoticeState) { memory.notices = structuredClone(next); },
  });
  return memory;
}

async function open(store: ReturnType<typeof scheduleStore>, options: Partial<TaskQueueOptions> = {}) {
  const queue = await TaskQueue.open({
    store, log: () => {}, clock: { ...systemTaskClock, now: () => Date.now() },
    resolveProject: async (cwd) => cwd === projectB.path ? projectB : projectA,
    ...options,
  });
  queues.add(queue);
  return queue;
}

async function close(queue: TaskQueue) {
  queue.beginShutdown();
  await queue.finishShutdown(10);
  queues.delete(queue);
}

async function put(queue: TaskQueue, requestId: string, fields: TaskSchedulePatch = {}) {
  const result = await queue.putSchedule(context(requestId), {
    schedule: { cwd: projectA.path, prompt: "調査する", rule: daily, ...fields },
  });
  expect(result.ok).toBe(true);
  if (!result.ok || result.schedule === undefined) throw new Error("予定を登録できない");
  return result.schedule;
}

beforeEach(() => { vi.useFakeTimers({ now: start }); });
afterEach(async () => {
  for (const queue of queues) await close(queue);
  vi.useRealTimers();
});

describe("タスク管理の繰り返し予定", () => {
  it("平日・日曜・月末の次回時刻をホストの暦で求める", () => {
    const at = (year: number, month: number, day: number, hour = 9) => new Date(year, month - 1, day, hour).getTime();
    expect(nextTaskScheduleMs({ ...daily, frequency: "weekdays" }, at(2026, 1, 2))).toBe(at(2026, 1, 5));
    expect(nextTaskScheduleMs({ ...daily, frequency: "weekly", weekday: 7 }, at(2026, 1, 2))).toBe(at(2026, 1, 4));
    expect(nextTaskScheduleMs({ ...daily, frequency: "monthly", day: 31 }, at(2026, 1, 31))).toBe(at(2026, 3, 31));
  });

  it("夏時間で存在しない時刻を飛ばし、時刻が戻る日は最初の一致だけを使う", () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const rule = { ...daily, hour: 2, minute: 30 };
      expect(nextTaskScheduleMs(rule, Date.parse("2026-03-08T00:00:00-05:00")))
        .toBe(Date.parse("2026-03-09T02:30:00-04:00"));
      const repeated = { ...daily, hour: 1, minute: 30 };
      const first = Date.parse("2026-11-01T01:30:00-04:00");
      expect(nextTaskScheduleMs(repeated, Date.parse("2026-11-01T00:00:00-04:00"))).toBe(first);
      expect(nextTaskScheduleMs(repeated, first)).toBe(Date.parse("2026-11-02T01:30:00-05:00"));
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("ワイヤーの両バージョンで曜日範囲と部分変更を扱い、内部の追跡情報を出さない", async () => {
    const store = scheduleStore();
    const queue = await open(store);
    const schedule = await put(queue, "put");
    for (const v of [1, 2]) {
      const request = { v, type: "task_schedule_put", id: "patch", scheduleId: schedule.id,
        schedule: { title: null, enabled: false, rule: { frequency: "weekly", hour: 13, minute: 40, weekday: 7 } } };
      expect(decodeControlMessage(JSON.stringify(request))).toEqual(request);
      expect(() => decodeControlMessage(JSON.stringify({ ...request, schedule: { rule: { ...request.schedule.rule, weekday: 0 } } }))).toThrow("weekday");
      const list = await queue.list(context("list"), projectA.path);
      const response = { v, type: "task_list_response", id: "list", ...list };
      const wire = encodeControlMessage(decodeControlMessage(JSON.stringify(response)));
      expect(JSON.parse(wire)).toMatchObject({ schedules: [schedule], scheduleTimeZone: expect.any(String) });
      expect(wire).not.toContain("putRequests");
      expect(wire).not.toContain('"timeZone"');
    }
  });

  it("依頼の再送をまとめ、別プロジェクトに公開せず、実行設定を選び直すまで維持する", async () => {
    const store = scheduleStore();
    const queue = await open(store);
    const execution = { method: "codex", permissionMode: "default", model: "first", codexSandbox: "read-only" } as const;
    await queue.setSettings(context("settings"), { presets: [{ id: "p", name: "Preset", execution }], defaultPresetId: "p" });
    const schedule = await put(queue, "put");
    expect(await put(queue, "put", { prompt: "再送" })).toEqual(schedule);
    expect(store.schedules).toHaveLength(1);
    expect(await queue.list(context("other"), projectB.path)).toMatchObject({ schedules: [] });
    expect(await queue.list(context("all"))).toMatchObject({ schedules: [] });
    expect(queue.hasWork).toBe(true);
    const changed = { ...execution, model: "changed", codexSandbox: "workspace-write" } as const;
    await queue.setSettings(context("change-preset"), { presets: [{ id: "p", name: "Preset", execution: changed }] });
    expect(await queue.putSchedule(context("title"), { scheduleId: schedule.id, schedule: { title: "新題名" } }))
      .toMatchObject({ schedule: { title: "新題名", execution, presetId: "p", nextAtMs: schedule.nextAtMs } });
    expect(await queue.putSchedule(context("execution"), { scheduleId: schedule.id, schedule: { presetId: "p" } }))
      .toMatchObject({ schedule: { execution: changed } });
    const legacyExecution = { method: "codex", permissionMode: "default", model: "legacy-edit" } as const;
    expect(await queue.putSchedule(context("schedule-legacy"), { scheduleId: schedule.id, schedule: { execution: legacyExecution } }))
      .toMatchObject({ schedule: { execution: { ...legacyExecution, codexSandbox: "workspace-write" } } });
    const cleared = await queue.putSchedule(context("schedule-clear"), { scheduleId: schedule.id,
      schedule: { execution: legacyExecution, supportsTaskCodexSandbox: true } });
    expect(cleared).toMatchObject({ ok: true, schedule: { execution: legacyExecution } });
    if (cleared.ok) expect(cleared.schedule.execution).not.toHaveProperty("codexSandbox");
    expect(await queue.removeSchedule(context("remove"), schedule.id)).toEqual({ ok: true, scheduleId: schedule.id });
    expect(queue.hasWork).toBe(false);
  });

  it("停止中も予定は待機へ登録し、保留された回と重なる次回を飛ばす", async () => {
    const store = scheduleStore();
    store.setPaused(true);
    const startTask = vi.fn<TaskConversationPort["start"]>(async () => ({ kind: "started" }));
    const queue = await open(store, { conversations: { start: startTask, stop: async () => true } });
    const schedule = await put(queue, "put");
    await vi.advanceTimersByTimeAsync(10_005);
    expect(startTask).not.toHaveBeenCalled();
    expect(store.tasks).toEqual([expect.objectContaining({
      scheduleId: schedule.id, scheduleOccurrenceMs: schedule.nextAtMs, dependsOn: [], status: "queued",
    })]);
    await queue.action(context("hold"), store.tasks[0]!.id, "hold");
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(store.tasks).toHaveLength(1);
    expect(store.schedules[0]?.lastResult?.kind).toBe("skipped_overlap");
    expect(await queue.removeSchedule(context("remove"), schedule.id)).toMatchObject({ ok: true });
    expect(store.tasks).toHaveLength(1);
  });

  it("下書きに戻した回は次の回を止めないが、待機の回は重なりとして飛ばす", async () => {
    const store = scheduleStore();
    store.setPaused(true);
    const queue = await open(store);
    const schedule = await put(queue, "put");
    await vi.advanceTimersByTimeAsync(10_005);
    const [occurrence] = store.tasks;
    const stored = store.schedules;
    const due = stored[0]!.nextAtMs!;
    const draft = { ...occurrence!, status: "draft" as const, attempt: 1 };
    const settings = { ...defaultTaskSettings(), projectOverrides: [{ projectPath: occurrence!.project.path, reviewCards: true }] };
    expect(planTaskSchedules(stored, [draft], settings, due).tasks)
      .toEqual([expect.objectContaining({ scheduleId: schedule.id, scheduleOccurrenceMs: due, status: "queued", reviewCards: true })]);
    const waiting = planTaskSchedules(stored, [occurrence!], defaultTaskSettings(), due);
    expect(waiting.tasks).toEqual([]);
    expect(waiting.schedules[0]?.lastResult?.kind).toBe("skipped_overlap");
  });

  it("予定の各回に、その回を作る時点のプロジェクトの完了確認を当てる", async () => {
    const store = scheduleStore();
    store.setPaused(true);
    const queue = await open(store);
    const schedule = await put(queue, "put", { kind: "feature" });
    await queue.setSettings(context("new-confirmation"), {
      projectConfirmation: { projectPath: projectA.path, confirmation: "self" },
    });
    await vi.advanceTimersByTimeAsync(10_005);
    expect(store.tasks).toMatchObject([{ scheduleId: schedule.id, confirmation: "self" }]);
  });

  it("繰り返し予定は登録時のワークツリー設定を編集後と次の回にも引き継ぐ", async () => {
    const store = scheduleStore();
    store.setPaused(true);
    const queue = await open(store);
    expect(await queue.setSettings(context("on"), { defaultWorktreeMode: "on" })).toMatchObject({ ok: true });
    const schedule = await put(queue, "use-default");
    expect(schedule.createWorktree).toBe(true);
    expect((await put(queue, "use-kind", { kind: "investigate", enabled: false })).createWorktree).toBe(false);
    expect((await put(queue, "use-explicit", { kind: "investigate", createWorktree: true, enabled: false })).createWorktree).toBe(true);

    expect(await queue.setSettings(context("off"), { defaultWorktreeMode: "off" })).toMatchObject({ ok: true });
    expect((await put(queue, "new-default", { enabled: false })).createWorktree).toBe(false);
    expect(await queue.putSchedule(context("edit"), { scheduleId: schedule.id, schedule: { title: "変更" } }))
      .toMatchObject({ ok: true, schedule: { createWorktree: true } });
    await vi.advanceTimersByTimeAsync(10_005);
    expect(store.tasks).toMatchObject([{ scheduleId: schedule.id, createWorktree: true }]);
  });

  it("保存から復元した繰り返しの回がタグを引き継ぎ、別プロジェクトの使用終了を待つ", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tailii-schedule-tag-"));
    try {
      const disk = new TaskStore({ dir: directory });
      const store = scheduleStore();
      const first = await open(store);
      const schedule = await put(first, "put", { exclusiveTag: " simulator " });
      await close(first);
      const owner = task("owner", { status: "running", attempt: 1, project: projectB, cwd: projectB.path,
        exclusiveTag: "simulator" });
      await disk.writeSchedules(store.schedules);
      await disk.writeTasks([owner]);
      store.schedules = await disk.readSchedules();
      store.tasks = await disk.readTasks();
      expect(store.schedules[0]?.exclusiveTag).toBe("simulator");
      const startTask = vi.fn<TaskConversationPort["start"]>(async () => ({ kind: "started" }));
      const queue = await open(store, {
        conversations: { start: startTask, stop: async () => true } });
      await vi.advanceTimersByTimeAsync(10_005);
      expect(startTask).not.toHaveBeenCalled();
      expect(await queue.list(context("list"), projectA.path)).toMatchObject({ tasks: [{
        scheduleId: schedule.id, exclusiveTag: "simulator", status: "queued", reason: { code: "exclusive_tag" },
      }] });
      await queue.applySessionEvent(owner.id, owner.attempt, { type: "complete" });
      await vi.advanceTimersByTimeAsync(10);
      expect(startTask).toHaveBeenCalledOnce();
      const cleared = await queue.putSchedule(context("clear"), { scheduleId: schedule.id, schedule: { exclusiveTag: null } });
      expect(cleared).toMatchObject({ ok: true });
      expect(cleared).not.toHaveProperty("schedule.exclusiveTag");
      await close(queue);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("長期停止後は1回だけ登録し、飛ばす設定は次回へ進める", async () => {
    const store = scheduleStore();
    const queue = await open(store);
    const run = await put(queue, "run");
    await put(queue, "skip", { missed: "skip" });
    await close(queue);
    vi.setSystemTime(start + 5 * dayMs + 80_000);
    await open(store);
    await vi.advanceTimersByTimeAsync(2);
    expect(store.tasks).toEqual([expect.objectContaining({ scheduleId: run.id })]);
    expect(store.schedules.map((entry) => entry.lastResult?.kind)).toEqual(["queued", "skipped_missed"]);
    expect(store.schedules.every((entry) => entry.nextAtMs! > Date.now())).toBe(true);
  });

  it("ホストのタイムゾーンを変えて再起動すると新しい現地時刻で実行する", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      vi.setSystemTime(Date.parse("2026-01-01T08:59:50+09:00"));
      const store = scheduleStore();
      const queue = await open(store);
      const schedule = await put(queue, "put");
      expect(schedule.nextAtMs).toBe(Date.parse("2026-01-01T09:00:00+09:00"));
      await close(queue);

      process.env.TZ = "Europe/Paris";
      const restarted = await open(store);
      await vi.advanceTimersByTimeAsync(10_005);
      expect(store.tasks).toEqual([]);
      const nextAtMs = Date.parse("2026-01-01T09:00:00+01:00");
      expect(await restarted.list(context("list"), projectA.path)).toMatchObject({
        scheduleTimeZone: "Europe/Paris", schedules: [{ id: schedule.id, nextAtMs }],
      });
      await vi.advanceTimersByTimeAsync(nextAtMs - Date.now() + 5);
      expect(store.tasks).toEqual([expect.objectContaining({ scheduleId: schedule.id, scheduleOccurrenceMs: nextAtMs })]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("タスクを保存した直後の予定保存失敗を、再起動後に同じ回として復元する", async () => {
    const store = scheduleStore();
    const queue = await open(store);
    const schedule = await put(queue, "put");
    store.failSchedules = true;
    await vi.advanceTimersByTimeAsync(10_005);
    expect(store.schedules[0]?.nextAtMs).toBe(schedule.nextAtMs);
    expect(store.tasks).toHaveLength(1);
    const taskId = store.tasks[0]!.id;
    await close(queue);
    store.failSchedules = false;
    await open(store);
    await vi.advanceTimersByTimeAsync(2);
    expect(store.tasks.map((entry) => entry.id)).toEqual([taskId]);
    expect(store.schedules[0]).toMatchObject({ nextAtMs: schedule.nextAtMs! + dayMs, lastResult: { kind: "queued", taskId } });
  });

  it("失敗が3回続くと1通だけ知らせて停止し、手動で再開できる", async () => {
    const store = scheduleStore();
    const send = vi.fn();
    const conversations: TaskConversationPort = {
      start: async () => ({ kind: "failed", disposition: "permanent", code: "auth" }), stop: async () => true,
    };
    const options = { conversations, notifications: { store, send } };
    const queue = await open(store, options);
    const schedule = await put(queue, "put");
    await vi.advanceTimersByTimeAsync(10_005 + 2 * dayMs);
    expect(store.tasks.filter((entry) => entry.status === "failed")).toHaveLength(3);
    expect(store.schedules[0]).toMatchObject({ enabled: false, disabledReason: "consecutive_failures", consecutiveFailures: 3,
      lastResult: { kind: "failed" } });
    expect(store.schedules[0]?.nextAtMs).toBeUndefined();
    expect(queue.hasWork).toBe(false);
    const notices = () => send.mock.calls.filter(([event]) => event.taskReason === "schedule_stopped");
    expect(notices()).toEqual([[expect.objectContaining({ id: store.tasks[2]!.id })]]);
    expect(notices()[0]?.[0].stillValid?.()).toBe(true);
    expect(store.notices?.announcedScheduleStops).toEqual([store.tasks[2]!.id]);
    expect(await queue.putSchedule(context("enable"), { scheduleId: schedule.id, schedule: { enabled: true } }))
      .toMatchObject({ schedule: { enabled: true, consecutiveFailures: 0 } });
    expect(queue.hasWork).toBe(true);
    expect(notices()[0]?.[0].stillValid?.()).toBe(false);
    expect(store.schedules[0]?.failureStopTaskId).toBeUndefined();
    await close(queue);
    expect((await open(store, options)).hasWork).toBe(true);
    expect(notices()).toHaveLength(1);
  });

  it("成功と中止は失敗の連続数を解消する", async () => {
    const store = scheduleStore();
    const startTask = vi.fn<TaskConversationPort["start"]>()
      .mockResolvedValueOnce({ kind: "failed", disposition: "permanent", code: "auth" })
      .mockResolvedValueOnce({ kind: "started" })
      .mockResolvedValueOnce({ kind: "failed", disposition: "permanent", code: "auth" })
      .mockResolvedValueOnce({ kind: "started" });
    const queue = await open(store, { conversations: { start: startTask, stop: async () => true } });
    await put(queue, "put");
    await vi.advanceTimersByTimeAsync(10_005);
    expect(store.schedules[0]?.consecutiveFailures).toBe(1);
    await vi.advanceTimersByTimeAsync(dayMs);
    const successful = store.tasks[1]!;
    await queue.applySessionEvent(successful.id, successful.attempt, { type: "complete" });
    expect(store.schedules[0]).toMatchObject({ consecutiveFailures: 0, lastResult: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(store.schedules[0]?.consecutiveFailures).toBe(1);
    await vi.advanceTimersByTimeAsync(dayMs);
    await queue.action(context("cancel"), store.tasks[3]!.id, "cancel");
    expect(store.schedules[0]).toMatchObject({ consecutiveFailures: 0, lastResult: { kind: "cancelled" } });
  });

  it.each(["ultra", "persistent", "future-effort"])("Codex 工数 %s の予定を 0600 で保存し、編集と次回起動で保持する", async (effort) => {
    const directory = await mkdtemp(join(tmpdir(), "tailii-schedules-"));
    try {
      const disk = new TaskStore({ dir: directory });
      const store = scheduleStore();
      const queue = await open(store);
      const execution = { method: "codex", permissionMode: "default", effort } as const;
      const schedule = await put(queue, "put", { execution });
      await disk.writeSchedules(store.schedules);
      const restored = await disk.readSchedules();
      expect(restored).toMatchObject([{ ...schedule, execution }]);
      expect((await stat(join(directory, "schedules.json"))).mode & 0o777).toBe(0o600);
      expect(await disk.readTasks()).toEqual([]);
      await close(queue);
      store.schedules = restored;
      const reopened = await open(store);
      expect(await reopened.putSchedule(context("edit"), { scheduleId: schedule.id, schedule: { title: "編集" } }))
        .toMatchObject({ ok: true, schedule: { title: "編集", execution } });
      const next = store.schedules[0]?.nextAtMs;
      expect(next).toBeDefined();
      expect(planTaskSchedules(store.schedules, [], defaultTaskSettings(), next!).tasks).toMatchObject([{ execution }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
