import { describe, expect, it } from "vitest";
import { taskLaunchPlan } from "../src/tasks/conversation.js";
import { findTaskByPutRequest, wouldIntroduceTaskCycle } from "../src/tasks/dependencies.js";
import { planTaskFailure, taskRetryDelayMs } from "../src/tasks/retry.js";
import { canEditTask, checkTaskAction, isUserConversationAttempt, recordTaskReview, transitionTask } from "../src/tasks/state.js";
import { TASK_STATUSES, type TaskStatus } from "../src/tasks/types.js";
import { task } from "./taskFixtures.js";

describe("タスクの状態遷移", () => {
  it.each(["persistent", undefined])("Codex の工数 %s の検証には通常の準備時間と 24 時間の実行時間を割り当てる", (effort) => {
    const verification = task("検証", { reviewKind: "verifier", execution: { method: "codex", permissionMode: "default", effort } });
    const start = { type: "start" } as const;
    expect(transitionTask(verification, start, 100)?.reviewDeadlineMs).toBe(100 + 10 * 60_000 + 24 * 60 * 60_000);
    expect(transitionTask({ ...verification, reviewKind: undefined }, start, 100)?.reviewDeadlineMs).toBeUndefined();
  });
  it("明示した Codex ultra と Claude の既定には通常の検証期限を使う", () => {
    for (const execution of [
      { method: "codex", permissionMode: "default", effort: "ultra" },
      { method: "claude", permissionMode: "default" },
    ] as const) {
      const verification = task("検証", { reviewKind: "verifier", execution });
      expect(transitionTask(verification, { type: "start" }, 100)?.reviewDeadlineMs).toBe(100 + 10 * 60_000);
    }
  });
  it("下書きから登録、起動、完了、既読の順に進む", () => {
    const draft = task("新規", { status: "draft" });
    expect(transitionTask(draft, { type: "start" }, 1)).toBeNull();
    const queued = transitionTask(draft, { type: "submit" }, 1)!;
    expect(queued.status).toBe("queued");
    const urgent = transitionTask(queued, { type: "start_now" }, 1)!;
    expect(urgent.startNow).toBe(true);
    const starting = transitionTask(urgent, { type: "start" }, 2)!;
    expect(starting).toMatchObject({ status: "starting", attempt: 1, startedAtMs: 2 });
    expect(starting.startNow).toBeUndefined();
    expect(transitionTask(starting, { type: "requeue_start" }, 2)?.status).toBe("queued");
    expect(transitionTask(starting, { type: "complete" }, 2)).toBeNull();
    const running = transitionTask(starting, { type: "started" }, 2)!;
    const completed = transitionTask(running, { type: "complete" }, 5)!;
    expect(completed).toMatchObject({ status: "completed", outcome: "success", endedAtMs: 5 });
    expect(transitionTask(completed, { type: "mark_seen" }, 6)?.status).toBe("acknowledged");
    expect(transitionTask(completed, { type: "needs_attention", attention: { code: "approval", sinceMs: 6 } }, 6)).toBeNull();
    expect(draft.status).toBe("draft");
  });

  it("応答待ちは元の実行段階に戻り、自己確認は「完了」を選んだときだけ終わる", () => {
    const running = task("実行中", { status: "running", confirmation: "self" });
    const question = transitionTask(running, { type: "needs_attention", attention: { code: "question", sinceMs: 3 } }, 3)!;
    expect(question).toMatchObject({ status: "attention", attention: { code: "question", sinceMs: 3 } });
    expect(transitionTask(question, { type: "needs_attention", attention: { code: "question", sinceMs: 4 } }, 4)).toBe(question);
    expect(transitionTask(question, { type: "approve" }, 4)).toBeNull();
    const resumed = transitionTask(question, { type: "attention_cleared", to: "running" }, 4)!;
    expect(resumed.attention).toBeUndefined();
    const review = transitionTask(resumed, { type: "complete" }, 5)!;
    expect(review).toMatchObject({ status: "attention", attention: { code: "self_review", sinceMs: 5 }, endedAtMs: 5 });
    expect(transitionTask(review, { type: "mark_seen" }, 6)).toBeNull();
    expect(transitionTask(review, { type: "attention_cleared", to: "running" }, 6)).toBeNull();
    expect(transitionTask(review, { type: "approve" }, 7)).toMatchObject({ status: "completed", endedAtMs: 5 });
  });

  it("確認待ちの会話で利用者が発言して進んだ結果は利用者が確認し、差し戻した結果は bot の判断と検証へ戻る", () => {
    const feedback = { phase: "sent" as const, generation: 1, name: "s-tsk", sendId: "app-1", promptKind: "continue" as const,
      inputAtMs: 10, text: "ここはなぜ？", turnAttempt: 2, feedback: true };
    for (const fields of [{ confirmation: "manager" as const }, { confirmation: "none" as const, verificationPresetId: "verify" },
      { confirmation: "manager" as const, verificationPresetId: "verify" }]) {
      const talking = task("会話", { ...fields, status: "running", attempt: 2, userTurnAttempt: 2, sessionId: "conversation", launch: feedback });
      const waiting = transitionTask(talking, { type: "complete" }, 20)!;
      expect(waiting).toMatchObject({ status: "attention", attention: { code: "self_review", sinceMs: 20 }, outcome: "success" });
      const reopened = transitionTask(waiting, { type: "reopen", note: "ここを直して" }, 21)!;
      expect(reopened.status).toBe("queued");
      // 差し戻しの起動が、前の発言の起動記録を作り直す前に進んでも、試行の番号で見分ける。
      const running = { ...transitionTask(reopened, { type: "start" }, 22)!, status: "running" as const };
      expect(running).toMatchObject({ attempt: 3, userTurnAttempt: 2, launch: { feedback: true } });
      expect(isUserConversationAttempt(running)).toBe(false);
      expect(taskLaunchPlan(reopened).feedback).toBeUndefined();
      expect(transitionTask(running, { type: "complete" }, 30)).toMatchObject({
        status: "attention", attention: { code: "manager_review", sinceMs: 30 },
      });
    }
    const finished = transitionTask(task("終了", { confirmation: "manager", status: "completed", outcome: "success", attempt: 2,
      userTurnAttempt: 2, sessionId: "conversation", launch: feedback }), { type: "reopen", note: "やり直して" }, 40)!;
    const again = { ...transitionTask(finished, { type: "start" }, 41)!, status: "running" as const };
    expect(transitionTask(again, { type: "complete" }, 50)).toMatchObject({ attention: { code: "manager_review" } });
  });

  it("確認のやり取りを古い順に 20 件まで残し、空の文は足さない", () => {
    let current = task("履歴", { status: "attention", attention: { code: "self_review", sinceMs: 1 }, confirmation: "self", attempt: 4 });
    expect(recordTaskReview(current, { atMs: 1, by: "bot", note: "  " })).toBe(current);
    for (let index = 0; index < 22; index++) {
      current = recordTaskReview(current, { atMs: index, by: "bot", name: "A", verdict: "ask", note: ` 判断 ${index} ` });
    }
    expect(current.reviewHistory).toHaveLength(20);
    expect(current.reviewHistory![0]).toEqual({ atMs: 2, by: "bot", name: "A", verdict: "ask", note: "判断 2", attempt: 4 });
    const reopened = transitionTask(current, { type: "reopen", note: "直してください", by: "manager" }, 30)!;
    expect(reopened.reviewHistory).toHaveLength(20);
    expect(reopened.reviewHistory!.at(-1)).toEqual({ atMs: 30, by: "manager", verdict: "redo", note: "直してください", attempt: 4 });
    expect(transitionTask({ ...reopened, status: "failed" }, { type: "retry" }, 31)?.reviewHistory).toHaveLength(20);
  });

  it("保留したものだけ手動で再開し、中止と明示のやり直しで回数を整える", () => {
    const queued = task("待機", { attempt: 4, retryCount: 3, startNow: true });
    const held = transitionTask(queued, { type: "hold" }, 1)!;
    expect(held).toMatchObject({ status: "deferred", reason: { code: "held" } });
    expect(held.startNow).toBeUndefined();
    expect(transitionTask(held, { type: "start" }, 2)).toBeNull();
    expect(transitionTask(held, { type: "resume" }, 2)?.status).toBe("queued");
    const cancelled = transitionTask(held, { type: "cancel" }, 3)!;
    expect(cancelled).toMatchObject({ status: "cancelled", endedAtMs: 3, outcome: "interrupted" });
    expect(transitionTask(cancelled, { type: "retry" }, 4)).toMatchObject({ status: "queued", retryCount: 0, attempt: 4 });
    expect(transitionTask({ ...cancelled, prompt: "" }, { type: "retry" }, 4)).toBeNull();
  });

  const eligible: { action: string; statuses: TaskStatus[] }[] = [
    { action: "start_now", statuses: ["queued"] },
    { action: "hold", statuses: ["queued"] },
    { action: "resume", statuses: ["deferred"] },
    { action: "cancel", statuses: ["queued", "starting", "running", "attention", "deferred"] },
    { action: "retry", statuses: ["failed", "cancelled"] },
    { action: "archive", statuses: ["draft", "completed", "acknowledged", "failed", "cancelled"] },
    { action: "approve", statuses: ["attention"] },
  ];
  it.each(eligible)("$action は定めた状態だけで受け付ける", ({ action, statuses }) => {
    for (const status of TASK_STATUSES) {
      const candidate = task(status, {
        status,
        reason: status === "deferred" ? { code: "held" } : undefined,
        attention: status === "attention" ? { code: "self_review", sinceMs: 1 } : undefined,
      });
      expect(checkTaskAction(candidate, action)).toBe(statuses.includes(status) ? undefined : "invalid_state");
    }
  });

  it("編集できる状態を絞り、未知の操作や再試行の保留解除を断る", () => {
    expect(TASK_STATUSES.filter((status) => canEditTask(task(status, { status })))).toEqual(["draft", "queued", "deferred"]);
    expect(checkTaskAction(task("待機"), "future_action")).toBe("unsupported_action");
    expect(checkTaskAction(task("再試行", { status: "deferred", reason: { code: "retry_wait" } }), "resume")).toBe("invalid_state");
  });
});

