import { afterEach, describe, expect, it } from "vitest";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { compareEndedNewestFirst, pageTaskList, TASK_LIST_ENDED_MAX, TASK_LIST_SINCE_MAX } from "../src/tasks/listPage.js";
import { TaskQueue } from "../src/tasks/queue.js";
import type { Task } from "../src/tasks/types.js";
import { projectA, projectB, task, taskMemoryStore } from "./taskFixtures.js";

const queues: TaskQueue[] = [];
const app = (requestId: string) => ({ origin: "app" as const, requestId });
const base = Date.now() - 60_000;

afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
});

/** `count` 件の終わったタスク。i が大きいほど新しい。3 件ごとに同じ時刻を持たせ、id で並びを決める。 */
function endedRows(count: number, prefix = "e"): Task[] {
  const statuses = ["completed", "acknowledged", "failed", "cancelled"] as const;
  return Array.from({ length: count }, (_, i) => task(`${prefix}-${String(i).padStart(4, "0")}`, {
    status: statuses[i % statuses.length], endedAtMs: base + Math.floor(i / 3) * 1000,
  }));
}

async function open(tasks: Task[]) {
  const queue = await TaskQueue.open({
    store: taskMemoryStore(tasks),
    resolveProject: async (cwd) => cwd.startsWith(projectB.path) ? projectB : projectA,
  });
  queues.push(queue);
  return queue;
}

