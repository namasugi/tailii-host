import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiAgentLedgerStore, emptyLedger } from "../src/apiAgent/ledger.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { readTaskResult } from "../src/tasks/result.js";
import { readTaskFiles } from "../src/tasks/sessionProbeWorker.js";
import { makeTempDir } from "./helpers.js";
import { task } from "./taskFixtures.js";

vi.mock("../src/tasks/sessionProbe.js", () => ({ probeTaskSession: async () => ({}) }));

afterEach(() => vi.unstubAllEnvs());

describe("タスクの結果に載せる応答", () => {
  it("制限明けの続きから最後の応答を取り出し、完了後に手で続けた応答を除く", () => {
    const home = makeTempDir("task-result");
    const cwd = join(home, "work");
    vi.stubEnv("HOME", home);
    const projects = join(home, ".claude", "projects", claudeProjectSlug(cwd));
    mkdirSync(projects, { recursive: true });
    const sessionId = "c352f6d5-ced8-470d-b0ce-02777971395d";
    const start = Date.now();
    function line(type: "user" | "assistant", content: string, seconds: number): string {
      return JSON.stringify({ type, message: { role: type, content }, timestamp: new Date(start + seconds * 1000).toISOString() });
    }
    writeFileSync(join(projects, `${sessionId}.jsonl`), [
      line("user", "タスクを始めて", 0),
      line("assistant", "作業を始めました", 1),
      line("user", "続きから再開", 2),
      line("assistant", "完了しました", 3),
      line("user", "ここから手動で送った指示", 5),
      line("assistant", "手動で始めた作業の結果", 6),
    ].join("\n") + "\n");
    expect(readTaskFiles({
      sessionId, cwd, method: "claude", replyEndedAtMs: start + 4_000,
      launch: { phase: "sent", generation: 1, name: "task", promptKind: "initial", sendId: "send",
        inputAtMs: start, text: "タスクを始めて" },
    }).replyPreview).toBe("完了しました");
    expect(readTaskFiles({
      sessionId, cwd, method: "claude", replyEndedAtMs: start + 7_000,
      launch: { phase: "sent", generation: 1, name: "task", promptKind: "continue", sendId: "feedback",
        inputAtMs: start + 2_000, text: "続きから再開", feedback: true },
    }).replyPreview).toBe("完了しました");

  });
});

it("プランの承認待ちの印（受け渡し口の外）も承認待ちとして返す（hub の再起動後にタスクを戻す, plan-approval-wait）", () => {
  const home = makeTempDir("task-plan-approval");
  vi.stubEnv("HOME", home);
  const marker = join(home, ".tailii", "approvals", "plan-pending");
  mkdirSync(marker, { recursive: true });
  writeFileSync(join(marker, "s-tsk1.json"), JSON.stringify({ id: "plan-1", atMs: 1 }));
  const input = { sessionId: "c352f6d5-ced8-470d-b0ce-02777971395d", cwd: join(home, "work"), method: "claude" as const };
  expect(readTaskFiles({ ...input, sessionName: "s-tsk1" }).approvalId).toBe("plan-1");
  expect(readTaskFiles({ ...input, sessionName: "s-other" }).approvalId).toBeUndefined();
});

it("別の実行方法へ切り替えてやり直したタスクにも、旧会話に記録された API 利用額を載せる", async () => {
  const store = new ApiAgentLedgerStore(makeTempDir("task-result-api"));
  const prior = "c352f6d5-ced8-470d-b0ce-02777971395d";
  const current = "b77f1170-124b-41e9-8dae-165ee41fe475";
  const ledger = emptyLedger(prior);
  ledger.turns = [
    { id: "done", taskId: "target", startedAt: 1, status: "done", costUsd: 0.15 },
    { id: "unknown", taskId: "target", startedAt: 2, status: "unconfirmed" },
    { id: "other", taskId: "other", startedAt: 3, status: "done", costUsd: 0.5 },
  ];
  store.save(ledger);
  const item = task("target", { sessionId: current, previousSessionIds: [prior, prior],
    project: { path: "/test/task", kind: "directory" } });
  expect(await readTaskResult(item, new AbortController().signal, store)).toEqual({ costUsd: 0.15, unconfirmedCosts: 1 });
});
