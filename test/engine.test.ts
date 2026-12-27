// engine.test.ts — EngineControl（engine サブコマンド）テスト
// Swift 版 EngineTests.swift の移植。in-memory ストリームで入力行を流し込み、出力行を検証する。

import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  CodexAppServerManager,
  type CodexAppServerThreadOptions,
} from "../src/codex/codexAppServer.js";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { ImageService } from "../src/chat/imageService.js";
import { CONCURRENT_MESSAGE_TYPES } from "../src/engine/engine.js";
import { ENGINE_HANDLERS } from "../src/engine/handlers/index.js";
import * as worktreeJanitor from "../src/engine/worktreeJanitor.js";
import { createApiDelegateHandlers } from "../src/engine/handlers/apiDelegate.js";
import { CLIENT_BUILD_PIN } from "../src/shared/clientBuild.js";
import {
  sendQuestionEventToEngine,
  sendRemotePendingToEngine,
  sendSessionProcessingToEngine,
} from "../src/hub/engineRelaySocket.js";
import type { EngineLauncher } from "../src/commands/launch.js";
import * as launch from "../src/commands/launch.js";
import type { CodexTurnControllerRuntime } from "../src/codex/codexNativeTurnController.js";
import { decodeHubClientLine, encodeHubMessage, type HubClientMessage } from "../src/hub/hubProtocol.js";
import type { HubLink } from "../src/hub/hubClient.js";
import { CodexSessionStore } from "../src/codex/codexSessionStore.js";
import { ClaudeSessionStore } from "../src/sessions/claudeSessionStore.js";
import { decodeControlMessage } from "../src/protocol.js";
import { readHeartbeat } from "../src/sessions/heartbeat.js";
import { AUTO_COMPACT_WINDOW_STREAM_ID, CLAUDE_CONTEXT_WINDOW_STREAM_ID, HISTORY_DONE_STREAM_ID, MODEL_FALLBACK_STREAM_ID, TranscriptTailer } from "../src/chat/transcriptTailer.js";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { injectQuestionAnswers } from "../src/hub/questionInjection.js";
import { readPackageVersion } from "../src/shared/version.js";
import { recordHostNotice } from "../src/shared/hostNotices.js";
import { tailiiBots } from "../src/tailiiBot/store.js";
import type { TaskExecutionBotContext } from "../src/tailiiBot/runtime.js";
import { terminalSupported } from "../src/terminal/terminalSupport.js";
import {
  MockTmuxRunner,
  makeTempDir,
  makeTempStore,
  ok,
  startEngine,
  waitForCommand,
} from "./helpers.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

function makeManager(runner: MockTmuxRunner, store = makeTempStore()): TmuxSessionManager {
  return new TmuxSessionManager({ runner: runner.runner, store });
}

function makeQuestionHub(manager: TmuxSessionManager, id: string): SessionHub {
  const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("question-hub"),
    metadataStore: manager.store, timeoutSeconds: 1800,
    questionInjector: (answers, session) => injectQuestionAnswers(answers, session, manager) });
  hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id,
    questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
  return hub;
}

