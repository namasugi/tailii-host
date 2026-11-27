import { describe, expect, it } from "vitest";
import { AutomaticCapacity, CAPACITY_SETTLE_MS, type AdmissionSample, type AutomaticSlots } from "../src/tasks/admission.js";
import { macSwapPercent } from "../src/tasks/hostCapacity.js";
import { countTaskSlots, selectNextTask, taskSlotsForProject, type SlotUsage, type TaskStartSwitches } from "../src/tasks/scheduler.js";
import { transitionTask } from "../src/tasks/state.js";
import { defaultTaskSettings, type Task, type TaskSettings } from "../src/tasks/types.js";
import { projectA, projectB, task } from "./taskFixtures.js";

const nowMs = 1_000_000;
const noManual: SlotUsage = { total: 0, byProject: new Map() };

function select(tasks: Task[], patch: Partial<TaskSettings> = {}, manual = noManual, switches: Partial<TaskStartSwitches> = {},
  admission?: AdmissionSample, automatic?: AutomaticSlots, claudeWaits?: number[]) {
  const settings = { ...defaultTaskSettings(), ...patch };
  return selectNextTask({
    tasks, settings, nowMs, usage: { tasks: countTaskSlots(tasks, settings, nowMs), manual },
    switches: { pauseFile: false, hostReplacing: false, ...switches },
    admission, automatic, claudeWaits,
  });
}

