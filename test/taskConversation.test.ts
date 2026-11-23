import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { connectEngine, EngineTimeoutError, type EngineConnection } from "../src/commands/chat/engineClient.js";
import { isCliSession } from "../src/approval/approvalMailbox.js";
import { apiTaskFailureKind } from "../src/apiAgent/worker.js";
import { liveTailiiSessions, REAPER_IDLE_TIMEOUT_SECONDS } from "../src/hub/reaper.js";
import { makeTaskConversationPort, taskLaunchPlan, taskStartFailure } from "../src/tasks/conversation.js";
import type { StartedSession } from "../src/tasks/driver.js";
import type { TaskFileState } from "../src/tasks/sessionProbe.js";
import type { ControlMessage } from "../src/protocol.js";
import { transitionTask } from "../src/tasks/state.js";
import type { Task, TaskLaunchRecord } from "../src/tasks/types.js";
import { ok } from "./helpers.js";
import { task } from "./taskFixtures.js";

const initial = { status: "starting", cwd: os.homedir(), createWorktree: false, attempt: 1 } as const;
const fresh = () => task("task-a", initial);
const empty: TaskFileState = { exists: false, recorded: false, replied: false, state: "not_running" };
const apiExecution = { method: "claude_api", model: "claude-sonnet-4-6", permissionMode: "default", effort: "high",
  budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 }, keySource: { mode: "environment", environmentVariable: "TASK_KEY" },
} as const;

type Options = Parameters<typeof makeTaskConversationPort>[0];

function harness(overrides: Partial<Options> = {}, answer?: (request: Record<string, unknown>) => Partial<ControlMessage> | undefined) {
  const requests: Record<string, unknown>[] = [];
  const saved: [TaskLaunchRecord, StartedSession | undefined][] = [];
  const close = vi.fn(async () => {});
  const fake: EngineConnection = {
    close,
    async request(request) {
      requests.push(request);
      const base = { id: request["id"], v: 2 };
      const overridden = answer?.(request);
      if (overridden !== undefined) return { ...base, ...overridden } as ControlMessage;
      switch (request["type"]) {
        case "session_start": return { ...base, type: "session_list_response", sessions: [
          { name: request["name"], cwd: request["cwd"], alive: true, providerSessionId: request["resumeSessionId"] ?? "conversation-x" },
        ] } as ControlMessage;
        case "chat_send": return { ...base, type: "chat_send_result", status: "accepted" } as ControlMessage;
        case "codex_turn_start": return { ...base, type: "codex_turn_start_result", status: "started" } as ControlMessage;
        case "codex_thread_title_set": return { ...base, type: "codex_thread_title_set_result", ok: true, error: null } as ControlMessage;
        case "session_alive_query": return { ...base, type: "session_alive_query_result", name: request["name"], alive: true } as ControlMessage;
        case "api_delegate_options_request": return { ...base, type: "api_delegate_options_response", supported: true,
          claudeModels: { models: [{ id: apiExecution.model, name: "Claude", priceKnown: true }] } } as ControlMessage;
        case "pane_key_send": return { ...base, type: "pane_key_send_result", ok: true, error: null } as ControlMessage;
        default: throw new Error(`予想していない依頼 ${String(request["type"])}`);
      }
    },
  };
  const abort = new AbortController();
  const beginDelivery = vi.fn(() => true);
  const connect = vi.fn(async () => fake);
  const port = makeTaskConversationPort({
    connect, metadata: async () => undefined, probe: async () => empty, live: () => ({ running: false }),
    interruptCodex: vi.fn(async () => {}), now: () => 120,
    ...overrides,
  });
  const start = (entry: Task, inheritedWorktreePath?: string) => port.start(entry, {
    signal: abort.signal, inheritedWorktreePath, beginDelivery,
    checkpoint: async (record, session) => { saved.push([structuredClone(record), structuredClone(session)]); return true; },
  });
  return { port, start, requests, saved, close, connect, beginDelivery, abort };
}