describe("EngineControl — 横断制御チャネル", () => {
  test.each([true, false])("Codex の確定権限を前面会話の対応クライアントにだけ転送する (%s)", async (supportsPermissions) => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 0, agent: "codex", providerSessionId: "thread-work" });
    const manager = makeManager(new MockTmuxRunner(() => ok("")), store);
    vi.spyOn(manager, "reattach").mockResolvedValue({ kind: "attached",
      info: { name: "work", cwd: "/tmp/work", alive: true, providerSessionId: "thread-work" } });
    const hubLink: HubLink = { onMessage: null, onReconnect: null, close: vi.fn(),
      send(message) {
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, processing: false, pendingQuestion: null,
        }));
        return true;
      },
    };
    const engine = startEngine({ sessionManager: manager, hubLink, metadataStore: store });
    try {
      expect(decodeControlMessage(await engine.lines.nextOfType("channel_hello")))
        .toMatchObject({ codexConfirmedPermissions: 1 });
      engine.writeLine(JSON.stringify({ type: "channel_hello", v: 1, maxVersion: 2,
        ...(supportsPermissions ? { codexConfirmedPermissions: 1 } : {}) }));
      engine.writeLine(JSON.stringify({ type: "session_reattach", v: 2, id: "attach", name: "work" }));
      await engine.lines.nextOfType("session_processing_state");
      const permissions = { type: "codex_confirmed_permissions", v: 1, state: "confirmed", approvalPolicy: "never" } as const;
      hubLink.onMessage?.({ type: "conversation_event", session: "other", serverSeq: 0, payload: { ...permissions, session: "other" } });
      hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0, payload: { ...permissions, session: "other" } });
      hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0, payload: { ...permissions, session: "work" } });
      hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 1,
        payload: { type: "chat_output", v: 1, streamId: "after", role: "assistant", text: "after", eof: true } });
      const received = [];
      for (;;) {
        const line = decodeControlMessage(await engine.lines.next());
        if (line.type === "chat_output" && line.streamId === "after") break;
        if (line.type === "codex_confirmed_permissions") received.push(line);
      }
      expect(received).toEqual(supportsPermissions ? [{ ...permissions, session: "work" }] : []);
    } finally {
      await engine.teardown();
    }
  });

  test.each([true, false])("タスクの bot 文脈は hub の認証がある場合だけ通常の Codex 会話に渡す (%s)", async (authorized) => {
    const context: TaskExecutionBotContext = { botId: "selected", provider: "codex", projectPath: "/original-project",
      ownerAtStart: false, missionName: "公開準備", taskTitle: "見直し",
      scopes: [{ kind: "main" }, { kind: "project", id: "/original-project" }, { kind: "task", id: "task-one" }] };
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue({
      id: context.botId, name: "作業役", persona: "確認しながら進める", authority: "propose",
      whenUnavailable: "wait", execution: { method: "claude", model: "opus" }, allowedProviders: ["claude", "codex"],
    });
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: vi.fn(),
      send(message) {
        if (message.type === "task_execution_bot_context") queueMicrotask(() => hubLink.onMessage?.({
          type: "task_execution_bot_context_result", id: message.id,
          context: authorized && message.token === "task-capability" && message.session === "s-tsk123" ? context : undefined,
        }));
        if (message.type === "runtime_claim") queueMicrotask(() => hubLink.onMessage?.({
          type: "runtime_claim_result", id: message.id, status: "granted",
        }));
        return true;
      },
    };
    const launcher = vi.fn<EngineLauncher>(async () => ({ exitCode: 1, errorText: "end test at launch" }));
    const cwd = makeTempDir("task-worktree");
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      codexLauncher: launcher, hubLink, taskExecutionBotToken: "task-capability" });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "channel_hello", v: 1, maxVersion: 2, clientKind: "cli" }));
      engine.writeLine(JSON.stringify({ type: "session_start", v: 2, id: "task-bot-start", cwd, name: "s-tsk123",
        agentType: "codex", codexModel: "gpt-5.6", codexSandbox: "workspace-write", tailiiBotId: context.botId }));
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "task-bot-start", code: authorized ? "launch_failed" : "bot_context_not_found",
      });
      if (authorized) expect(launcher).toHaveBeenCalledWith(cwd, "s-tsk123", null, null, null, null, {
        codexModel: "gpt-5.6", codexSandbox: "workspace-write", tailiiBot: context,
      });
      else expect(launcher).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      await engine.teardown();
    }
  });

  test.each([
    { pathForm: "tilde", assignment: "selected", scoped: false, ownerAtStart: true },
    { pathForm: "relative", assignment: "another", scoped: false, ownerAtStart: false },
    { pathForm: "absolute", assignment: "none", scoped: false, ownerAtStart: false },
    { pathForm: "absolute", assignment: "legacy", scoped: false, ownerAtStart: false },
    { pathForm: "absolute", assignment: "timeout", scoped: false, ownerAtStart: false },
    { pathForm: "absolute", assignment: "disconnected", scoped: false, ownerAtStart: false },
    { pathForm: "relative", assignment: "another", scoped: true, ownerAtStart: false },
  ])("プロジェクトの bot 会話は $pathForm を正規化して担当を記録する ($assignment, scoped=$scoped)", async ({
    pathForm, assignment, scoped, ownerAtStart,
  }) => {
    const root = makeTempDir("bot-project");
    const repository = path.join(root, "main");
    const worktree = path.join(root, "worktree");
    const subfolder = path.join(worktree, "subfolder");
    fs.mkdirSync(repository);
    const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "initial");
    git("worktree", "add", "--detach", worktree);
    fs.mkdirSync(subfolder);
    const projectPath = fs.realpathSync(repository);
    const cwd = pathForm === "tilde" ? "~/" + path.relative(homedir(), subfolder)
      : pathForm === "relative" ? "subfolder" : subfolder;
    const baseDir = pathForm === "relative" ? "~/" + path.relative(homedir(), worktree) : undefined;
    const botId = "selected";
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue({
      id: botId, name: "作業役", persona: "", authority: "propose",
      whenUnavailable: "wait", execution: { method: "codex" }, allowedProviders: ["codex"],
    });
    const scopes = [{ kind: "main" }, { kind: "project", id: projectPath }] as const;
    const taskCwd = path.join(repository, "task-folder");
    fs.mkdirSync(taskCwd);
    const taskScopes = [...scopes, { kind: "task" as const, id: "task-one" }];
    const requests: Extract<HubClientMessage, { type: "tailii_bot_context" }>[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: vi.fn(),
      send(message) {
        if (message.type === "tailii_bot_context") {
          requests.push(message);
          if (assignment === "disconnected") return false;
          if (assignment !== "timeout") queueMicrotask(() => hubLink.onMessage?.({
            type: "tailii_bot_context_result", id: message.id,
            assignedBotId: assignment === "selected" || assignment === "another" ? assignment : undefined,
            missionName: scoped ? "公開準備" : undefined,
            taskTitle: scoped ? "見直し" : undefined,
            // An older hub could send context for an ordinary project lookup.
            context: scoped || assignment === "legacy" ? { botId, cwd: taskCwd, scopes: taskScopes } : undefined,
          }));
        }
        if (message.type === "runtime_claim") queueMicrotask(() => hubLink.onMessage?.({
          type: "runtime_claim_result", id: message.id, status: "granted",
        }));
        return true;
      },
    };
    const launcher = vi.fn<EngineLauncher>(async () => ({ exitCode: 1, errorText: "end test at launch" }));
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      codexLauncher: launcher, hubLink });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "channel_hello", v: 1, maxVersion: 2, clientKind: "cli" }));
      engine.writeLine(JSON.stringify({ type: "session_start", v: 2, id: "project-bot-start", cwd, baseDir,
        name: "project-bot", tailiiBotId: botId, tailiiBotTaskId: scoped ? "task-one" : undefined }));
      expect(decodeControlMessage(await engine.lines.nextOfType("error", 3_000))).toMatchObject({
        id: "project-bot-start", code: "launch_failed",
      });
      expect(requests).toEqual([expect.objectContaining({ projectPath, taskId: scoped ? "task-one" : undefined })]);
      expect(launcher).toHaveBeenCalledWith(scoped ? taskCwd : cwd, "project-bot", baseDir ?? null, null, null, null,
        expect.objectContaining({ tailiiBot: expect.objectContaining({
          botId, projectPath, ownerAtStart, scopes: scoped ? taskScopes : scopes,
          missionName: scoped ? "公開準備" : undefined, taskTitle: scoped ? "見直し" : undefined,
        }) }));
    } finally {
      get.mockRestore();
      await engine.teardown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])("bot を指定した Claude タスクを開き直す (別名で API 作業が開いている %s)", async (apiAlive) => {
    const context: TaskExecutionBotContext = { botId: "selected", provider: "claude", projectPath: "/project",
      scopes: [{ kind: "main" }, { kind: "task", id: "task-one" }] };
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue({
      id: context.botId, name: "作業役", persona: "", authority: "propose", whenUnavailable: "wait",
      execution: { method: "claude", model: "opus" }, allowedProviders: ["claude"],
    });
    const prior = { ...context, provider: "claude_api" as const, sessionId: "prior", token: "conversation-token" };
    const link = vi.spyOn(tailiiBots, "conversation").mockReturnValue(prior);
    const taskLauncher = vi.fn<EngineLauncher>(async () => ({ exitCode: 1, errorText: "end test at launch" }));
    const factory = vi.spyOn(launch, "makeSessionLauncher").mockReturnValue(taskLauncher);
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: vi.fn(),
      send(message) {
        if (message.type === "task_execution_bot_context") queueMicrotask(() => hubLink.onMessage?.({
          type: "task_execution_bot_context_result", id: message.id, context,
        }));
        if (message.type === "runtime_claim") queueMicrotask(() => hubLink.onMessage?.({
          type: "runtime_claim_result", id: message.id, status: "granted",
        }));
        return true;
      },
    };
    const cwd = makeTempDir("task-resume");
    const manager = makeManager(new MockTmuxRunner(() => ok("")));
    if (apiAlive) vi.spyOn(manager, "list").mockResolvedValue([
      { name: "api-alias", cwd, alive: true, agent: "claude", executionRoute: "api", providerSessionId: prior.sessionId },
    ]);
    const engine = startEngine({ sessionManager: manager, metadataStore: manager.store,
      hubLink, taskExecutionBotToken: "task-capability" });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "channel_hello", v: 1, maxVersion: 2, clientKind: "cli" }));
      engine.writeLine(JSON.stringify({ type: "session_start", v: 2, id: "task-bot-resume", cwd, name: "s-tsk123",
        agentType: "claude", resumeSessionId: prior.sessionId, model: "sonnet", permissionMode: "plan",
        tailiiBotId: context.botId }));
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "task-bot-resume", code: apiAlive ? "held_externally" : "launch_failed",
      });
      if (apiAlive) expect(taskLauncher).not.toHaveBeenCalled();
      else {
        expect(factory).toHaveBeenCalledWith(expect.objectContaining({
          innerCommand: expect.stringMatching(/--model sonnet.*--permission-mode plan/),
        }));
        expect(taskLauncher).toHaveBeenCalledWith(cwd, "s-tsk123", null, prior.sessionId, null, null,
          expect.objectContaining({ tailiiBot: { ...prior, provider: "claude" } }));
      }
    } finally {
      factory.mockRestore();
      link.mockRestore();
      get.mockRestore();
      await engine.teardown();
    }
  });

  test("購読を名乗った接続だけに切断中のお知らせを送り、同じ hello では再送しない", async () => {
    const homeDir = makeTempDir("host-notices");
    recordHostNotice("device_registered", "SHA256:example", homeDir);
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), homeDir });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"type":"channel_hello","v":1,"maxVersion":2}');
      await expect(engine.lines.nextOfType("host_notices", 100)).rejects.toThrow("timeout");
      const hello = '{"type":"channel_hello","v":1,"maxVersion":2,"hostNotices":true}';
      engine.writeLine(hello);
      const snapshot = decodeControlMessage(await engine.lines.nextOfType("host_notices"));
      expect(snapshot).toMatchObject({
        v: 2, entries: [{ kind: "device_registered", subject: "SHA256:example" }],
      });
      engine.writeLine(hello);
      await expect(engine.lines.nextOfType("host_notices", 100)).rejects.toThrow("timeout");
    } finally {
      await engine.teardown();
    }
  });

  test("再オープン時と live 更新で現在会話の処理中状態を iOS へ同期する", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("processing-state-hub"),
      metadataStore: store,
      timeoutSeconds: 1_800,
    });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toEqual({
      type: "session_processing_state", v: 2, session: "work", active: true, startedAtMs: expect.any(Number),
    });

    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done" });
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toEqual({
      type: "session_processing_state", v: 2, session: "work", active: false,
    });
    await engine.teardown();
  });

  test("処理中の非前面会話は hook ごとの session_processing(active) で背景購読を再送しない（全履歴 backfill 嵐の根治）", async () => {
    // 実測 2026-09-07: ツール呼び出しのたびに hub が active を配信し、engine が毎回 conversation_subscribe を
    // 再送 → Hub は既存購読者の afterSeq 回収（背景中は床値で固定）で全履歴 backfill → 1 会話で毎分 70 回超の
    // tail 再起動・249 行 × 回数の再送が iOS へ流れていた。
    const store = makeTempStore();
    store.put({ name: "bg-work", cwd: "/tmp/bg-work", createdAt: 1, agent: "claude" });
    const log = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("bg-subscribe-once-hub"),
      metadataStore: store, timeoutSeconds: 1_800, log,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("bg-work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");

    // PreToolUse / PostToolUse のたびに hub は active を配信する（同値でも畳まない）。
    for (let i = 0; i < 3; i += 1) {
      hub.handleRelayMessage({ type: "session_processing", session: "bg-work", state: "active" });
      await engine.lines.nextOfType("session_processing_state");
    }
    // probe の応答で hub link の送出完了を同期する。
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    const subscribes = log.mock.calls.filter(
      ([message]) => typeof message === "string" && message.startsWith("audit subscribe session=bg-work"),
    );
    expect(subscribes).toHaveLength(1);
    expect(hub.actors.get("bg-work")?.subscribers.size).toBe(1);
    await engine.teardown();
  });

  test.each([false, true])("履歴ページを返し、対応を名乗ったアプリにだけモデル一時切替を添える (%s)", async (modelFallback) => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude", providerSessionId: "p-1" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("history-page-engine-hub"),
      metadataStore: store, timeoutSeconds: 1_800,
      tailFactory: (write) => ({
        open() {
          write({ type: "chat_output", v: 1, streamId: "a1", role: "assistant", text: "hi", eof: true });
          write({ type: "chat_output", v: 1, streamId: MODEL_FALLBACK_STREAM_ID, role: "system", text: "null", eof: true });
          write({ type: "chat_output", v: 1, streamId: AUTO_COMPACT_WINDOW_STREAM_ID, role: "system", text: "400000", eof: true });
          write({ type: "chat_output", v: 1, streamId: CLAUDE_CONTEXT_WINDOW_STREAM_ID, role: "system", text: "1000000", eof: true });
          write({ type: "chat_output", v: 1, streamId: HISTORY_DONE_STREAM_ID, role: "system", text: "", eof: true });
        },
        stop() {},
      }),
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(JSON.stringify({ type: "channel_hello", v: 2, maxVersion: 2,
      ...(modelFallback ? { modelFallback: 1 } : {}) }));

    engine.writeLine('{"id":"hp1","limit":24,"name":"work","type":"history_page_request","v":2}');
    const page = decodeControlMessage(await engine.lines.nextOfType("history_page_response"));
    expect(page).toMatchObject({ type: "history_page_response", id: "hp1", hasMore: false });
    expect((page as { lines: string[] }).lines.map((line) => JSON.parse(line).streamId))
      .toEqual(modelFallback ? ["a1", MODEL_FALLBACK_STREAM_ID] : ["a1"]);

    engine.writeLine('{"id":"hp2","limit":24,"name":"missing","type":"history_page_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      id: "hp2", code: "history_page_failed",
    });
    await engine.teardown();
  });

  test.each([undefined, 1, 2])("対応版に応じて自動圧縮と Claude の実測上限を転送する (%s)", async (autoCompactWindow) => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: vi.fn(),
      send(message) {
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session, pendingQuestion: null, processing: false,
        }));
        return true;
      },
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "channel_hello", v: 2, maxVersion: 2,
        autoCompactWindow }));
      engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
      await engine.lines.nextOfType("session_list_response");
      const publish = (serverSeq: number, streamId: string, text: string): void => hubLink.onMessage?.({
        type: "conversation_event", session: "work", serverSeq,
        payload: { type: "chat_output", v: 1, streamId, role: "system", text, eof: true },
      });
      publish(1, AUTO_COMPACT_WINDOW_STREAM_ID, "400000");
      publish(0, CLAUDE_CONTEXT_WINDOW_STREAM_ID, "1000000");
      publish(2, CLAUDE_CONTEXT_WINDOW_STREAM_ID, "200000");
      publish(3, HISTORY_DONE_STREAM_ID, "1000");
      const next = async () => decodeControlMessage(await engine.lines.nextOfType("chat_output"));
      if (autoCompactWindow) expect(await next()).toMatchObject({ streamId: AUTO_COMPACT_WINDOW_STREAM_ID, text: "400000" });
      if (autoCompactWindow === 2) {
        expect(await next()).toMatchObject({ streamId: CLAUDE_CONTEXT_WINDOW_STREAM_ID, text: "1000000" });
        expect(await next()).toMatchObject({ streamId: CLAUDE_CONTEXT_WINDOW_STREAM_ID, text: "200000" });
      }
      expect(await next()).toMatchObject({ streamId: HISTORY_DONE_STREAM_ID });
    } finally {
      await engine.teardown();
    }
  });

  test.each([0, 1759300000000])("開き直しの newerThanMs=%i をそのまま Hub の購読へ渡す", async (newerThanMs) => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const log = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("reattach-since-hub"),
      metadataStore: store, timeoutSeconds: 1_800, log,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(JSON.stringify({ id: "open", name: "work", newerThanMs, type: "session_reattach", v: 2 }));
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    const subscribes = log.mock.calls.filter(
      ([message]) => typeof message === "string" && message.startsWith("audit subscribe session=work"),
    );
    expect(subscribes).toHaveLength(1);
    expect(subscribes[0]![0]).toContain(`afterSeq=- newerThanMs=${newerThanMs}`);
    await engine.teardown();
  });

  test("処理中会話からの離脱（session_idle_hint）は背景購読を残す（即時 unsubscribe で engine と Hub が食い違わない）", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("idle-hint-bg-hub"),
      metadataStore: store, timeoutSeconds: 1_800,
    });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    await engine.lines.nextOfType("session_processing_state");
    expect(hub.actors.get("work")?.subscribers.size).toBe(1);

    engine.writeLine('{"id":"H1","name":"work","type":"session_idle_hint","v":2}');
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    // 前面購読は背景購読（preview=false）へ降格するだけで、購読自体は残る（処理中ログの同期が続く）。
    const actor = hub.actors.get("work");
    expect(actor?.subscribers.size).toBe(1);
    expect([...(actor?.subscribers.values() ?? [])].every((state) => state.preview === false)).toBe(true);
    await engine.teardown();
  });

  test("Hub の retire（kill / demote / reclaim）後は次の処理中通知で背景購読を張り直す", async () => {
    const store = makeTempStore();
    store.put({ name: "bg-work", cwd: "/tmp/bg-work", createdAt: 1, agent: "claude" });
    const log = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("bg-retire-hub"),
      metadataStore: store, timeoutSeconds: 1_800, log,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("bg-work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    hub.handleRelayMessage({ type: "session_processing", session: "bg-work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    expect(hub.actors.get("bg-work")?.subscribers.size).toBe(1);

    // reaper の demote 等と同じ集約点（retireSession）で actor と購読が消える → engine へ conversation_retired。
    hub.handleClientMessage({}, JSON.stringify({ type: "session_retire", session: "bg-work" }));
    engine.writeLine('{"id":"probe2","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    expect(hub.actors.has("bg-work")).toBe(false);

    // 同名で再び処理中になった（例: 端末側で claude を起動し直した）→ 台帳が同期済みなので再購読する。
    hub.handleRelayMessage({ type: "session_processing", session: "bg-work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine('{"id":"probe3","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    const subscribes = log.mock.calls.filter(
      ([message]) => typeof message === "string" && message.startsWith("audit subscribe session=bg-work"),
    );
    expect(subscribes).toHaveLength(2);
    expect(hub.actors.get("bg-work")?.subscribers.size).toBe(1);
    await engine.teardown();
  });

  test("Hub の retire 後、前面会話はその場では張り直さず（heartbeat 蘇生 → tick ごとの retire ループを避ける）、次の処理中通知で 1 回だけ境界付きで張り直す", async () => {
    const projectsRoot = makeTempDir("retire-active-projects");
    const cwd = makeTempDir("retire-active-cwd");
    const dir = path.join(projectsRoot, claudeProjectSlug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const transcript = path.join(dir, "id-work.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "user", timestamp: "2026-09-07T00:00:00.000Z", uuid: "u1",
        message: { role: "user", content: "古い発話" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-09-07T00:00:01.000Z", uuid: "a1",
        message: { role: "assistant", content: [{ type: "text", text: "古い応答" }] } }),
    ].join("\n") + "\n");
    const store = makeTempStore();
    store.put({ name: "work", cwd, createdAt: 1, agent: "claude", claudeSessionId: "id-work" });
    const log = vi.fn();
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    // 本物の tail factory は harness が組む hub にだけ付く（hub を注入すると tail は無い）。
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, hubLog: log, chatTailProjectsRoot: projectsRoot,
    });
    const hub = engine.hub;
    await engine.lines.nextOfType("channel_hello");
    // 開く → 履歴（2 行）が前面へ流れる = 最終転送時刻が記録される。
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    for (;;) {
      const line = await engine.lines.nextOfType("chat_output");
      if (line.includes("pc:history-done")) break;
    }
    // 開いたまま retire（agent プロセス死亡等）→ 前面購読は張り直さない（actor も heartbeat も蘇生しない）。
    hub.handleClientMessage({}, JSON.stringify({ type: "session_retire", session: "work" }));
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    const subscribesFor = (preview: "true" | "false") => log.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.startsWith(`audit subscribe session=work preview=${preview}`));
    expect(subscribesFor("true")).toHaveLength(1);
    expect(hub.actors.has("work")).toBe(false);

    // 同名で処理中になった（端末側で claude を起動し直した = hook が動いた）→ 開いたままの前面会話を
    // 1 回だけ張り直す。Hub 世代内の seq は消えているので最終転送時刻を境界にする（全履歴再生を避ける）。
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine('{"id":"probe2","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    const foreground = subscribesFor("true");
    expect(foreground).toHaveLength(2);
    expect(foreground[1]).toMatch(/newerThanMs=\d+/);
    expect(hub.actors.get("work")?.subscribers.size).toBe(1);
    // 以後の処理中通知（hook ごと）では張り直さない（1 回だけ）。
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine('{"id":"probe3","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    expect(subscribesFor("true")).toHaveLength(2);
    await engine.teardown();
  });

  test("処理中会話からの離脱で背景購読を落とさない（done の 2 秒猶予中に開き直して再び処理中にした後・猶予経過後も）", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("idle-hint-timer-hub"),
      metadataStore: store, timeoutSeconds: 1_800,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    // 背景で処理中 → done（unwatch の 2 秒猶予タイマーが立つ）。
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "done" });
    await engine.lines.nextOfType("session_processing_state");
    // 猶予中に開く（前面へ）→ 再び処理中 → 離脱（背景購読へ降格）。
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine('{"id":"H1","name":"work","type":"session_idle_hint","v":2}');
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    expect(hub.actors.get("work")?.subscribers.size).toBe(1);
    // 猶予（2 秒）を過ぎても購読は残る（離脱の末尾で無条件に unsubscribe していた旧実装の退行防止）。
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(hub.actors.get("work")?.subscribers.size).toBe(1);
    await engine.teardown();
  }, 10_000);

  test("Hub の retire で処理中の読みモデルも落とし、iOS へ処理完了を通知する", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("retire-processing-hub"),
      metadataStore: store, timeoutSeconds: 1_800,
    });
    hub.handleRelayMessage({ type: "session_processing", session: "work", state: "active" });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    // 開いている会話（前面購読）が処理中のまま retire（demote: agent プロセス死亡等）される。
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "work", active: true, startedAtMs: expect.any(Number) });
    hub.handleClientMessage({}, JSON.stringify({ type: "session_retire", session: "work" }));
    // retire は done を broadcast しないが、conversation_retired を受けた engine が処理中を落として通知する。
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "work", active: false });
    await engine.teardown();
  });

  test("一覧 watch 有効中だけ非前面会話の pane_preview を iOS へリレーする", async () => {
    const store = makeTempStore();
    store.put({ name: "bg-work", cwd: "/tmp/bg-work", createdAt: 1, agent: "claude" });
    let pumpWrite: ((payload: import("../src/protocol.js").ControlMessage) => void) | null = null;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("watch-relay-hub"),
      metadataStore: store,
      timeoutSeconds: 1_800,
      previewPumpFactory: (write) => {
        pumpWrite = write;
        return { start: vi.fn(), stop: vi.fn() };
      },
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("bg-work\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // watch 有効化（probe の error 応答で input 処理完了を同期する）。
    engine.writeLine('{"enabled":true,"type":"session_preview_watch","v":2}');
    engine.writeLine('{"id":"probe1","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    hub.handleRelayMessage({ type: "session_processing", session: "bg-work", state: "active" });
    await engine.lines.nextOfType("session_processing_state");
    expect(pumpWrite).not.toBeNull();
    pumpWrite?.({
      type: "pane_preview", v: 2, session: "bg-work", seq: 1, active: true, text: "✻ Thinking…",
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("pane_preview"))).toEqual({
      type: "pane_preview", v: 2, session: "bg-work", seq: 1, active: true, text: "✻ Thinking…",
    });

    // watch 無効化後は同じ会話のフレームが届かない（probe2 の応答まで pane_preview 不在）。
    engine.writeLine('{"enabled":false,"type":"session_preview_watch","v":2}');
    engine.writeLine('{"id":"probe2","type":"image_fetch_request","v":2}');
    await engine.lines.nextOfType("error");
    pumpWrite?.({
      type: "pane_preview", v: 2, session: "bg-work", seq: 2, active: true, text: "✻ More…",
    });
    engine.writeLine('{"id":"probe3","type":"image_fetch_request","v":2}');
    for (;;) {
      const line = await engine.lines.next();
      expect(line).not.toContain('"type":"pane_preview"');
      if (line.includes('"id":"probe3"')) break;
    }
    await engine.teardown();
  });

  test("フォーカス外の処理中会話を購読し session 付き差分として配信する", async () => {
    const store = makeTempStore();
    store.put({
      name: "background-work", cwd: "/tmp/background-work", createdAt: 1,
      agent: "claude", providerSessionId: "provider-background",
    });
    let publish: ((payload: import("../src/protocol.js").ControlMessage) => void) | null = null;
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("background-sync-hub"),
      metadataStore: store,
      timeoutSeconds: 1_800,
      tailFactory: (write) => {
        publish = write;
        return { open: vi.fn(), stop: vi.fn() };
      },
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("background-work\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, hub,
    });
    await engine.lines.nextOfType("channel_hello");

    hub.handleRelayMessage({
      type: "session_processing", session: "background-work", state: "active",
    });
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toEqual({
      type: "session_processing_state", v: 2, session: "background-work", active: true, startedAtMs: expect.any(Number),
    });
    expect(publish).not.toBeNull();
    publish?.({
      type: "chat_output", v: 2, streamId: "answer-1",
      role: "assistant", text: "background answer", eof: true,
    });

    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_chat_output"),
    )).toEqual({
      type: "session_chat_output",
      v: 2,
      session: "background-work",
      serverSeq: 1,
      streamId: "answer-1",
      role: "assistant",
      text: "background answer",
      eof: true,
    });
    publish?.({
      type: "chat_stream_alias",
      v: 2,
      streamId: "history-answer-1",
      aliasStreamIds: ["answer-1"],
    });

    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_chat_stream_alias"),
    )).toEqual({
      type: "session_chat_stream_alias",
      v: 2,
      session: "background-work",
      serverSeq: 2,
      streamId: "history-answer-1",
      aliasStreamIds: ["answer-1"],
    });
    publish?.({
      type: "tool_activity",
      v: 2,
      activity: {
        id: "tool-background-1",
        name: "Bash",
        label: "バックグラウンド処理",
        command: "npm test",
        commandTruncated: false,
        description: "テストを実行",
        descriptionTruncated: false,
      },
    });

    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_tool_activity"),
    )).toEqual({
      type: "session_tool_activity",
      v: 2,
      session: "background-work",
      serverSeq: 3,
      activity: {
        id: "tool-background-1",
        name: "Bash",
        label: "バックグラウンド処理",
        command: "npm test",
        commandTruncated: false,
        description: "テストを実行",
        descriptionTruncated: false,
      },
    });

    // background wire を持たない event は checkpoint gap として保持し、後続の
    // session_chat_output を表示できても seq を飛び越えない。
    publish?.({
      type: "image_available", v: 2, id: "image-background-1", path: "/tmp/bg.png",
      mime: "image/png", thumbnail: "AA==", width: 1, height: 1,
    });
    publish?.({
      type: "subagent_node", v: 2,
      node: { nodeId: "agent-bg", toolUseId: "tool-bg", parentNodeId: null,
        agentType: "Explore", label: "調査", depth: 1, status: "running", ts: 1 },
    });
    publish?.({
      type: "chat_output", v: 2, streamId: "answer-after-gap",
      role: "assistant", text: "after gap", eof: true,
    });
    await engine.lines.nextOfType("session_chat_output");

    // processing 完了・unsubscribe の有無にかかわらず前面昇格は floor(seq=3)から replay。
    engine.writeLine('{"id":"open-bg","name":"background-work","type":"session_reattach","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("image_available"))).toMatchObject({
      type: "image_available", id: "image-background-1",
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("subagent_node"))).toMatchObject({
      type: "subagent_node", node: { nodeId: "agent-bg" },
    });
    await engine.teardown();
  });

  test("別会話の API 進捗は状態スナップショット・更新・完了を session 付きのまま届ける", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false,
        }));
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
      await engine.lines.nextOfType("session_list_response");
      hubLink.onMessage?.({ type: "session_processing", session: "cs-api", state: "active" });
      const status = {
        type: "api_agent_status" as const, v: 2, session: "cs-api", state: "running" as const, model: "m",
        budget: { turnUsd: 0, conversationUsd: 0, maxTurns: 0 },
        usage: { totalUsd: 0, turns: 0, unconfirmedTurns: 0 }, queued: 0,
      };
      for (const [serverSeq, progress] of [[0, { phase: "thinking" }], [1, { phase: "tool", toolName: "Read" }]] as const) {
        const payload = { ...status, progress };
        hubLink.onMessage?.({ type: "conversation_event", session: "cs-api", serverSeq, payload });
        expect(decodeControlMessage(await engine.lines.nextOfType("api_agent_status"))).toEqual(payload);
      }
      // done の直後も購読の猶予中なので、最後の idle まで取りこぼさない。
      hubLink.onMessage?.({ type: "session_processing", session: "cs-api", state: "done" });
      const idle = { ...status, state: "idle" as const };
      hubLink.onMessage?.({ type: "conversation_event", session: "cs-api", serverSeq: 2, payload: idle });
      expect(decodeControlMessage(await engine.lines.nextOfType("api_agent_status"))).toEqual(idle);
    } finally {
      await engine.teardown();
    }
  });

  test("subagent transcript 全文要求を現在会話の Hub tail へ中継する", async () => {
    const store = makeTempStore();
    store.put({
      name: "work",
      cwd: "/tmp/work",
      createdAt: 1,
      agent: "claude",
      providerSessionId: "provider-1",
    });
    const transcript = vi.fn(() => ({
      entries: [
        { role: "user" as const, text: "調査して", ts: 1_000 },
        { role: "assistant" as const, text: "完了しました", ts: 2_000 },
      ],
      omitted: 3,
    }));
    const tail: import("../src/hub/sessionHub.js").HubTail = {
      open: vi.fn(),
      stop: vi.fn(),
      subagentTranscript: transcript,
    };
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("subagent-transcript-hub"),
      metadataStore: store,
      timeoutSeconds: 1_800,
      tailFactory: () => tail,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine(
      '{"id":"transcript-1","nodeId":"agent-a","type":"subagent_transcript_request","v":2}',
    );

    expect(decodeControlMessage(
      await engine.lines.nextOfType("subagent_transcript_response"),
    )).toEqual({
      type: "subagent_transcript_response",
      v: 2,
      id: "transcript-1",
      nodeId: "agent-a",
      entries: [
        { role: "user", text: "調査して", ts: 1_000 },
        { role: "assistant", text: "完了しました", ts: 2_000 },
      ],
      omitted: 3,
    });
    expect(transcript).toHaveBeenCalledWith("agent-a", undefined);

    // さかのぼり読み（agent-conversation-paging）: before が hub の tail まで届く。
    engine.writeLine(
      '{"before":120,"id":"transcript-2","nodeId":"agent-a","type":"subagent_transcript_request","v":2}',
    );
    await engine.lines.nextOfType("subagent_transcript_response");
    expect(transcript).toHaveBeenLastCalledWith("agent-a", 120);
    await engine.teardown();
  });

  test("背景コマンドの停止要求を現在会話の Hub tail へ中継し、結果を返す", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude", providerSessionId: "provider-1" });
    const stopBackgroundCommand = vi.fn(async (nodeId: string) =>
      nodeId === "bstuck" ? { status: "failed" as const, error: "プロセスが終了しませんでした" } : { status: "stopped" as const });
    const tail: import("../src/hub/sessionHub.js").HubTail = { open: vi.fn(), stop: vi.fn(), stopBackgroundCommand };
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("bg-stop-hub"), metadataStore: store,
      timeoutSeconds: 1_800, tailFactory: () => tail,
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");

    engine.writeLine('{"id":"bs1","nodeId":"b1sf98mak","type":"background_command_stop_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("background_command_stop_response"))).toEqual({
      type: "background_command_stop_response", v: 2, id: "bs1", nodeId: "b1sf98mak", status: "stopped",
    });
    expect(stopBackgroundCommand).toHaveBeenCalledWith("b1sf98mak");

    engine.writeLine('{"id":"bs2","nodeId":"bstuck","type":"background_command_stop_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("background_command_stop_response"))).toEqual({
      type: "background_command_stop_response", v: 2, id: "bs2", nodeId: "bstuck", status: "failed",
      error: "プロセスが終了しませんでした",
    });
    await engine.teardown();
  });

  test("会話を開いていない（または tail が停止に対応しない）ときの停止要求は not_found を返す", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude", providerSessionId: "provider-1" });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("bg-stop-hub-none"), metadataStore: store,
      timeoutSeconds: 1_800, tailFactory: () => ({ open: vi.fn(), stop: vi.fn() }),
    });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");
    // 会話を開く前（前面の会話なし）。
    engine.writeLine('{"id":"bs0","nodeId":"b1","type":"background_command_stop_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("background_command_stop_response"))).toMatchObject({
      id: "bs0", status: "not_found",
    });
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine('{"id":"bs1","nodeId":"b1","type":"background_command_stop_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("background_command_stop_response"))).toMatchObject({
      id: "bs1", status: "not_found",
    });
    await engine.teardown();
  });

  test("Hub 世代変更時は旧 afterSeq を捨て、切断時刻から再購読する", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude",
      providerSessionId: "provider-1" });
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false,
        }));
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null });
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    const now = vi.spyOn(Date, "now").mockReturnValue(200_000);
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 7,
      payload: { type: "chat_output", v: 1, streamId: "visible", role: "assistant", text: "visible", eof: true } });
    await engine.lines.nextOfType("chat_output");

    sent.length = 0;
    // 同じ世代でも Hub の tail は購読者 0 人で止まり頭から再生し直すので、届け済みの範囲を
    // 取り直さないよう最終転送時刻 − 5 秒の境界も添える（afterSeq は replay buffer 回収用）。
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: 1_000, resumeHint: true });
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", afterSeq: 7, newerThanMs: 195_000, preview: true,
    });

    // ヒントを解釈できない旧 Hub（hello に resumeHint なし）には afterSeq だけを送る。
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: 1_500 });
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", afterSeq: 7, preview: true,
    });

    sent.length = 0;
    // socket close が最終配送から1分超遅れても close-heuristic ではなく最終成功時刻を使う。
    hubLink.onReconnect?.({ bootId: "boot-b", disconnectedAtMs: 1_000_000 });
    expect(sent).toEqual([{
      type: "conversation_subscribe", session: "work", newerThanMs: 195_000, preview: true,
    }]);

    // 履歴 backfill の途中でさらに Hub が再起動した場合、serverSeq=0 の配送時刻を
    // 差分境界にせず、完了マーカー前の古い行を含む全履歴を取り直す。
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0,
      payload: { type: "chat_output", v: 1, streamId: "old-history", role: "assistant",
        text: "old history", eof: true } });
    await engine.lines.nextOfType("chat_output");
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-c", disconnectedAtMs: 2_000_000 });
    expect(sent).toEqual([{
      type: "conversation_subscribe", session: "work", preview: true,
    }]);
    now.mockRestore();
    await engine.teardown();
  });

  test("同じ Hub 世代の再接続: 共有 tail の全履歴再生が完走する前に切れたら境界を付けず取り直す", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude",
      providerSessionId: "provider-1" });
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false,
        }));
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null });
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    const now = vi.spyOn(Date, "now").mockReturnValue(300_000);
    const event = (serverSeq: number, streamId: string): void => {
      hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq,
        payload: { type: "chat_output", v: 1, streamId, role: "system", text: "", eof: true } });
    };
    // 共有 tail の全履歴再生（serverSeq > 0）が始まり、途中で切れた。
    event(1, "pc:history-begin");
    event(2, "old-line");
    await engine.lines.nextOfType("chat_output");
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: 1_000, resumeHint: true });
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", afterSeq: 2, preview: true,
    });

    // 完走（history-done）後の再接続は、届け済みの範囲を境界で省く。
    event(3, "pc:history-done");
    await engine.lines.nextOfType("chat_output");
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: 2_000, resumeHint: true });
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", afterSeq: 3, newerThanMs: 295_000, preview: true,
    });
    now.mockRestore();
    await engine.teardown();
  });

  test("履歴完了の後に届くサブエージェントの最新状態（serverSeq 0）で読み直し途中と取り違えない", async () => {
    // hub は会話を開いた client へ backfill の前後でサブエージェントの最新状態を serverSeq 0 で送る。
    // これを読み直しと数えると「読み直し途中」の印が外れず、再接続ごとに全履歴を取り直していた。
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude",
      providerSessionId: "provider-1" });
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false,
        }));
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null });
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    const now = vi.spyOn(Date, "now").mockReturnValue(400_000);
    const node = {
      type: "subagent_node" as const, v: 2,
      node: { nodeId: "agent-1", toolUseId: "t", parentNodeId: "root", agentType: "Explore", label: "x",
        depth: 1, status: "running" as const, ts: 1 },
    };
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0, payload: node });
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0,
      payload: { type: "chat_output", v: 1, streamId: "pc:history-done", role: "system", text: "", eof: true } });
    // 古い hub の順序（完了印の後に最新状態）でも取り違えない。
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 0, payload: node });
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 5,
      payload: { type: "chat_output", v: 1, streamId: "live", role: "assistant", text: "live", eof: true } });
    await engine.lines.nextOfType("subagent_node");
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: 1_000, resumeHint: true });
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", afterSeq: 5, newerThanMs: 395_000, preview: true,
    });
    now.mockRestore();
    await engine.teardown();
  });

  // hub_state_request は read loop の中で await される。settle しないと以後 iOS からの全
  // メッセージを読まなくなり、「会話も一覧も更新されず新規セッションも始められない。接続先
  // 一覧へ戻って繋ぎ直すと（engine が作り直されて）直る」という実障害になる。
  test("hub_state_request がリンク不調で破棄されても read loop を止めない", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude",
      providerSessionId: "provider-1" });
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      // 非 replayable な id 相関 RPC はリンク不調時に破棄され false が返る。応答も来ない。
      send: (message) => message.type !== "hub_state_request",
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");

    // reattach は応答を先に書いてから hub 状態を待つ。止まるのはその後に届くメッセージなので、
    // 「次の要求に応答が返ること」で read loop の生存を確かめる。
    engine.writeLine('{"id":"after-stall","type":"session_list_request","v":1}');
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_list_response"),
    )).toMatchObject({ id: "after-stall" });
    await engine.teardown();
  });

  test("Hub 世代変更は未購読 session の旧 serverSeq checkpoint も破棄する", async () => {
    const store = makeTempStore();
    for (const name of ["work", "other"]) {
      store.put({ name, cwd: `/tmp/${name}`, createdAt: 1, agent: "claude",
        providerSessionId: `provider-${name}` });
    }
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false,
        }));
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\nother\n") : ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null });

    engine.writeLine('{"id":"open-work","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    hubLink.onMessage?.({ type: "conversation_event", session: "work", serverSeq: 9,
      payload: { type: "chat_output", v: 1, streamId: "work-live", role: "assistant",
        text: "live", eof: true } });
    await engine.lines.nextOfType("chat_output");

    engine.writeLine('{"id":"open-other","name":"other","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    sent.length = 0;
    hubLink.onReconnect?.({ bootId: "boot-b", disconnectedAtMs: 100_000 });

    sent.length = 0;
    engine.writeLine('{"id":"reopen-work","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    expect(sent).toContainEqual({
      type: "conversation_subscribe", session: "work", preview: true,
    });
    expect(sent).not.toContainEqual(expect.objectContaining({
      type: "conversation_subscribe", session: "work", afterSeq: 9,
    }));
    await engine.teardown();
  });

  test("Hub hello snapshot で切断中に完了した背景会話を inactive へ収束する", async () => {
    const send = vi.fn();
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, send, close: vi.fn(),
    };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
    });
    await engine.lines.nextOfType("channel_hello");

    hubLink.onReconnect?.({
      bootId: "boot-a", disconnectedAtMs: null, processingSessions: ["background-work"],
    });
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toEqual({
      type: "session_processing_state", v: 2, session: "background-work", active: true,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: "conversation_subscribe", session: "background-work", preview: false,
    });

    hubLink.onReconnect?.({
      bootId: "boot-a", disconnectedAtMs: 1_000, processingSessions: [],
    });
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toEqual({
      type: "session_processing_state", v: 2, session: "background-work", active: false,
    });
    await engine.teardown();
  });

  test("Hub の sinceMs / processingSinceMs / processingSinceMsBySession を session_processing_state.startedAtMs へ転送し、欠落時は省略する", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, agent: "claude" });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok(""));
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        if (message.type === "hub_state_request") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "hub_state_response", id: message.id, session: message.session,
            pendingQuestion: null, processing: true, processingSinceMs: 1_780_000_123_000,
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hubLink });
    await engine.lines.nextOfType("channel_hello");

    // 1. hub_hello_ack 由来の processingSinceMsBySession を転送
    hubLink.onReconnect?.({
      bootId: "boot-since",
      disconnectedAtMs: null,
      processingSessions: ["snap-with-ts", "snap-without-ts"],
      processingSinceMsBySession: { "snap-with-ts": 1_780_000_050_000 },
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "snap-with-ts", active: true, startedAtMs: 1_780_000_050_000 });
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "snap-without-ts", active: true });

    // 2. session_processing ブロードキャストの sinceMs を転送（欠落時は省略）
    hubLink.onMessage?.({ type: "session_processing", session: "live-a", state: "active", sinceMs: 1_780_000_099_000 });
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "live-a", active: true, startedAtMs: 1_780_000_099_000 });
    hubLink.onMessage?.({ type: "session_processing", session: "live-b", state: "active" });
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "live-b", active: true });

    // 3. session_reattach 時の hub_state_response.processingSinceMs を転送
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    expect(decodeControlMessage(await engine.lines.nextOfType("session_processing_state")))
      .toEqual({ type: "session_processing_state", v: 2, session: "work", active: true, startedAtMs: 1_780_000_123_000 });
    await engine.teardown();
  });

  test("Hub hello の設問 snapshot を remote_pending_snapshot で送り、以後の設問イベントより先に届ける（pending-question-snapshot）", async () => {
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send: vi.fn(), close: vi.fn() };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    await engine.lines.nextOfType("channel_hello");
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [{ label: "A", description: "" }] }];

    hubLink.onReconnect?.({
      bootId: "boot-a", disconnectedAtMs: null, processingSessions: [],
      pendingQuestions: [
        { session: "waiting", id: "toolu_wait", questions },
        { session: "headed", id: "toolu_head", questions: [{ ...questions[0]!, question: "" }] },
        // turn を止めない Codex の非同期質問は「回答待ち」にしない（remote_pending と同じ規則）。
        { session: "codex", id: "codex-async:turn-1:item-1", questions },
      ],
    });
    hubLink.onMessage?.({ type: "question_event", session: "later", event: "prompt", id: "toolu_later", questions });

    expect(decodeControlMessage(await engine.lines.nextOfType("remote_pending_snapshot"))).toEqual({
      type: "remote_pending_snapshot", v: 2, kind: "question",
      items: [
        { id: "toolu_wait", session: "waiting", summary: "どっち?" },
        { id: "toolu_head", session: "headed", summary: "選択" },
      ],
    });
    // snapshot の後に届く（先に届くと、アプリが snapshot で新しい設問のピルを消してしまう）。
    expect(decodeControlMessage(await engine.lines.nextOfType("remote_pending"))).toMatchObject({
      type: "remote_pending", session: "later", id: "toolu_later", kind: "question",
    });

    // 旧 Hub（snapshot 欄なし）からは何も送らない: 次に届くのは後続の設問イベントだけ。
    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null, processingSessions: [] });
    hubLink.onMessage?.({ type: "question_event", session: "later2", event: "prompt", id: "toolu_later2", questions });
    for (;;) {
      const line = await engine.lines.next();
      expect(line).not.toContain('"type":"remote_pending_snapshot"');
      if (line.includes('"type":"remote_pending"')) break;
    }
    await engine.teardown();
  });

  test("Hub 再接続時に前面会話の非同期設問も現況へ揃える", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1 });
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send: vi.fn((message) => {
      if (message.type === "hub_state_request") {
        hubLink.onMessage?.({ type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: null, processing: false });
      }
      return true;
    }), close: vi.fn() };
    const engine = startEngine({ metadataStore: store,
      sessionManager: makeManager(new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok("")), store), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    await engine.lines.nextOfType("session_processing_state");
    const firstId = "codex-async:turn:first";
    const secondId = "codex-async:turn:second";
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [] }];
    hubLink.onMessage?.({ type: "question_event", session: "work", event: "prompt", id: firstId, questions });
    expect(decodeControlMessage(await engine.lines.nextOfType("question_prompt"))).toMatchObject({ id: firstId });

    hubLink.onReconnect?.({ bootId: "a", disconnectedAtMs: 1, processingSessions: [],
      pendingQuestions: [{ session: "work", id: secondId, questions }] });
    expect(decodeControlMessage(await engine.lines.nextOfType("remote_pending_snapshot"))).toMatchObject({ items: [] });
    expect(decodeControlMessage(await engine.lines.nextOfType("question_prompt"))).toMatchObject({ id: secondId });

    hubLink.onReconnect?.({ bootId: "b", disconnectedAtMs: 2, processingSessions: [], pendingQuestions: [] });
    expect(decodeControlMessage(await engine.lines.nextOfType("question_dismiss"))).toMatchObject({ id: secondId });
    await engine.teardown();
  });

  test("Hub 状態照会の古い設問を、同時に届いた解決の後に再掲しない", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1 });
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [] }];
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send: vi.fn((message) => {
      if (message.type === "hub_state_request") {
        hubLink.onMessage?.({ type: "hub_state_response", id: message.id, session: message.session,
          pendingQuestion: { id: "old", questions }, processing: false });
        hubLink.onMessage?.({ type: "question_event", session: message.session, event: "dismiss", id: "old" });
      }
      return true;
    }), close: vi.fn() };
    const engine = startEngine({ metadataStore: store,
      sessionManager: makeManager(new MockTmuxRunner((args) => args[0] === "ls" ? ok("work\n") : ok("")), store), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"open","name":"work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    expect(decodeControlMessage(await engine.lines.nextOfType("question_dismiss"))).toMatchObject({ id: "old" });
    await engine.lines.nextOfType("session_processing_state");
    await Promise.resolve();
    hubLink.onMessage?.({ type: "question_event", session: "work", event: "prompt", id: "new", questions });
    expect(decodeControlMessage(await engine.lines.nextOfType("question_prompt"))).toMatchObject({ id: "new" });
    await engine.teardown();
  });

  test("新しい engine の背景購読は iOS の背景同期ヒントを待ち、届いた境界以降だけを購読する", async () => {
    const send = vi.fn();
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send, close: vi.fn() };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
      backgroundSyncHintsWaitMs: 60_000,
    });
    await engine.lines.nextOfType("channel_hello");

    hubLink.onReconnect?.({
      bootId: "boot-a", disconnectedAtMs: null, processingSessions: ["big", "unknown"], resumeHint: true,
    });
    await engine.lines.nextOfType("session_processing_state");
    // ヒントが届くまでは境界の無い背景購読を送らない（全履歴の再送を始めない）。
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_subscribe" }));

    engine.writeLine(
      '{"sessions":[{"newerThanMs":1700000000000,"session":"big"}],"type":"background_sync_hints","v":1}',
    );
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith({
        type: "conversation_subscribe", session: "big", newerThanMs: 1_700_000_000_000, preview: false,
      });
    });
    // iOS が手元にログを持たない会話は従来どおり全履歴を受け取る。
    expect(send).toHaveBeenCalledWith({ type: "conversation_subscribe", session: "unknown", preview: false });
    expect(send.mock.calls.filter(([m]) => m.type === "conversation_subscribe")).toHaveLength(2);

    // ヒントを受け取った後の処理中通知（live）でも、転送記録が無ければヒントを境界にする。
    engine.writeLine(
      '{"sessions":[{"newerThanMs":42,"session":"later"}],"type":"background_sync_hints","v":1}',
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    hubLink.onMessage?.({ type: "session_processing", session: "later", state: "active" });
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith({
        type: "conversation_subscribe", session: "later", newerThanMs: 42, preview: false,
      });
    });
    await engine.teardown();
  });

  test("背景同期ヒントが届かなければ待ちの上限の後に従来どおり購読する", async () => {
    const send = vi.fn();
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send, close: vi.fn() };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
      backgroundSyncHintsWaitMs: 30,
    });
    await engine.lines.nextOfType("channel_hello");

    hubLink.onReconnect?.({ bootId: "boot-a", disconnectedAtMs: null, processingSessions: ["work"] });
    await engine.lines.nextOfType("session_processing_state");
    expect(send).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith({ type: "conversation_subscribe", session: "work", preview: false });
    });
    await engine.teardown();
  });

  test("ヒント待ちの間に retire / 前面化した会話は保留していた背景購読を送らない", async () => {
    const send = vi.fn((message: { type: string; id?: string; session?: string }) => {
      if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
        type: "hub_state_response", id: message.id!, session: message.session!,
        pendingQuestion: null, processing: true,
      }));
      return true;
    });
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send, close: vi.fn() };
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("front\n") : ok(""));
    const store = makeTempStore();
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, hubLink,
      backgroundSyncHintsWaitMs: 60_000,
    });
    await engine.lines.nextOfType("channel_hello");

    hubLink.onReconnect?.({
      bootId: "boot-a", disconnectedAtMs: null, processingSessions: ["gone", "front"],
    });
    await engine.lines.nextOfType("session_processing_state");
    hubLink.onMessage?.({ type: "conversation_retired", session: "gone" });
    engine.writeLine('{"id":"open-front","name":"front","type":"session_reattach","v":2,"newerThanMs":5}');
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine('{"sessions":[],"type":"background_sync_hints","v":1}');
    await new Promise((resolve) => setTimeout(resolve, 30));

    const subscribes = send.mock.calls.map(([m]) => m).filter((m) => m.type === "conversation_subscribe");
    expect(subscribes).not.toContainEqual(expect.objectContaining({ session: "gone" }));
    expect(subscribes).not.toContainEqual(expect.objectContaining({ session: "front", preview: false }));
    expect(subscribes).toContainEqual(expect.objectContaining({ session: "front", preview: true }));
    await engine.teardown();
  });

  test("ヒント待ちの間に Hub が再起動しても保留中の会話を切断時刻で購読せず、ヒントで 1 回だけ購読する", async () => {
    const send = vi.fn();
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send, close: vi.fn() };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
      backgroundSyncHintsWaitMs: 60_000,
    });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({ bootId: "A", disconnectedAtMs: null, processingSessions: ["x"], resumeHint: true });
    await engine.lines.nextOfType("session_processing_state");
    hubLink.onReconnect?.({ bootId: "B", disconnectedAtMs: Date.now(), processingSessions: ["x"], resumeHint: true });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_subscribe" }));

    engine.writeLine('{"sessions":[{"newerThanMs":1000,"session":"x"}],"type":"background_sync_hints","v":1}');
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith({
        type: "conversation_subscribe", session: "x", newerThanMs: 1000, preview: false,
      });
    });
    expect(send.mock.calls.filter(([m]) => m.type === "conversation_subscribe")).toHaveLength(1);
    await engine.teardown();
  });

  test("使った背景同期ヒントは捨て、前面から降格するときに古い境界を付けない", async () => {
    const send = vi.fn((message: { type: string; id?: string; session?: string }) => {
      if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
        type: "hub_state_response", id: message.id!, session: message.session!,
        pendingQuestion: null, processing: true,
      }));
      return true;
    });
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send, close: vi.fn() };
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("front\nback\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, hubLink,
      backgroundSyncHintsWaitMs: 60_000,
    });
    await engine.lines.nextOfType("channel_hello");
    hubLink.onReconnect?.({
      bootId: "A", disconnectedAtMs: null, processingSessions: ["front", "back"], resumeHint: true,
    });
    await engine.lines.nextOfType("session_processing_state");
    engine.writeLine(
      '{"sessions":[{"newerThanMs":1000,"session":"front"},{"newerThanMs":2000,"session":"back"}],' +
        '"type":"background_sync_hints","v":1}',
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      type: "conversation_subscribe", session: "back", newerThanMs: 2000, preview: false,
    }));

    engine.writeLine('{"id":"open-front","name":"front","type":"session_reattach","v":2,"newerThanMs":5000}');
    await engine.lines.nextOfType("session_list_response");
    send.mockClear();
    engine.writeLine('{"id":"idle-1","name":"front","type":"session_idle_hint","v":1}');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "conversation_subscribe", session: "front", preview: false }),
    ));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: "conversation_subscribe", session: "front", newerThanMs: 1000,
    }));

    // 一度使ったヒントは、処理中の再通知（retire 後の再購読など）でも使い回さない。
    hubLink.onMessage?.({ type: "conversation_retired", session: "back" });
    send.mockClear();
    hubLink.onMessage?.({ type: "session_processing", session: "back", state: "active" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "conversation_subscribe", session: "back", preview: false }),
    ));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ session: "back", newerThanMs: 2000 }));
    await engine.teardown();
  });

  test("旧 Hub の hello に snapshot が無い場合は既知の背景処理状態を維持する", async () => {
    const send = vi.fn();
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, send, close: vi.fn(),
    };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
    });
    await engine.lines.nextOfType("channel_hello");

    hubLink.onMessage?.({
      type: "session_processing", session: "legacy-background", state: "active",
    });
    expect(decodeControlMessage(
      await engine.lines.nextOfType("session_processing_state"),
    )).toMatchObject({ session: "legacy-background", active: true });

    send.mockClear();
    hubLink.onReconnect?.({ bootId: "old-hub", disconnectedAtMs: 1_000 });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: "conversation_subscribe", session: "legacy-background", preview: false,
    });
    await expect(
      engine.lines.nextOfType("session_processing_state", 50),
    ).rejects.toThrow("timeout");
    await engine.teardown();
  });

  test("chat_send を Hub へ転送し結果を中継する", async () => {
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "chat_send") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "chat_send_result", id: message.id, status: "accepted",
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"clientMessageId":"client-1","explicitRetry":true,"id":"send-1","session":"work","text":"hello","type":"chat_send","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_send_result"))).toMatchObject({
      type: "chat_send_result", id: "send-1", status: "accepted",
    });
    expect(sent).toContainEqual({ type: "chat_send", id: "send-1", session: "work",
      clientMessageId: "client-1", text: "hello", explicitRetry: true });
    await engine.teardown();
  });

  test("pending message delete を Hub へ転送し結果を中継する", async () => {
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "pending_message_delete") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "pending_message_delete_result",
            id: message.id,
            status: "not_found",
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink,
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      '{"clientMessageId":"client-1","id":"delete-1","kind":"chat","session":"work","type":"pending_message_delete","v":2}',
    );

    expect(decodeControlMessage(
      await engine.lines.nextOfType("pending_message_delete_result"),
    )).toEqual({
      type: "pending_message_delete_result",
      v: 2,
      id: "delete-1",
      status: "not_found",
    });
    expect(sent).toContainEqual({
      type: "pending_message_delete",
      id: "delete-1",
      session: "work",
      clientMessageId: "client-1",
      kind: "chat",
    });
    await engine.teardown();
  });

  test("chat_send は前面購読が無ければ preview=true で自己修復subscribeする", async () => {
    // engine 再生成/Hub 再起動の狭間で前面購読が失われると、本文は background 購読で
    // 進むのにライブビューだけ消灯する（2026-07-29 実障害）。チャット画面からしか
    // 届かない chat_send を前面の証拠として購読を張り直す。
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "chat_send") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "chat_send_result", id: message.id, status: "accepted",
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"clientMessageId":"client-1","id":"send-1","session":"work","text":"hello","type":"chat_send","v":2}');
    await engine.lines.nextOfType("chat_send_result");
    expect(sent).toContainEqual({ type: "conversation_subscribe", session: "work", preview: true });
    // 2通目は既に前面購読済みなので、重複subscribeを送らない。
    const subscribesBefore = sent.filter(
      (m) => (m as { type?: string }).type === "conversation_subscribe",
    ).length;
    engine.writeLine('{"clientMessageId":"client-2","id":"send-2","session":"work","text":"again","type":"chat_send","v":2}');
    await engine.lines.nextOfType("chat_send_result");
    const subscribesAfter = sent.filter(
      (m) => (m as { type?: string }).type === "conversation_subscribe",
    ).length;
    expect(subscribesAfter).toBe(subscribesBefore);
    await engine.teardown();
  });

  test("設問中chat_sendのACK待ちと並行して同じread loopでquestion_answerを処理できる", async () => {
    const chatInjector = vi.fn(async () => {});
    const hub = new SessionHub({
      runner: async () => ok(""),
      heartbeatDir: makeTempDir("engine-chat-question-ack"),
      metadataStore: makeTempStore(),
      timeoutSeconds: 1_800,
      chatInjector,
      questionInjector: async () => {},
    });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "Q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hub });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"clientMessageId":"client-1","id":"send-1","session":"work","text":"after answer","type":"chat_send","v":2}');
    await expect(engine.lines.nextOfType("chat_send_result", 100)).rejects.toThrow("timeout");
    expect(chatInjector).not.toHaveBeenCalled();

    engine.writeLine('{"answers":[],"id":"Q1","session":"work","type":"question_answer","v":2}');
    await engine.lines.nextOfType("remote_pending_cleared");
    await vi.waitFor(() => expect(chatInjector).toHaveBeenCalledWith("after answer", "work", expect.objectContaining({ recordedPromptText: expect.any(Function) })));
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_send_result"))).toMatchObject({
      id: "send-1", status: "accepted",
    });
    await engine.teardown();
  });

  test("chat_send はリンク不調（送出破棄）で即時失敗する（無限 pending 防止）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    // send=false は「リンク不調で RPC が破棄された」通知。黙って待つとバブルが
    // 永遠に pending のまま固まる（実障害）ため、即時に chat_send_failed を返す。
    const downHub: HubLink = {
      onMessage: null, onReconnect: null, send: vi.fn(() => false), close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(runner), hubLink: downHub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"clientMessageId":"client-1","id":"send-1","session":"work","text":"hello","type":"chat_send","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error", id: "send-1", code: "chat_send_failed",
    });
    expect(runner.recorded.filter(([command]) => command === "send-keys")).toEqual([]);
    await engine.teardown();
  });

  test("chat_send は送出成立後の応答待ち中に固定 timeout せず、Hub 切断時に結果不明を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const silentHub: HubLink = {
      onMessage: null, onReconnect: null, send: vi.fn(() => true), close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(runner), hubLink: silentHub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"clientMessageId":"client-1","id":"send-1","session":"work","text":"hello","type":"chat_send","v":2}');
    // 設問待ち相当（hub が ACK を保留）では短時間で timeout しない。
    await expect(engine.lines.nextOfType("error", 100)).rejects.toThrow("timeout");
    silentHub.onReconnect?.({ bootId: "reconnected", disconnectedAtMs: Date.now() });
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error", id: "send-1", code: "chat_send_failed",
    });
    expect(runner.recorded.filter(([command]) => command === "send-keys")).toEqual([]);
    await engine.teardown();
  });

  test("codex セッションの chat_send は unsupported", async () => {
    const store = makeTempStore();
    store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1, agent: "codex" });
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
      metadataStore: store });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"clientMessageId":"client-1","id":"send-1","session":"codex-work","text":"hello","type":"chat_send","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error", id: "send-1", code: "chat_send_unsupported",
    });
    await engine.teardown();
  });

  test("chat_receipt_query の購読指定と、キュー状態・照会結果を中継する", async () => {
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "chat_receipt_query") {
          queueMicrotask(() => {
            hubLink.onMessage?.({ type: "pending_message_state", session: message.session,
              clientMessageId: message.clientMessageId, kind: "codex", state: "held" });
            hubLink.onMessage?.({ type: "chat_receipt_query_result", id: message.id, status: "pending" });
          });
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    expect(decodeControlMessage(await engine.lines.nextOfType("channel_hello"))).toMatchObject({ pendingMessageState: 1 });
    engine.writeLine('{"clientMessageId":"client-1","id":"rq-1","session":"work","type":"chat_receipt_query","v":2,"watchPendingMessage":true}');
    expect(decodeControlMessage(await engine.lines.nextOfType("pending_message_state"))).toEqual({
      type: "pending_message_state", v: 2, session: "work", clientMessageId: "client-1", kind: "codex", state: "held",
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_receipt_query_result"))).toEqual({
      type: "chat_receipt_query_result", v: 2, id: "rq-1", status: "pending",
    });
    expect(sent).toContainEqual({
      type: "chat_receipt_query", id: "rq-1", session: "work", clientMessageId: "client-1", watchPendingMessage: true,
    });
    hubLink.onDisconnect?.();
    expect(decodeControlMessage(await engine.lines.nextOfType("pending_message_state_reset"))).toEqual({
      type: "pending_message_state_reset", v: 2, available: false,
    });
    hubLink.onReconnect?.({ bootId: "new", disconnectedAtMs: 1 });
    expect(decodeControlMessage(await engine.lines.nextOfType("pending_message_state_reset"))).toEqual({
      type: "pending_message_state_reset", v: 2, available: true,
    });
    await engine.teardown();
  });

  test("最初の受理照会が Hub の接続より先なら、初回 hello で照会のやり直しを促す", async () => {
    let hubReady = false;
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        if (!hubReady) return false;
        if (message.type === "chat_receipt_query" && message.watchPendingMessage) {
          queueMicrotask(() => {
            hubLink.onMessage?.({ type: "pending_message_state", session: message.session,
              clientMessageId: message.clientMessageId, kind: "chat", state: "held" });
            hubLink.onMessage?.({ type: "chat_receipt_query_result", id: message.id, status: "pending" });
          });
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    const query = (id: string) => engine.writeLine(JSON.stringify({
      type: "chat_receipt_query", v: 2, id, session: "work",
      clientMessageId: "restored", watchPendingMessage: true,
    }));
    try {
      await engine.lines.nextOfType("channel_hello");
      query("before-hello");
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "before-hello", code: "chat_receipt_query_failed",
      });

      hubReady = true;
      hubLink.onReconnect?.({ bootId: "first", disconnectedAtMs: null });
      expect(decodeControlMessage(await engine.lines.nextOfType("pending_message_state_reset"))).toEqual({
        type: "pending_message_state_reset", v: 2, available: true,
      });
      query("after-hello");
      expect(decodeControlMessage(await engine.lines.nextOfType("pending_message_state"))).toMatchObject({
        session: "work", clientMessageId: "restored", kind: "chat", state: "held",
      });
      expect(decodeControlMessage(await engine.lines.nextOfType("chat_receipt_query_result"))).toMatchObject({
        id: "after-hello", status: "pending",
      });
    } finally {
      await engine.teardown();
    }
  });

  test("chat_pending_query は Hub の状態（未回答の設問）を返す（chat 第 2 段）", async () => {
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        if (message.type === "hub_state_request") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "hub_state_response", id: message.id, session: message.session, processing: true,
            pendingQuestion: { id: "toolu_1", questions: [{ header: "h", question: "q", multiSelect: false,
              options: [{ label: "A", description: "" }] }] },
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"pq-1","session":"work","type":"chat_pending_query","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_pending_query_result"))).toMatchObject({
      type: "chat_pending_query_result", id: "pq-1", session: "work", processing: true,
      question: { id: "toolu_1", questions: [{ question: "q" }] },
    });
    await engine.teardown();
  });

  test("session_alive_query は動いている会話名だけを見て答える（chat の打ち直し）", async () => {
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner((args) =>
      args[0] === "ls" ? ok("live-1\n") : ok(""))) });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"a-1","name":"live-1","type":"session_alive_query","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("session_alive_query_result")))
      .toMatchObject({ id: "a-1", name: "live-1", alive: true });
    engine.writeLine('{"id":"a-2","name":"gone-1","type":"session_alive_query","v":2}');
    const gone = decodeControlMessage(await engine.lines.nextOfType("session_alive_query_result"));
    expect(gone).toMatchObject({ id: "a-2", name: "gone-1" });
    expect((gone as { alive?: boolean }).alive).not.toBe(true);
    await engine.teardown();
  });

  test("chat_send_now を Hub へ転送し結果を中継する", async () => {
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send(message) {
        sent.push(message);
        if (message.type === "chat_send_now") {
          queueMicrotask(() => hubLink.onMessage?.({
            type: "chat_send_now_result", id: message.id, status: "blocked", error: "理由",
          }));
        }
        return true;
      },
      close: vi.fn(),
    };
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"now-1","session":"work","type":"chat_send_now","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_send_now_result"))).toEqual({
      type: "chat_send_now_result", v: 2, id: "now-1", status: "blocked", error: "理由",
    });
    expect(sent).toContainEqual({ type: "chat_send_now", id: "now-1", session: "work" });
    // pane へのキー送出は hub（直列化の持ち主）だけが行う。engine は直接送らない。
    expect(runner.recorded.filter(([command]) => command === "send-keys")).toEqual([]);
    await engine.teardown();
  });

  test("codex セッションの chat_send_now は unsupported", async () => {
    const store = makeTempStore();
    store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1, agent: "codex" });
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
      metadataStore: store });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"now-1","session":"codex-work","type":"chat_send_now","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error", id: "now-1", code: "chat_send_now_unsupported",
    });
    await engine.teardown();
  });

  // MARK: 1. channel_hello 交換

  test("engine は確立直後に channel_hello を送出し、相手 hello 受信後に採用版を決める", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      hostDisplayName: "Alice's Mac mini",
    });

    const hello = await engine.lines.nextOfType("channel_hello");
    expect(hello).toContain('"maxVersion":2');
    // serverVersion は package.json の実バージョンを載せる(ハードコードすると bump で壊れる)。
    expect(hello).toContain(`"serverVersion":"${readPackageVersion()}"`);
    // マシン名（iOS 接続先一覧タイトルの供給源）を同梱する。
    expect(hello).toContain('"hostName":"Alice\'s Mac mini"');
    expect(hello).toContain('"v":1');

    engine.writeLine('{"maxVersion":1,"type":"channel_hello","v":1}');
    await engine.teardown();
  });

  test("hostDisplayName 未解決（null）の hello は hostName を省略する", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    const hello = await engine.lines.nextOfType("channel_hello");
    expect(hello).not.toContain('"hostName"');

    await engine.teardown();
  });

  test("engine relay socket で受けた remote_pending を engine チャネルへ流す", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-remote-pending");
    fs.rmSync(relayPath, { force: true });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    await sendRemotePendingToEngine({
      type: "remote_pending",
      v: 1,
      id: "a1",
      session: "other",
      kind: "approval",
      tool: "Bash",
      summary: "Bash: echo hi",
    }, relayPath);

    expect(await engine.lines.nextOfType("remote_pending")).toBe(
      '{"id":"a1","kind":"approval","session":"other","summary":"Bash: echo hi","tool":"Bash","type":"remote_pending","v":2}',
    );
    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  test("tail 由来の question_prompt/question_dismiss は転送しない（回答済みの残骸のため）", async () => {
    // Claude Code は設問が未回答の間 transcript に tool_use 行を書かないため、transcript に
    // 現れる設問は常に回答済み。履歴 replay で流すと hook relay 由来の現行シートを
    // 上書き・消灯してしまう（再オープン時にモーダルが一瞬出て消えるバグの再発防止）。
    const projectsRoot = makeTempDir("tailii-question-projects");
    const cwd = makeTempDir("tailii-question-cwd");
    const slug = claudeProjectSlug(cwd);
    const projectDir = path.join(projectsRoot, slug);
    fs.mkdirSync(projectDir, { recursive: true });
    const transcriptPath = path.join(projectDir, "qsess.jsonl");
    // 回答済みの設問（tool_use + tool_result）を含む履歴。
    fs.writeFileSync(transcriptPath, [
      '{"type":"user","message":{"role":"user","content":"hi"},"uuid":"u0"}',
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{
            type: "tool_use",
            id: "toolu_q_hist",
            name: "AskUserQuestion",
            input: {
              questions: [{
                question: "どちらにしますか?",
                header: "選択",
                multiSelect: false,
                options: [{ label: "A", description: "前者" }],
              }],
            },
          }],
        },
        uuid: "a1",
      }),
      '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_q_hist","content":"answered"}]},"uuid":"u1"}',
      '{"message":{"role":"assistant","content":[{"type":"text","text":"done"}]},"uuid":"a2"}',
    ].join("\n") + "\n");

    const store = makeTempStore();
    store.put({ name: "conv", cwd, createdAt: 1, agent: "claude", claudeSessionId: "qsess" });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("conv\n") : ok("")));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      chatTailProjectsRoot: projectsRoot,
    });
    await engine.lines.nextOfType("channel_hello");

    // chat を開くと履歴 replay が走る。replay 完了（pc:history-done）までの全行を検分し、
    // question_prompt / question_dismiss が 1 行も転送されないことを確認する
    // （replay では設問イベントは history-done より前に現れるはずの位置関係）。
    engine.writeLine('{"id":"r1","name":"conv","type":"session_reattach","v":1}');
    for (;;) {
      const line = await engine.lines.next(5000);
      expect(line).not.toContain('"type":"question_prompt"');
      expect(line).not.toContain('"type":"question_dismiss"');
      if (line.includes("pc:history-done")) break;
    }

    await engine.teardown();
  });

  test("hook relay の question_event: 前面会話は question_prompt/question_dismiss として届ける", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-question-active");
    fs.rmSync(relayPath, { force: true });
    const store = makeTempStore();
    store.put({ name: "conv", cwd: "/tmp/conv", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("conv\n") : ok("")));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    // chat を開いて conv を前面会話にする。
    engine.writeLine('{"id":"r1","name":"conv","type":"session_reattach","v":1}');
    await engine.lines.nextOfType("session_list_response");

    await sendQuestionEventToEngine({
      type: "question_event",
      session: "conv",
      event: "prompt",
      id: "toolu_qa",
      questions: [{
        header: "選択",
        question: "どっち?",
        multiSelect: false,
        options: [{ label: "A", description: "前者" }],
      }],
    }, relayPath);
    const prompt = await engine.lines.nextOfType("question_prompt");
    expect(prompt).toContain('"id":"toolu_qa"');
    expect(prompt).toContain("どっち?");

    await sendQuestionEventToEngine(
      { type: "question_event", session: "conv", event: "dismiss", id: "toolu_qa" },
      relayPath,
    );
    expect(await engine.lines.nextOfType("question_dismiss")).toContain('"id":"toolu_qa"');

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  test("hook relay の question_event: 別会話は remote_pending(kind=question)/cleared に変換する", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-question-remote");
    fs.rmSync(relayPath, { force: true });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    await sendQuestionEventToEngine({
      type: "question_event",
      session: "other",
      event: "prompt",
      id: "toolu_qb",
      questions: [{ header: "選択", question: "どちらに?", multiSelect: false, options: [] }],
    }, relayPath);
    const pending = await engine.lines.nextOfType("remote_pending");
    expect(pending).toContain('"kind":"question"');
    expect(pending).toContain('"session":"other"');
    expect(pending).toContain("どちらに?");

    await sendQuestionEventToEngine(
      { type: "question_event", session: "other", event: "dismiss", id: "toolu_qb" },
      relayPath,
    );
    const cleared = await engine.lines.nextOfType("remote_pending_cleared");
    expect(cleared).toContain('"id":"toolu_qb"');
    expect(cleared).toContain('"kind":"question"');

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  test("未回答の設問は chat 再オープン（session_reattach）で question_prompt を再送する", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-question-reopen");
    fs.rmSync(relayPath, { force: true });
    const store = makeTempStore();
    store.put({ name: "conv", cwd: "/tmp/conv", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("conv\n") : ok("")));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    // 開いていない状態で設問到着 → 一覧バッジ（remote_pending）になる。
    await sendQuestionEventToEngine({
      type: "question_event",
      session: "conv",
      event: "prompt",
      id: "toolu_qc",
      questions: [{ header: "選択", question: "再送テスト?", multiSelect: false, options: [] }],
    }, relayPath);
    await engine.lines.nextOfType("remote_pending");

    // chat を開くと保持中の設問が question_prompt で再送される（transcript には無いため）。
    engine.writeLine('{"id":"r2","name":"conv","type":"session_reattach","v":1}');
    const prompt = await engine.lines.nextOfType("question_prompt");
    expect(prompt).toContain('"id":"toolu_qc"');
    expect(prompt).toContain("再送テスト?");

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  test("Stop（session_processing done）で未回答の設問を掃除して閉じる", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-question-stop");
    fs.rmSync(relayPath, { force: true });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    await sendQuestionEventToEngine({
      type: "question_event",
      session: "other",
      event: "prompt",
      id: "toolu_qd",
      questions: [{ header: "選択", question: "中断?", multiSelect: false, options: [] }],
    }, relayPath);
    await engine.lines.nextOfType("remote_pending");

    // Esc 中断等 = PostToolUse dismiss 無しでターン終了 → Stop 通知で掃除される。
    await sendSessionProcessingToEngine({ type: "session_processing", session: "other", state: "done" }, relayPath);
    const cleared = await engine.lines.nextOfType("remote_pending_cleared");
    expect(cleared).toContain('"id":"toolu_qd"');

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  test("engine はメッセージ処理後に stale dist を検出し、応答を書き終えてから終了する", async () => {
    const store = makeTempStore();
    store.put({ name: "alpha", cwd: "/tmp/alpha", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("alpha\n") : ok("")));
    let currentVersion = "0.1.0";
    let staleNotified = false;
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      staleDistGuard: { startupVersion: "0.1.0", currentVersion: () => currentVersion },
      onStaleDist: () => {
        staleNotified = true;
      },
    });

    // managed は host-auto-update の能力広告（開発ツリー実行のため false）。
    // latestClientBuild は記録が無くても host 版のピンを広告する（host 先行更新でも
    // 古いアプリへ更新導線を出すため）。push: 1 はプッシュ通知の登録を受け付ける能力（push v1）。
    // opsApprovals: 1 は CLI の操作承認 v1 に対応する印。terminal: 1 は、端末の収容先が入っている機械だけに付く。
    // paneControl: 2 は、Claude / Codex の端末操作（打鍵・文字・配色）を表す。
    const terminal = terminalSupported() ? '"terminal":1,' : "";
    expect(await engine.lines.nextOfType("channel_hello")).toBe(
      `{"claudeUpdate":1,"codexConfirmedPermissions":1,"codexReasoningSummary":true,"codexUpdate":1,"latestClientBuild":"${CLIENT_BUILD_PIN}","managed":false,"maxVersion":2,"opsApprovals":1,"paneApprovalTitleGuard":1,"paneControl":2,"pendingMessageState":1,"push":1,`
        + '"reviewCards":1,"reviewCardsAuto":1,"serverVersion":"0.1.0","tailiiBots":true,"taskNotifications":1,"taskQueue":1,' + terminal + '"type":"channel_hello","v":1}',
    );
    currentVersion = "0.2.0";
    engine.writeLine('{"id":"L-stale","type":"session_list_request","v":1}');

    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"L-stale"');
    expect(resp).toContain('"name":"alpha"');
    await engine.done;
    expect(staleNotified).toBe(true);
    await engine.teardown();
  });

  // MARK: 2. session_list_request → session_list_response

  test("session_list_request に session_list_response を返す（list 橋渡し）", async () => {
    const store = makeTempStore();
    store.put({ name: "alpha", cwd: "/tmp/alpha", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("alpha\n") : ok("")));
    const engine = startEngine({ sessionManager: makeManager(runner, store) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"L1","type":"session_list_request","v":1}');

    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"L1"');
    expect(resp).toContain('"name":"alpha"');
    expect(resp).toContain('"cwd":"/tmp/alpha"');
    expect(resp).toContain('"alive":true');

    await engine.teardown();
  });

  // MARK: 3. session_reattach（不在） → error(session_not_found)

  test("不在 session_reattach に error(session_not_found) を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"R1","name":"ghost","type":"session_reattach","v":1}');

    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"code":"session_not_found"');

    await engine.teardown();
  });

  test.each([
    { backend: "tmux", replaced: false },
    { backend: "herdr", replaced: false },
    { backend: "tmux", replaced: true },
  ] as const)("reattach の会話 ID は生存端末と記録が一致するときだけ補う ($backend, replaced=$replaced)",
    async ({ backend, replaced }) => {
      const store = makeTempStore();
      const meta = { name: "work", cwd: "/tmp/work", createdAt: 1, agent: "codex", backend,
        providerSessionId: "thread-original" } as const;
      store.put(meta);
      const manager = makeManager(new MockTmuxRunner(() => ok("")), store);
      vi.spyOn(manager, "reattach").mockImplementation(async () => {
        if (replaced) store.put({ ...meta, createdAt: 2, providerSessionId: "thread-replacement" });
        return { kind: "attached", info: { name: "work", cwd: "/tmp/actual", alive: true, backend }, recentOutput: "" };
      });
      const engine = startEngine({ sessionManager: manager, metadataStore: store });
      try {
        await engine.lines.nextOfType("channel_hello");
        engine.writeLine('{"id":"attach","name":"work","type":"session_reattach","v":1}');
        const reply = JSON.parse(await engine.lines.nextOfType("session_list_response"));
        expect(reply.sessions).toEqual([{ name: "work", cwd: "/tmp/actual", alive: true, backend,
          ...(!replaced && { agent: "codex", providerSessionId: "thread-original" }) }]);
      } finally {
        await engine.teardown();
      }
    });

  // MARK: 4. session_kill → tmux kill-session

  test("session_kill で tmux kill-session -t <name> が発行される", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const hubSend = vi.fn();
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send: hubSend, close: vi.fn() };
    const engine = startEngine({ sessionManager: makeManager(runner), hubLink });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"K1","name":"doomed","type":"session_kill","v":1}');

    expect(await waitForCommand(runner, ["kill-session", "-t", "doomed"])).toBe(true);
    await vi.waitFor(() => expect(hubSend).toHaveBeenCalledWith({
      type: "session_retire", session: "doomed",
    }));

    await engine.teardown();
  });

  test("session_kill 後の再オープン（別 tmux 名で resume）でも履歴が再生される", async () => {
    // kill が tail を止めないと、再オープンの open() が「同一会話 tail 中」でスキップして
    // 履歴を再生せず、tmux 名の変化でクライアントキャッシュも外れて空表示になる（根治の回帰テスト）。
    const projectsRoot = makeTempDir("tailii-kill-reopen-projects");
    const cwd = makeTempDir("tailii-kill-reopen-cwd");
    const slug = claudeProjectSlug(cwd);
    const projectDir = path.join(projectsRoot, slug);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "convkill.jsonl"),
      '{"type":"user","message":{"role":"user","content":"hi"},"uuid":"u0"}\n',
    );

    const store = makeTempStore();
    store.put({ name: "alias-kill", cwd, createdAt: 1, agent: "claude", claudeSessionId: "convkill" });
    let killed = false;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "kill-session") {
        killed = true;
        return ok("");
      }
      if (args[0] === "ls") return killed ? ok("") : ok("alias-kill\n");
      return ok("");
    });
    const launcher: EngineLauncher = async (dir, name, _base, resumeSessionId) => {
      store.put({
        name, cwd: dir, createdAt: 2, agent: "claude",
        ...(resumeSessionId !== null ? { claudeSessionId: resumeSessionId } : {}),
      });
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      launcher,
      // transcriptTailer は注入しない: engine 既定（tail 継続 + 履歴完了マーカー）が
      // 本番の tail スキップ条件（currentPump 生存）を再現する。
      chatTailProjectsRoot: projectsRoot,
    });

    await engine.lines.nextOfType("channel_hello");
    // 1. 生存中の別名（alias-kill）で開く: 履歴が再生される（マーカーまで待って再生完了を確定）。
    engine.writeLine(
      `{"cwd":"${cwd}","id":"S-k1","name":"alias-kill","resumeSessionId":"convkill","type":"session_start","v":1}`,
    );
    expect(await engine.lines.nextOfType("chat_output")).toContain("pc:history-begin");
    expect(JSON.parse(await engine.lines.nextOfType("chat_output"))).toMatchObject({ streamId: "u0", text: "hi" });
    expect(await engine.lines.nextOfType("chat_output")).toContain("pc:history-done");

    // 2. kill（kill 要求への現況一覧応答まで読み進める。S-k1 への一覧応答が
    //    tail 出力より後に並ぶことがあるため、id 一致まで読む）。
    engine.writeLine('{"id":"K-k1","name":"alias-kill","type":"session_kill","v":1}');
    let killResp = await engine.lines.nextOfType("session_list_response");
    if (!killResp.includes('"id":"K-k1"')) {
      killResp = await engine.lines.nextOfType("session_list_response");
    }
    expect(killResp).toContain('"id":"K-k1"');

    // 3. 再オープン: 生存セッションが無いので tmux 名は cs-<id> に変わる。tail が
    //    kill で停止済みなら再 tail され、履歴（hi）がもう一度再生される。
    engine.writeLine(
      `{"cwd":"${cwd}","id":"S-k2","name":"cs-convkill","resumeSessionId":"convkill","type":"session_start","v":1}`,
    );
    expect(await engine.lines.nextOfType("chat_output")).toContain("pc:history-begin");
    expect(JSON.parse(await engine.lines.nextOfType("chat_output"))).toMatchObject({ streamId: "u0", text: "hi" });
    expect(await engine.lines.nextOfType("chat_output")).toContain("pc:history-done");

    await engine.teardown();
  });

  // MARK: 5. session_start → launcher 結線

  test("session_start が launcher へ橋渡しされ、成功で session_list_response が返る", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("fresh\n") : ok("")));
    const recorded: string[][] = [];
    const launcher: EngineLauncher = async (cwd, name) => {
      recorded.push([cwd, name]);
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({ sessionManager: makeManager(runner, store), launcher });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"cwd":"/tmp/fresh-dir","id":"S1","name":"fresh","type":"session_start","v":1}');

    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"S1"');
    expect(resp).toContain('"name":"fresh"');
    expect(resp).toContain('"cwd":"/tmp/fresh-dir"');
    expect(resp).toContain('"alive":true');
    expect(recorded).toEqual([["/tmp/fresh-dir", "fresh"]]);

    await engine.teardown();
  });

  // MARK: 5b. session_start の per-session agent ルーティング（claude/codex）

  test.each([undefined, "fresh-codex-ops"])("Codex の worktree が使用中なら起動前に拒む (起動 ID %s)", async (codexStartId) => {
    const launcher = vi.fn<EngineLauncher>();
    const acquire = vi.spyOn(worktreeJanitor, "beginWorktreeLaunch").mockReturnValue(null);
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), codexLauncher: launcher });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "session_start", v: 2, id: "start-busy", cwd: "/tmp", name: "codex-busy",
        agentType: "codex", codexStartId }));
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "start-busy", code: codexStartId === undefined ? "launch_failed" : "codex_start_rejected",
      });
      expect(launcher).not.toHaveBeenCalled();
    } finally {
      acquire.mockRestore();
      await engine.teardown();
    }
  });

  test("Codex タスクの Bot 照会が時間切れでも作成前なら同じ依頼でやり直せる", async () => {
    const cwd = makeTempDir("codex-bot-preflight");
    const store = makeTempStore();
    const waiting = Promise.withResolvers<void>();
    const threadStarts = vi.fn();
    let lookup: "timeout" | "missing" | "available" | "offline" = "timeout";
    const get = vi.spyOn(tailiiBots, "get").mockReturnValue({
      id: "selected", name: "作業役", persona: "確認しながら進める", authority: "propose",
      whenUnavailable: "wait", execution: { method: "codex" }, allowedProviders: ["codex"],
    });
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: () => {},
      send(message) {
        if (message.type === "task_execution_bot_context") {
          if (lookup === "offline") return false;
          waiting.resolve();
          if (lookup !== "timeout") queueMicrotask(() => hubLink.onMessage?.({
            type: "task_execution_bot_context_result", id: message.id,
            context: lookup === "available" ? { botId: "selected", provider: "codex", projectPath: cwd, scopes: [] } : undefined,
          }));
        }
        if (message.type === "runtime_claim") queueMicrotask(() => hubLink.onMessage?.({
          type: "runtime_claim_result", id: message.id, status: "granted",
        }));
        if (message.type === "codex_thread_start") {
          threadStarts(message);
          queueMicrotask(() => hubLink.onMessage?.({ type: "codex_thread_start_result", id: message.id, threadId: "thread-bot" }));
        }
        return true;
      },
    };
    const codexLauncher = vi.fn<EngineLauncher>(async (dir, name, _baseDir, _resume, _id, _title, options) => {
      const providerSessionId = await options?.startCodexThread?.({ cwd: dir });
      if (providerSessionId == null) return { exitCode: 1, errorText: "missing test thread" };
      store.put({ name, cwd: dir, createdAt: 0, agent: "codex", providerSessionId });
      return { exitCode: 0, errorText: "", providerSessionId };
    });
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store), metadataStore: store,
      codexLauncher, hubLink, taskExecutionBotToken: "test-only-context" });
    const start = (id: string, codexStartId?: string) => engine.writeLine(JSON.stringify({
      type: "session_start", v: 2, id, cwd, name: "s-tsk-bot", agentType: "codex", tailiiBotId: "selected",
      deferSubscribe: true, codexStartId,
    }));
    try {
      await engine.lines.nextOfType("channel_hello");
      hubLink.onReconnect?.({ bootId: "test-hub", disconnectedAtMs: null, codexThreadStart: true });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      start("time-out", "persisted-start");
      await waiting.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "time-out", code: "bot_context_unavailable", message: expect.stringContaining("Session Hub RPC timeout"),
      });

      lookup = "offline";
      start("legacy");
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({ id: "legacy", code: "launch_failed" });
      lookup = "missing";
      start("invalid", "persisted-start");
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
        id: "invalid", code: "bot_context_not_found",
      });
      expect(codexLauncher).not.toHaveBeenCalled();
      expect(threadStarts).not.toHaveBeenCalled();

      lookup = "available";
      start("retried", "persisted-start");
      expect(decodeControlMessage(await engine.lines.nextOfType("session_list_response"))).toMatchObject({
        id: "retried", adoptedName: "s-tsk-bot", sessions: [expect.objectContaining({ providerSessionId: "thread-bot" })],
      });
      expect(threadStarts).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      get.mockRestore();
      await engine.teardown();
    }
  });

  test("Codex の wire の端末指定を launcher が使う", async () => {
    const cwd = makeTempDir("codex-placement");
    const store = makeTempStore();
    const runner = vi.fn<launch.ProcessRunner>(async (_exe, args) => {
      const cmd = args.slice(2);
      if (cmd[0] === "pane" && cmd[1] === "list") {
        return { exitCode: 0, stdout: JSON.stringify({ result: { panes: [] } }) };
      }
      if ((cmd[0] === "tab" || cmd[0] === "workspace") && cmd[1] === "create") {
        return { exitCode: 0, stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p2" } } }) };
      }
      return { exitCode: 0, stdout: "" };
    });
    const codexLauncher = launch.makeSessionLauncher({ agent: "codex", backend: "tmux", store, runner,
      codexAppServer: { remoteEndpoint: "unix:///tmp/fake.sock", startThread: async () => "thread-placement", prepareThreadResume: async () => null },
    });
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
      metadataStore: store, codexLauncher });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "session_start", v: 2, id: "placement", cwd, name: "s-placement",
        agentType: "codex", backend: "herdr", herdrSession: "placement-test", deferSubscribe: true }));
      expect(decodeControlMessage(await engine.lines.nextOfType("session_list_response"))).toMatchObject({
        id: "placement", sessions: [expect.objectContaining({ backend: "herdr", providerSessionId: "thread-placement" })],
      });
      expect(store.get("s-placement")?.herdrSession).toBe("placement-test");
      expect(runner.mock.calls.some(([, args]) => args.slice(0, 4).join(" ") === "--session placement-test pane run")).toBe(true);
    } finally {
      await engine.teardown();
    }
  });

  test("Codex の思考の要約は現行 Hub の hello を待ち、旧 Hub でも通常の起動は続ける", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("work\n") : ok("")));
    const launcher = vi.fn<EngineLauncher>(async (cwd, name) => {
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    });
    const codexAppServer = new CodexAppServerManager({ codexHome: makeTempDir("summary-hub-codex") });
    const serverSupports = vi.spyOn(codexAppServer, "supportsReasoningSummary").mockResolvedValue(true);
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null, close: () => {},
      send(message) {
        if (message.type === "runtime_claim") queueMicrotask(() => hubLink.onMessage?.({
          type: "runtime_claim_result", id: message.id, status: "granted",
        }));
        if (message.type === "hub_state_request") queueMicrotask(() => hubLink.onMessage?.({
          type: "hub_state_response", id: message.id, session: message.session, processing: false, pendingQuestion: null,
        }));
        return true;
      },
      waitUntilReady: vi.fn(async () => false),
    };
    const engine = startEngine({ sessionManager: makeManager(runner, store), codexLauncher: launcher, codexAppServer, hubLink });
    const get = async (id: string) => {
      engine.writeLine(JSON.stringify({ type: "codex_reasoning_summary_get", id, v: 2 }));
      return decodeControlMessage(await engine.lines.nextOfType("codex_reasoning_summary_result"));
    };
    try {
      await engine.lines.nextOfType("channel_hello");
      expect(await get("waiting")).toMatchObject({ id: "waiting", status: "failed" });
      expect(hubLink.waitUntilReady).toHaveBeenCalledWith(1_500);
      hubLink.onReconnect?.({ bootId: "old-hub", disconnectedAtMs: null });
      expect(await get("old")).toMatchObject({ id: "old", status: "unsupported" });
      engine.writeLine('{"type":"codex_reasoning_summary_set","id":"set","session":"work","summary":"none","v":2}');
      expect(decodeControlMessage(await engine.lines.nextOfType("codex_reasoning_summary_result")))
        .toMatchObject({ id: "set", status: "unsupported" });
      expect(serverSupports).not.toHaveBeenCalled();
      engine.writeLine('{"type":"session_start","id":"selected","name":"work","cwd":"/tmp","agentType":"codex","codexReasoningSummary":"none","v":2}');
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({ id: "selected", code: "launch_failed" });
      expect(launcher).not.toHaveBeenCalled();
      engine.writeLine('{"type":"session_start","id":"ordinary","name":"work","cwd":"/tmp","agentType":"codex","v":2}');
      await engine.lines.nextOfType("session_list_response");
      expect(launcher).toHaveBeenCalledOnce();
      hubLink.onReconnect?.({ bootId: "new-hub", disconnectedAtMs: null, codexThreadStart: true });
      expect(await get("new")).toMatchObject({ id: "new", status: "ok" });
    } finally {
      await engine.teardown();
    }
  });

  test("agentType でセッション毎に claude/codex launcher を選ぶ（未指定は defaultAgent）", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("s\n") : ok("")));
    const claudeHits: string[] = [];
    const codexHits: string[] = [];
    const mk = (sink: string[]): EngineLauncher => async (cwd, name) => {
      sink.push(name);
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      launcher: mk(claudeHits),
      codexLauncher: mk(codexHits),
      // host 既定は claude。未指定 agentType は claude へ倒れる。
      agent: "claude",
    });

    await engine.lines.nextOfType("channel_hello");
    // 1) agentType=codex → codexLauncher
    engine.writeLine('{"cwd":"/tmp/a","id":"S1","name":"cdx","type":"session_start","v":1,"agentType":"codex"}');
    await engine.lines.nextOfType("session_list_response");
    // 2) agentType=claude → claude launcher
    engine.writeLine('{"cwd":"/tmp/a","id":"S2","name":"cla","type":"session_start","v":1,"agentType":"claude"}');
    await engine.lines.nextOfType("session_list_response");
    // 3) 未指定 → defaultAgent(claude)
    engine.writeLine('{"cwd":"/tmp/a","id":"S3","name":"def","type":"session_start","v":1}');
    await engine.lines.nextOfType("session_list_response");

    expect(codexHits).toEqual(["cdx"]);
    expect(claudeHits).toEqual(["cla", "def"]);

    await engine.teardown();
  });

  test("defaultAgent=codex のとき agentType 未指定は codexLauncher へ倒れる", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("s\n") : ok("")));
    const claudeHits: string[] = [];
    const codexHits: string[] = [];
    const mk = (sink: string[]): EngineLauncher => async (cwd, name) => {
      sink.push(name);
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      launcher: mk(claudeHits),
      codexLauncher: mk(codexHits),
      agent: "codex",
    });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"cwd":"/tmp/a","id":"S1","name":"def","type":"session_start","v":1}');
    await engine.lines.nextOfType("session_list_response");

    expect(codexHits).toEqual(["def"]);
    expect(claudeHits).toEqual([]);

    await engine.teardown();
  });

  test("session_start（resume なし）は生成 session-id と会話名 title を launcher へ渡す（流入防止 + lazy-session）", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("fresh\n") : ok("")));
    const args: (string | null | undefined)[][] = [];
    const launcher: EngineLauncher = async (cwd, name, baseDir, resumeSessionId, newSessionId, title) => {
      args.push([cwd, name, baseDir, resumeSessionId, newSessionId, title]);
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({ sessionManager: makeManager(runner, store), launcher });

    await engine.lines.nextOfType("channel_hello");
    // 新規(会話名あり) / 新規(会話名なし) / resume の 3 起動を投入する。
    engine.writeLine(
      '{"cwd":"/tmp/fresh-dir","id":"S1","name":"n1","title":"My Chat","type":"session_start","v":1}',
    );
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine('{"cwd":"/tmp/fresh-dir","id":"S1b","name":"n1b","type":"session_start","v":1}');
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine(
      '{"cwd":"/tmp/fresh-dir","id":"S2","name":"n2","resumeSessionId":"keep-me","type":"session_start","v":1}',
    );
    await engine.lines.nextOfType("session_list_response");

    // 新規(会話名あり): resumeSessionId=null、newSessionId は生成 uuid、title は会話名を転送。
    const named = args.find((a) => a[1] === "n1")!;
    expect(named[3]).toBeNull();
    expect(named[4]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(named[5]).toBe("My Chat");
    // 新規(会話名なし): title は null（--name を付けない）。
    const unnamed = args.find((a) => a[1] === "n1b")!;
    expect(unnamed[4]).toMatch(/^[0-9a-f]{8}-/i);
    expect(unnamed[5]).toBeNull();
    // resume 起動: 既存 id を使い、生成 id も title も渡さない。
    const resumed = args.find((a) => a[1] === "n2")!;
    expect(resumed[3]).toBe("keep-me");
    expect(resumed[4]).toBeNull();
    expect(resumed[5]).toBeNull();

    await engine.teardown();
  });

  test("session_start resume は同じ claudeSessionId の生存セッション名を返し、rename せず二重起動しない", async () => {
    const store = makeTempStore();
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    store.put({ name: "s-c0de7369", cwd: "/tmp/fresh-dir", createdAt: 7, claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-c0de7369\n");
      return ok("");
    });
    const launcherCalls: string[] = [];
    const launcher: EngineLauncher = async (_cwd, name) => {
      launcherCalls.push(name);
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      launcher,
    });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"cwd":"/tmp/fresh-dir","id":"S-resume","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":1}`,
    );

    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"S-resume"');
    expect(resp).toContain('"adoptedName":"s-c0de7369"');
    expect(resp).toContain('"name":"s-c0de7369"');
    expect(resp).toContain(`"claudeSessionId":"${sessionId}"`);
    expect(resp).not.toContain('"name":"cs-f622acb5"');
    expect(runner.recorded).not.toContainEqual(["rename-session", "-t", "s-c0de7369", "cs-f622acb5"]);
    expect(launcherCalls).toEqual([]);
    expect(store.get("s-c0de7369")?.claudeSessionId).toBe(sessionId);
    expect(store.get("cs-f622acb5")).toBeNull();

    await engine.teardown();
  });

  test("session_start prepare は採用名と実 backend を返し、reattach 前には会話購読しない", async () => {
    const store = makeTempStore();
    const heartbeatDir = makeTempDir("prepare-heartbeat");
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    store.put({ name: "s-c0de7369", cwd: "/tmp/fresh-dir", createdAt: 7,
      claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("s-c0de7369\n") : ok(""));
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send: (message) => { sent.push(message); },
      close: vi.fn(),
    };
    const manager = makeManager(runner, store);
    vi.spyOn(manager, "list").mockResolvedValue([{
      name: "s-c0de7369", cwd: "/tmp/fresh-dir", alive: true,
      claudeSessionId: sessionId, providerSessionId: sessionId, backend: "herdr",
    }]);
    const engine = startEngine({
      sessionManager: manager, metadataStore: store, heartbeatDir, hubLink,
      launcher: async () => ({ exitCode: 0, errorText: "" }),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      `{"cwd":"/tmp/fresh-dir","deferSubscribe":true,"id":"S-prepare","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":2}`,
    );

    const response = decodeControlMessage(
      await engine.lines.nextOfType("session_list_response"),
    );
    expect(response).toMatchObject({
      type: "session_list_response", id: "S-prepare", adoptedName: "s-c0de7369",
    });
    if (response.type !== "session_list_response") throw new Error("unexpected response");
    expect(response.sessions).toEqual([{
      name: "s-c0de7369", cwd: "/tmp/fresh-dir", alive: true,
      claudeSessionId: sessionId, providerSessionId: sessionId, backend: "herdr",
    }]);
    expect(readHeartbeat(heartbeatDir, "s-c0de7369")).toMatchObject({
      state: "idle", event: "session-prepare",
    });
    expect(sent.filter((message) =>
      (message as { type?: string }).type === "conversation_subscribe",
    )).toEqual([]);
    await engine.teardown();
  });

  test("session_start prepare の新規起動も採用 session の実 backend を返す", async () => {
    const store = makeTempStore();
    const heartbeatDir = makeTempDir("prepare-launch-backend-heartbeat");
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner, store);
    let launched = false;
    vi.spyOn(manager, "list").mockImplementation(async () => launched
      ? [{
          name: "cs-f622acb5", cwd: "/tmp/fresh-dir", alive: true,
          claudeSessionId: sessionId, providerSessionId: sessionId, backend: "herdr",
        }]
      : []);
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send: (message) => { sent.push(message); },
      close: vi.fn(),
    };
    const engine = startEngine({
      sessionManager: manager,
      metadataStore: store,
      heartbeatDir,
      hubLink,
      launcher: async () => {
        launched = true;
        return { exitCode: 0, errorText: "", providerSessionId: sessionId };
      },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      `{"cwd":"/tmp/fresh-dir","deferSubscribe":true,"id":"S-prepare-launch","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":2}`,
    );

    const response = decodeControlMessage(
      await engine.lines.nextOfType("session_list_response"),
    );
    expect(response).toMatchObject({
      type: "session_list_response",
      id: "S-prepare-launch",
      adoptedName: "cs-f622acb5",
      sessions: [{ name: "cs-f622acb5", backend: "herdr" }],
    });
    expect(readHeartbeat(heartbeatDir, "cs-f622acb5")).toMatchObject({
      state: "idle", event: "session-prepare",
    });
    expect(sent.filter((message) =>
      (message as { type?: string }).type === "conversation_subscribe",
    )).toEqual([]);
    await engine.teardown();
  });

  test("session_start prepare は Hub RPC を待たず heartbeat を直接更新する", async () => {
    const store = makeTempStore();
    const heartbeatDir = makeTempDir("prepare-heartbeat-direct");
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    store.put({ name: "s-live", cwd: "/tmp/work", createdAt: 7, claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("s-live\n") : ok(""));
    const unavailableHub: HubLink = {
      onMessage: null, onReconnect: null, send: vi.fn(), close: vi.fn(),
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store,
      heartbeatDir, hubLink: unavailableHub,
      launcher: async () => ({ exitCode: 0, errorText: "" }),
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"cwd":"/tmp/work","deferSubscribe":true,"id":"S-fallback","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":2}`,
    );

    await engine.lines.nextOfType("session_list_response", 2_000);
    expect(readHeartbeat(heartbeatDir, "s-live")).toMatchObject({
      state: "idle", event: "session-prepare",
    });
    expect(unavailableHub.send).not.toHaveBeenCalled();
    await engine.teardown();
  });

  test("session_start prepare は直接 heartbeat が失敗したら error を返す", async () => {
    const store = makeTempStore();
    const root = makeTempDir("prepare-heartbeat-total-failure");
    const invalidHeartbeatDir = path.join(root, "not-a-directory");
    fs.writeFileSync(invalidHeartbeatDir, "file");
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    store.put({ name: "s-live", cwd: "/tmp/work", createdAt: 7, claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("s-live\n") : ok(""));
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send: vi.fn(),
      close: vi.fn(),
    };
    const testHub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("prepare-unused-hub"),
      metadataStore: store, timeoutSeconds: 1800,
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store,
      heartbeatDir: invalidHeartbeatDir, hubLink, hub: testHub,
      launcher: async () => ({ exitCode: 0, errorText: "" }),
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"cwd":"/tmp/work","deferSubscribe":true,"id":"S-total-failure","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":2}`,
    );

    const response = decodeControlMessage(await engine.lines.nextOfType("error", 2_000));
    expect(response).toMatchObject({
      type: "error", id: "S-total-failure", code: "session_prepare_heartbeat_failed",
    });
    await engine.teardown();
  });

  test("session_start resume は同じ会話の tmux がシェルだけなら再利用せず launcher を呼ぶ", async () => {
    const store = makeTempStore();
    const sessionId = "deadbeef-1111-2222-3333-444444444444";
    store.put({ name: "s-old", cwd: "/tmp/work", createdAt: 7, claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-old\n");
      if (args[0] === "display-message") return ok("zsh\n");
      return ok("");
    });
    const launcherCalls: string[] = [];
    const launcher: EngineLauncher = async (_cwd, name) => {
      launcherCalls.push(name);
      return { exitCode: 0, errorText: "", providerSessionId: sessionId };
    };
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, launcher,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      `{"cwd":"/tmp/work","id":"S-dead","name":"cs-deadbeef","resumeSessionId":"${sessionId}","type":"session_start","v":1}`,
    );
    await engine.lines.nextOfType("session_list_response");

    expect(launcherCalls).toEqual(["cs-deadbeef"]);
    await engine.teardown();
  });

  test("session_reattach attached は保存済み claudeSessionId を chat tail の preferred に渡す", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 1, claudeSessionId: "sid-work" });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("work\n");
      if (args[0] === "capture-pane") return ok("");
      return ok("");
    });
    const spy = vi.spyOn(TranscriptTailer, "resolveJsonl").mockReturnValue(null);
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      chatTailProjectsRoot: makeTempDir("reattach-tail-attached"),
      transcriptTailer: new TranscriptTailer(),
    });

    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"R-tail-1","name":"work","type":"session_reattach","v":1}');
      await engine.lines.nextOfType("session_list_response");

      expect(spy.mock.calls.some((call) => call[1] === "sid-work")).toBe(true);
    } finally {
      spy.mockRestore();
      await engine.teardown();
    }
  });

  test("session_reattach resume は保存済み claudeSessionId を chat tail の preferred に渡す", async () => {
    const store = makeTempStore();
    store.put({ name: "resumed", cwd: "/tmp/resumed", createdAt: 1, claudeSessionId: "sid-resumed" });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("") : ok("")));
    const resume: EngineLauncher = async () => ({ exitCode: 0, errorText: "" });
    const spy = vi.spyOn(TranscriptTailer, "resolveJsonl").mockReturnValue(null);
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      resumeLauncher: resume,
      chatTailProjectsRoot: makeTempDir("reattach-tail-resume"),
      transcriptTailer: new TranscriptTailer(),
    });

    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"R-tail-2","name":"resumed","type":"session_reattach","v":1}');
      await engine.lines.nextOfType("session_list_response");

      expect(spy.mock.calls.some((call) => call[1] === "sid-resumed")).toBe(true);
    } finally {
      spy.mockRestore();
      await engine.teardown();
    }
  });

  test("session_reattach resume: claudeSessionId 記録済みなら launcher の --resume 経路で厳密再開する", async () => {
    const store = makeTempStore();
    store.put({ name: "strict", cwd: "/tmp/strict", createdAt: 1, claudeSessionId: "sid-strict" });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("") : ok("")));
    // 通常 launcher（`claude --resume <id>` 相当）と `--continue` 相当の resumeLauncher を
    // 両方注入し、id 記録済みセッションでは前者が resumeSessionId 付きで選ばれることを確認する。
    const launcherCalls: Array<string | null> = [];
    const launcher: EngineLauncher = async (_cwd, _name, _base, resumeSessionId) => {
      launcherCalls.push(resumeSessionId);
      return { exitCode: 0, errorText: "" };
    };
    let continueResumeCalled = false;
    const resume: EngineLauncher = async () => {
      continueResumeCalled = true;
      return { exitCode: 0, errorText: "" };
    };
    const spy = vi.spyOn(TranscriptTailer, "resolveJsonl").mockReturnValue(null);
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      launcher,
      resumeLauncher: resume,
      chatTailProjectsRoot: makeTempDir("reattach-strict-resume"),
      transcriptTailer: new TranscriptTailer(),
    });

    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"R-strict","name":"strict","type":"session_reattach","v":1}');
      await engine.lines.nextOfType("session_list_response");

      expect(launcherCalls).toEqual(["sid-strict"]);
      expect(continueResumeCalled).toBe(false);
    } finally {
      spy.mockRestore();
      await engine.teardown();
    }
  });

  test("launcher 失敗（非0 exit）で error(launch_failed) が返る", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const launcher: EngineLauncher = async () => ({
      exitCode: 1,
      errorText: "tailii-host launch: 作業ディレクトリが存在しません",
    });
    const engine = startEngine({ sessionManager: makeManager(runner), launcher });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"cwd":"/nope","id":"S2","name":"bad","type":"session_start","v":1}');

    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"code":"launch_failed"');
    expect(err).toContain('"id":"S2"');
    expect(err).toContain("作業ディレクトリが存在しません");

    // engine は継続稼働している（後続 list が処理される）。
    engine.writeLine('{"id":"L2","type":"session_list_request","v":1}');
    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"L2"');

    await engine.teardown();
  });

  test("launcher 未注入の session_start は error(launch_failed)（安全側: 実 claude を起動しない）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"cwd":"/tmp","id":"S3","name":"new","type":"session_start","v":1}');

    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"code":"launch_failed"');
    expect(err).toContain('"id":"S3"');

    // launcher 不在でも tmux 起動系コマンドは一切発行されない。
    const launchedTmux = runner.recorded.some(
      (cmd) => cmd[0] === "new-session" || cmd[0] === "new",
    );
    expect(launchedTmux).toBe(false);

    await engine.teardown();
  });

  test("codex_turn_start は metadata の provider thread へ App Server turn を開始する", async () => {
    const store = makeTempStore();
    store.put({
      name: "codex-work",
      cwd: "/tmp/codex-work",
      createdAt: 1,
      agent: "codex",
      providerSessionId: "thread-123",
    });
    const startTurn = vi.fn(async () => "turn-1");
    const close = vi.fn();
    const controller: CodexTurnControllerRuntime = {
      startTurn,
      closeSession: vi.fn(),
      close,
    };
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      codexTurnController: controller,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"clientUserMessageId":"client-1","effort":"xhigh","id":"req-1","session":"codex-work","text":"run tests","type":"codex_turn_start","v":2}',
    );
    await vi.waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith({
        session: "codex-work",
        threadId: "thread-123",
        cwd: "/tmp/codex-work",
        text: "run tests",
        clientUserMessageId: "client-1",
        effort: "xhigh",
        approvalPolicy: null,
        sandbox: null,
      });
    });

    await engine.teardown();
    expect(close).toHaveBeenCalledOnce();
  });

  test("codex_turn_start の同じ request id 再送は turn を1回だけ実行する", async () => {
    const store = makeTempStore();
    store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1,
      agent: "codex", providerSessionId: "thread-123" });
    const startTurn = vi.fn(async () => "turn-1");
    const controller: CodexTurnControllerRuntime = { startTurn, closeSession: vi.fn(), close: vi.fn() };
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store,
      codexTurnController: controller });
    await engine.lines.nextOfType("channel_hello");
    const line = '{"id":"same","session":"codex-work","text":"run","type":"codex_turn_start","v":2}';
    engine.writeLine(line); engine.writeLine(line);
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(startTurn).toHaveBeenCalledOnce();
    await engine.teardown();
  });

  test.each([
    { taskEngine: true, sandbox: undefined, relayed: undefined },
    { taskEngine: false, sandbox: undefined, relayed: null },
    { taskEngine: true, sandbox: "read-only", relayed: "read-only" },
  ] as const)("codex_turn_start の sandbox 転送はタスク起動経路を区別する ($taskEngine, $sandbox)",
    async ({ taskEngine, sandbox, relayed }) => {
      vi.stubEnv("TAILII_ENGINE_OWNED_BY_HUB", taskEngine ? "1" : undefined);
      const store = makeTempStore();
      store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1, agent: "codex", providerSessionId: "thread-123" });
      const sent: unknown[] = [];
      const hubLink: HubLink = {
        onMessage: null, onReconnect: null,
        send(message) {
          if (message.type === "codex_turn_submit") {
            sent.push(decodeHubClientLine(encodeHubMessage(message)));
            queueMicrotask(() => hubLink.onMessage?.({ type: "codex_turn_result", id: message.id, status: "started" }));
          }
          return true;
        },
        close: vi.fn(),
      };
      const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
        metadataStore: store, hubLink, codexTurnController: {
          startTurn: vi.fn(async () => "unexpected-local-turn"), closeSession: vi.fn(), close: vi.fn(),
        } });
      try {
        await engine.lines.nextOfType("channel_hello");
        engine.writeLine(JSON.stringify({ type: "codex_turn_start", v: 2, id: "task-turn", session: "codex-work",
          text: "修正をお願いします", sandbox }));
        const response = decodeControlMessage(await engine.lines.nextOfType("codex_turn_start_result"));
        expect(response, JSON.stringify(response)).toMatchObject({ id: "task-turn", status: "started" });
        expect(sent).toHaveLength(1);
        if (relayed === undefined) expect(sent[0]).not.toHaveProperty("sandbox");
        else expect(sent[0]).toHaveProperty("sandbox", relayed);
      } finally {
        await engine.teardown();
        vi.unstubAllEnvs();
      }
    });

  test("codex_turn_start は Hub RPC timeout 時に local controller へ fail-open せず相関 failed を返す", async () => {
    const store = makeTempStore();
    store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1,
      agent: "codex", providerSessionId: "thread-123" });
    const startTurn = vi.fn(async () => "fallback-turn");
    const controller: CodexTurnControllerRuntime = {
      startTurn, closeSession: vi.fn(), close: vi.fn(),
    };
    const sent: unknown[] = [];
    const unavailableHub: HubLink = {
      onMessage: null, onReconnect: null,
      send: (message) => { sent.push(message); },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
      metadataStore: store, codexTurnController: controller, hubLink: unavailableHub,
      codexHubRpcTimeoutMs: 25, codexTurnHubRpcTimeoutMs: 25 });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"explicitRetry":true,"id":"fallback","session":"codex-work","text":"run","type":"codex_turn_start","v":2}');
    const result = decodeControlMessage(await engine.lines.nextOfType("codex_turn_start_result"));
    expect(result).toMatchObject({
      type: "codex_turn_start_result", id: "fallback", status: "failed",
    });
    expect(startTurn).not.toHaveBeenCalled();
    expect(sent).toContainEqual(expect.objectContaining({ type: "codex_turn_submit", id: "fallback",
      threadId: "thread-123", clientUserMessageId: "fallback", explicitRetry: true }));
    await engine.teardown();
  });

  test("codex_turn_interrupt は Hub へ fire-and-forget 転送しつつローカル controller にも中断を試みる", async () => {
    const store = makeTempStore();
    store.put({ name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1,
      agent: "codex", providerSessionId: "thread-123" });
    const interruptTurn = vi.fn(async () => {});
    const controller: CodexTurnControllerRuntime = {
      startTurn: vi.fn(async () => "turn-1"), interruptTurn, closeSession: vi.fn(), close: vi.fn(),
    };
    const sent: unknown[] = [];
    const hubLink: HubLink = {
      onMessage: null, onReconnect: null,
      send: (message) => { sent.push(message); },
      close: vi.fn(),
    };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok("")), store),
      metadataStore: store, codexTurnController: controller, hubLink });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      '{"id":"interrupt-1","session":"codex-work","type":"codex_turn_interrupt","v":2}',
    );
    await vi.waitFor(() => expect(sent).toContainEqual({
      type: "codex_turn_interrupt", id: "interrupt-1", session: "codex-work",
    }));
    // hub 断中の fail-open turn は engine ローカル controller しか止められないため、
    // 常に両方へ中断を試みる（未所有側は no-op）。
    await vi.waitFor(() => expect(interruptTurn).toHaveBeenCalledWith("codex-work"));
    await engine.teardown();
  });

  test("Hub App Server のモデルと token usage 通知を conversation_event marker へ変換する", async () => {
    const store = makeTempStore();
    store.put({
      name: "codex-work",
      cwd: "/tmp/codex-work",
      createdAt: 1,
      agent: "codex",
      providerSessionId: "thread-123",
    });
    const runner = new MockTmuxRunner((args) =>
      args[0] === "ls" ? ok("codex-work\n") : ok(""),
    );
    const manager = new CodexAppServerManager();
    let openOptions: CodexAppServerThreadOptions | null = null;
    vi.spyOn(manager, "openThread").mockImplementation(async (options) => {
      openOptions = options;
      return {
        threadId: options.threadId,
        startTurn: async () => "turn-1",
        interruptTurn: async () => {},
        close: () => {},
      };
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"open-1","name":"codex-work","type":"session_reattach","v":2}');
    await engine.lines.nextOfType("session_list_response");
    engine.writeLine(
      '{"id":"turn-1","session":"codex-work","text":"run","type":"codex_turn_start","v":2}',
    );
    await vi.waitFor(() => expect(openOptions).not.toBeNull());

    openOptions?.onNotification?.({
      method: "thread/settings/updated",
      params: { threadSettings: { model: "gpt-5.6-sol" } },
    });
    openOptions?.onNotification?.({
      method: "thread/tokenUsage/updated",
      params: {
        tokenUsage: {
          total: { totalTokens: 987_654 },
          last: { totalTokens: 12_345 },
          modelContextWindow: 353_400,
        },
      },
    });

    expect(decodeControlMessage(await engine.lines.nextOfType("chat_output"))).toMatchObject({
      streamId: "pc:model",
      text: "gpt-5.6-sol",
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_output"))).toMatchObject({
      streamId: "pc:context",
      text: "12345",
    });
    expect(decodeControlMessage(await engine.lines.nextOfType("chat_output"))).toMatchObject({
      streamId: "pc:context-window",
      text: "353400",
    });

    await engine.teardown();
  });

  test("codex_model_list_request は共有 App Server の動的モデル一覧を返す", async () => {
    const manager = new CodexAppServerManager();
    const listModels = vi.spyOn(manager, "listModels").mockResolvedValue([
      {
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        description: "Latest frontier agentic coding model.",
        contextWindow: 353_400,
        isDefault: true,
      },
    ]);
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"models-1","type":"codex_model_list_request","v":2}');

    expect(await engine.lines.nextOfType("codex_model_list_response")).toBe(
      '{"id":"models-1","models":[{"contextWindow":353400,"description":"Latest frontier agentic coding model.","displayName":"GPT-5.6-Sol","id":"gpt-5.6-sol","isDefault":true}],"type":"codex_model_list_response","v":2}',
    );
    expect(listModels).toHaveBeenCalledOnce();
    await engine.teardown();
  });

  test("codex_model_set_request は会話threadの後続turn用モデルを更新する", async () => {
    const store = makeTempStore();
    store.put({
      name: "codex-work",
      cwd: "/tmp/codex-work",
      createdAt: 1,
      agent: "codex",
      providerSessionId: "thread-123",
    });
    const manager = new CodexAppServerManager();
    const setThreadModel = vi.spyOn(manager, "setThreadModel").mockResolvedValue();
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"id":"model-set-1","model":"gpt-6-astra","session":"codex-work","type":"codex_model_set_request","v":2}',
    );

    expect(await engine.lines.nextOfType("codex_model_set_response")).toBe(
      '{"id":"model-set-1","model":"gpt-6-astra","status":"updated","type":"codex_model_set_response","v":2}',
    );
    expect(setThreadModel).toHaveBeenCalledWith("thread-123", "gpt-6-astra");
    await engine.teardown();
  });

  test("codex_model_set_request は対象thread不在を失敗応答にする", async () => {
    const manager = new CodexAppServerManager();
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"id":"model-set-2","model":"gpt-6-astra","session":"missing","type":"codex_model_set_request","v":2}',
    );

    expect(decodeControlMessage(
      await engine.lines.nextOfType("codex_model_set_response"),
    )).toEqual({
      type: "codex_model_set_response",
      v: 2,
      id: "model-set-2",
      model: "gpt-6-astra",
      status: "failed",
      error: "Codex App Server thread が見つかりません。",
    });
    await engine.teardown();
  });

  test("codex_thread_title_set は App Server の正式名を更新し結果を返す", async () => {
    const manager = new CodexAppServerManager();
    const setThreadName = vi.spyOn(manager, "setThreadName").mockResolvedValue();
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"id":"title-1","threadId":"thread-123","title":"正式タイトル","type":"codex_thread_title_set","v":2}',
    );

    expect(await engine.lines.nextOfType("codex_thread_title_set_result")).toBe(
      '{"error":null,"id":"title-1","ok":true,"type":"codex_thread_title_set_result","v":2}',
    );
    expect(setThreadName).toHaveBeenCalledWith("thread-123", "正式タイトル");

    setThreadName.mockRejectedValueOnce(new Error("thread name must not be empty"));
    engine.writeLine(
      '{"id":"title-2","threadId":"thread-123","title":"","type":"codex_thread_title_set","v":2}',
    );
    expect(await engine.lines.nextOfType("codex_thread_title_set_result")).toBe(
      '{"error":"Error: thread name must not be empty","id":"title-2","ok":false,"type":"codex_thread_title_set_result","v":2}',
    );
    await engine.teardown();
  });

  test("codex_model_list_request の App Server 失敗は error を返す", async () => {
    const manager = new CodexAppServerManager();
    vi.spyOn(manager, "listModels").mockRejectedValue(new Error("model/list unavailable"));
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      codexAppServer: manager,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"models-2","type":"codex_model_list_request","v":2}');

    const error = await engine.lines.nextOfType("error");
    expect(decodeControlMessage(error)).toEqual({
      type: "error",
      v: 2,
      id: "models-2",
      code: "codex_model_list_failed",
      message: "Error: model/list unavailable",
    });
    await engine.teardown();
  });

  test("codex_model_list_request は App Server 未構成時に error を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"models-3","type":"codex_model_list_request","v":2}');

    const error = await engine.lines.nextOfType("error");
    expect(decodeControlMessage(error)).toEqual({
      type: "error",
      v: 2,
      id: "models-3",
      code: "codex_app_server_unavailable",
      message: "Codex App Server が未構成です。",
    });
    await engine.teardown();
  });

  test("claude_model_list_request は注入フェッチャのキュレーション済み一覧を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeModelList: async () => [
        { id: "claude-fable-5", displayName: "Claude Fable 5" },
        { id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5" },
      ],
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"cm-1","type":"claude_model_list_request","v":2}');

    expect(await engine.lines.nextOfType("claude_model_list_response")).toBe(
      '{"id":"cm-1","models":[{"displayName":"Claude Fable 5","id":"claude-fable-5"},{"displayName":"Claude Haiku 4.5","id":"claude-haiku-4-5-20251001"}],"type":"claude_model_list_response","v":2}',
    );
    await engine.teardown();
  });

  test("claude_model_list_request の取得不能（null）は unavailable error を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeModelList: async () => null,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"cm-2","type":"claude_model_list_request","v":2}');

    const error = await engine.lines.nextOfType("error");
    expect(decodeControlMessage(error)).toEqual({
      type: "error",
      v: 2,
      id: "cm-2",
      code: "claude_model_list_unavailable",
      message: "モデル一覧を取得できませんでした（OAuth トークン無効またはオフライン）。",
    });
    await engine.teardown();
  });

  test("claude_model_list_request のフェッチャ例外は failed error を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeModelList: async () => {
        throw new Error("network down");
      },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"cm-3","type":"claude_model_list_request","v":2}');

    const error = await engine.lines.nextOfType("error");
    expect(decodeControlMessage(error)).toEqual({
      type: "error",
      v: 2,
      id: "cm-3",
      code: "claude_model_list_failed",
      message: "Error: network down",
    });
    await engine.teardown();
  });

  // MARK: 6. decode 失敗行は破棄（クラッシュしない）

  test("decode 不能な行は破棄され、以降のメッセージは処理される", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine("this is not json");
    engine.writeLine('{"id":"L3","type":"session_list_request","v":1}');

    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"L3"');

    await engine.teardown();
  });

  // MARK: question_answer → tmux send-keys 変換

  test("question_answer の already_resolved は復元不要を示す専用コードで返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    const hub = makeQuestionHub(manager, "answered");
    const winner = {};
    hub.registerClient(winner, () => {});
    hub.handleClientMessage(winner, JSON.stringify({ type: "question_answer_submit", id: "winner",
      session: "work", questionId: "answered", answers: [] }));
    const engine = startEngine({ sessionManager: manager, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"answers":[],"id":"answered","session":"work","type":"question_answer","v":1}');
    // 送信失敗（question_answer_failed = iOS がシートを復元して再回答を促す）と区別する。
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      id: "answered", code: "question_already_answered", message: "この設問は既に回答済みです。",
    });
    await engine.teardown();
  });

  test("question_answer: 設問ダイアログが TUI に出ていなければ打たずに question_stale で返す（question-stale）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("question-hub-stale"),
      metadataStore: manager.store, timeoutSeconds: 1800,
      questionInjector: (answers, session) => injectQuestionAnswers(answers, session, manager),
      questionDialogVisible: async () => false });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "Q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const engine = startEngine({ sessionManager: manager, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"answers":[{"multiSelect":false,"questionIndex":0,"selectedOptionIndexes":[0]}],' +
      '"id":"Q1","session":"work","type":"question_answer","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      id: "Q1", code: "question_stale",
    });
    expect(runner.recorded.some((cmd) => cmd[0] === "send-keys")).toBe(false);
    await engine.teardown();
  });

  test("question_answer: hub の設問確認を待つ間も read loop は次の要求を処理する（question-stale）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hub = new SessionHub({ runner: async () => ok(""), heartbeatDir: makeTempDir("question-hub-slow"),
      metadataStore: manager.store, timeoutSeconds: 1800,
      questionInjector: async () => {},
      questionDialogVisible: async () => { await gate; return false; } });
    hub.handleRelayMessage({ type: "question_event", session: "work", event: "prompt", id: "Q1",
      questions: [{ header: "h", question: "q", options: [], multiSelect: false }] });
    const engine = startEngine({ sessionManager: manager, hub });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"answers":[{"multiSelect":false,"questionIndex":0,"selectedOptionIndexes":[0]}],' +
      '"id":"Q1","session":"work","type":"question_answer","v":1}');
    engine.writeLine('{"id":"L9","type":"session_list_request","v":1}');
    // 設問の確認が終わる前に一覧の応答が返る。
    expect(await engine.lines.nextOfType("session_list_response")).toContain('"id":"L9"');
    release();
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({ id: "Q1", code: "question_stale" });
    await engine.teardown();
  });

  test("question_answer: 複数の単一選択は各回答後にレビューを Submit する", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    const engine = startEngine({ sessionManager: manager, hub: makeQuestionHub(manager, "Q1") });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      '{"answers":[{"multiSelect":false,"questionIndex":0,"selectedOptionIndexes":[1]},{"multiSelect":false,"otherText":"custom","questionIndex":1,"selectedOptionIndexes":[2]}],"id":"Q1","session":"work","type":"question_answer","v":1}',
    );

    // 単一選択: 数字キーのみで即確定（Enter は送らない）。
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "2"])).toBe(true);
    // Other（Type something.）: 行の数字キー → literal 入力 → Enter。
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "3"])).toBe(true);
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "-l", "--", "custom"])).toBe(true);
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "Enter"])).toBe(true);
    // 2 問以上は最終問も単一選択でもレビュー画面へ進むため、Submit answers の 1 が必要。
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "1"])).toBe(true);
    // Enter は Other 確定の1回だけ。
    const enterCount = runner.recorded.filter(
      (cmd) => JSON.stringify(cmd) === JSON.stringify(["send-keys", "-t", "work", "Enter"]),
    ).length;
    expect(enterCount).toBe(1);

    await engine.teardown();
  });

  test("question_answer: 1問だけの単一選択は数字キーで即確定しレビュー送信しない", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    const engine = startEngine({ sessionManager: manager, hub: makeQuestionHub(manager, "Q-single") });

    await engine.lines.nextOfType("channel_hello");
    const before = runner.recorded.length;
    engine.writeLine(
      '{"answers":[{"multiSelect":false,"questionIndex":0,"selectedOptionIndexes":[1]}],"id":"Q-single","session":"work","type":"question_answer","v":1}',
    );

    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "2"])).toBe(true);
    await engine.lines.nextOfType("remote_pending_cleared");
    const keys = runner.recorded
      .slice(before)
      .filter((cmd) => cmd[0] === "send-keys")
      .map((cmd) => cmd.slice(3));
    expect(keys).toEqual([["2"]]);

    await engine.teardown();
  });

  test("question_answer: multiSelect は ↓/Space トグル + Right + レビュー確定（1）に変換される", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const manager = makeManager(runner);
    const engine = startEngine({ sessionManager: manager, hub: makeQuestionHub(manager, "Q2") });

    await engine.lines.nextOfType("channel_hello");
    const before = runner.recorded.length;
    engine.writeLine(
      '{"answers":[{"multiSelect":true,"questionIndex":0,"selectedOptionIndexes":[0,2]}],"id":"Q2","session":"work","type":"question_answer","v":1}',
    );

    // 最後の「1」（Submit answers）が届くまで待つ。
    expect(await waitForCommand(runner, ["send-keys", "-t", "work", "1"])).toBe(true);

    // index0 を Space、↓↓ で index2 へ移動し Space、Right でレビュー、1 で確定。
    // multiSelect は数字キーでトグルできないため、数字トグル（"3" 等）や Enter は送らない。
    const keys = runner.recorded
      .slice(before)
      .filter((cmd) => cmd[0] === "send-keys")
      .map((cmd) => cmd.slice(3));
    expect(keys).toEqual([["Space"], ["Down"], ["Down"], ["Space"], ["Right"], ["1"]]);

    await engine.teardown();
  });

  // MARK: 画像ハーネス

  function makeImageRoot(): { root: string; pending: string; index: string } {
    const root = makeTempDir("tailii-engine-image-tests");
    return {
      root,
      pending: path.join(root, "pending"),
      index: path.join(root, "index"),
    };
  }

  function writeIndexedBlob(id: string, bytes: number, ext: string, index: string): string {
    const srcDir = path.join(path.dirname(index), "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const data = Buffer.alloc(bytes);
    for (let i = 0; i < bytes; i += 1) data[i] = i & 0xff;
    const blob = path.join(srcDir, `${id}.${ext}`);
    fs.writeFileSync(blob, data);
    fs.mkdirSync(index, { recursive: true });
    fs.writeFileSync(path.join(index, `${id}.json`), JSON.stringify({ id, path: blob }));
    return blob;
  }

  // MARK: 7. image_fetch_request → 分割 image_fetch_response

  test("image_fetch_request で原本が複数 seq の image_fetch_response に分割され eof で終端する", async () => {
    const img = makeImageRoot();
    writeIndexedBlob("fetch-big", 32 * 1024 + 5000, "png", img.index);
    const imageService = new ImageService({ pendingBase: img.pending, indexBase: img.index });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), imageService });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"fetch-big","type":"image_fetch_request","v":1}');

    const responses: string[] = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const line = await engine.lines.next();
      if (line.includes('"type":"image_fetch_response"')) {
        responses.push(line);
        if (line.includes('"eof":true')) break;
      }
    }

    expect(responses.length).toBeGreaterThanOrEqual(2);
    expect(responses[0]).toContain('"seq":0');
    expect(responses[responses.length - 1]).toContain('"eof":true');
    expect(responses.slice(0, -1).every((line) => line.includes('"eof":false'))).toBe(true);

    await engine.teardown();
  });

  // MARK: 8. 不在 id → error(image_not_found)

  test("不在 id の image_fetch_request は error(image_not_found) を返す", async () => {
    const img = makeImageRoot();
    const imageService = new ImageService({ pendingBase: img.pending, indexBase: img.index });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), imageService });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"nope","type":"image_fetch_request","v":1}');

    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"code":"image_not_found"');
    expect(err).toContain('"id":"nope"');

    await engine.teardown();
  });

  // MARK: 8b. 読み取り専用 RPC は read loop を塞がない（engine-concurrent-rpc）

  test("遅い claude_session_list_request の後ろに並んだ image_fetch_request が先に応答される", async () => {
    const img = makeImageRoot();
    writeIndexedBlob("behind-list", 100, "png", img.index);
    const imageService = new ImageService({ pendingBase: img.pending, indexBase: img.index });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = new TmuxSessionManager({
      runner: async (args) => {
        // 会話一覧の生存セッション突き合わせ（tmux の一覧取得）だけを止めて「数秒かかる一覧」を再現する。
        if (args.includes("list-sessions") || args.includes("list-panes")) await gate;
        return ok("");
      },
      store: makeTempStore(),
    });
    const engine = startEngine({ sessionManager: manager, imageService });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"slow-list","type":"claude_session_list_request","v":2}');
    engine.writeLine('{"id":"behind-list","type":"image_fetch_request","v":1}');

    // 一覧が止まったままでも画像は返る（以前は一覧の完了まで次の行が読まれなかった）。
    const image = await engine.lines.nextOfType("image_fetch_response");
    expect(image).toContain('"id":"behind-list"');

    release();
    const list = await engine.lines.nextOfType("claude_session_list_response");
    expect(list).toContain('"id":"slow-list"');
    await engine.teardown();
  });

  test("並行にしてよい要求は読み取り専用の RPC だけ（順序が意味を持つ要求は含めない）", () => {
    for (const type of [
      "api_delegate_options_request", "claude_session_list_request", "git_status_request", "file_list_request",
      "git_worktree_create_request", "git_worktree_list_request",
    ] as const) {
      expect(CONCURRENT_MESSAGE_TYPES.has(type)).toBe(true);
    }
    for (const type of [
      // 応答を届いた順に一覧へ反映するため、古い一覧が終了済みの会話を生き返らせる（直列のまま）。
      "session_list_request",
      "session_start", "session_reattach", "chat_send", "mode_set", "mode_get", "session_kill",
      "conversation_delete", "git_checkout_request", "serve_stop_request", "question_answer",
    ] as const) {
      expect(CONCURRENT_MESSAGE_TYPES.has(type)).toBe(false);
    }
  });

  test("APIモデルGETが期限まで応答しない間も、後続の画像取得を先に処理する", async () => {
    const img = makeImageRoot();
    writeIndexedBlob("behind-models", 100, "png", img.index);
    const imageService = new ImageService({ pendingBase: img.pending, indexBase: img.index });
    let release: () => void = () => {}, started: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    // 実際のhandlerを通し、Models APIだけを未完了にする（12秒の実時間待ちは不要）。
    const models = vi.fn(async () => { started(); await gate; return { models: [], error: "timeout" }; });
    const handler = createApiDelegateHandlers(undefined, models).api_delegate_options_request!;
    const spy = vi.spyOn(ENGINE_HANDLERS, "api_delegate_options_request").mockImplementation(handler);
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), imageService });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"slow-models","type":"api_delegate_options_request","v":1,"claudeModels":{"useHostApiKey":true}}');
      await entered;
      engine.writeLine('{"id":"behind-models","type":"image_fetch_request","v":1}');
      expect(await engine.lines.nextOfType("image_fetch_response")).toContain('"id":"behind-models"');
      expect(models).toHaveBeenCalledOnce();
      release();
      expect(decodeControlMessage(await engine.lines.nextOfType("api_delegate_options_response"))).toMatchObject({
        id: "slow-models", claudeModels: { models: [], error: "timeout" },
      });
    } finally {
      release();
      await engine.teardown();
      spy.mockRestore();
    }
  });

  // MARK: 9. image_available を engine チャネルへ送出（drainPending）

  test("チャネル確立時に pending を drain し image_available を engine チャネルへ送出する", async () => {
    const img = makeImageRoot();
    // 実 PNG を pending に投入（drainPending がサムネ生成し image_available を出す）。
    const srcDir = path.join(img.root, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const png = path.join(srcDir, "avail.png");
    // 1x1 の有効な PNG（sips で読める最小フィクスチャ）。
    fs.writeFileSync(
      png,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    fs.mkdirSync(img.pending, { recursive: true });
    fs.writeFileSync(
      path.join(img.pending, "entry.json"),
      JSON.stringify({ imageId: "avail-1", path: png }),
    );
    const imageService = new ImageService({ pendingBase: img.pending, indexBase: img.index });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), imageService });

    const avail = await engine.lines.nextOfType("image_available");
    expect(avail).toContain('"id":"avail-1"');
    expect(avail).toContain(`"path":"${png}"`);

    await engine.teardown();
  });

  // MARK: 10. imageService 未注入時は従来どおり（後方互換）

  test("imageService 未注入でも session_list は従来どおり処理される（後方互換）", async () => {
    const store = makeTempStore();
    store.put({ name: "beta", cwd: "/tmp/beta", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("beta\n") : ok("")));
    const engine = startEngine({ sessionManager: makeManager(runner, store) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"L9","type":"session_list_request","v":1}');
    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"L9"');
    expect(resp).toContain('"name":"beta"');

    await engine.teardown();
  });

  // MARK: 11. chat_output を engine チャネルへ送出（TranscriptTailer 注入, 9.1/9.2/9.3）

  test("transcriptTailer 注入時、assistant/user ターンの chat_output が engine FD へ送出される", async () => {
    // 代表 JSONL を一時ファイルに用意（秘密を thinking.signature に混ぜて非漏洩も検証）。
    const secret = "SECRET_KEY_ENGINE_9F8E7D";
    const contents =
      '{"type":"user","message":{"role":"user","content":"やあ"},"uuid":"e-u1"}\n' +
      `{"message":{"role":"assistant","content":[{"type":"thinking","thinking":"z","signature":"${secret}"},{"type":"text","text":"どうも"}]},"uuid":"e-a1"}\n`;
    const dir = makeTempDir("tailii-engine-transcript");
    const transcript = path.join(dir, "t.jsonl");
    fs.writeFileSync(transcript, contents);

    const runner = new MockTmuxRunner(() => ok(""));
    const tailer = new TranscriptTailer({ pollIntervalMs: 20, tailDeadlineMs: 2000 });
    const engine = startEngine({
      sessionManager: makeManager(runner),
      transcriptTailer: tailer,
      transcriptPath: transcript,
    });

    const first = await engine.lines.nextOfType("chat_output");
    const second = await engine.lines.nextOfType("chat_output");

    expect(first).toContain('"role":"user"');
    expect(first).toContain('"streamId":"e-u1"');
    expect(first).toContain('"eof":true');
    expect(second).toContain('"role":"assistant"');
    expect(second).toContain('"streamId":"e-a1"');
    // 9.3: 秘密は chat_output に現れない。
    expect(first).not.toContain(secret);
    expect(second).not.toContain(secret);

    await engine.teardown();
  });

  // MARK: 11b. チャネル断（EOF）で chatPump が確実に停止し runEngine が有界時間で完了する

  test("チャネル断（EOF）で無期限 tail の chatPump が停止し runEngine が有界時間で完了する", async () => {
    const dir = makeTempDir("tailii-engine-cancel");
    const transcript = path.join(dir, "t.jsonl");
    fs.writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"やあ"},"uuid":"cx-u1"}\n');

    const runner = new MockTmuxRunner(() => ok(""));
    // 無期限 tail: 停止が漏れると EOF 後も永久に回る（= runEngine が完了しない）。
    const tailer = new TranscriptTailer({ pollIntervalMs: 20, tailIndefinitely: true });
    const engine = startEngine({
      sessionManager: makeManager(runner),
      transcriptTailer: tailer,
      transcriptPath: transcript,
    });

    const first = await engine.lines.nextOfType("chat_output");
    expect(first).toContain('"streamId":"cx-u1"');

    // チャネル断（EOF）→ readLoop 終了 → chatPump abort → runEngine 完了（有界待ち）。
    const completed = await Promise.race([
      engine.teardown().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    expect(completed).toBe(true);
  });

  // MARK: 12. transcriptTailer 未注入時は従来どおり（後方互換）

  test("transcriptTailer 未注入でも session_list は従来どおり処理される（後方互換）", async () => {
    const store = makeTempStore();
    store.put({ name: "gamma", cwd: "/tmp/gamma", createdAt: 1 });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("gamma\n") : ok("")));
    const engine = startEngine({ sessionManager: makeManager(runner, store) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"T12","type":"session_list_request","v":1}');
    const resp = await engine.lines.nextOfType("session_list_response");
    expect(resp).toContain('"id":"T12"');
    expect(resp).toContain('"name":"gamma"');

    await engine.teardown();
  });

  // MARK: 13. browse_request → browse_response（dir-picker 1.1 結線）

  test("browse_request に絶対パス直下のサブディレクトリ名で browse_response を返す", async () => {
    const dir = makeTempDir("tailii-browse-tests");
    fs.mkdirSync(path.join(dir, "dev"));
    fs.mkdirSync(path.join(dir, "Documents"));

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(`{"id":"B1","path":"${dir}","type":"browse_request","v":1}`);

    const resp = await engine.lines.nextOfType("browse_response");
    expect(resp).toContain('"id":"B1"');
    expect(resp).toContain(`"path":"${dir}"`);
    expect(resp).toContain('"entries":["Documents","dev"]');
    expect(resp).toContain('"canCreateDirectory":true');

    await engine.teardown();
  });

  // MARK: claude-sessions: claude_session_list_request → claude_session_list_response

  test("片付けた Codex 作業会話は履歴一覧に残り、タスク ID なしで権限管理の印を返す", async () => {
    const home = makeTempDir("archived-task-codex-scope");
    fs.mkdirSync(path.join(home, "sessions"));
    for (const id of ["former-task", "former-review", "regular"]) {
      fs.writeFileSync(path.join(home, "sessions", `rollout-${id}.jsonl`), [
        { type: "session_meta", payload: { id, cwd: "/repo", source: "cli" } },
        { type: "event_msg", payload: { type: "user_message", message: "Inspect the worktree." } },
      ].map((item) => JSON.stringify(item)).join("\n") + "\n");
    }
    const link: HubLink = { onMessage: null, onReconnect: null, send: () => true, close: vi.fn() };
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      hubLink: link, codexSessionStore: new CodexSessionStore(home) });
    try {
      await engine.lines.nextOfType("channel_hello");
      link.onMessage?.({ type: "task_session_index", names: [], conversationIds: [], codexSandboxScopes: [["former-task", "work"], ["former-review", "review"]] });
      engine.writeLine('{"id":"persisted","type":"claude_session_list_request","v":2}');
      const history = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response"));
      expect(history.type).toBe("claude_session_list_response");
      if (history.type !== "claude_session_list_response") return;
      const archived = history.claudeSessions.find(({ sessionId }) => sessionId === "former-task");
      expect(archived).toMatchObject({ agent: "codex", taskCodexSandboxScope: "work" });
      expect(archived).not.toHaveProperty("taskId");
      const review = history.claudeSessions.find(({ sessionId }) => sessionId === "former-review");
      expect(review).toMatchObject({ agent: "codex", taskCodexSandboxScope: "review" });
      expect(review).not.toHaveProperty("taskId");
      expect(history.claudeSessions.find(({ sessionId }) => sessionId === "regular")).not.toHaveProperty("taskCodexSandboxScope");
    } finally { await engine.teardown(); }
  });

  test("claude_session_list_request に claude_session_list_response を返す（store 橋渡し）", async () => {
    const projects = makeTempDir("tailii-cs-engine");
    const slugDir = path.join(projects, "-tmp-proj");
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(
      path.join(slugDir, "77777777-8888-9999-aaaa-bbbbbbbbbbbb.jsonl"),
      '{"type":"user","cwd":"/tmp/proj","message":{"content":"エンジン越し会話"}}\n',
    );

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeSessionStore: new ClaudeSessionStore(projects),
    });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"CS1","type":"claude_session_list_request","v":1}');

    const resp = await engine.lines.nextOfType("claude_session_list_response");
    expect(resp).toContain('"id":"CS1"');
    expect(resp).toContain('"sessionId":"77777777-8888-9999-aaaa-bbbbbbbbbbbb"');
    expect(resp).toContain('"cwd":"/tmp/proj"');
    expect(resp).toContain('"title":"エンジン越し会話"');

    await engine.teardown();
  });

  // MARK: conversation-delete: conversation_delete → conversation_delete_result

  test("conversation_delete は収容中の Tailii セッションを終了し、全 slug の会話記録を消す", async () => {
    const id = "12121212-3434-5656-7878-909090909090";
    const keepId = "abababab-cdcd-efef-0101-232323232323";
    const projects = makeTempDir("tailii-cd-projects");
    const main = path.join(projects, "-tmp-proj");
    const remnant = path.join(projects, "-tmp-proj-wt");
    fs.mkdirSync(path.join(main, id, "subagents"), { recursive: true });
    fs.mkdirSync(remnant, { recursive: true });
    fs.writeFileSync(path.join(main, `${id}.jsonl`), '{"type":"user","cwd":"/tmp/proj","message":{"content":"消す"}}\n');
    fs.writeFileSync(path.join(main, id, "subagents", "agent-1.jsonl"), "{}\n");
    fs.writeFileSync(path.join(remnant, `${id}.jsonl`), '{"type":"mode"}\n');
    fs.writeFileSync(path.join(main, `${keepId}.jsonl`), '{"type":"user","cwd":"/tmp/proj","message":{"content":"残す"}}\n');

    vi.stubEnv("TAILII_CLAUDE_SESSIONS_DIR", makeTempDir("tailii-cd-registry"));
    const store = makeTempStore();
    store.put({ name: "cs-12121212", cwd: "/tmp/proj", createdAt: 1, agent: "claude", claudeSessionId: id });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("cs-12121212\n") : ok(""));
    const hubSend = vi.fn();
    const hubLink: HubLink = { onMessage: null, onReconnect: null, send: hubSend, close: vi.fn() };
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(projects),
      homeDir: makeTempDir("tailii-cd-home"),
      hubLink,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(`{"agent":"claude","id":"D1","sessionId":"${id}","type":"conversation_delete","v":2}`);
    expect(await engine.lines.nextOfType("conversation_delete_result")).toBe(
      '{"error":null,"id":"D1","ok":true,"type":"conversation_delete_result","v":2}',
    );
    expect(await waitForCommand(runner, ["kill-session", "-t", "cs-12121212"])).toBe(true);
    expect(hubSend).toHaveBeenCalledWith({ type: "session_retire", session: "cs-12121212" });
    expect(fs.existsSync(path.join(main, `${id}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(main, id))).toBe(false);
    expect(fs.existsSync(path.join(remnant, `${id}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(main, `${keepId}.jsonl`))).toBe(true);

    // 既に無い会話の削除は成功扱い（冪等）。
    engine.writeLine(`{"agent":"claude","id":"D2","sessionId":"${id}","type":"conversation_delete","v":2}`);
    expect(await engine.lines.nextOfType("conversation_delete_result")).toContain('"ok":true');
    await engine.teardown();
    vi.unstubAllEnvs();
  });

  test("conversation_delete は UUID でない会話 id を拒否し、何も消さない", async () => {
    const projects = makeTempDir("tailii-cd-invalid");
    fs.mkdirSync(path.join(projects, "-tmp-proj"), { recursive: true });
    const victim = path.join(projects, "victim.jsonl");
    fs.writeFileSync(victim, "{}\n");
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeSessionStore: new ClaudeSessionStore(path.join(projects, "-tmp-proj")),
      homeDir: makeTempDir("tailii-cd-invalid-home"),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"agent":"claude","id":"D3","sessionId":"../victim","type":"conversation_delete","v":2}');
    expect(await engine.lines.nextOfType("conversation_delete_result")).toBe(
      '{"error":"会話 id が不正です。","id":"D3","ok":false,"type":"conversation_delete_result","v":2}',
    );
    expect(fs.existsSync(victim)).toBe(true);
    await engine.teardown();
  });

  test("conversation_delete は Tailii 外で実行中の Claude 会話を終了せずに拒否する", async () => {
    const id = "34343434-5656-7878-9090-121212121212";
    const projects = makeTempDir("tailii-cd-peer");
    fs.mkdirSync(path.join(projects, "-tmp-proj"), { recursive: true });
    const transcript = path.join(projects, "-tmp-proj", `${id}.jsonl`);
    fs.writeFileSync(transcript, "{}\n");
    const registry = makeTempDir("tailii-cd-peer-registry");
    vi.stubEnv("TAILII_CLAUDE_SESSIONS_DIR", registry);
    // 生存 pid（このテストプロセス自身）で登録簿に載せる = Mac の端末で実行中。
    fs.writeFileSync(
      path.join(registry, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: id, cwd: "/tmp/proj", name: "mac-terminal" }),
    );
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeSessionStore: new ClaudeSessionStore(projects),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(`{"agent":"claude","id":"D4","sessionId":"${id}","type":"conversation_delete","v":2}`);
    const result = decodeControlMessage(await engine.lines.nextOfType("conversation_delete_result"));
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain("mac-terminal");
    expect(fs.existsSync(transcript)).toBe(true);
    expect(runner.recorded.some((args) => args[0] === "kill-session")).toBe(false);
    await engine.teardown();
    vi.unstubAllEnvs();
  });

  test("conversation_delete は Codex を App Server の thread/delete で消す", async () => {
    const id = "019a0000-1111-7222-8333-444455556666";
    const home = makeTempDir("tailii-cd-codex-home");
    const sessions = path.join(home, "sessions");
    fs.mkdirSync(sessions);
    fs.writeFileSync(path.join(sessions, `rollout-2026-11-24T12-00-00-${id}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id, cwd: "/tmp/project", source: "cli" } }) + "\n");
    const manager = new CodexAppServerManager({ codexHome: home });
    vi.spyOn(manager, "connectForArchive").mockImplementation(async (_start, onStopped) => {
      onStopped?.();
      return null;
    });
    const request = vi.fn(async (): Promise<unknown> => ({}));
    const internals = manager as unknown as { ensureRunning: () => Promise<void>; connect: () => Promise<unknown> };
    vi.spyOn(internals, "ensureRunning").mockResolvedValue();
    vi.spyOn(internals, "connect").mockResolvedValue({ initialize: async () => ({}), request, close: () => {} });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      codexAppServer: manager,
      codexSessionStore: new CodexSessionStore(home),
      homeDir: home,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(`{"agent":"codex","id":"D5","sessionId":"${id}","type":"conversation_delete","v":2}`);
    expect(await engine.lines.nextOfType("conversation_delete_result")).toBe(
      '{"error":null,"id":"D5","ok":true,"type":"conversation_delete_result","v":2}',
    );
    expect(request).toHaveBeenCalledExactlyOnceWith("thread/delete", { threadId: id }, 30_000);

    // 想定外の失敗は生の英語メッセージを出さず定型文にする。
    request.mockRejectedValueOnce(new Error("Codex App Server request timed out: thread/delete"));
    engine.writeLine(`{"agent":"codex","id":"D6","sessionId":"${id}","type":"conversation_delete","v":2}`);
    expect(await engine.lines.nextOfType("conversation_delete_result")).toBe(
      '{"error":"会話を削除できませんでした。","id":"D6","ok":false,"type":"conversation_delete_result","v":2}',
    );
    await engine.teardown();
  });

  test("CodexAppServerManager.deleteThread は既に無い thread（no rollout found）を成功扱いにする", async () => {
    const manager = new CodexAppServerManager();
    const request = vi.fn(async (): Promise<unknown> => {
      throw new Error("no rollout found for thread id 019a0000-1111-7222-8333-444455556666");
    });
    const internals = manager as unknown as { ensureRunning: () => Promise<void>; connect: () => Promise<unknown> };
    vi.spyOn(internals, "ensureRunning").mockResolvedValue();
    vi.spyOn(internals, "connect").mockResolvedValue({ initialize: async () => ({}), request, close: () => {} });

    await expect(manager.deleteThread("019a0000-1111-7222-8333-444455556666")).resolves.toBeUndefined();
    // 読み込み中の thread は止めてから消すので接続既定の 5 秒では足りない（0.167.2 実測 5.4〜6.8 秒）。
    expect(request).toHaveBeenCalledWith("thread/delete", { threadId: "019a0000-1111-7222-8333-444455556666" }, 30_000);

    request.mockRejectedValueOnce(new Error("permission denied"));
    await expect(manager.deleteThread("019a0000-1111-7222-8333-444455556666")).rejects.toThrow("permission denied");
  });

  test("conversation_delete の終了待ち中も read loop は後続の要求を処理する", async () => {
    const id = "56565656-1212-3434-5656-787878787878";
    const registry = makeTempDir("tailii-cd-nonblock-registry");
    vi.stubEnv("TAILII_CLAUDE_SESSIONS_DIR", registry);
    // Tailii のセッション（tmux 欄で照合）の claude が kill 後も死なない = 終了待ちが猶予いっぱい続く。
    fs.writeFileSync(
      path.join(registry, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: id, cwd: "/tmp/proj", name: "stubborn", tmux: "cs-56565656:@1.%1" }),
    );
    const projects = makeTempDir("tailii-cd-nonblock-projects");
    fs.mkdirSync(path.join(projects, "-tmp-proj"), { recursive: true });
    const transcript = path.join(projects, "-tmp-proj", `${id}.jsonl`);
    fs.writeFileSync(transcript, "{}\n");
    const store = makeTempStore();
    store.put({ name: "cs-56565656", cwd: "/tmp/proj", createdAt: 1, agent: "claude", claudeSessionId: id });
    const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("cs-56565656\n") : ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      claudeSessionStore: new ClaudeSessionStore(projects),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(`{"agent":"claude","id":"D7","sessionId":"${id}","type":"conversation_delete","v":2}`);
    expect(await waitForCommand(runner, ["kill-session", "-t", "cs-56565656"])).toBe(true);
    engine.writeLine('{"id":"L7","type":"claude_session_list_request","v":2}');
    expect(await engine.lines.nextOfType("claude_session_list_response")).toContain('"id":"L7"');

    expect(await engine.lines.nextOfType("conversation_delete_result", 10_000)).toBe(
      '{"error":"実行中のセッションの終了を待ちきれなかったため削除できませんでした。少し待ってから再度お試しください。","id":"D7","ok":false,"type":"conversation_delete_result","v":2}',
    );
    expect(fs.existsSync(transcript)).toBe(true);
    await engine.teardown();
    vi.unstubAllEnvs();
  }, 15_000);

  // MARK: session_search_request → session_search_response

  test("session_search_request に本文検索結果を返す（store 橋渡し）", async () => {
    const projects = makeTempDir("tailii-search-engine");
    const slugDir = path.join(projects, "-tmp-proj");
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(
      path.join(slugDir, "99999999-8888-7777-6666-555555555555.jsonl"),
      '{"type":"user","cwd":"/tmp/proj","message":{"content":"検索タイトル"}}\n' +
        '{"type":"assistant","message":{"content":[{"type":"text","text":"本文に Approval keyword が含まれる"}]}}\n',
    );

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner),
      claudeSessionStore: new ClaudeSessionStore(projects),
    });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"SS1","query":"approval","type":"session_search_request","v":2}');

    const accepted = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
    expect(accepted).toMatchObject({ id: "SS1", results: [], complete: false, supportsFilters: true });
    const progress = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
    expect(progress).toMatchObject({ id: "SS1", complete: false, supportsFilters: true });
    const resp = await engine.lines.nextOfType("session_search_response");
    expect(resp).toContain('"id":"SS1"');
    expect(resp).toContain('"sessionId":"99999999-8888-7777-6666-555555555555"');
    expect(resp).toContain('"snippet":"本文に Approval keyword が含まれる"');
    expect(resp).toContain('"title":"検索タイトル"');
    expect(resp).toContain('"supportsFilters":true');

    await engine.teardown();
  });

  test("Codex の本文検索結果に agent を付け、途中応答の後に完了する", async () => {
    const home = makeTempDir("search-codex-engine");
    fs.mkdirSync(path.join(home, "sessions"));
    fs.writeFileSync(path.join(home, "sessions", "rollout-test.jsonl"), [
      { type: "session_meta", payload: { id: "codex-search", cwd: "/tmp/proj", source: "cli" } },
      { type: "event_msg", payload: { type: "user_message", message: "タイトル" } },
      { type: "event_msg", payload: { type: "agent_message", message: "本文の Needle" } },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      codexSessionStore: new CodexSessionStore(home),
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"CS1","query":"needle","type":"session_search_request","v":2}');
    let response;
    do {
      response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
    } while (response.type === "session_search_response" && response.complete === false);
    expect(response).toMatchObject({ results: [{ sessionId: "codex-search", agent: "codex", snippet: "本文の Needle" }] });
    await engine.teardown();
  });

  test("本文検索はsource/cwdを件数制限より前に適用し、全応答でfilter対応を知らせる", async () => {
    const projects = makeTempDir("search-filter-claude-engine");
    fs.mkdirSync(path.join(projects, "-repo"));
    fs.writeFileSync(path.join(projects, "-repo", "new-claude.jsonl"),
      JSON.stringify({ type: "user", cwd: "/repo", message: { content: "new needle" } }) + "\n");
    const home = makeTempDir("search-filter-codex-engine");
    fs.mkdirSync(path.join(home, "sessions"));
    for (const [id, cwd, time] of [["wrong-dir", "/other", 200], ["selected", "/repo/.claude/worktrees/topic", 100]] as const) {
      const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
      fs.writeFileSync(file, [
        { type: "session_meta", payload: { id, cwd, source: "cli" } },
        { type: "event_msg", payload: { type: "user_message", message: "needle" } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      fs.utimesSync(file, time, time);
    }
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      claudeSessionStore: new ClaudeSessionStore(projects), codexSessionStore: new CodexSessionStore(home) });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"filtered","query":"needle","agents":["codex"],"cwd":"/repo/","limit":1,"type":"session_search_request","v":2}');
      let response;
      do {
        response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
        expect(response).toMatchObject({ id: "filtered", supportsFilters: true });
      } while (response.type === "session_search_response" && response.complete === false);
      expect(response).toMatchObject({ results: [{ sessionId: "selected", agent: "codex" }] });
      engine.writeLine('{"id":"no-sources","query":"needle","agents":[],"type":"session_search_request","v":2}');
      do {
        response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
        expect(response).toMatchObject({ id: "no-sources", supportsFilters: true, results: [] });
      } while (response.type === "session_search_response" && response.complete === false);
    } finally { await engine.teardown(); }
  });

  test("本文検索は台帳からAPI作業を判定し、端末へ戻した会話をAPIから外す", async () => {
    const projects = makeTempDir("search-sdk-engine");
    const slug = path.join(projects, "-repo");
    fs.mkdirSync(slug);
    const sdkId = "a1234567-1234-4234-8234-123456789abc";
    const terminalId = "b1234567-1234-4234-8234-123456789abc";
    for (const [id, timestamp] of [[sdkId, "2026-01-01T00:00:00Z"], [terminalId, "2026-01-02T00:00:00Z"]] as const) {
      fs.writeFileSync(path.join(slug, `${id}.jsonl`), JSON.stringify({ type: "user", cwd: "/repo", timestamp, message: { content: "needle" } }) + "\n");
    }
    const ledger = new ApiAgentLedgerStore();
    ledger.setRoute(sdkId, "api");
    ledger.setRoute(terminalId, "api");
    ledger.setRoute(terminalId, "terminal");
    const engine = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), claudeSessionStore: new ClaudeSessionStore(projects) });
    try {
      await engine.lines.nextOfType("channel_hello");
      for (const executionRoute of ["api", "terminal"] as const) {
        engine.writeLine(JSON.stringify({ id: executionRoute, query: "needle", executionRoute, agents: ["claude"], cwd: "/repo", limit: 1, type: "session_search_request", v: 2 }));
        let response;
        do {
          response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
          expect(response).toMatchObject({ id: executionRoute, supportsFilters: true, supportsExecutionRouteFilter: true });
        } while (response.type === "session_search_response" && response.complete === false);
        expect(response).toMatchObject({ results: [{ sessionId: executionRoute === "api" ? sdkId : terminalId }] });
        if (response.type === "session_search_response") expect(response.results[0]?.executionRoute).toBe(executionRoute === "api" ? "api" : undefined);
      }
    } finally { await engine.teardown(); }
  });

  test("端末一覧の取得失敗でもAPI作業の印を会話一覧と本文検索へ返す", async () => {
    const projects = makeTempDir("search-sdk-offline");
    fs.mkdirSync(path.join(projects, "-repo"));
    const id = "c1234567-1234-4234-8234-123456789abc";
    fs.writeFileSync(path.join(projects, "-repo", `${id}.jsonl`), JSON.stringify({ type: "user", cwd: "/repo", message: { content: "needle" } }) + "\n");
    new ApiAgentLedgerStore().setRoute(id, "api");
    const manager = makeManager(new MockTmuxRunner(() => ok("")));
    vi.spyOn(manager, "list").mockRejectedValue(new Error("terminal unavailable"));
    const engine = startEngine({ sessionManager: manager, claudeSessionStore: new ClaudeSessionStore(projects) });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "claude_session_list_request", v: 2, id: "list" }));
      const list = decodeControlMessage(await engine.lines.nextOfType("claude_session_list_response"));
      expect(list).toMatchObject({ claudeSessions: [{ sessionId: id, executionRoute: "api" }] });
      expect(list).not.toHaveProperty("liveSessionsResolved");
      engine.writeLine(JSON.stringify({ type: "session_search_request", v: 2, id: "search", query: "needle", executionRoute: "api" }));
      let response;
      do { response = decodeControlMessage(await engine.lines.nextOfType("session_search_response")); }
      while (response.type === "session_search_response" && response.complete === false);
      expect(response).toMatchObject({ results: [{ sessionId: id, executionRoute: "api" }] });
    } finally { await engine.teardown(); }
  });

  test("本文検索は台帳の古い経路より生存セッションの実行経路を優先する", async () => {
    const projects = makeTempDir("search-sdk-live-route");
    fs.mkdirSync(path.join(projects, "-repo"));
    const id = "d1234567-1234-4234-8234-123456789abc";
    fs.writeFileSync(path.join(projects, "-repo", `${id}.jsonl`), JSON.stringify({ type: "user", cwd: "/repo", message: { content: "needle" } }) + "\n");
    for (const liveRoute of ["api", "terminal"] as const) {
      const ledger = new ApiAgentLedgerStore();
      ledger.setRoute(id, "api");
      if (liveRoute === "api") ledger.setRoute(id, "terminal");
      const manager = makeManager(new MockTmuxRunner(() => ok("")));
      vi.spyOn(manager, "list").mockResolvedValue([{ name: "cs-sdk", cwd: "/repo", alive: true, providerSessionId: id,
        executionRoute: liveRoute === "api" ? "api" : undefined }]);
      const engine = startEngine({ sessionManager: manager, claudeSessionStore: new ClaudeSessionStore(projects) });
      try {
        await engine.lines.nextOfType("channel_hello");
        for (const filterRoute of ["api", "terminal"] as const) {
          engine.writeLine(JSON.stringify({ type: "session_search_request", v: 2, id: filterRoute, query: "needle", executionRoute: filterRoute }));
          let response;
          do { response = decodeControlMessage(await engine.lines.nextOfType("session_search_response")); }
          while (response.type === "session_search_response" && response.complete === false);
          expect(response).toMatchObject({ results: filterRoute === liveRoute ? [{ sessionId: id }] : [] });
          if (response.type === "session_search_response" && response.results.length) {
            expect(response.results[0]?.executionRoute).toBe(liveRoute === "api" ? "api" : undefined);
          }
        }
      } finally { await engine.teardown(); }
    }
  });

  test("生存一覧の取得中でも空の検索で中止でき、古い結果を返さない", async () => {
    const manager = makeManager(new MockTmuxRunner(() => ok("")));
    let finishList!: (value: Awaited<ReturnType<typeof manager.list>>) => void;
    const pendingList = new Promise<Awaited<ReturnType<typeof manager.list>>>((resolve) => { finishList = resolve; });
    const list = vi.spyOn(manager, "list").mockReturnValue(pendingList);
    const store = new ClaudeSessionStore(makeTempDir("search-cancel-live"));
    const read = vi.spyOn(store, "list");
    const engine = startEngine({ sessionManager: manager, claudeSessionStore: store });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine(JSON.stringify({ type: "session_search_request", v: 2, id: "old", query: "needle" }));
      expect(decodeControlMessage(await engine.lines.nextOfType("session_search_response"))).toMatchObject({ id: "old", complete: false });
      await vi.waitFor(() => expect(list).toHaveBeenCalled());
      engine.writeLine(JSON.stringify({ type: "session_search_request", v: 2, id: "clear", query: "" }));
      let response;
      do {
        response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
        expect(response).toMatchObject({ id: "clear", results: [] });
      } while (response.type === "session_search_response" && response.complete === false);
      finishList([]);
      engine.writeLine(JSON.stringify({ type: "image_fetch_request", v: 2, id: "probe" }));
      expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({ id: "probe" });
      expect(read).not.toHaveBeenCalled();
    } finally { finishList([]); await engine.teardown(); }
  });

  test("検索語の変更は前の全文走査を止め、制御要求を待たせない", async () => {
    const projects = makeTempDir("search-cancel-engine");
    const slug = path.join(projects, "-tmp-proj");
    fs.mkdirSync(slug);
    fs.writeFileSync(path.join(slug, "long.jsonl"),
      JSON.stringify({ type: "user", cwd: "/tmp/proj", message: { content: "タイトル" } }) + "\n" +
      (JSON.stringify({ type: "progress", data: "x".repeat(1000) }) + "\n").repeat(10_000));
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      claudeSessionStore: new ClaudeSessionStore(projects),
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"old","query":"absent","type":"session_search_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("session_search_response")))
      .toMatchObject({ id: "old", complete: false });
    engine.writeLine('{"id":"clear","query":"","type":"session_search_request","v":2}');
    let response;
    do {
      response = decodeControlMessage(await engine.lines.nextOfType("session_search_response"));
      expect(response).toMatchObject({ id: "clear" });
    } while (response.type === "session_search_response" && response.complete === false);
    engine.writeLine('{"id":"probe","type":"image_fetch_request","v":2}');
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({ id: "probe" });
    await engine.teardown();
  });

  test("受理後に検索が失敗しても、要求 ID 付きのエラーで待機を終える", async () => {
    const store = new ClaudeSessionStore(makeTempDir("search-failure"));
    vi.spyOn(store, "list").mockImplementation(() => { throw new Error("read failure"); });
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))), claudeSessionStore: store,
    });
    try {
      await engine.lines.nextOfType("channel_hello");
      engine.writeLine('{"id":"failed-search","query":"本文","type":"session_search_request","v":2}');
      expect(decodeControlMessage(await engine.lines.nextOfType("session_search_response")))
        .toMatchObject({ id: "failed-search", complete: false });
      expect(decodeControlMessage(await engine.lines.nextOfType("error", 1000)))
        .toMatchObject({ id: "failed-search", code: "session_search_failed" });
    } finally {
      await engine.teardown();
    }
  });

  // MARK: dir-create: dir_create_request → dir_create_response

  test("dir_create_request で base 配下に作成し ok=true を返す", async () => {
    const base = makeTempDir("tailii-dc-engine");
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"baseDir":"${base}","id":"DC1","relative":"created","type":"dir_create_request","v":1}`,
    );

    const resp = await engine.lines.nextOfType("dir_create_response");
    expect(resp).toContain('"id":"DC1"');
    expect(resp).toContain('"ok":true');
    expect(fs.statSync(path.join(base, "created")).isDirectory()).toBe(true);

    await engine.teardown();
  });

  test("dir_create_request の不正パスは理由付きで拒否する", async () => {
    const base = makeTempDir("tailii-dc-invalid-engine");
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"baseDir":"${base}","id":"DC2","relative":"../escape","type":"dir_create_request","v":1}`,
    );

    const resp = await engine.lines.nextOfType("dir_create_response");
    expect(resp).toContain('"id":"DC2"');
    expect(resp).toContain('"ok":false');
    expect(resp).toContain('"error":"invalid_path"');

    await engine.teardown();
  });

  // MARK: web-preview: preview_open → preview_ready / preview_error

  test("preview_open で loopback 静的サーバーが立ち preview_ready を返す（close で解放）", async () => {
    const dir = makeTempDir("tailii-preview-engine");
    fs.writeFileSync(path.join(dir, "index.html"), "<p>preview</p>");
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      `{"id":"PV1","target":"${path.join(dir, "index.html")}","type":"preview_open","v":2}`,
    );

    const ready = await engine.lines.nextOfType("preview_ready");
    expect(ready).toContain('"id":"PV1"');
    const url = JSON.parse(ready).url as string;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/t\/[0-9a-f]{32}\/index\.html$/);
    const entry = await fetch(url, { redirect: "manual" });
    expect(entry.status).toBe(302);
    const cookie = entry.headers.get("set-cookie")!.split(";")[0]!;
    const destination = new URL(entry.headers.get("location")!, url);
    await entry.arrayBuffer();
    const response = await fetch(destination, { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<p>preview</p>");

    engine.writeLine('{"id":"PV1","type":"preview_close","v":2}');
    // close 後は接続拒否になる（ポーリングで確定を待つ）。
    await expect.poll(async () => fetch(url).then(() => "alive", () => "closed")).toBe("closed");

    await engine.teardown();
  });

  test("preview_open の不正 target には preview_error を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });

    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"PV2","target":"/tmp/nonexistent-tailii.html","type":"preview_open","v":2}');

    const error = await engine.lines.nextOfType("preview_error");
    expect(error).toContain('"id":"PV2"');
    expect(error).toContain("not-found");

    await engine.teardown();
  });

  // MARK: slash_list_request

  function writeMd(filePath: string, description: string | null): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const body =
      description === null
        ? "# command\n"
        : `---\ndescription: ${description}\n---\n# command\n`;
    fs.writeFileSync(filePath, body);
  }

  test("slash_list_request は skills/commands を収集し summary・dedupe・sort を適用する", async () => {
    const home = makeTempDir("tailii-slash-home");
    const cwd = makeTempDir("tailii-slash-cwd");
    writeMd(path.join(home, ".claude", "skills", "alpha", "SKILL.md"), "user skill");
    writeMd(path.join(home, ".claude", "skills", "dupe", "SKILL.md"), "user skill old");
    writeMd(path.join(home, ".claude", "commands", "beta.md"), "user command");
    writeMd(path.join(home, ".claude", "commands", "empty.md"), null);
    writeMd(path.join(cwd, ".claude", "skills", "dupe", "SKILL.md"), "project skill wins");
    writeMd(path.join(cwd, ".claude", "commands", "alpha.md"), "project command wins");
    writeMd(path.join(cwd, ".claude", "commands", "gamma.md"), "project command");

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), homeDir: home });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(`{"cwd":${JSON.stringify(cwd)},"id":"SL1","type":"slash_list_request","v":1}`);
    const line = await engine.lines.nextOfType("slash_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "slash_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.commands).toEqual([
      { name: "/alpha", summary: "project command wins" },
      { name: "/beta", summary: "user command" },
      { name: "/dupe", summary: "project skill wins" },
      { name: "/empty", summary: "" },
      { name: "/gamma", summary: "project command" },
    ]);

    await engine.teardown();
  });

  test("slash_list_request は symlink の skill directory と command file も辿る", async () => {
    const home = makeTempDir("tailii-slash-symlink-home");
    const source = makeTempDir("tailii-slash-symlink-source");
    writeMd(path.join(source, "linked-skill", "SKILL.md"), "linked skill");
    writeMd(path.join(source, "linked-command.md"), "linked command");
    fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude", "commands"), { recursive: true });
    fs.symlinkSync(
      path.join(source, "linked-skill"),
      path.join(home, ".claude", "skills", "linked-skill"),
      "dir",
    );
    fs.symlinkSync(
      path.join(source, "linked-command.md"),
      path.join(home, ".claude", "commands", "linked-command.md"),
      "file",
    );

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), homeDir: home });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"SL2","type":"slash_list_request","v":1}');
    const line = await engine.lines.nextOfType("slash_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "slash_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.commands).toEqual([
      { name: "/linked-command", summary: "linked command" },
      { name: "/linked-skill", summary: "linked skill" },
    ]);

    await engine.teardown();
  });

  test("slash_list_request は installed plugin の skills/commands を /plugin:name で収集する", async () => {
    const home = makeTempDir("tailii-slash-plugin-home");
    const cache = makeTempDir("tailii-slash-plugin-cache");
    writeMd(path.join(cache, "alpha", "skills", "run", "SKILL.md"), "plugin skill");
    writeMd(path.join(cache, "alpha", "commands", "fix.md"), "plugin command");
    writeMd(path.join(cache, "beta", "skills", "run", "SKILL.md"), "disabled plugin skill");
    fs.mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "alpha@market": [{ scope: "user", installPath: path.join(cache, "alpha") }],
          "beta@market": [{ scope: "user", installPath: path.join(cache, "beta") }],
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ enabledPlugins: { "alpha@market": true, "beta@market": false } }),
    );

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), homeDir: home });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"SL3","type":"slash_list_request","v":1}');
    const line = await engine.lines.nextOfType("slash_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "slash_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.commands).toEqual([
      { name: "/alpha:fix", summary: "plugin command" },
      { name: "/alpha:run", summary: "plugin skill" },
    ]);

    await engine.teardown();
  });

  test("slash_list_request は marketplace ソース dir を優先し、キャッシュ未反映の skill も拾う", async () => {
    const home = makeTempDir("tailii-slash-market-home");
    const cache = makeTempDir("tailii-slash-market-cache");
    const market = makeTempDir("tailii-slash-market-src");
    // インストール時キャッシュ（古い）: run のみ
    writeMd(path.join(cache, "alpha", "skills", "run", "SKILL.md"), "cached skill");
    // marketplace ソース（live）: run 更新 + digest 追加
    writeMd(path.join(market, "plugins", "alpha", "skills", "run", "SKILL.md"), "live skill");
    writeMd(path.join(market, "plugins", "alpha", "skills", "digest", "SKILL.md"), "live only");
    fs.mkdirSync(path.join(market, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: "market", plugins: [{ name: "alpha", source: "./plugins/alpha" }] }),
    );
    fs.mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: { "alpha@market": [{ scope: "user", installPath: path.join(cache, "alpha") }] },
      }),
    );
    fs.writeFileSync(
      path.join(home, ".claude", "plugins", "known_marketplaces.json"),
      JSON.stringify({ market: { installLocation: market } }),
    );

    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner), homeDir: home });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"SL4","type":"slash_list_request","v":1}');
    const line = await engine.lines.nextOfType("slash_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "slash_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.commands).toEqual([
      { name: "/alpha:digest", summary: "live only" },
      { name: "/alpha:run", summary: "live skill" },
    ]);

    await engine.teardown();
  });
});