describe("再試行", () => {
  it("30 秒から倍々に伸ばし、ゆらぎを含めて 10 分を超えない", () => {
    expect([1, 2, 3, 4, 5, 6].map((retry) => taskRetryDelayMs(retry, () => 0.5)))
      .toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000]);
    expect(taskRetryDelayMs(1, () => 0)).toBe(24_000);
    expect(taskRetryDelayMs(1, () => 1)).toBe(36_000);
    expect(taskRetryDelayMs(6, () => 0)).toBe(480_000);
    expect(taskRetryDelayMs(6, () => 1)).toBe(600_000);
  });

  it("再試行を記録し、時刻前の開始と別の試行の失敗を弾く", () => {
    const failure = { code: "engine_timeout", atMs: 100, attempt: 1 };
    const event = planTaskFailure({ failure, disposition: "retryable", retryCount: 0, retryLimit: 3, random: () => 0.5 });
    const active = task("初回", { status: "starting", attempt: 1 });
    const deferred = transitionTask(active, event, 100)!;
    expect(deferred).toMatchObject({
      status: "deferred", retryCount: 1, lastFailure: failure,
      reason: { code: "retry_wait", values: { retry: 1, limit: 3, atMs: 30_100 } },
    });
    expect(transitionTask(deferred, { type: "retry_due" }, 30_099)).toBeNull();
    const due = transitionTask(deferred, { type: "retry_due" }, 30_100)!;
    const starting = transitionTask(due, { type: "start" }, 30_100)!;
    expect(starting).toMatchObject({ status: "starting", attempt: 2, retryCount: 1 });
    expect(transitionTask(starting, event, 30_100)).toBeNull();
  });

  it("初回とは別に上限回数まで許し、0・上限到達・恒久エラーでは待たずに失敗する", () => {
    const failure = { code: "engine_timeout", atMs: 100, attempt: 4 };
    const input = { failure, disposition: "retryable" as const, retryLimit: 3, retryCount: 2 };
    expect(planTaskFailure(input).type).toBe("retry_scheduled");
    expect(planTaskFailure({ ...input, retryCount: 3 })).toEqual({ type: "fail", failure });
    expect(planTaskFailure({ ...input, retryLimit: 0, retryCount: 0 }).type).toBe("fail");
    expect(planTaskFailure({ ...input, disposition: "permanent", retryCount: 0 }).type).toBe("fail");
    const failed = transitionTask(task("上限", { status: "running", attempt: 4 }), { type: "fail", failure }, 101);
    expect(failed).toMatchObject({ status: "failed", endedAtMs: 101, outcome: "error", lastFailure: failure });
  });
});