describe("一覧の終わったタスクの区切り", () => {
  it("目印も件数も無い要求には、並びを変えずに全件を返す", () => {
    const rows = [task("draft", { status: "draft" }), ...endedRows(80)];
    const page = pageTaskList(rows);
    expect(page.tasks.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
    expect(page).toMatchObject({ endedTotal: 80, endedHasMore: false });
  });

  it("終わっていない行は全件、終わった行は新しい順（同時刻は id の降順）に件数まで返す", () => {
    const legacy = task("legacy", { status: "completed", createdAtMs: base + 100_000 });
    const rows = [task("draft", { status: "draft" }), ...endedRows(10), legacy, task("running", { status: "running" })];
    const page = pageTaskList(rows, { endedLimit: 4 });
    expect(page.tasks.map(({ id }) => id)).toEqual(["draft", "running", "legacy", "e-0009", "e-0008", "e-0007"]);
    expect(page).toMatchObject({ endedTotal: 11, endedHasMore: true });
    expect(pageTaskList(rows, { endedLimit: 11 }).endedHasMore).toBe(false);
  });

  it("目印より古い行だけを返し、間に増減があっても重複も抜けも出ない", () => {
    let rows = endedRows(30);
    const seen: string[] = [];
    let cursor: { endedAtMs: number; id: string } | undefined;
    for (let round = 0; ; round++) {
      const page = pageTaskList(rows, { endedLimit: 7, ...(cursor === undefined ? {} : { endedBefore: cursor }) });
      expect(page.tasks.every((row) => cursor === undefined || compareEndedNewestFirst(row, { ...cursor, status: "completed", createdAtMs: 0 }) > 0)).toBe(true);
      seen.push(...page.tasks.map(({ id }) => id));
      if (round === 0) {
        // 読み終えた範囲より新しい行が増えても、読み終えた範囲の行が消えても、続きはずれない。
        rows = [...rows.filter(({ id }) => id !== "e-0027"), ...endedRows(2, "new").map((row) => ({ ...row, endedAtMs: base + 999_000 }))];
      }
      if (!page.endedHasMore) break;
      const last = page.tasks.at(-1)!;
      cursor = { endedAtMs: last.endedAtMs ?? last.createdAtMs, id: last.id };
    }
    const expected = endedRows(30).sort(compareEndedNewestFirst).map(({ id }) => id);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("取り直しの目印以上を返し、新しく終わった行の分だけ増えて読み込み済みの末尾は残す", () => {
    const rows = [task("running", { status: "running" }), ...endedRows(120)];
    const tail = endedRows(120).sort(compareEndedNewestFirst)[59]!;
    const since = { endedAtMs: tail.endedAtMs!, id: tail.id };
    const page = pageTaskList(rows, { endedSince: since });
    expect(page.tasks).toHaveLength(61);
    expect(page.tasks.at(-1)?.id).toBe(tail.id);
    expect(page.endedHasMore).toBe(true);
    // 実行中が終わっても末尾は押し出されず、終わった 1 件だけ増える。取り直しを重ねても膨らまない。
    const finished = [{ ...rows[0]!, status: "completed" as const, endedAtMs: base + 999_000 }, ...rows.slice(1)];
    const after = pageTaskList(finished, { endedSince: since, endedLimit: TASK_LIST_ENDED_MAX });
    expect(after.tasks.map(({ id }) => id)).toEqual(["running", ...page.tasks.slice(1).map(({ id }) => id)]);
    expect(pageTaskList(finished, { endedSince: since }).tasks).toHaveLength(61);
    // 末尾の行が片付けられても、それより新しい行は欠けない。
    const archived = finished.filter(({ id }) => id !== tail.id);
    expect(pageTaskList(archived, { endedSince: since }).tasks).toHaveLength(60);
  });

  it("件数は 1 から上限までに収める", () => {
    const rows = endedRows(TASK_LIST_ENDED_MAX + 20);
    expect(pageTaskList(rows, { endedLimit: 10_000 }).tasks).toHaveLength(TASK_LIST_ENDED_MAX);
    expect(pageTaskList(rows, { endedBefore: { endedAtMs: Number.MAX_SAFE_INTEGER, id: "z" } }).tasks).toHaveLength(50);
    // 取り直し（endedSince）は読み込み済みの範囲をまとめて返すので、上限は大きい。
    const deep = endedRows(TASK_LIST_SINCE_MAX + 10);
    const oldest = deep.sort(compareEndedNewestFirst)[799]!;
    expect(pageTaskList(deep, { endedSince: { endedAtMs: oldest.endedAtMs!, id: oldest.id }, endedLimit: 100_000 }).tasks).toHaveLength(800);
    expect(pageTaskList(deep, { endedSince: { endedAtMs: 0, id: "" } }).tasks).toHaveLength(TASK_LIST_SINCE_MAX);
  });
});

describe("タスク管理の一覧の区切り", () => {
  it("件数を送る要求には終わったタスクを区切り、総数・続き・能力の印を返す", async () => {
    const queue = await open([task("draft", { status: "draft" }), task("other", { status: "completed", endedAtMs: base, project: projectB, cwd: projectB.path }),
      ...endedRows(120)]);
    const first = await queue.list(app("first"), projectA.path, undefined, undefined, { endedLimit: 50 });
    if (!first.ok) throw new Error(first.error);
    expect(first).toMatchObject({ supportsTaskListPaging: true, endedTotal: 120, endedHasMore: true });
    expect(first.tasks).toHaveLength(51);
    expect(first.tasks[0]?.id).toBe("draft");
    expect(first.tasks[1]?.id).toBe("e-0119");

    const last = first.tasks.at(-1)!;
    const more = await queue.list(app("more"), projectA.path, undefined, undefined,
      { endedLimit: 50, endedBefore: { endedAtMs: last.endedAtMs!, id: last.id } });
    if (!more.ok) throw new Error(more.error);
    expect(more.tasks.map(({ id }) => id)).toEqual(endedRows(120).sort(compareEndedNewestFirst).slice(50, 100).map(({ id }) => id));
    expect(more).toMatchObject({ endedTotal: 120, endedHasMore: true });
    expect("schedules" in more || "missions" in more).toBe(false);

    // 取り直しは読み込み済みの件数をまとめて頼む。縮まない。
    const reload = await queue.list(app("reload"), projectA.path, undefined, undefined, { endedLimit: 100 });
    if (!reload.ok) throw new Error(reload.error);
    expect(reload.tasks.filter(({ status }) => status !== "draft").map(({ id }) => id))
      .toEqual([...first.tasks.slice(1), ...more.tasks].map(({ id }) => id));
    expect(reload.endedHasMore).toBe(true);
  });

  it("件数を送らない要求（古いアプリ）には今どおり全件を返す", async () => {
    const queue = await open([task("draft", { status: "draft" }), ...endedRows(80)]);
    const result = await queue.list(app("legacy"), projectA.path);
    if (!result.ok) throw new Error(result.error);
    expect(result.tasks).toHaveLength(81);
    expect(result).toMatchObject({ supportsTaskListPaging: true, endedTotal: 80, endedHasMore: false });
  });

  it("一覧要求の区切りの欄を読み書きし、件数の 0 は受け付けない", () => {
    const line = JSON.stringify({ cwd: "/work/a", endedBefore: { endedAtMs: 5, id: "t" }, endedLimit: 50, id: "r", type: "task_list_request", v: 1 });
    const since = JSON.stringify({ cwd: "/work/a", endedLimit: 500, endedSince: { endedAtMs: 5, id: "t" }, id: "r", type: "task_list_request", v: 1 });
    expect(encodeControlMessage(decodeControlMessage(since))).toBe(since);
    expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    expect(() => decodeControlMessage(JSON.stringify({ endedLimit: 0, id: "r", type: "task_list_request", v: 1 }))).toThrow();
    expect(() => decodeControlMessage(JSON.stringify({ endedBefore: { endedAtMs: 1 }, id: "r", type: "task_list_request", v: 1 }))).toThrow();
  });
});