describe("新規開始の歯止め", () => {
  const work = task("仕事", { startNow: true });
  const codex = task("Codex", { execution: { method: "codex", permissionMode: "default" } });
  const api = task("API", { startNow: true, execution: {
    method: "claude_api", model: "model", permissionMode: "default", budget: { turnUsd: 1, conversationUsd: 3, maxTurns: 5 },
  } });
  const reset = nowMs + 100;

  it("制限中の定額プランの新規開始を見送り、ほかの経路を選ぶ", () => {
    const sleeping = task("前のタスク", { status: "deferred", reason: { code: "usage_limit", values: { atMs: reset } } });
    expect(select([work, sleeping, codex]).next).toBe(codex);
    expect(select([work, sleeping]).reasons.get(work.id)).toEqual({ code: "plan_limit_wait", values: { atMs: reset } });
    expect(select([work], {}, noManual, {}, {}, undefined, [reset]).reasons.get(work.id)?.code).toBe("plan_limit_wait");
    expect(select([work], {}, noManual, {}, {}, undefined, [nowMs]).next).toBe(work);
  });

  it("Codex の回復時刻まで実行枠を返し、回復後も停止とプロジェクトの枠を守る", () => {
    const waiting: Task = { ...codex, status: "deferred", sessionName: "session", sessionId: "thread",
      reason: { code: "usage_limit", values: { atMs: reset, estimated: true } } };
    const another = { ...codex, id: "another" };
    expect(select([waiting, another]).reasons.get(another.id)).toEqual({ code: "plan_limit_wait", values: { atMs: reset, estimated: true } });
    expect(countTaskSlots([waiting], defaultTaskSettings(), nowMs).total).toBe(0);
    const due = { ...waiting, reason: { code: "usage_limit", values: { atMs: nowMs } } };
    expect(select([due]).next).toBe(due);
    expect(select([due], { paused: true }).reasons.get(due.id)?.code).toBe("paused");
    expect(select([due, task("active", { status: "running" })]).reasons.get(due.id)?.code).toBe("project_limit");
  });

  it("今すぐ始める操作にも残り割合と日次上限を適用する", () => {
    const patch = { minPlanRemainingPercent: 20, dailyBudgetUsd: 2 };
    const sample = { plans: { claude: [{ remaining: 19, resetAtMs: reset }] }, budget: { usd: 2, resetAtMs: reset } };
    const decision = select([work, api, codex], patch, noManual, {}, sample);
    expect(decision.next).toBe(codex);
    expect(decision.reasons.get(work.id)).toEqual({ code: "plan_reserve", values: { remaining: 19, limit: 20, atMs: reset } });
    expect(decision.reasons.get(api.id)).toEqual({ code: "daily_budget", values: { usd: 2, limit: 2, atMs: reset } });
    const retry = { ...api, pendingDeliveryRecovery: true, launch: {
      phase: "started" as const, generation: 1, name: "api", sendId: "send", promptKind: "initial" as const, inputAtMs: 1,
    } };
    expect(select([retry], patch, noManual, {}, sample).reasons.get(retry.id)?.code).toBe("daily_budget");
    expect(select([api], patch).reasons.get(api.id)?.code).toBe("budget_unavailable");
    expect(select([api], patch, noManual, {}, { budget: { usd: 1, resetAtMs: reset, isCurrent: () => false } })
      .reasons.get(api.id)?.code).toBe("budget_unavailable");
    expect(select([work], patch, noManual, {}, { plans: { claude: [{ remaining: 0, resetAtMs: nowMs }] } }).next).toBe(work);
  });

  it("低電力・ディスク不足は自動だけに効き、今すぐ始める操作もプロジェクトの上限を守る", () => {
    const auto = { limit: 0, reason: "low_power" };
    const pending = task("先", { createWorktree: true });
    const sample = { host: { cpu: 0, diskLow: new Set([pending.project.path]) } };
    expect(select([pending], {}, noManual, {}, {}, auto).reasons.get(pending.id)?.code).toBe("host_capacity");
    expect(select([pending], {}, noManual, {}, sample, { limit: 3, reason: "available" }).reasons.get(pending.id)?.code).toBe("worktree_disk_low");
    const resuming = { ...pending, sessionId: "existing-codex", attempt: 2 };
    expect(select([resuming], {}, noManual, {}, sample, { limit: 3, reason: "available" }).next).toBe(resuming);
    expect(select([work], {}, noManual, {}, sample, auto).next).toBe(work);
    expect(select([work, task("使用中", { status: "running" })], {}, noManual, {}, sample, auto).reasons.get(work.id)?.code).toBe("project_limit");
  });

  it("低負荷の測定が続くと一枠ずつ増やし、高スワップとバッテリー駆動で一枠へ戻す", () => {
    const controller = new AutomaticCapacity();
    const host = { cpu: 0.3, diskLow: new Set<string>() };
    expect(controller.measure(host, 4, 1, nowMs).limit).toBe(1);
    expect(controller.measure(host, 4, 1, nowMs + CAPACITY_SETTLE_MS - 1).limit).toBe(1);
    const added = nowMs + CAPACITY_SETTLE_MS;
    expect(controller.measure(host, 4, 1, added).limit).toBe(2);
    controller.started(added);
    expect(controller.measure(host, 4, 2, added + CAPACITY_SETTLE_MS).limit).toBe(3);
    controller.started(added + CAPACITY_SETTLE_MS);
    expect(controller.measure({ ...host, cpu: 0.75 }, 4, 2, added + CAPACITY_SETTLE_MS + 1).limit).toBe(2);
    expect(controller.measure({ ...host, swapUsed: 91 }, 4, 3, added + CAPACITY_SETTLE_MS).limit).toBe(1);
    expect(controller.measure({ ...host, battery: true, lowPower: true }, 4, 3, added + CAPACITY_SETTLE_MS).limit).toBe(0);
    expect(macSwapPercent("total = 10.00G  used = 9216.00M  free = 1G (encrypted)")).toBe(90);
  });
});