describe("依存の輪と依頼 ID", () => {
  it("自分自身と複数の依存を経由する輪を断る", () => {
    const tasks = [
      task("a", { dependsOn: ["b"] }), task("b", { dependsOn: ["c"] }), task("c"),
      task("x", { dependsOn: ["y"] }), task("y", { dependsOn: ["x"] }),
    ];
    expect(wouldIntroduceTaskCycle(tasks, "c", ["c"])).toBe(true);
    expect(wouldIntroduceTaskCycle(tasks, "c", ["x", "a"])).toBe(true);
    expect(wouldIntroduceTaskCycle(tasks, "c", ["x"])).toBe(false);
    expect(wouldIntroduceTaskCycle(tasks, "new", ["a"])).toBe(false);
  });

  it("同じ窓口の登録・編集の依頼だけを同じタスクとして返す", () => {
    const saved = task("タスク", { requestId: "登録", putRequests: [{ origin: "app", requestId: "編集" }] });
    expect(findTaskByPutRequest([saved], { origin: "app", requestId: "登録" })).toBe(saved);
    expect(findTaskByPutRequest([saved], { origin: "app", requestId: "編集" })).toBe(saved);
    expect(findTaskByPutRequest([saved], { origin: "command", requestId: "登録" })).toBeUndefined();
    expect(findTaskByPutRequest([saved], { origin: "app", requestId: "他の依頼" })).toBeUndefined();
  });
});