it.each([true, false])("差し戻しの指摘を新しい送信IDで一度届ける (既存会話 %s)", async (hasSession) => {
  const previous = task("already-done", { ...initial, status: "completed", prompt: "当初の依頼",
    ...(hasSession ? { sessionName: "work", sessionId: "original", launch: {
      phase: "sent", generation: 2, name: "work", sendId: "old-send", promptKind: "initial",
    } } : {}),
  });
  const queued = transitionTask(previous, { type: "reopen", note: "例外処理を見直して" }, 120)!;
  const starting = transitionTask(queued, { type: "start" }, 121)!;
  const h = harness();
  expect(await h.start(starting)).toMatchObject({
    kind: "started", sessionId: hasSession ? "original" : "conversation-x",
  });
  expect(h.requests.filter(({ type }) => type === "session_start")).toHaveLength(hasSession ? 0 : 1);
  const sent = h.requests.filter(({ type }) => type === "chat_send");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    clientMessageId: taskLaunchPlan(starting).sendId, text: expect.stringContaining("例外処理を見直して"),
  });
  expect(sent[0]?.["clientMessageId"]).not.toBe("old-send");
  expect(String(sent[0]?.["text"]).includes("当初の依頼")).toBe(!hasSession);
  expect(h.saved.at(-1)?.[0]).toMatchObject({ phase: "sent", turnAttempt: 2 });
});

function recordedInitial() {
  const entry = fresh();
  const name = taskLaunchPlan(entry).name;
  return { ...entry, attempt: 2, sessionName: name, sessionId: "conversation-x", launch: {
    ...taskLaunchPlan(entry), phase: "started" as const, requested: true, inputAtMs: 80, text: "元の指示", turnAttempt: 1,
  } };
}