describe("codex goal（codex-goal）", () => {
  test("codex_goal_request は hub 経由で controller.goal を呼び、codex_goal_response を返す", async () => {
    const store = makeTempStore();
    store.put({
      name: "codex-work", cwd: "/tmp/codex-work", createdAt: 1, agent: "codex", providerSessionId: "thread-123",
    });
    const goalInfo = {
      threadId: "thread-123", objective: "ベンチ整備", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const goal = vi.fn(async () => ({ goal: goalInfo }));
    const controller: CodexTurnControllerRuntime = {
      startTurn: vi.fn(async () => "turn-1"), goal, closeSession: vi.fn(), close: vi.fn(),
    };
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store), metadataStore: store, codexTurnController: controller,
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(
      '{"action":"set","id":"goal-1","objective":"ベンチ整備","session":"codex-work","status":"active","type":"codex_goal_request","v":2}',
    );
    expect(await engine.lines.nextOfType("codex_goal_response")).toBe(
      '{"goal":{"createdAt":1,"objective":"ベンチ整備","status":"active","threadId":"thread-123","timeUsedSeconds":0,"tokensUsed":0,"updatedAt":1},"id":"goal-1","status":"ok","type":"codex_goal_response","v":2}',
    );
    expect(goal).toHaveBeenCalledWith({
      session: "codex-work", threadId: "thread-123", cwd: "/tmp/codex-work",
      action: "set", objective: "ベンチ整備", status: "active",
    });
    await engine.teardown();
  });

  test("codex_goal_request は codex 以外の会話を失敗応答にする", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({ sessionManager: makeManager(runner) });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"action":"get","id":"goal-2","session":"missing","type":"codex_goal_request","v":2}');
    const response = await engine.lines.nextOfType("codex_goal_response");
    expect(response).toContain('"status":"failed"');
    await engine.teardown();
  });
});

