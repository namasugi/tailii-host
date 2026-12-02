// agyPolicyGuard.test.ts — H14: docs/agy-backend.md 3.4 節の禁止ポリシーを host 全経路でテスト固定

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { EXIT, runChat, type ChatDeps } from "../src/commands/chat/chatCommand.js";
import type { EngineConnection } from "../src/commands/chat/engineClient.js";
import { decodeControlMessage, type ControlMessage } from "../src/protocol.js";
import { decodeTaskExecution } from "../src/protocol/taskValues.js";
import { handleTailiiBot } from "../src/tailiiBot/service.js";
import { TailiiBotStore, type TailiiBotProvider } from "../src/tailiiBot/store.js";
import { executionForTask, patchTaskSettings } from "../src/tasks/operations.js";
import { TaskQueue } from "../src/tasks/queue.js";
import { defaultTaskSettings, type TaskExecution, type TaskOperationContext } from "../src/tasks/types.js";
import { MockTmuxRunner, makeTempDir, makeTempStore, ok, startEngine } from "./helpers.js";
import { projectA, task, taskMemoryStore } from "./taskFixtures.js";

const tempDirs: string[] = [];
const queues: TaskQueue[] = [];

function trackTempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const queue of queues.splice(0)) {
    queue.beginShutdown();
    await queue.finishShutdown(10);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. tailii-host chat
// ---------------------------------------------------------------------------

function makeChatHarness(options: {
  conversationId: string;
  inStore?: boolean;
  listAgent?: string;
  liveSessionName?: string;
  isTty?: boolean;
  stdin?: string;
} = { conversationId: "11111111-1111-4111-8111-111111111111" }) {
  const sent: Array<Record<string, unknown>> = [];
  let output = "";
  const store = makeTempStore();
  if (options.inStore !== false) {
    store.put({
      name: "s-agy-1",
      cwd: "/tmp",
      createdAt: 1,
      agent: "agy",
      providerSessionId: options.conversationId,
    });
  }
  const engine: EngineConnection = {
    async request(message) {
      sent.push(message);
      const id = String(message["id"]);
      if (message["type"] === "claude_session_list_request") {
        return {
          type: "claude_session_list_response",
          v: 2,
          id,
          claudeSessions: [
            {
              sessionId: options.conversationId,
              cwd: "/tmp",
              title: "agy 会話",
              agent: (options.listAgent ?? "agy") as "agy",
              ...(options.liveSessionName !== undefined ? { liveSessionName: options.liveSessionName } : {}),
            },
          ],
        } as ControlMessage;
      }
      throw new Error(`unexpected engine RPC: ${String(message["type"])}`);
    },
    close() {},
  };
  const root = trackTempDir("chat-agy-root");
  const deps: ChatDeps = {
    connect: async () => engine,
    readStdin: () => options.stdin ?? "指示文\n",
    isTty: options.isTty ?? false,
    config: () => ({
      allowedRoots: ["/", root],
      permissionMode: "acceptEdits",
      allowAuto: true,
      allowApprove: true,
      allowTakeOver: true,
      allowSetModel: true,
    }),
    botStarted: () => true,
    store: () => store,
    write: (text) => {
      output += text;
    },
    now: () => 1_000_000,
    sleep: async () => {},
    attach: () => 0,
    watchesDir: trackTempDir("chat-agy-watches"),
    requestsDir: trackTempDir("chat-agy-requests"),
    approvalsBase: trackTempDir("chat-agy-approvals"),
  };
  return {
    deps,
    root,
    sent,
    store,
    json: () => JSON.parse(output.trim()) as Record<string, unknown>,
  };
}

describe("H14-1: tailii-host chat は agy 会話・--agent agy をすべて unsupported_agent で断る", () => {
  const AGY_CONV = "22222222-2222-4222-8222-222222222222";

  test("始める（new --agent agy / models --agent agy）は unsupported_agent で拒否される", async () => {
    const hNew = makeChatHarness({ conversationId: AGY_CONV });
    expect(await runChat(["new", "--cwd", hNew.root, "--agent", "agy", "--request-id", "req-new-agy", "--json"], hNew.deps))
      .toBe(EXIT.policy);
    expect(hNew.json()).toMatchObject({ ok: false, error: { code: "unsupported_agent" } });
    expect(hNew.sent).toEqual([]);

    const hModels = makeChatHarness({ conversationId: AGY_CONV });
    expect(await runChat(["models", "--agent", "agy", "--json"], hModels.deps)).toBe(EXIT.policy);
    expect(hModels.json()).toMatchObject({ ok: false, error: { code: "unsupported_agent" } });
    expect(hModels.sent).toEqual([]);
  });

  test("store に記録済みの agy 会話に対する send/answer/approve/read/search/status/events/watch/set-model/set-mode/take-over/attach をすべて unsupported_agent で拒否する", async () => {
    const cases: Array<{ label: string; argv: string[]; isTty?: boolean }> = [
      { label: "続きを送る (send)", argv: ["send", AGY_CONV, "--request-id", "r-send", "--json"] },
      { label: "設問に答える (answer)", argv: ["answer", AGY_CONV, "q-1", "--choice", "1", "--json"] },
      { label: "承認する (approve allow)", argv: ["approve", AGY_CONV, "ap-1", "allow", "--json"] },
      { label: "承認を拒否する (approve deny)", argv: ["approve", AGY_CONV, "ap-1", "deny", "--json"] },
      { label: "読む (read)", argv: ["read", AGY_CONV, "--json"] },
      { label: "探す (search)", argv: ["search", AGY_CONV, "--query", "hello", "--json"] },
      { label: "状態確認 (status)", argv: ["status", AGY_CONV, "--json"] },
      { label: "イベント (events)", argv: ["events", "--conversation", AGY_CONV, "--json"] },
      { label: "見張り追加 (watch add)", argv: ["watch", "add", AGY_CONV, "--mode", "continue", "--json"] },
      { label: "見張り更新 (watch update)", argv: ["watch", "update", AGY_CONV, "--mode", "notify", "--json"] },
      { label: "見張り削除 (watch remove)", argv: ["watch", "remove", AGY_CONV, "--reason", "other", "--json"] },
      { label: "見張り受領 (watch ack)", argv: ["watch", "ack", AGY_CONV, "--token", "1", "--json"] },
      { label: "モデル変更 (set-model)", argv: ["set-model", AGY_CONV, "--model", "claude-opus-5-5", "--request-id", "r-sm", "--json"] },
      { label: "モード変更 (set-mode)", argv: ["set-mode", AGY_CONV, "--permission-mode", "plan", "--request-id", "r-md", "--json"] },
      { label: "開き直し (take-over)", argv: ["take-over", AGY_CONV, "--json"] },
      { label: "画面を開く (attach)", argv: ["attach", AGY_CONV], isTty: true },
    ];

    for (const c of cases) {
      const h = makeChatHarness({ conversationId: AGY_CONV, inStore: true, isTty: c.isTty ?? false });
      const code = await runChat(c.argv, h.deps);
      expect(code, `${c.label} exitCode`).toBe(EXIT.policy);
      if (c.argv.includes("--json")) {
        expect(h.json(), `${c.label} json`).toMatchObject({ ok: false, error: { code: "unsupported_agent" } });
      }
      expect(h.sent, `${c.label} should not call engine`).toEqual([]);
    }
  });

  test("store 未登録でも一覧が agent: agy を返す会話への send / set-model / set-mode / take-over / attach を unsupported_agent で拒否する", async () => {
    const UNREGISTERED_AGY = "33333333-3333-4333-8333-333333333333";
    const cases: Array<{ label: string; argv: string[]; isTty?: boolean }> = [
      { label: "send", argv: ["send", UNREGISTERED_AGY, "--request-id", "r-unreg-send", "--json"] },
      { label: "set-model", argv: ["set-model", UNREGISTERED_AGY, "--model", "claude-opus-5-5", "--request-id", "r-unreg-sm", "--json"] },
      { label: "set-mode", argv: ["set-mode", UNREGISTERED_AGY, "--permission-mode", "plan", "--request-id", "r-unreg-md", "--json"] },
      { label: "take-over", argv: ["take-over", UNREGISTERED_AGY, "--json"] },
      { label: "attach (with liveSession)", argv: ["attach", UNREGISTERED_AGY], isTty: true },
    ];

    for (const c of cases) {
      const h = makeChatHarness({
        conversationId: UNREGISTERED_AGY,
        inStore: false,
        listAgent: "agy",
        liveSessionName: "agy-live-1",
        isTty: c.isTty ?? false,
      });
      const code = await runChat(c.argv, h.deps);
      expect(code, `${c.label} exitCode`).toBe(EXIT.policy);
      if (c.argv.includes("--json")) {
        expect(h.json(), `${c.label} json`).toMatchObject({ ok: false, error: { code: "unsupported_agent" } });
      }
      expect(h.sent.some((m) => m["type"] === "session_start" || m["type"] === "chat_send")).toBe(false);
    }
  });

  test("store 未登録でも ~/.gemini/antigravity-cli/conversations/<id>.db がある会話への read / status / watch add / answer / approve を unsupported_agent で拒否する", async () => {
    const DISK_AGY = "44444444-4444-4444-8444-444444444444";
    const convDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const dbFile = path.join(convDir, `${DISK_AGY}.db`);
    fs.writeFileSync(dbFile, "");
    try {
      for (const argv of [
        ["read", DISK_AGY, "--json"],
        ["status", DISK_AGY, "--json"],
        ["watch", "add", DISK_AGY, "--mode", "continue", "--json"],
        ["answer", DISK_AGY, "q-disk", "--choice", "1", "--json"],
        ["approve", DISK_AGY, "ap-disk", "allow", "--json"],
      ]) {
        const h = makeChatHarness({ conversationId: DISK_AGY, inStore: false });
        expect(await runChat(argv, h.deps)).toBe(EXIT.policy);
        expect(h.json()).toMatchObject({ ok: false, error: { code: "unsupported_agent" } });
      }
    } finally {
      fs.rmSync(dbFile, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. タスク管理
// ---------------------------------------------------------------------------

async function openTestQueue(baseStore = taskMemoryStore()) {
  const store = {
    ...baseStore,
    async readSchedules() { return []; },
    async writeSchedules() {},
  };
  let id = 0;
  const queue = await TaskQueue.open({
    store,
    newId: () => `t-${++id}`,
    resolveProject: async (cwd) => (cwd.startsWith(projectA.path) ? projectA : { path: cwd, kind: "directory" }),
  });
  queues.push(queue);
  return { queue, store };
}

describe("H14-2: タスク管理は実行プリセット・プロバイダとして agy を拒否する", () => {
  const ctx = (requestId: string): TaskOperationContext => ({ origin: "app", requestId });

  test("decodeTaskExecution / decodeControlMessage が method: agy および api_single provider: agy を拒否する", () => {
    expect(() => decodeTaskExecution({ method: "agy", permissionMode: "default" })).toThrow();
    expect(() =>
      decodeTaskExecution({
        method: "api_single",
        provider: "agy",
        model: "gemini-4-neon-high",
        permissionMode: "default",
        budgetCents: 100,
      }),
    ).toThrow();

    expect(() =>
      decodeControlMessage(
        JSON.stringify({
          type: "task_put",
          v: 2,
          id: "tp-1",
          requestId: "r-tp-1",
          task: { cwd: "/work/a", prompt: "test", execution: { method: "agy", permissionMode: "default" } },
        }),
      ),
    ).toThrow();

    expect(() =>
      decodeControlMessage(
        JSON.stringify({
          type: "task_settings_set",
          v: 2,
          id: "ts-1",
          patch: { presets: [{ id: "p-agy", name: "Agy", execution: { method: "agy", permissionMode: "default" } }] },
        }),
      ),
    ).toThrow();
  });

  test("TaskQueue.put（新規作成・既存更新）・retry・putSchedule・setSettings がすべて agy を拒否する", async () => {
    const { queue, store } = await openTestQueue(
      taskMemoryStore([
        task("existing-queued", { status: "queued", execution: { method: "claude", permissionMode: "default" } }),
        task("existing-failed", { status: "failed", execution: { method: "claude", permissionMode: "default" } }),
      ]),
    );

    // 新規作成拒否
    const createRes = await queue.put(ctx("put-new-agy"), {
      task: {
        cwd: projectA.path,
        prompt: "agy で作業",
        execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution,
      },
    });
    expect(createRes).toEqual({ ok: false, error: "invalid_task" });
    expect(store.tasks).toHaveLength(2);

    // 更新拒否
    const updateRes = await queue.put(ctx("put-upd-agy"), {
      taskId: "existing-queued",
      task: {
        execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution,
      },
    });
    expect(updateRes).toEqual({ ok: false, error: "invalid_task" });

    // retry 時の実行方式変更拒否
    const retryRes = await queue.action(ctx("retry-agy"), "existing-failed", "retry", {
      execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution,
    });
    expect(retryRes).toEqual({ ok: false, error: "invalid_task" });

    // 繰り返しタスク作成拒否
    const scheduleRes = await queue.putSchedule(ctx("sched-agy"), {
      schedule: {
        cwd: projectA.path,
        title: "定期",
        prompt: "test",
        execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution,
        rule: { frequency: "daily", hour: 9, minute: 0 },
      },
    });
    expect(scheduleRes).toEqual({ ok: false, error: "invalid_task" });

    // プリセット設定更新拒否
    const settingsRes = await queue.setSettings(ctx("set-agy-preset"), {
      presets: [{ id: "agy-preset", name: "Agy", execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution }],
    });
    expect(settingsRes).toEqual({ ok: false, error: "invalid_settings" });
    expect(patchTaskSettings(defaultTaskSettings(), {
      presets: [{ id: "agy-preset", name: "Agy", execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution }],
    })).toEqual({ ok: false, error: "invalid_settings" });

    // 不正な設定値が渡っても executionForTask が agy プリセット起動を拒否する
    const tamperedSettings = {
      ...defaultTaskSettings(),
      presets: [{ id: "tampered-agy", name: "Agy", execution: { method: "agy", permissionMode: "default" } as unknown as TaskExecution }],
    };
    expect(executionForTask({ presetId: "tampered-agy" }, projectA, tamperedSettings)).toEqual({
      ok: false,
      error: "invalid_task",
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Tailii bot
// ---------------------------------------------------------------------------

describe("H14-3: Tailii bot は agy を実行プロバイダとして選べず、session_start の併用も拒否する", () => {
  test("bot の作成・更新・fallback・allowProvider・linkConversation で agy が拒否される", async () => {
    const root = trackTempDir("bot-policy-root");
    const store = new TailiiBotStore(root);
    const existing = store.save({
      id: "bot-claude-1",
      name: "Helper",
      persona: "careful",
      execution: { method: "claude" },
    });

    // 作成拒否 (store / handleTailiiBot)
    expect(() =>
      store.save({ name: "AgyBot", persona: "p", execution: { method: "agy" } }),
    ).toThrow("invalid_execution");
    expect(
      await handleTailiiBot(
        {
          type: "tailii_bot_request",
          v: 1,
          requestId: "bot-create-agy",
          action: "save",
          bot: { name: "AgyBot", persona: "p", execution: { method: "agy" } },
        },
        { store },
      ),
    ).toMatchObject({ ok: false, error: "invalid_execution" });

    // 更新で実行プロバイダを agy に変更拒否
    expect(
      await handleTailiiBot(
        {
          type: "tailii_bot_request",
          v: 1,
          requestId: "bot-update-agy",
          action: "save",
          confirmProvider: true,
          bot: { id: existing.id, execution: { method: "agy" } },
        },
        { store },
      ),
    ).toMatchObject({ ok: false, error: "invalid_execution" });

    // fallbackExecution に agy を指定しても拒否
    expect(
      await handleTailiiBot(
        {
          type: "tailii_bot_request",
          v: 1,
          requestId: "bot-fallback-agy",
          action: "save",
          confirmProvider: true,
          bot: { id: existing.id, fallbackExecution: { method: "agy" } },
        },
        { store },
      ),
    ).toMatchObject({ ok: false, error: "invalid_execution" });

    // allowProvider / linkConversation でも拒否
    expect(() => store.allowProvider(existing.id, "agy" as unknown as TailiiBotProvider, true)).toThrow("invalid_execution");
    expect(() =>
      store.linkConversation({
        botId: existing.id,
        sessionId: "conv-bot-agy-1",
        provider: "agy" as unknown as TailiiBotProvider,
        scopes: [{ kind: "main" }],
      }),
    ).toThrow("invalid_execution");
  });

  test("session_start で agentType: agy と bot 指定を混ぜると launch_failed で拒否される", async () => {
    const cwd = trackTempDir("agy-bot-start-cwd");
    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));
    const agyLauncher = vi.fn(async () => ({ exitCode: 0, errorText: "" }));
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      agyLauncher,
    });
    await engine.lines.nextOfType("channel_hello");

    // 1. tailiiBotId / tailiiBotTaskId / tailiiBotMissionId / tailiiBotConsultation
    const payloads = [
      { id: "ab-1", tailiiBotId: "bot-1" },
      { id: "ab-2", tailiiBotTaskId: "task-1" },
      { id: "ab-3", tailiiBotMissionId: "mission-1" },
      { id: "ab-4", tailiiBotConsultation: true },
    ];
    for (const extra of payloads) {
      engine.writeLine(
        JSON.stringify({
          type: "session_start",
          v: 2,
          cwd,
          name: `agy-bot-${extra.id}`,
          agentType: "agy",
          ...extra,
        }),
      );
      const err = decodeControlMessage(await engine.lines.nextOfType("error"));
      expect(err).toMatchObject({ id: extra.id, code: "launch_failed" });
    }

    // 2. Bot に紐づいた過去会話を agentType: agy で再開しようとする場合も拒否
    const { tailiiBots } = await import("../src/tailiiBot/store.js");
    const bot = tailiiBots.save({ id: "bot-resume-guard", name: "Guard", persona: "p", execution: { method: "claude" } });
    const botConvId = "55555555-5555-4555-8555-555555555555";
    tailiiBots.linkConversation({ botId: bot.id, sessionId: botConvId, provider: "claude", scopes: [{ kind: "main" }] });

    engine.writeLine(
      JSON.stringify({
        type: "session_start",
        v: 2,
        id: "ab-resume",
        cwd,
        name: "agy-bot-resume",
        agentType: "agy",
        resumeSessionId: botConvId,
      }),
    );
    const resumeErr = decodeControlMessage(await engine.lines.nextOfType("error"));
    expect(resumeErr).toMatchObject({ id: "ab-resume", code: "launch_failed" });
    expect(agyLauncher).not.toHaveBeenCalled();

    await engine.teardown();

    // 3. taskExecutionBotToken が設定された engine で agentType: agy を起動しようとした場合も拒否
    const engineWithTaskToken = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      agyLauncher,
      taskExecutionBotToken: "task-token-1",
    });
    await engineWithTaskToken.lines.nextOfType("channel_hello");
    engineWithTaskToken.writeLine(
      JSON.stringify({
        type: "session_start",
        v: 2,
        id: "ab-task-token",
        cwd,
        name: "agy-task-token",
        agentType: "agy",
      }),
    );
    const tokenErr = decodeControlMessage(await engineWithTaskToken.lines.nextOfType("error"));
    expect(tokenErr).toMatchObject({ id: "ab-task-token", code: "launch_failed" });
    expect(agyLauncher).not.toHaveBeenCalled();
    await engineWithTaskToken.teardown();
  });
});
