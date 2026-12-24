import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { loadBotConfig } from "../src/commands/chat/chatState.js";
import { decodeHubServerLine, encodeHubMessage } from "../src/hub/hubProtocol.js";
import { DelegateError } from "../src/services/claudeApiDelegate.js";
import { systemTaskClock } from "../src/tasks/driver.js";
import { patchTaskSettings } from "../src/tasks/operations.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { applyReview, planReviews, reviewJob } from "../src/tasks/reviews.js";
import { readTaskResult, singleTaskLedgerId } from "../src/tasks/result.js";
import { runSingleTask } from "../src/tasks/single.js";
import { transitionTask } from "../src/tasks/state.js";
import { defaultTaskSettings, REVIEW_DEADLINE_MS, type TaskExecution } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const owner = { origin: "app", requestId: "owner" } as const;
const bot = { origin: "bot", requestId: "external" } as const;
const codex = { method: "codex", permissionMode: "default" } as const;
const verifierSettings = { ...defaultTaskSettings(), presets: [{ id: "codex", name: "検証", execution: codex }] };
const manager = { enabled: true, authority: "propose", whenUnavailable: "self" } as const;
const single = { method: "api_single", provider: "openai", model: "gpt-6-luna", permissionMode: "default", budgetCents: 10 } as const satisfies TaskExecution;
const queues: TaskQueue[] = [];

async function open(store: ReturnType<typeof taskMemoryStore>, options: Partial<Parameters<typeof TaskQueue.open>[0]> = {}) {
  const queue = await TaskQueue.open({ store, resolveProject: async () => projectA, ...options });
  queues.push(queue);
  return queue;
}

afterEach(async () => {
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
});