describe("agy engine wiring", () => {
  test("agy の作業フォルダ変更と端末操作を拒否し、使用量を Claude にフォールバックしない", async () => {
    const cwd = makeTempDir("agy-unsupported");
    const store = makeTempStore();
    store.put({ name: "agy-work", cwd, createdAt: 1, agent: "agy", providerSessionId: "agy-uuid-1" });
    const runner = new MockTmuxRunner(() => ok(""));
    const planUsage = vi.fn(async () => null);
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, planUsage });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(JSON.stringify({ type: "session_workdir_change", v: 2, id: "cwd", session: "agy-work", cwd }));
    expect(decodeControlMessage(await engine.lines.nextOfType("session_workdir_change_result")))
      .toMatchObject({ id: "cwd", ok: false, error: "unsupported" });

    engine.writeLine(JSON.stringify({ type: "pane_key_send", v: 2, id: "key", session: "agy-work", key: "Escape" }));
    expect(decodeControlMessage(await engine.lines.nextOfType("pane_key_send_result"))).toMatchObject({ id: "key", ok: false });

    engine.writeLine(JSON.stringify({ type: "usage_request", v: 2, id: "usage", agentType: "agy" }));
    expect(decodeControlMessage(await engine.lines.nextOfType("usage_response")))
      .toEqual({ type: "usage_response", v: 2, id: "usage", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 0 });
    expect(planUsage).not.toHaveBeenCalled();
    expect(runner.recorded.some((cmd) => cmd[0] === "send-keys")).toBe(false);
    await engine.teardown();
  });

  test("session_start(agentType: agy) はペインを作らず hub に agy_session_open して metadata を書き、session_list_response に載せる", async () => {
    const cwd = makeTempDir("agy-start-cwd");
    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));
    const openSession = vi.fn(
      async (params: { session: string; cwd: string; providerSessionId?: string }) => ({
        providerSessionId: params.providerSessionId ?? `agy-sid-${params.session}`,
        history: [],
      }),
    );
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: makeTempDir("agy-start-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => ({
        openSession,
        startTurn: vi.fn(async () => ({ status: "started" as const })),
        interruptTurn: vi.fn(async () => {}),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => []),
        currentModelId: vi.fn(() => undefined),
        setModel: vi.fn(async () => {}),
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      JSON.stringify({
        type: "session_start",
        v: 2,
        id: "S-agy-1",
        name: "agy-work",
        cwd,
        agentType: "agy",
      }),
    );

    const listResp = decodeControlMessage(await engine.lines.nextOfType("session_list_response"));
    expect(listResp).toMatchObject({
      type: "session_list_response",
      id: "S-agy-1",
      adoptedName: "agy-work",
      sessions: [
        {
          name: "agy-work",
          cwd,
          alive: true,
          agent: "agy",
          providerSessionId: "agy-sid-agy-work",
        },
      ],
    });
    expect(store.get("agy-work")).toMatchObject({
      name: "agy-work",
      cwd,
      agent: "agy",
      providerSessionId: "agy-sid-agy-work",
    });
    expect(openSession).toHaveBeenCalledWith({
      session: "agy-work",
      cwd,
    });
    expect(
      runner.recorded.some((cmd) => cmd[0] === "new-session" || cmd[0] === "new"),
    ).toBe(false);

    await engine.teardown();
  });

  test("session_start(agentType: agy) の model / agyMode / agyEffort は、開いた応答より前に hub がモデル・工数・モードを切り替える", async () => {
    const cwd = makeTempDir("agy-start-mode-cwd");
    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));
    let currentMode = "default";
    let currentEffort = "high";
    const setModel = vi.fn(async () => {});
    const setThoughtLevel = vi.fn(async (_session: string, effort: string) => { currentEffort = effort; });
    const setMode = vi.fn(async (_session: string, modeId: string) => { currentMode = modeId; });
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: makeTempDir("agy-start-mode-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => ({
        openSession: vi.fn(async (params: { session: string }) => ({ providerSessionId: `sid-${params.session}`, history: [] })),
        startTurn: vi.fn(async () => ({ status: "started" as const })),
        interruptTurn: vi.fn(async () => {}),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
        ]),
        currentModelId: vi.fn(() => "gemini-4-neon"),
        setModel,
        listEfforts: vi.fn(() => ["low", "medium", "high", "xhigh"]),
        currentEffort: vi.fn(() => currentEffort),
        setThoughtLevel,
        currentModeId: vi.fn(() => currentMode),
        setMode,
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({ sessionManager: makeManager(runner, store), metadataStore: store, hub });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(JSON.stringify({
      type: "session_start", v: 2, id: "S-agy-mode", name: "agy-mode", cwd,
      agentType: "agy", model: "claude-sonnet-5-5", agyMode: "plan", agyEffort: "low",
    }));
    await engine.lines.nextOfType("session_list_response");
    expect(setModel).toHaveBeenCalledWith("agy-mode", "claude-sonnet-5-5");
    expect(setThoughtLevel).toHaveBeenCalledWith("agy-mode", "low");
    expect(setMode).toHaveBeenCalledWith("agy-mode", "plan");

    engine.writeLine(JSON.stringify({
      type: "agy_effort_set_request", v: 2, id: "E-1", session: "agy-mode", effort: "xhigh",
    }));
    expect(decodeControlMessage(await engine.lines.nextOfType("agy_effort_set_response"))).toEqual({
      type: "agy_effort_set_response", v: 2, id: "E-1", session: "agy-mode", ok: true,
    });
    expect(setThoughtLevel).toHaveBeenCalledWith("agy-mode", "xhigh");

    engine.writeLine(JSON.stringify({
      type: "agy_model_list_request", v: 2, id: "ML-1", session: "agy-mode",
    }));
    expect(decodeControlMessage(await engine.lines.nextOfType("agy_model_list_response"))).toMatchObject({
      type: "agy_model_list_response",
      id: "ML-1",
      session: "agy-mode",
      efforts: ["low", "medium", "high", "xhigh"],
      currentEffort: "xhigh",
      models: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] }],
    });

    // 空の effort はハブ待ちせず即座に ok: false を返す。
    engine.writeLine(JSON.stringify({
      type: "agy_effort_set_request", v: 2, id: "E-empty", session: "agy-mode", effort: "   ",
    }));
    expect(decodeControlMessage(await engine.lines.nextOfType("agy_effort_set_response"))).toMatchObject({
      type: "agy_effort_set_response", v: 2, id: "E-empty", session: "agy-mode", ok: false,
    });

    // 非 agy セッション（または未存在セッション）への agy_effort_set_request も ok: false を返す。
    engine.writeLine(JSON.stringify({
      type: "agy_effort_set_request", v: 2, id: "E-missing", session: "not-agy", effort: "low",
    }));
    expect(decodeControlMessage(await engine.lines.nextOfType("agy_effort_set_response"))).toMatchObject({
      type: "agy_effort_set_response", v: 2, id: "E-missing", session: "not-agy", ok: false,
    });

    await engine.teardown();
  });

  test("agy_draft_models_request は会話を作らずにモデル一覧を返し、使えないホストでは理由を返す", async () => {
    const draftModels = vi.fn(async () => ({
      models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
    }));
    const engine = startEngine({
      sessionManager: makeManager(new MockTmuxRunner(() => ok(""))),
      agyDraftModels: draftModels,
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine(JSON.stringify({ type: "agy_draft_models_request", v: 2, id: "dm-1" }));
    expect(decodeControlMessage(await engine.lines.nextOfType("agy_draft_models_response"))).toEqual({
      type: "agy_draft_models_response", v: 2, id: "dm-1",
      models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
    });
    await engine.teardown();

    const unavailable = startEngine({ sessionManager: makeManager(new MockTmuxRunner(() => ok(""))) });
    await unavailable.lines.nextOfType("channel_hello");
    unavailable.writeLine(JSON.stringify({ type: "agy_draft_models_request", v: 2, id: "dm-2" }));
    expect(decodeControlMessage(await unavailable.lines.nextOfType("agy_draft_models_response"))).toEqual({
      type: "agy_draft_models_response", v: 2, id: "dm-2", models: [],
      error: "このホストでは Antigravity を使えません。",
    });
    await unavailable.teardown();
  });

  test("session_reattach と session_kill がペイン無しの agy セッションで動く", async () => {
    const cwd = makeTempDir("agy-reattach-cwd");
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd,
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-uuid-99",
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const openSession = vi.fn(
      async (params: { session: string; cwd: string; providerSessionId?: string }) => ({
        providerSessionId: params.providerSessionId ?? "agy-uuid-99",
        history: [],
      }),
    );
    const closeSession = vi.fn();
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: makeTempDir("agy-reattach-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => ({
        openSession,
        startTurn: vi.fn(async () => ({ status: "started" as const })),
        interruptTurn: vi.fn(async () => {}),
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => []),
        currentModelId: vi.fn(() => undefined),
        setModel: vi.fn(async () => {}),
        closeSession,
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R-agy-1","name":"agy-work","type":"session_reattach","v":2}');
    const listResp = decodeControlMessage(await engine.lines.nextOfType("session_list_response"));
    expect(listResp).toMatchObject({
      type: "session_list_response",
      id: "R-agy-1",
      sessions: [
        {
          name: "agy-work",
          cwd,
          alive: true,
          agent: "agy",
          providerSessionId: "agy-uuid-99",
        },
      ],
    });
    expect(openSession).toHaveBeenCalledWith({
      session: "agy-work",
      cwd,
      providerSessionId: "agy-uuid-99",
    });

    // session_kill は tmux kill-session を呼ばず hub を retire する
    engine.writeLine('{"id":"K-agy-1","name":"agy-work","type":"session_kill","v":2}');
    const afterKill = decodeControlMessage(await engine.lines.nextOfType("session_list_response"));
    expect(afterKill).toMatchObject({
      type: "session_list_response",
      id: "K-agy-1",
      sessions: [
        {
          name: "agy-work",
          alive: false,
          agent: "agy",
          providerSessionId: "agy-uuid-99",
        },
      ],
    });
    expect(runner.recorded.some((cmd) => cmd[0] === "kill-session")).toBe(false);

    await engine.teardown();
  });

  test("agy_turn_start / agy_turn_interrupt / agy_model_list / agy_model_set が hubRpc 経由で往復する", async () => {
    const cwd = makeTempDir("agy-turn-cwd");
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd,
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-uuid-1",
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const startTurn = vi.fn(async () => ({ status: "started" as const }));
    const interruptTurn = vi.fn(async () => {});
    const setModel = vi.fn(async () => {});
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: makeTempDir("agy-turn-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: () => ({
        openSession: vi.fn(async () => ({ providerSessionId: "agy-uuid-1", history: [] })),
        startTurn,
        interruptTurn,
        answerQuestion: vi.fn(async () => true),
        listModels: vi.fn(() => [
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        ]),
        currentModelId: vi.fn(() => "gemini-2.5-pro"),
        setModel,
        closeSession: vi.fn(),
        closeAll: vi.fn(),
        hasSession: vi.fn(() => true),
      }),
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // 1. agy_turn_start
    engine.writeLine(
      JSON.stringify({
        type: "agy_turn_start",
        v: 2,
        id: "turn-req-1",
        session: "agy-work",
        text: "こんにちは",
        clientUserMessageId: "c-msg-1",
      }),
    );
    const turnRes = decodeControlMessage(await engine.lines.nextOfType("agy_turn_start_result"));
    expect(turnRes).toEqual({
      type: "agy_turn_start_result",
      v: 2,
      id: "turn-req-1",
      session: "agy-work",
      clientUserMessageId: "c-msg-1",
      status: "started",
    });
    expect(startTurn).toHaveBeenCalledWith({
      session: "agy-work",
      text: "こんにちは",
      clientUserMessageId: "c-msg-1",
    });

    // 2. agy_turn_interrupt
    engine.writeLine(
      JSON.stringify({
        type: "agy_turn_interrupt",
        v: 2,
        id: "int-req-1",
        session: "agy-work",
      }),
    );
    await vi.waitFor(() => {
      expect(interruptTurn).toHaveBeenCalledWith("agy-work");
    });

    // 3. agy_model_list_request
    engine.writeLine(
      JSON.stringify({
        type: "agy_model_list_request",
        v: 2,
        id: "ml-req-1",
        session: "agy-work",
      }),
    );
    const modelListRes = decodeControlMessage(await engine.lines.nextOfType("agy_model_list_response"));
    expect(modelListRes).toEqual({
      type: "agy_model_list_response",
      v: 2,
      id: "ml-req-1",
      session: "agy-work",
      models: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
      currentModelId: "gemini-2.5-pro",
    });

    // 4. agy_model_set_request
    engine.writeLine(
      JSON.stringify({
        type: "agy_model_set_request",
        v: 2,
        id: "ms-req-1",
        session: "agy-work",
        modelId: "gemini-2.5-flash",
      }),
    );
    const modelSetRes = decodeControlMessage(await engine.lines.nextOfType("agy_model_set_response"));
    expect(modelSetRes).toEqual({
      type: "agy_model_set_response",
      v: 2,
      id: "ms-req-1",
      session: "agy-work",
      ok: true,
    });
    expect(setModel).toHaveBeenCalledWith("agy-work", "gemini-2.5-flash");

    await engine.teardown();
  });

  test("chat_send と chat_send_now は agy セッションを拒否する", async () => {
    const store = makeTempStore();
    store.put({
      name: "agy-work",
      cwd: "/tmp/agy-work",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-uuid-1",
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"clientMessageId":"cm-1","id":"cs-1","session":"agy-work","text":"hello","type":"chat_send","v":2}',
    );
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error",
      id: "cs-1",
      code: "chat_send_unsupported",
    });

    engine.writeLine(
      '{"clientMessageId":"cm-1","id":"csn-1","session":"agy-work","type":"chat_send_now","v":2}',
    );
    expect(decodeControlMessage(await engine.lines.nextOfType("error"))).toMatchObject({
      type: "error",
      id: "csn-1",
      code: "chat_send_now_unsupported",
    });

    await engine.teardown();
  });

  test("H3: channel_hello に agyAvailable / agyVersion を載せ、空 HOME の既定動作では実 agy を起動せず false にする", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));

    // 1. available + version あり
    const e1 = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      agyAvailability: {
        available: true,
        executablePath: "/fake/bin/agy",
        version: "1.5.16",
        detail: "agy 1.5.16 (/fake/bin/agy)",
      },
    });
    const hello1 = decodeControlMessage(await e1.lines.nextOfType("channel_hello"));
    expect(hello1).toMatchObject({
      type: "channel_hello",
      agyAvailable: true,
      agyVersion: "1.5.16",
    });
    await e1.teardown();

    // 2. available=false のときは agyVersion を付けない
    const e2 = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      agyAvailability: async () => ({
        available: false,
        executablePath: null,
        detail: "未導入",
      }),
    });
    const hello2 = decodeControlMessage(await e2.lines.nextOfType("channel_hello"));
    expect(hello2).toMatchObject({
      type: "channel_hello",
      agyAvailable: false,
    });
    if (hello2.type === "channel_hello") {
      expect(hello2.agyVersion).toBeUndefined();
    }
    await e2.teardown();

    // 3. 空の一時 HOME（~/.gemini/antigravity-cli 不在）＋注入なしでも短絡で false（実 agy 非起動）
    const origHome = process.env["HOME"];
    const emptyHome = makeTempDir("engine-empty-home");
    process.env["HOME"] = emptyHome;
    try {
      const e3 = startEngine({
        sessionManager: makeManager(runner, store),
        metadataStore: store,
        agyAvailability: undefined,
      });
      const hello3 = decodeControlMessage(await e3.lines.nextOfType("channel_hello"));
      expect(hello3).toMatchObject({
        type: "channel_hello",
        agyAvailable: false,
      });
      await e3.teardown();
    } finally {
      if (origHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = origHome;
    }
  });

  test("H7/H11: session_start(agentType:'agy', model) の model 引き渡し・agy_model_list 拡張・agy_mode_set_request・agy_commands_update 転送が動く", async () => {
    const cwd = makeTempDir("agy-h7-cwd");
    const store = makeTempStore();
    const runner = new MockTmuxRunner(() => ok(""));
    const openSession = vi.fn(async () => ({ providerSessionId: "agy-uuid-h7", history: [] }));
    let currentModel = "gemini-4-neon-high";
    const setModel = vi.fn(async (_session: string, modelId: string) => {
      currentModel = modelId;
    });
    const setMode = vi.fn(async () => {});
    let hubCallbacks: { onCommands?: (session: string, commands: Array<{ name: string; description: string }>) => void } | undefined;

    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir: makeTempDir("agy-h7-hb"),
      metadataStore: store,
      timeoutSeconds: 1800,
      agyTurnControllerFactory: (callbacks) => {
        hubCallbacks = callbacks;
        return {
          openSession,
          startTurn: vi.fn(async () => ({ status: "started" as const })),
          interruptTurn: vi.fn(async () => {}),
          answerQuestion: vi.fn(async () => true),
          listModels: vi.fn(() => [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
          ]),
          currentModelId: vi.fn(() => currentModel),
          setModel,
          listModes: vi.fn(() => [
            { modeId: "agent", name: "Agent" },
            { modeId: "plan", name: "Plan" },
          ]),
          currentModeId: vi.fn(() => "agent"),
          setMode,
          listCommands: vi.fn(() => [{ name: "goal", description: "自律ゴールを開始" }]),
          closeSession: vi.fn(),
          closeAll: vi.fn(),
          hasSession: vi.fn(() => true),
        };
      },
    });
    const engine = startEngine({
      sessionManager: makeManager(runner, store),
      metadataStore: store,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // 1. session_start with model
    engine.writeLine(
      JSON.stringify({
        type: "session_start",
        v: 2,
        id: "start-agy-h7",
        name: "agy-h7",
        cwd,
        agentType: "agy",
        model: "gemini-3.8-flash-low",
      }),
    );
    const startRes = decodeControlMessage(await engine.lines.nextOfType("session_list_response"));
    expect(startRes).toMatchObject({
      type: "session_list_response",
      id: "start-agy-h7",
    });
    expect(openSession).toHaveBeenCalledWith({
      session: "agy-h7",
      cwd,
    });
    expect(setModel).toHaveBeenCalledWith("agy-h7", "gemini-3.8-flash-low");

    // 2. agy_model_list_request includes modes, currentModeId, commands
    engine.writeLine(
      JSON.stringify({
        type: "agy_model_list_request",
        v: 2,
        id: "ml-h7-1",
        session: "agy-h7",
      }),
    );
    const mlRes = decodeControlMessage(await engine.lines.nextOfType("agy_model_list_response"));
    expect(mlRes).toEqual({
      type: "agy_model_list_response",
      v: 2,
      id: "ml-h7-1",
      session: "agy-h7",
      models: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
      ],
      currentModelId: "gemini-3.8-flash-low",
      modes: [
        { modeId: "agent", name: "Agent" },
        { modeId: "plan", name: "Plan" },
      ],
      currentModeId: "agent",
      commands: [{ name: "/goal", summary: "自律ゴールを開始" }],
    });

    // 3. agy_mode_set_request -> agy_mode_set_response
    engine.writeLine(
      JSON.stringify({
        type: "agy_mode_set_request",
        v: 2,
        id: "mode-set-1",
        session: "agy-h7",
        modeId: "plan",
      }),
    );
    const modeRes = decodeControlMessage(await engine.lines.nextOfType("agy_mode_set_response"));
    expect(modeRes).toEqual({
      type: "agy_mode_set_response",
      v: 2,
      id: "mode-set-1",
      session: "agy-h7",
      ok: true,
    });
    expect(setMode).toHaveBeenCalledWith("agy-h7", "plan");

    // 4. agy_commands_update from hub -> engine -> iOS
    hubCallbacks?.onCommands?.("agy-h7", [
      { name: "compact", description: "会話を要約" },
    ]);
    const cmdUpdate = decodeControlMessage(await engine.lines.nextOfType("agy_commands_update"));
    expect(cmdUpdate).toEqual({
      type: "agy_commands_update",
      v: 2,
      session: "agy-h7",
      commands: [{ name: "/compact", summary: "会話を要約" }],
    });

    await engine.teardown();
  });
});