describe("取り込み失敗の手動完了", () => {
  const failed = task("merge-failed", { status: "acknowledged", attempt: 2, endedAtMs: 10, outcome: "success",
    sessionName: "work", sessionId: "conversation", confirmedAtMs: 9, confirmedBy: "self",
    result: { replyPreview: "返事", merge: { target: "main", aheadCount: 2, state: "failed", auto: true, error: "merge_conflict",
      paths: ["a.ts"], pathCount: 1, targetPath: "/repo" } } });

  it("状態と確認を保ったまま失敗の記録だけを外し、やり直しと差し戻しで印を消す", () => {
    expect(checkTaskAction(failed, "complete_manually")).toBeUndefined();
    const completed = transitionTask(failed, { type: "complete_manually" }, 20)!;
    expect(completed).toMatchObject({ status: "acknowledged", attempt: 2, endedAtMs: 10, confirmedAtMs: 9, confirmedBy: "self",
      sessionName: "work", sessionId: "conversation", mergeFailureCompletedAtMs: 20 });
    expect(completed.result).toEqual({ replyPreview: "返事", merge: { target: "main", aheadCount: 2 } });
    expect(checkTaskAction(completed, "complete_manually")).toBe("invalid_state");
    const retried = transitionTask({ ...completed, missionClosed: true }, { type: "retry" }, 30)!;
    const reopened = transitionTask(completed, { type: "reopen", note: "直してください" }, 30)!;
    for (const next of [retried, reopened]) {
      expect(next.status).toBe("queued");
      expect(next.mergeFailureCompletedAtMs).toBeUndefined();
    }
  });

  it("確認用のタスク・API 単発・取り込み中の行は受けない", () => {
    expect(checkTaskAction({ ...failed, reviewKind: "verifier" }, "complete_manually")).toBe("invalid_state");
    expect(checkTaskAction({ ...failed, execution: { method: "api_single", provider: "claude", model: "claude-sonnet-5-5",
      permissionMode: "default", budgetCents: 100 } }, "complete_manually"))
      .toBe("invalid_state");
    expect(checkTaskAction({ ...failed, result: { merge: { target: "main", aheadCount: 2, state: "running", auto: true } } },
      "complete_manually")).toBe("invalid_state");
  });
});