describe("タスクの開始順", () => {
  it("先頭のプロジェクトが満杯でも後ろの別プロジェクトを開始する", () => {
    const active = task("実行中", { status: "running" });
    const first = task("先頭", { priority: "highest" });
    const later = task("後ろ", { project: projectB });
    const result = select([later, first, active]);
    expect(result.next).toBe(later);
    expect(result.reasons.get(first.id)).toEqual({ code: "project_limit", values: { used: 1, limit: 1 } });
    expect(result.reasons.has(later.id)).toBe(false);
  });

  it("優先度、登録順の欄、登録時刻の順で選び、選ばなかった理由も返す", () => {
    const first = task("先", { priority: "high", order: 2, createdAtMs: 2 });
    const later = [
      task("優先度が下", { order: 0, createdAtMs: 0 }),
      task("並びが後", { priority: "high", order: 3, createdAtMs: 0 }),
      task("時刻が後", { priority: "high", order: 2, createdAtMs: 3 }),
    ];
    const tasks = [...later, first];
    const result = select(tasks);
    expect(result.next).toBe(first);
    for (const entry of later) expect(result.reasons.get(entry.id)).toEqual({ code: "queue_order" });
    expect(tasks).toEqual([...later, first]);
  });

  it("依存関係を遡って優先度を繰り上げる", () => {
    const top = task("最後", { priority: "highest", dependsOn: ["中間"] });
    const middle = task("中間", { priority: "low", dependsOn: ["先行"] });
    const prerequisite = task("先行", { priority: "low", order: 9 });
    const unrelated = task("別件", { priority: "high" });
    const result = select([top, middle, prerequisite, unrelated]);
    expect(result.next).toBe(prerequisite);
    expect(result.reasons.get(top.id)).toEqual({ code: "dependency_wait", values: { taskId: middle.id, title: middle.title } });
    expect(prerequisite.priority).toBe("low");
  });

  it("自己確認を通すまで後続を待たせ、通したら既読前でも開始する", () => {
    const active = task("先行", { status: "running", confirmation: "self" });
    const review = transitionTask(active, { type: "complete" }, nowMs)!;
    const dependent = task("後続", { dependsOn: [active.id] });
    expect(select([review, dependent]).reasons.get(dependent.id)?.code).toBe("dependency_wait");
    expect(select([review, task("独立した作業")], { yieldAttentionSlots: false }).next?.id).toBe("独立した作業");
    const approved = transitionTask(review, { type: "approve" }, nowMs)!;
    expect(select([approved, dependent]).next).toBe(dependent);
  });

  it.each(["failed", "cancelled"] as const)("先行が %s のときは別の依存先の完了を待たず失敗を示す", (status) => {
    const active = task("実行中", { status: "running" });
    const failed = task("停止", { title: "先行の題名", status });
    const dependent = task("後続", { dependsOn: [active.id, "見つからない先行", failed.id] });
    expect(select([active, failed, dependent]).reasons.get(dependent.id)).toEqual({
      code: "dependency_failed", values: { taskId: failed.id, title: failed.title },
    });
  });

  it("見つからない依存先や既存の輪があっても別件を選べる", () => {
    const missing = task("参照切れ", { dependsOn: ["不明"] });
    const cycleA = task("輪の一方", { dependsOn: ["輪の他方"] });
    const cycleB = task("輪の他方", { dependsOn: ["輪の一方"] });
    const other = task("別件");
    const result = select([missing, cycleA, cycleB, other]);
    expect(result.next).toBe(other);
    expect(result.reasons.get(missing.id)).toEqual({ code: "dependency_missing", values: { taskId: "不明" } });
  });

  it("開始時刻ちょうどから選べる", () => {
    const future = task("未来", { notBeforeMs: nowMs + 1 });
    const due = task("時刻どおり", { notBeforeMs: nowMs });
    const result = select([future, due]);
    expect(result.next).toBe(due);
    expect(result.reasons.get(future.id)).toEqual({ code: "not_before", values: { atMs: nowMs + 1 } });
  });

  it("再試行の時刻ちょうどから枠と優先度の判定に戻る", () => {
    const due = task("再試行", {
      status: "deferred", reason: { code: "retry_wait", values: { retry: 1, limit: 3, atMs: nowMs } },
    });
    const future = task("再試行待ち", {
      status: "deferred", reason: { code: "retry_wait", values: { retry: 1, limit: 3, atMs: nowMs + 1 } },
    });
    const held = task("保留", { status: "deferred", reason: { code: "held" } });
    const result = select([future, due, held, task("下書き", { status: "draft" })]);
    expect(result.next).toBe(due);
    expect(result.reasons.get(future.id)).toEqual(future.reason);
    expect(result.reasons.get(held.id)).toEqual(held.reason);
    expect(result.reasons.has("下書き")).toBe(false);
  });

  it("再試行待ちがある実行方法だけ、新規開始を見送り、理由に再試行の時刻を載せる", () => {
    const retry = task("障害", { status: "deferred", attempt: 1, reason: { code: "retry_wait", values: { atMs: nowMs + 100 } } });
    const same = task("同じ方法", { priority: "highest", startNow: true });
    const other = task("別の方法", { execution: { method: "codex", permissionMode: "default" } });
    const result = select([same, other, retry]);
    expect(result.next).toBe(other);
    expect(result.reasons.get(same.id)).toEqual({ code: "execution_retry_wait", values: { method: "claude", atMs: nowMs + 100 } });
  });
});