describe("タスクの会話の窓口", () => {
  it.each(["claude", "claude_api", "codex"] as const)("%s は 1 本の接続で起動・送信し、各段階を保存する", async (method) => {
    const execution = method === "claude_api" ? apiExecution : { method, permissionMode: "acceptEdits" as const };
    const fixture = harness();
    const result = await fixture.start({ ...fresh(), execution });
    expect(result).toMatchObject({ kind: "started", sessionId: "conversation-x", sessionName: /^s-tsk[0-9a-f]{16}$/ });
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    const { saved, requests } = fixture;
    expect(saved.map(([row]) => [row.phase, row.requested, row.inputAtMs])).toEqual([
      ["starting", undefined, undefined], ["starting", true, undefined], ["started", true, undefined],
      ["started", true, 120], ["sent", true, 120],
    ]);
    const start = requests.find(({ type }) => type === "session_start");
    expect(start).toMatchObject({ title: "task-a", deferSubscribe: true, cwd: os.homedir(), agentType: method === "claude_api" ? "claude" : method });
    if (method === "claude_api") {
      expect(start).toMatchObject({ executionRoute: "api", apiAgent: { keySource: apiExecution.keySource, budget: apiExecution.budget, effort: "high" } });
      expect(requests[0]).toMatchObject({ type: "api_delegate_options_request", claudeModels: { keySource: apiExecution.keySource } });
    }
    const send = requests.at(-1);
    if (method === "codex") {
      expect(start).not.toHaveProperty("codexSandbox");
      expect(requests.at(-2)).toMatchObject({ type: "codex_thread_title_set", threadId: "conversation-x", title: "task-a" });
      expect(send).toMatchObject({ type: "codex_turn_start", clientUserMessageId: saved[0]![0].sendId,
        approvalPolicy: "on-request", collaborationMode: "default", text: fresh().prompt });
      expect(send).not.toHaveProperty("sandbox");
    } else expect(send).toMatchObject({ type: "chat_send", clientMessageId: saved[0]![0].sendId, text: fresh().prompt });
  });

  it("最初の指示には末尾に付ける文言を足して送る", async () => {
    const fixture = harness();
    await fixture.start({ ...fresh(), promptAppendix: { text: "最後にコミット" } });
    expect(fixture.requests.at(-1)).toMatchObject({ type: "chat_send", text: `${fresh().prompt}\n\n最後にコミット` });
  });

  it.each([true, false])("Codex の差し戻しで sandbox を引き継ぎ、確認方法はプランのまま (会話が開いている %s)", async (alive) => {
    const previous = task("done-codex", { ...initial, status: "completed",
      execution: { method: "codex", permissionMode: "plan" }, sessionName: "work", sessionId: "original",
      launch: { phase: "sent", name: "work", sendId: "first-turn", generation: 1, promptKind: "initial" },
    });
    const queued = transitionTask(previous, { type: "reopen", note: "例外処理を見直して" }, 120)!;
    const starting = transitionTask(queued, { type: "start" }, 121)!;
    const fixture = harness({}, ({ type, name }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", name: String(name), alive } : undefined);
    expect(await fixture.start(starting)).toMatchObject({ kind: "started", sessionId: "original", sessionName: "work" });

    const starts = fixture.requests.filter(({ type }) => type === "session_start");
    expect(starts).toHaveLength(alive ? 0 : 1);
    if (!alive) {
      expect(starts[0]).toMatchObject({ name: "work", resumeSessionId: "original", peerCheck: true, agentType: "codex" });
      expect(starts[0]).not.toHaveProperty("codexSandbox");
    }
    const turns = fixture.requests.filter(({ type }) => type === "codex_turn_start");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ session: "work", text: expect.stringContaining("例外処理を見直して"),
      clientUserMessageId: taskLaunchPlan(starting).sendId, approvalPolicy: "on-request", collaborationMode: "plan" });
    expect(turns[0]).not.toHaveProperty("sandbox");
  });

  it.each(["read-only", "workspace-write", "danger-full-access"] as const)(
    "Codex タスクの明示 sandbox %s は新規起動とターンの両方へ渡す", async (codexSandbox) => {
      const fixture = harness();
      expect(await fixture.start({ ...fresh(), execution: { method: "codex", permissionMode: "plan", codexSandbox } }))
        .toMatchObject({ kind: "started" });
      expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({ codexSandbox });
      expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({
        sandbox: codexSandbox, approvalPolicy: "on-request", collaborationMode: "plan",
      });
    },
  );

  it("明示操作で既存の Codex 会話を読み取り専用にした後は、自動差し戻しでも維持する", async () => {
    const previous = task("restricted-codex", { ...initial, status: "completed", sessionName: "work", sessionId: "original",
      execution: { method: "codex", permissionMode: "plan", codexSandbox: "workspace-write" },
      conversationCodexSandboxes: { original: "read-only", other: "danger-full-access" },
      launch: { phase: "sent", name: "work", sendId: "first-turn", generation: 1, promptKind: "initial" },
    });
    const queued = transitionTask(previous, { type: "reopen", note: "見直してください" }, 120)!;
    const fixture = harness({}, ({ type }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", name: "work", alive: false } : undefined);
    expect(await fixture.start(transitionTask(queued, { type: "start" }, 121)!)).toMatchObject({ kind: "started", sessionId: "original" });
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({
      resumeSessionId: "original", codexSandbox: "read-only",
    });
    expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({ sandbox: "read-only" });
  });

  it("Codex の自動検証はプリセットの全アクセス指定より読み取り専用を優先する", async () => {
    const fixture = harness();
    expect(await fixture.start({ ...fresh(), execution: {
      method: "codex", permissionMode: "plan", codexSandbox: "danger-full-access",
    }, reviewKind: "verifier" }))
      .toMatchObject({ kind: "started" });
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({ codexSandbox: "read-only" });
    expect(fixture.requests.find(({ type }) => type === "codex_turn_start")).toMatchObject({
      sandbox: "read-only", approvalPolicy: "never",
    });
  });

  it.each([
    ["delivered", undefined, "started", false], ["pending", undefined, "started", true], ["unknown", undefined, "started", true],
    ["uncertain", undefined, "attention", false], ["pending", true, "attention", false], ["deleted", undefined, "cancelled", false],
  ] as const)("受領が %s（blocked=%s）なら結果は %s", async (status, blocked, result, sends) => {
    const fixture = harness({}, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status, blocked } : undefined);
    const entry = recordedInitial();
    expect((await fixture.start(entry)).kind).toBe(result);
    expect(fixture.requests[0]).toMatchObject({ type: "chat_receipt_query", clientMessageId: entry.launch.sendId });
    expect(fixture.requests.some(({ type }) => type === "session_start")).toBe(false);
    const output = fixture.requests.find(({ type }) => type === "chat_send");
    if (sends) expect(output).toMatchObject({ clientMessageId: entry.launch.sendId, text: "元の指示" });
    else expect(output).toBeUndefined();
  });

  it("記録に同じ発話がある場合と照会不能の場合は送り直さない", async () => {
    const entry = recordedInitial();
    const probe = vi.fn(async () => ({ ...empty, exists: true, recorded: true }));
    const transcript = harness({ probe }, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status: "unknown" } : undefined);
    expect((await transcript.start(entry)).kind).toBe("started");
    expect(transcript.requests).toHaveLength(1);
    const unreachable = harness({ probe }, ({ type }) => type === "chat_receipt_query"
      ? { type: "error", code: "chat_receipt_query_failed", message: "接続できない" } : undefined);
    expect(await unreachable.start(entry)).toMatchObject({ kind: "attention", code: "delivery_uncertain" });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(unreachable.requests).toHaveLength(1);
  });

  it("起動済みのメタを採用し、端末が終わった場合は peerCheck 付きで開く", async () => {
    const entry = recordedInitial();
    const fixture = harness({
      metadata: async () => ({ name: entry.sessionName, id: entry.sessionId, cwd: os.homedir() }),
    }, ({ type }) => type === "session_alive_query" ? { type: "session_alive_query_result", alive: false } : undefined);
    const restarted = { ...entry, sessionId: undefined, sessionName: undefined, launch: {
      ...entry.launch, phase: "starting" as const, inputAtMs: undefined, text: undefined,
    } };
    expect((await fixture.start(restarted)).kind).toBe("started");
    expect(fixture.requests.find(({ type }) => type === "session_start")).toMatchObject({
      resumeSessionId: entry.sessionId, peerCheck: true, name: entry.sessionName,
    });
    const conflict = harness({}, ({ type }) => type === "session_alive_query"
      ? { type: "session_alive_query_result", alive: false }
      : type === "session_start" ? { type: "session_peer_conflict", holder: "tmux", busy: true, canTakeOver: true } : undefined);
    expect(await conflict.start({ ...entry, launch: { ...entry.launch, phase: "sent" } })).toMatchObject({
      kind: "attention", code: "held_externally",
    });
    expect(conflict.requests.some(({type}) => type === "chat_send")).toBe(false);
  });

  it("起動の失敗は最初から、配送済みなら同じ会話で続きから、実行方法指定なら新規会話で始める", async () => {
    const entry = recordedInitial();
    const first = harness();
    await first.start({ ...fresh(), launch: { ...taskLaunchPlan(fresh()), requested: true }, attempt: 2 });
    expect(first.requests.at(-1)).toMatchObject({ text: fresh().prompt });
    const continuation = harness();
    await continuation.start({ ...entry, launch: { ...entry.launch, phase: "sent" } });
    expect(continuation.requests.at(-1)).toMatchObject({ session: entry.sessionName, text: "続きから再開してください",
      clientMessageId: taskLaunchPlan({ ...entry, launch: { ...entry.launch, phase: "sent" } }).sendId });
    expect(continuation.requests.at(-1)?.clientMessageId).not.toBe(entry.launch.sendId);
    const scratch = harness();
    await scratch.start({ ...entry, retryFromScratch: true, sessionName: undefined, sessionId: undefined, launch: { ...entry.launch, phase: "sent" } });
    expect(scratch.requests[0]).toMatchObject({ type: "session_start" });
    expect(scratch.requests[0]?.name).not.toBe(entry.sessionName);
    expect(scratch.requests.at(-1)).toMatchObject({ text: entry.prompt });
    expect(scratch.saved[0]?.[0].generation).toBe(2);
  });

  it("アプリと同じ Git 要求で worktree を作り、引き継ぎは作成より優先する", async () => {
    const folder = await mkdtemp(path.join(os.homedir(), "task-tree-"));
    try {
      const fixture = harness({}, ({ type }) => type === "git_branch_list_request"
        ? { type: "git_branch_list_response", isRepo: true, branches: [{ name: "main", isCurrent: true }] as never }
        : type === "git_worktree_create_request" ? { type: "git_worktree_create_response", ok: true, worktreePath: folder } : undefined);
      expect(await fixture.start({ ...fresh(), createWorktree: true })).toMatchObject({ kind: "started", worktreePath: folder });
      expect(fixture.requests[1]).toMatchObject({ type: "git_worktree_create_request", baseBranch: "main" });
      expect(fixture.requests[2]).toMatchObject({ type: "session_start", cwd: folder });
      const inherit = harness();
      expect(await inherit.start({ ...fresh(), inheritWorktreeFrom: "prior", createWorktree: true }, folder))
        .toMatchObject({ kind: "started", worktreePath: folder });
      expect(inherit.requests[0]).toMatchObject({ type: "session_start", cwd: folder });
      expect(await inherit.start({ ...fresh(), inheritWorktreeFrom: "prior" })).toEqual({ kind: "failed", code: "worktree_missing", disposition: "permanent" });
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  it("指定モデルの照合が失敗したら起動せず、起動・送信の時間切れを分けて接続を閉じる", async () => {
    const bad = harness({}, ({ type }) => type === "claude_model_list_request"
      ? { type: "claude_model_list_response", models: [{ id: "different", displayName: "別のモデル" }] } : undefined);
    expect(await bad.start({ ...fresh(), execution: { method: "claude", model: "missing", permissionMode: "default" } }))
      .toEqual({ kind: "failed", code: "unknown_model", disposition: "permanent" });
    expect(bad.requests).toHaveLength(1);
    for (const stage of ["session_start", "chat_send"]) {
      const fixture = harness({}, ({ type }) => { if (type === stage) throw new EngineTimeoutError(stage); });
      expect(await fixture.start(fresh())).toMatchObject(stage === "session_start"
        ? { kind: "failed", code: "start_timeout", disposition: "retryable" } : { kind: "attention", code: "delivery_uncertain" });
      expect(fixture.close).toHaveBeenCalledTimes(1);
    }
  });

  it("Claude と API 作業は中断キー、Codex は既存の中断口を使い、停止を確認する", async () => {
    const interruptCodex = vi.fn(async () => {});
    const fixture = harness({ interruptCodex });
    for (const execution of [fresh().execution, apiExecution, { method: "codex", permissionMode: "default" } as const]) {
      expect(await fixture.port.stop({ ...fresh(), execution, sessionName: "active", status: "running" }, fixture.abort.signal)).toBe(true);
    }
    expect(interruptCodex).toHaveBeenCalledWith("active");
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests.every((request) => request.type === "pane_key_send" && request.key === "C-c")).toBe(true);
  });

  it("Claude の利用枠の持ち越しを中止し、自動再開の表示が消えたことを確かめる", async () => {
    const usageWaiting = vi.fn(async () => false);
    const fixture = harness({ usageWaiting });
    expect(await fixture.port.stop({ ...fresh(), sessionName: "active", status: "deferred", reason: { code: "usage_limit" } },
      fixture.abort.signal)).toBe(true);
    expect(fixture.requests).toContainEqual(expect.objectContaining({ type: "pane_key_send", key: "Escape" }));
    expect(usageWaiting).toHaveBeenCalledWith("active");
  });

  it("同じ会話で別のターンが動いている間は新しい入力を渡さない", async () => {
    const fixture = harness({ live: () => ({ running: true }) }, ({ type }) => type === "chat_receipt_query"
      ? { type: "chat_receipt_query_result", status: "unknown" } : undefined);
    expect(await fixture.start(recordedInitial())).toMatchObject({ kind: "attention", code: "held_externally" });
    expect(fixture.requests.some(({ type }) => type === "chat_send")).toBe(false);
  });

  it("既知の一時障害だけをやり直し、上限と認証と不明な障害を区別する", () => {
    for (const code of ["http_529", "connection_error", "not_delivered", "worker_failed"]) {
      expect(taskStartFailure(code)).toMatchObject({ kind: "failed", disposition: "retryable" });
    }
    for (const code of ["no_api_key", "unexpected_auth", "sdk_unavailable", "folder_not_allowed", "api_agent_failed"]) {
      expect(taskStartFailure(code)).toMatchObject({ kind: "failed", disposition: "permanent" });
    }
    expect(taskStartFailure("budget_exhausted")).toEqual({ kind: "deferred", code: "budget_reached" });
    expect(apiTaskFailureKind({ status: 529, message: "秘密を含むかもしれない本文" })).toBe("server_error");
    expect(apiTaskFailureKind({ code: "ECONNRESET" })).toBe("connection_error");
    expect(apiTaskFailureKind({ message: "529" })).toBeUndefined();
  });
});

it("タスクの会話名でも 30 分の掃除を使い、CLI 専用の即拒否の対象にはならない", async () => {
  const name = taskLaunchPlan(fresh()).name;
  expect(isCliSession(name)).toBe(false);
  expect(isCliSession("s-cli0123456789abcdef")).toBe(true);
  expect(await liveTailiiSessions(async () => ok(`manual\n${name}\n`))).toEqual([name]);
  expect(REAPER_IDLE_TIMEOUT_SECONDS).toBe(30 * 60);
});

it("子 engine が hello を返す前に中断しても接続を終了する", async () => {
  const abort = new AbortController();
  const connecting = connectEngine({ argv: ["-e", "setInterval(() => {}, 1000)"], signal: abort.signal });
  abort.abort();
  await expect(connecting).rejects.toThrow();
});