describe("段階4のタスク自動化", () => {
  it("安全確認できず失敗したタスクは担当による自動確認へ戻さない", () => {
    const now = Date.now();
    const failed = task("source", { status: "failed", outcome: "error", confirmation: "manager", attempt: 1, endedAtMs: now,
      lastFailure: { code: "auto_mode_unchecked", attempt: 1, atMs: now } });
    expect(planReviews([failed], { ...verifierSettings, manager: { ...manager, authority: "delegate" } }, now, new Map())).toBeUndefined();
  });

  it("検証は作業ツリーを読み取り専用で開き、人の確認を残してから後続を解放する", () => {
    const now = Date.now();
    const target = task("source", { outcome: "success", status: "attention", attempt: 1, confirmation: "self",
      worktreePath: "/work/tree", verificationPresetId: "codex", attention: { code: "manager_review", sinceMs: now } });
    const pending = planReviews([target], verifierSettings, now, new Map())!;
    const job = pending[1]!;
    expect(job).toMatchObject({ reviewKind: "verifier", cwd: target.worktreePath,
      execution: { method: "codex", permissionMode: "plan" }, confirmation: "none" });
    expect(pending[0]).toMatchObject({ status: "attention", reviewJobId: job.id });
    const result = { replyText: JSON.stringify([{ id: target.id, verdict: "pass", note: "合格" }]) };
    const reviewed = planReviews([pending[0]!, { ...job, status: "completed", outcome: "success", endedAtMs: now, result }], verifierSettings, now, new Map())!;
    expect(reviewed[0]).toMatchObject({ status: "attention", verifiedAttempt: 1, attention: { code: "self_review" }, reviewNote: "合格" });
    expect(applyReview(reviewed[0]!, "pass", "確認済み", true, now).status).toBe("completed");
  });

  it.each(["manager", "verifier"] as const)("%s は報告と依頼文の言語が違う場合、依頼文に合わせた理由と判定用 JSON を要求する", (kind) => {
    const now = Date.now();
    const settings = { ...verifierSettings, manager: { ...manager, memo: "Prefer English." } };
    const target = task("source", { title: "Update the button style", prompt: "Run npm test.",
      result: { replyPreview: "テスト全 12 件が通過しました。" }, verificationPresetId: "codex",
      outcome: "success", status: "attention", attempt: 1, confirmation: "self",
      attention: { code: "manager_review", sinceMs: now },
    });
    const prompt = reviewJob([target], [target], settings, now, kind)?.prompt;
    expect(prompt).toMatch(/Prefer English[\s\S]*"instructions":"Run npm test\.","reply":"テスト全 12 件が通過しました。"[\s\S]*各項目[^\n]*note[^\n]*対応するタスクの instructions[^\n]*の言語/);
    expect(prompt).toContain('{"id":"タスクID","verdict":"pass|redo|ask","note":');
    expect(prompt).toMatch(/JSON のキー.*pass.*redo.*ask.*タスク ID/);
  });

  it("途中まで読めた失敗応答で検証を合格にしない", () => {
    const now = Date.now();
    const target = task("source", { outcome: "success", status: "attention", attempt: 1,
      verificationPresetId: "codex", attention: { code: "manager_review", sinceMs: now } });
    const [waiting, job] = planReviews([target], verifierSettings, now, new Map())!;
    const report = JSON.stringify([{ id: target.id, verdict: "pass", note: "合格" }]);
    for (const result of [{ replyPreview: report }, { replyText: report }]) {
      const failed = { ...job!, status: "failed", outcome: "error", endedAtMs: now, result } as const;
      const reviewed = planReviews([waiting!, failed], verifierSettings, now, new Map())!;
      expect(reviewed[0]).toMatchObject({ status: "attention", attention: { code: "self_review" },
        reviewNote: "検証の判断を受け取れませんでした。" });
    }
  });

  it("外部に切り替えた後、同じ確認を内部に戻しても古いジョブ ID と衝突しない", () => {
    const now = Date.now();
    const target = task("source", { confirmation: "manager", outcome: "success", status: "attention", attempt: 1,
      attention: { code: "manager_review", sinceMs: now - 60_000 } });
    const internal = { ...defaultTaskSettings(), manager };
    const first = planReviews([target], internal, now, new Map())!;
    const external = planReviews(first, { ...internal, manager: { ...manager, external: true } }, now, new Map())!;
    const again = planReviews(external, internal, now, new Map())!;
    expect(again).toHaveLength(3);
    expect(new Set(again.map(({ id }) => id)).size).toBe(3);
    expect(again[0]?.reviewJobId).toBe(again[2]?.id);
    expect(again[1]).toMatchObject({ reviewApplied: true, status: "cancelled" });
  });

  it("送信済みのターンが利用枠で停止中は予備の実行方法へ二重送信しない", () => {
    const now = Date.now();
    const target = task("source", { outcome: "success", confirmation: "manager", status: "attention", attempt: 1,
      attention: { code: "manager_review", sinceMs: now - 60_000 } });
    const settings = { ...verifierSettings, manager: { ...manager, fallbackPresetId: "codex" } };
    const [waiting, job] = planReviews([target], settings, now, new Map())!;
    const reasons = new Map([[job!.id, { code: "plan_limit_wait" }]]);
    expect(planReviews([waiting!, job!], settings, now, reasons)?.[1]?.execution.method).toBe("codex");
    const submitted = { ...job!, status: "deferred", sessionId: "session", reason: { code: "usage_limit" } } as const;
    expect(planReviews([waiting!, submitted], settings, now, reasons)).toBeUndefined();
  });

  it("同じ管理会話の次の相談が登録されても実行中の相談の終了を取りこぼさない", async () => {
    const fields = { reviewKind: "manager", reviewTaskIds: [], sessionId: "manager", sessionName: "manager-name" } as const;
    const store = taskMemoryStore([task("current", { ...fields, reviewTaskIds: [], status: "running", attempt: 1 }),
      task("next", { ...fields, reviewTaskIds: [] })]);
    const queue = await open(store);
    expect(queue.sessionTask("manager-name", "manager")?.id).toBe("current");
    expect(queue.sessionIndex().conversationIds).toEqual([["manager", "current"]]);
    expect(await queue.applySessionEvent("current", 1, { type: "complete" })).toBe(true);
    expect(queue.sessionTask("manager-name", "manager")?.id).toBe("next");
  });

  it("停止中は確認の期限を消費せず、開始後の期限切れでは停止確認の後で再試行する", () => {
    const now = Date.now();
    const target = task("source", { outcome: "success", confirmation: "manager", status: "attention", attempt: 1,
      attention: { code: "manager_review", sinceMs: now - 60_000 } });
    const settings = { ...defaultTaskSettings(), manager: { ...manager, whenUnavailable: "pass" as const } };
    const pending = planReviews([target], settings, now, new Map())!;
    const [waiting, job] = pending;
    expect(job?.reviewDeadlineMs).toBeUndefined();
    const later = now + 2 * REVIEW_DEADLINE_MS;
    expect(planReviews(pending, settings, later, new Map([[job!.id, { code: "paused" }]]))).toBeUndefined();
    const started = transitionTask(transitionTask(job!, { type: "start" }, later)!, { type: "started" }, later)!;
    const timeout = later + REVIEW_DEADLINE_MS;
    expect(planReviews([waiting!, started], settings, timeout, new Map())).toBeUndefined();
    const cancelled = transitionTask(started, { type: "cancel" }, timeout)!;
    const retried = planReviews([waiting!, { ...cancelled, reviewTimedOut: true }], settings, timeout, new Map())!;
    expect(retried[0]).toMatchObject({ status: "attention", reviewJobId: job!.id });
    expect(retried[1]).toMatchObject({ status: "queued" });
    expect(retried[1]?.reviewDeadlineMs).toBeUndefined();
  });

  it("結果の適用までは検証ジョブを片付けず、失われた検証ジョブは利用者へ戻す", async () => {
    const now = Date.now();
    const target = task("source", { outcome: "success", status: "attention", attempt: 1,
      verificationPresetId: "codex", attention: { code: "manager_review", sinceMs: now } });
    const [waiting, job] = planReviews([target], verifierSettings, now, new Map())!;
    const lost = planReviews([waiting!], verifierSettings, now, new Map())!;
    expect(lost[0]).toMatchObject({ status: "attention", attention: { code: "self_review" } });
    const store = taskMemoryStore([waiting!, { ...job!, status: "completed", resultCapturePending: true, endedAtMs: now }], verifierSettings);
    const queue = await open(store);
    expect(await queue.action(owner, job!.id, "archive")).toMatchObject({ ok: false, error: "invalid_state" });
    expect(await queue.detail(owner, job!.id)).toMatchObject({ task: { reviewPending: true } });
  });

  it("設定と稼働時の両方で、金額上限のない API への自動切替を拒む", () => {
    const fallbackPresetId = "paid";
    const settings = { ...defaultTaskSettings(), presets: [{ id: fallbackPresetId, name: "API", execution: {
      method: "claude_api", model: "claude-sonnet", permissionMode: "plan",
      budget: { turnUsd: 0, conversationUsd: 0, maxTurns: 0 },
    } as const }] };
    const withFallback = { ...manager, fallbackPresetId };
    expect(patchTaskSettings(settings, { manager: withFallback })).toMatchObject({ ok: false, error: "invalid_settings" });
    const now = Date.now();
    const target = task("source", { outcome: "success", confirmation: "manager", status: "attention", attempt: 1,
      attention: { code: "manager_review", sinceMs: now - 60_000 } });
    const queued = planReviews([target], { ...settings, manager }, now, new Map())!;
    const reasons = new Map([[queued[1]!.id, { code: "plan_limit_wait" }]]);
    expect(planReviews(queued, { ...settings, manager: withFallback }, now, reasons)?.[1]).toMatchObject({
      reviewWaitingForQuota: true, execution: { method: "claude" },
    });
    const capped = { ...settings, presets: [{ ...settings.presets[0]!, execution: {
      ...settings.presets[0]!.execution, budget: { turnUsd: 1, conversationUsd: 0, maxTurns: 0 },
    } }] };
    expect(patchTaskSettings(capped, { manager: withFallback })).toMatchObject({ ok: true });
    expect(planReviews(queued, { ...capped, manager: withFallback }, now, reasons)?.[1]?.execution.method).toBe("claude_api");
  });

  it("検証のやり直しを元の会話に返し、3回目の指摘は利用者を待つ", () => {
    const target = task("source", { status: "attention", outcome: "success", sessionId: "same", attempt: 1 });
    const first = applyReview(target, "redo", "指摘1", true, 1);
    const second = applyReview({ ...first, status: "attention", outcome: "success" }, "redo", "指摘2", true, 2);
    const third = applyReview({ ...second, status: "attention", outcome: "success" }, "redo", "指摘3", true, 3);
    expect(first).toMatchObject({ status: "queued", sessionId: "same", reviewRounds: 1, reviewInstruction: expect.stringContaining("指摘1") });
    expect(second).toMatchObject({ status: "queued", sessionId: "same", reviewRounds: 2 });
    expect(third).toMatchObject({ status: "attention", attention: { code: "self_review" }, reviewNote: "指摘3" });
  });

  it("止まった作業を利用者に返した後はマネージャーを再起動しない", () => {
    const now = Date.now();
    const failed = task("failed", { status: "attention", confirmation: "manager", outcome: "error",
      attention: { code: "manager_review", sinceMs: now }, endedAtMs: now });
    const handedBack = applyReview(failed, "ask", "確認してください", false, now);
    expect(handedBack).toMatchObject({ status: "failed", reviewApplied: true, reviewNote: "確認してください" });
    expect(handedBack.attention).toBeUndefined();
    expect(planReviews([handedBack], { ...defaultTaskSettings(), manager }, now + 60_000, new Map())).toBeUndefined();
  });

  it.each([
    ["propose", false, "draft"], ["delegate", false, "draft"], ["propose", true, "draft"], ["delegate", true, "queued"],
  ] as const)("マネージャーの計画を現在と作成時の権限に従って保存する (%s, %s)", async (authority, mayDelegate, status) => {
    const now = Date.now();
    const plan = task("manager-job", { status: "completed", outcome: "success", endedAtMs: now, reviewKind: "manager",
      reviewTaskIds: [], reviewMayDelegate: mayDelegate, result: { replyText: JSON.stringify({ proposals: [
        { key: "b", title: "確認", prompt: "確認してください", after: ["a"], priority: "low" },
        { key: "a", title: "実装", prompt: "実装してください", after: [], priority: "medium" },
      ] }) } });
    const store = taskMemoryStore([plan], { ...defaultTaskSettings(), manager: { ...manager, authority } });
    const queue = await open(store);
    await vi.waitFor(() => expect(store.tasks).toHaveLength(3));
    expect(store.tasks[0]).toMatchObject({ id: plan.id, reviewApplied: true });
    const [first, second] = store.tasks.slice(1);
    expect(first).toMatchObject({ createdBy: "manager", reviewOrigin: plan.id, status });
    expect(second?.dependsOn).toEqual([first!.id]);
    queue.beginShutdown();
    await queue.finishShutdown(10);
    await open(store);
    await vi.waitFor(() => expect(store.tasks).toHaveLength(3));
  });

  it("マネージャーを開いただけでは、応答に分割案が混ざっても登録しない", async () => {
    const now = Date.now();
    const greeting = task("welcome", { reviewKind: "manager", reviewTaskIds: [], reviewIsGreeting: true,
      reviewMayDelegate: true, status: "completed", outcome: "success", endedAtMs: now,
      result: { replyText: JSON.stringify({ proposals: [{ key: "a", title: "作業", prompt: "作業する", after: [], priority: "medium" }] }) },
    });
    const store = taskMemoryStore([greeting], { ...defaultTaskSettings(), manager: { ...manager, authority: "delegate" } });
    await open(store);
    await vi.waitFor(() => expect(store.tasks[0]?.reviewApplied).toBe(true));
    expect(store.tasks).toHaveLength(1);
  });

  it("API 単発は中断が確定してから枠を解放する", async () => {
    const store = taskMemoryStore([task("api", { execution: single, createWorktree: false })]);
    const [result, release] = [Promise.withResolvers<import("../src/tasks/driver.js").SingleTaskOutcome>(), Promise.withResolvers<void>()];
    const runSingle = vi.fn(async (_task, signal: AbortSignal) => {
      signal.addEventListener("abort", () => release.resolve(), { once: true });
      return result.promise;
    });
    const queue = await open(store, { runSingle });
    await vi.waitFor(() => expect(runSingle).toHaveBeenCalledOnce());
    const cancelling = queue.action(owner, "api", "cancel");
    try {
      await release.promise;
      expect(store.tasks[0]?.status).toBe("running");
      expect(await queue.action(owner, "api", "retry")).toMatchObject({ ok: false, error: "invalid_state" });
    } finally {
      result.resolve({ kind: "cancelled" });
    }
    expect(await cancelling).toMatchObject({ task: { status: "cancelled" } });
  });

  it("明示的に設定した外部マネージャーは許可されたプロジェクトの確認だけ返せる", async () => {
    const allowed = makeTempDir("external-manager");
    const outside = makeTempDir("external-manager-outside");
    const project = { kind: "directory", path: allowed } as const;
    const settings = { ...defaultTaskSettings(), manager: { ...manager, external: true, authority: "delegate" } as const };
    const fields = { status: "attention", confirmation: "manager", outcome: "success",
      attention: { code: "manager_review", sinceMs: Date.now() } } as const;
    const store = taskMemoryStore([task("allowed", { ...fields, project, cwd: allowed }),
      task("outside", { ...fields, project, cwd: outside })], settings);
    const queue = await open(store, { resolveProject: async () => project, botConfig: () => ({
      ...loadBotConfig(join(allowed, "missing.json")), allowedRoots: [allowed],
    }) });
    expect(await queue.list(bot)).toMatchObject({ ok: false });
    const listing = await queue.list(bot, allowed);
    const wire = encodeHubMessage({ type: "task_queue_response", id: bot.requestId,
      payload: { type: "task_list_response", id: bot.requestId, v: 1, ...listing } });
    expect(decodeHubServerLine(wire.trim())).toMatchObject({ payload: { tasks: [{ id: "allowed" }] } });
    expect(await queue.detail(bot, "outside")).toMatchObject({ ok: false });
    expect(await queue.action(bot, "allowed", "cancel")).toMatchObject({ ok: false });
    expect(await queue.action(bot, "outside", "review_pass")).toMatchObject({ ok: false });
    expect(await queue.action(bot, "allowed", "review_pass")).toMatchObject({ ok: false, error: "review_attempt_required" });
    expect(await queue.action(bot, "allowed", "review_pass", { reviewAttempt: 1 })).toMatchObject({ ok: false, error: "invalid_state" });
    expect(await queue.action(bot, "allowed", "review_pass", { note: "合格", reviewAttempt: 0 }))
      .toMatchObject({ task: { status: "completed", reviewNote: "合格" } });
    expect(await queue.action(bot, "allowed", "review_pass")).toMatchObject({ ok: false });
  });

  it("API 単発の結果保存が失敗しても同じリクエストを再送せずに保存をやり直す", async () => {
    const store = taskMemoryStore([task("api", { execution: single, createWorktree: false })]);
    const runSingle = vi.fn(async () => {
      expect(store.tasks[0]?.status).toBe("running");
      store.failTasks = true;
      return { kind: "finished", result: { replyPreview: "本文", replyText: "本文 全体", costUsd: 0.001 } } as const;
    });
    const log = vi.fn();
    const queue = await open(store, { runSingle, log, clock: systemTaskClock });
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(store.tasks[0]?.status).toBe("running");
    store.failTasks = false;
    queue.reconsider();
    await vi.waitFor(() => expect(store.tasks[0]?.status).toBe("completed"));
    expect(runSingle).toHaveBeenCalledOnce();
    expect(await queue.detail(owner, "api")).toMatchObject({ task: { result: { replyText: "本文 全体", costUsd: 0.001 } } });
    expect((await queue.list(owner, projectA.path))).not.toHaveProperty("tasks.0.result.replyText");
  });

  it("API 単発は選んだ提供元に本文だけ渡し、共有台帳に概算額を一度記録する", async () => {
    const id = "scheduled-deterministic-id";
    const ledgerId = singleTaskLedgerId(id);
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-ledger"));
    const claude = vi.fn();
    const openai = vi.fn(async () => {
      expect(ledger.load(ledgerId).turns).toMatchObject([{ taskId: id, status: "running" }]);
      return { text: "回答", model: single.model, estimatedCostUsd: 0.00123456, inputTokens: 30, outputTokens: 20, stopReason: "stop" };
    });
    const outcome = await runSingleTask(task(id, { execution: single, prompt: "質問" }), new AbortController().signal, ledger, { claude, openai });
    expect(claude).not.toHaveBeenCalled();
    expect(openai).toHaveBeenCalledOnce();
    expect(openai).toHaveBeenCalledWith(expect.objectContaining({ useHostApiKey: true, prompt: "質問", context: "", budgetCents: 10 }), expect.any(AbortSignal));
    expect(outcome).toMatchObject({ kind: "finished", result: { replyText: "回答", costUsd: 0.001235 } });
    expect(ledger.load(ledgerId).turns).toMatchObject([{ status: "done", costUsd: 0.001235 }]);
    openai.mockResolvedValueOnce({ text: "再回答", model: single.model, estimatedCostUsd: 0.001, inputTokens: 30,
      outputTokens: 20, stopReason: "stop" });
    const redo = await runSingleTask(task(id, { execution: single, prompt: "質問", reviewRounds: 1 }), new AbortController().signal, ledger, { claude, openai });
    expect(redo).toMatchObject({ kind: "finished", result: { replyText: "再回答", costUsd: 0.002235 } });
  });

  it("API 単発は登録画面の添付参照を選んだ提供元へ渡し、本文には絶対パスを残さない", async () => {
    const id = "api-attachment";
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-attachment"));
    const path = "/Users/Local User/.tailii/uploads/task-b938130f-a081-47eb-940e-74ea54d75dd1-spec.pdf";
    const reference = `- 添付ファイル: @"${path}"`;
    const claude = vi.fn();
    const openai = vi.fn(async () => ({
      text: "回答", model: single.model, estimatedCostUsd: 0.001, inputTokens: 30, outputTokens: 20, stopReason: "stop",
    }));
    const signal = new AbortController().signal;
    await runSingleTask(task(id, { execution: single, prompt: `質問\n\n${reference}\n${reference}` }), signal, ledger, { claude, openai });
    expect(openai).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: "質問", attachments: [{ path, name: "spec.pdf" }],
    }), signal);
    await runSingleTask(task(id, { execution: single, prompt: reference }), signal, ledger, { claude, openai });
    expect(openai).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "添付したファイルを確認してください。" }), signal);
    const markdown = "    code  \n\n追記";
    await runSingleTask(task(id, { execution: single, prompt: `    code  \n\n${reference}\n\n追記` }), signal, ledger, { claude, openai });
    expect(openai).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: markdown }), signal);

    for (const code of ["attachment_unavailable", "unsupported_attachment", "attachments_too_large"] as const) {
      openai.mockRejectedValueOnce(new DelegateError(code));
      const outcome = await runSingleTask(task(id, { execution: single, prompt: reference }), signal, ledger, { claude, openai });
      expect(outcome).toEqual({ kind: "failed", code });
    }
    expect(ledger.load(singleTaskLedgerId(id)).turns.map(({ status }) => status)).toEqual(["done", "done", "done"]);
  });

  it("API 単発の差し戻しは指摘の添付も資料として渡し、指摘には添付の名前を残す", async () => {
    const id = "api-review-attachment";
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-review-attachment"));
    const spec = "/Users/Local User/.tailii/uploads/task-b938130f-a081-47eb-940e-74ea54d75dd1-spec.pdf";
    const shot = "/Users/Local User/.tailii/uploads/task-c938130f-a081-47eb-940e-74ea54d75dd1-shot.jpg";
    const claude = vi.fn();
    const openai = vi.fn(async () => ({
      text: "回答", model: single.model, estimatedCostUsd: 0.001, inputTokens: 30, outputTokens: 20, stopReason: "stop",
    }));
    const signal = new AbortController().signal;
    await runSingleTask(task(id, { execution: single, prompt: `質問\n\n- 添付ファイル: @"${spec}"`,
      reviewInstruction: `利用者からの指摘を確認し、作業を修正してください。\n色を直して\n\n- 添付ファイル: @"${shot}"` }),
    signal, ledger, { claude, openai });
    expect(openai).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: "質問\n\n利用者からの指摘を確認し、作業を修正してください。\n色を直して\n指摘に添付した資料: shot.jpg",
      attachments: [{ path: spec, name: "spec.pdf" }, { path: shot, name: "shot.jpg" }],
    }), signal);
  });

  it("API 単発が応答を失っても詳細に確認できた額と未確認の件数を出す", async () => {
    const id = "api-uncertain";
    const current = task(id, { execution: single, createWorktree: false });
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-uncertain"));
    const previous = ledger.load(singleTaskLedgerId(id));
    previous.turns.push({ id: "old", taskId: id, startedAt: Date.now() - 1_000, status: "done", costUsd: 0.01 });
    ledger.save(previous);
    const store = taskMemoryStore([current]);
    const queue = await open(store, {
      runSingle: (task, signal) => runSingleTask(task, signal, ledger, { claude: vi.fn(), openai: vi.fn(async () => { throw new Error("切断"); }) }),
      readResult: (task, signal) => readTaskResult(task, signal, ledger),
    });
    await vi.waitFor(() => expect(store.tasks[0]).toMatchObject({
      status: "attention", attention: { code: "result_uncertain" }, result: { costUsd: 0.01, unconfirmedCosts: 1 },
    }));
    expect(await queue.detail(owner, id)).toMatchObject({ task: { result: { costUsd: 0.01, unconfirmedCosts: 1 } } });
  });

  it("API 単発は CR・Unicode 改行で区切った添付参照を本文から外し、他の改行は保つ", async () => {
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-attachment-line-endings"));
    const path = "/Users/Local User/.tailii/uploads/task-b938130f-a081-47eb-940e-74ea54d75dd1-spec.pdf";
    const reference = `- 添付ファイル: @"${path}"`;
    const signal = new AbortController().signal;
    const providers = { claude: vi.fn(), openai: vi.fn(async () => ({
      text: "回答", model: single.model, estimatedCostUsd: 0.001, inputTokens: 30, outputTokens: 20, stopReason: "stop",
    })) };
    const body = "    見出し  \r\n本文\u2028追記";
    for (const boundary of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      const gap = boundary.repeat(2);
      const prompt = `${body}${gap}${reference}${gap}末尾\u2029  そのまま  `;
      await runSingleTask(task("attachment-boundaries", { execution: single, prompt }), signal, ledger, providers);
      expect(providers.openai).toHaveBeenLastCalledWith(expect.objectContaining({
        prompt: `${body}${gap}末尾\u2029  そのまま  `, attachments: [{ path, name: "spec.pdf" }],
      }), signal);
      await runSingleTask(task("attachment-boundaries", { execution: single, prompt: `${body}${gap}${reference}${boundary}` }), signal, ledger, providers);
      expect(providers.openai).toHaveBeenLastCalledWith(expect.objectContaining({
        prompt: body + boundary, attachments: [{ path, name: "spec.pdf" }],
      }), signal);
    }

    const notAnUploadPath = reference.replace("Local User", "Local\u2028User");
    await runSingleTask(task("attachment-boundaries", { execution: single, prompt: notAnUploadPath }), signal, ledger, providers);
    expect(providers.openai).toHaveBeenLastCalledWith(expect.not.objectContaining({ attachments: expect.any(Array) }), signal);
    expect(providers.openai).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: notAnUploadPath }), signal);
  });

  it.each([
    ["openai", "gpt-6-luna", "途中の回答", "出力が上限に達しました。途中までの回答を確認してください。"],
    ["claude", "claude-opus-5-6", "途中の回答", "出力が上限に達しました。途中までの回答を確認してください。"],
    ["claude", "claude-opus-5-6", "", "本文が出る前に出力の上限に達しました。"],
  ] as const)("出力上限に達した API 単発は確認まで後続を開始しない（%s %s 本文 %j）", async (provider, model, text, reviewNote) => {
    const execution = { ...single, provider, model };
    const current = task("api-partial", { execution, createWorktree: false });
    const next = task("dependent", { dependsOn: [current.id] });
    const ledger = new ApiAgentLedgerStore(makeTempDir("task-single-partial"));
    const store = taskMemoryStore([current, next]);
    const reply = async () => ({ text, model, estimatedCostUsd: 0.01, inputTokens: 30, outputTokens: 20, stopReason: "max_tokens" });
    const providers = { claude: vi.fn(reply), openai: vi.fn(reply) };
    const queue = await open(store, { runSingle: (task, signal) => runSingleTask(task, signal, ledger, providers) });
    await vi.waitFor(() => expect(store.tasks[0]).toMatchObject({
      status: "attention", outcome: "budget_reached", attention: { code: "self_review" }, result: { replyText: text, costUsd: 0.01 }, reviewNote,
    }));
    expect(providers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model, provider }), expect.any(AbortSignal));
    expect(await queue.list(owner, projectA.path)).toMatchObject({ tasks: [expect.anything(),
      { id: next.id, status: "queued", reason: { code: "dependency_wait" } },
    ] });
  });
});