describe("枠と停止", () => {
  it("同じ排他タグをプロジェクト横断で待たせ、今すぐ始めるでも追い越さない", () => {
    const owner = task("使用中", { status: "starting", exclusiveTag: "simulator" });
    const blocked = task("同じタグ", { project: projectB, priority: "highest", startNow: true, exclusiveTag: "simulator" });
    const other = task("別のタグ", { project: projectB, exclusiveTag: "device" });
    const result = select([owner, blocked, other]);
    expect(result.next).toBe(other);
    expect(result.reasons.get(blocked.id)).toEqual({ code: "exclusive_tag", values: { tag: "simulator" } });
    expect(select([{ ...owner, status: "completed" }, blocked, other]).next).toBe(blocked);
  });

  it("実行枠を譲った会話も途中で再開できる間はタグを保持する", () => {
    const waiter = task("待機", { exclusiveTag: "simulator" });
    const owner = task("使用中", { exclusiveTag: "simulator" });
    const attention = { ...owner, status: "attention", attention: { code: "question", sinceMs: 0 } } as const;
    const usage = { ...owner, status: "deferred", reason: { code: "usage_limit" } } as const;
    const review = { ...attention, attention: { code: "self_review", sinceMs: 0 } } as const;
    for (const holder of [attention, usage]) {
      expect(countTaskSlots([holder], defaultTaskSettings(), nowMs).total).toBe(0);
      expect(select([holder, waiter]).reasons.get(waiter.id)?.code).toBe("exclusive_tag");
    }
    expect(select([review, waiter]).next).toBe(waiter);
    expect(select([{ ...owner, status: "deferred", reason: { code: "held" } }, waiter]).next).toBe(waiter);
  });

  it("中止後に複数の同タグタスクを再試行しても旧送信分で相互待ちしない", () => {
    const cancelled = ["first", "second"].map((id) => {
      const recovering = task(id, { exclusiveTag: "device", pendingDeliveryRecovery: true,
        launch: { phase: "started", generation: 1, name: id, sendId: id, promptKind: "initial", inputAtMs: 1 } });
      return transitionTask(recovering, { type: "cancel" }, nowMs)!;
    });
    expect(cancelled.every((entry) => entry.pendingDeliveryRecovery === undefined)).toBe(true);
    const queued = cancelled.map((entry) => transitionTask(entry, { type: "retry" }, nowMs)!);
    expect(select(queued).next?.id).toBe("first");
    expect(select(queued).reasons.get("second")?.code).toBe("queue_order");
  });

  it("起動中と実行中を数え、要対応は応答なしから 10 分で枠を譲る", () => {
    const tasks = [
      task("起動中", { status: "starting" }),
      task("実行中", { status: "running" }),
      task("要対応", { status: "attention", project: projectB, attention: { code: "question", sinceMs: nowMs - 600_000 } }),
      task("完了", { status: "completed" }),
    ];
    const settings = defaultTaskSettings();
    expect(countTaskSlots(tasks, settings, nowMs - 1)).toEqual({ total: 3, byProject: new Map([[projectA.path, 2], [projectB.path, 1]]) });
    expect(countTaskSlots(tasks, settings, nowMs)).toEqual({ total: 2, byProject: new Map([[projectA.path, 2]]) });
    expect(countTaskSlots(tasks, { ...settings, yieldAttentionSlots: false }, nowMs).total).toBe(3);
    expect(countTaskSlots(tasks, { ...settings, attentionTimeoutMs: 600_001 }, nowMs).total).toBe(3);
    expect(countTaskSlots([task("情報のない要対応", { status: "attention" })], settings, nowMs).total).toBe(1);
  });

  it("応答したタスクが枠に戻った結果、使用数が上限を超えてもそのまま返す", () => {
    const active = task("再開済み", { status: "running" });
    const started = task("先に開始", { status: "starting" });
    const settings = { ...defaultTaskSettings(), globalLimit: 1 };
    const usage = { tasks: countTaskSlots([active, started], settings, nowMs), manual: noManual };
    expect(taskSlotsForProject(projectA, usage, settings)).toEqual({ global: { used: 2, limit: 1 }, project: { used: 2, limit: 1 } });
  });

  it("手で始めた処理中の件数を全体とプロジェクトに足し、設定で除外できる", () => {
    const waiting = task("候補");
    const manual = { total: 1, byProject: new Map([[projectA.path, 1]]) };
    expect(select([waiting], {}, manual).reasons.get(waiting.id)?.code).toBe("project_limit");
    expect(select([waiting], { countManualSessions: false }, manual).next).toBe(waiting);
    expect(select([waiting], { globalLimit: 1 }, { total: 1, byProject: new Map([[projectB.path, 1]]) }).reasons.get(waiting.id))
      .toEqual({ code: "global_limit", values: { used: 1, limit: 1 } });
  });

  it("git の上限はプロジェクトから上書きでき、git 以外は常に 1 枠", () => {
    const projectOverrides = [{ projectPath: projectA.path, limit: 3 }];
    const settings = { ...defaultTaskSettings(), projectOverrides, defaultProjectLimit: 2 };
    const usage = { tasks: noManual, manual: noManual };
    expect(taskSlotsForProject(projectA, usage, settings).project.limit).toBe(3);
    expect(taskSlotsForProject(projectB, usage, settings).project.limit).toBe(2);
    expect(taskSlotsForProject({ ...projectA, kind: "directory" }, usage, settings).project.limit).toBe(1);
  });

  it("今すぐ始める操作は全体上限と開始時刻だけを飛ばす", () => {
    const candidate = task("候補", { startNow: true, notBeforeMs: nowMs + 1 });
    const manual = { total: 3, byProject: new Map([[projectB.path, 3]]) };
    expect(select([candidate], {}, manual).next).toBe(candidate);
    expect(select([candidate], {}, { total: 3, byProject: new Map([[projectA.path, 3]]) }).reasons.get(candidate.id)?.code)
      .toBe("project_limit");
    expect(select([{ ...candidate, dependsOn: ["先"] }, task("先", { status: "draft" })]).reasons.get(candidate.id)?.code)
      .toBe("dependency_wait");
    expect(select([candidate], { paused: true }).reasons.get(candidate.id)?.code).toBe("paused");
    expect(select([candidate], {}, noManual, { pauseFile: true }).reasons.get(candidate.id)?.code).toBe("paused");
    expect(select([candidate], {}, noManual, { hostReplacing: true }).reasons.get(candidate.id)?.code).toBe("host_replacing");
  });
});
