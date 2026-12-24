import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CodexAppServerManager,
  CodexAppServerRpcRejectedError,
  tagCodexItemTurn,
  type CodexAppServerConnection,
  type CodexAppServerNotification,
  type CodexAppServerThreadOptions,
} from "../src/codex/codexAppServer.js";
import { CodexNativeTurnController, type CodexThreadClient } from "../src/codex/codexNativeTurnController.js";
import {
  getCodexReasoningSummary,
  hasPendingCodexReasoningSummary,
  isCodexReasoningSummarySuppressed,
  pendingCodexReasoningSummary,
  recordPendingCodexReasoningSummary,
  setCodexReasoningSummary,
  type CodexReasoningSummary,
} from "../src/codex/codexReasoningSummarySettings.js";
import { decodeControlMessage, encodeControlMessage, type ControlMessage } from "../src/protocol.js";
import { makeTempDir } from "./helpers.js";

const testPaths = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => testPaths.home || actual.homedir() };
});

beforeEach(() => { testPaths.home = makeTempDir("codex-summary-settings"); });
afterEach(() => {
  rmSync(testPaths.home, { recursive: true, force: true });
  testPaths.home = "";
});

const conversation = { session: "work", threadId: "thread-1", cwd: "/tmp/work" };

function mockManager(version: string, rejectPermissions = false) {
  const requests = vi.fn(async (method: string, params: unknown) => {
    if (method === "thread/start") {
      if (rejectPermissions && "permissions" in (params as object)) throw new CodexAppServerRpcRejectedError("unknown field permissions", -32602);
      return { thread: { id: conversation.threadId } };
    }
    if (method === "config/read") return { config: { sandbox_mode: "read-only" } };
    if (method === "turn/start") return { turn: { id: "turn-new" } };
    if (method === "turn/steer") return { turnId: "turn-new" };
    return { data: [], nextCursor: null };
  });
  const connection: CodexAppServerConnection = {
    initialize: async () => ({ userAgent: `tailii_host/${version} (test)` }),
    request: requests,
    close: () => {},
    onNotification: () => () => {},
    onServerRequest: () => () => {},
    respond: () => {},
    respondError: () => {},
  };
  const manager = new CodexAppServerManager({
    codexHome: testPaths.home,
    connect: async () => connection,
    cliVersion: async () => version,
  });
  return { manager, requests };
}

test("ローカル設定を書けなくても元の start 応答の thread ID と接続を引き継ぐ", async () => {
  mkdirSync(join(testPaths.home, ".tailii", "host"), { recursive: true });
  writeFileSync(join(testPaths.home, ".tailii", "host", "codex-reasoning-summary"), "");
  const { manager, requests } = mockManager("0.177.3");
  await expect(manager.startThread({ cwd: "/tmp/work", reasoningSummary: "detailed" })).resolves.toBe(conversation.threadId);
  expect(manager.hasBootstrapThread(conversation.threadId)).toBe(true);
  expect(requests.mock.calls.filter(([method]) => method === "thread/start")).toHaveLength(1);
});

function summaryNotification(turnId: string, text: string): CodexAppServerNotification {
  return {
    method: "item/completed",
    params: {
      threadId: conversation.threadId, turnId,
      item: { type: "reasoning", id: `item-${turnId}`, summary: [text], content: ["raw"] },
    },
  };
}

function testThread(startTurn: CodexThreadClient["startTurn"], initialItems: Record<string, unknown>[] = []): CodexThreadClient {
  return {
    supportsReasoningSummary: true,
    startTurn,
    initialItems,
    steerTurn: vi.fn(async () => {}),
    interruptTurn: vi.fn(async () => {}),
    close: vi.fn(),
  };
}

describe("Codex reasoning summary settings", () => {
  test.each<CodexReasoningSummary>(["auto", "concise", "detailed", "none"])(
    "preserves %s across the wire, thread creation, and each new native turn",
    async (summary) => {
      const start: ControlMessage = { type: "session_start", v: 2, id: "start", name: "work", cwd: "/tmp/work",
        agentType: "codex", codexReasoningSummary: summary };
      const set: ControlMessage = { type: "codex_reasoning_summary_set", v: 2, id: "change", session: "work", summary };
      for (const message of [start, set]) expect(decodeControlMessage(encodeControlMessage(message))).toEqual(message);
      const { manager, requests } = mockManager("0.174.0");
      await expect(manager.supportsReasoningSummary()).resolves.toBe(true);
      await expect(manager.startThread({ cwd: conversation.cwd, reasoningSummary: summary })).resolves.toBe(conversation.threadId);
      expect(requests).toHaveBeenCalledWith("thread/start", {
        cwd: conversation.cwd, config: { model_reasoning_summary: summary },
      }, expect.any(Number), expect.any(Function));
      expect(getCodexReasoningSummary(conversation.threadId)).toBe(summary);
      const controller = new CodexNativeTurnController({ appServer: manager });
      try {
        await controller.startTurn({ ...conversation, text: "hi", clientUserMessageId: "send-1", effort: "high" });
        expect(requests).toHaveBeenCalledWith("turn/start", {
          threadId: conversation.threadId, input: [{ type: "text", text: "hi" }],
          summary, effort: "high", clientUserMessageId: "send-1",
        }, 30_000);
        expect(isCodexReasoningSummarySuppressed(conversation.threadId, "turn-new")).toBe(summary === "none");
        setCodexReasoningSummary(conversation.threadId, "detailed");
        await controller.startTurn({ ...conversation, text: "additional", clientUserMessageId: "send-2" });
        expect(requests).toHaveBeenCalledWith("turn/steer", expect.not.objectContaining({ summary: expect.anything() }), 30_000);
        expect(isCodexReasoningSummarySuppressed(conversation.threadId, "turn-new")).toBe(summary === "none");
      } finally {
        controller.close();
      }
    },
  );

  test("old daemon supports normal conversation without claiming explicit settings", async () => {
    const { manager, requests } = mockManager("0.173.0");
    await expect(manager.supportsReasoningSummary()).resolves.toBe(false);
    await expect(manager.startThread({ cwd: conversation.cwd, reasoningSummary: "auto" })).rejects.toThrow("0.174.0");
    expect(requests).not.toHaveBeenCalledWith("thread/start", expect.anything(), expect.anything());
    await manager.startThread({ cwd: conversation.cwd });
    setCodexReasoningSummary(conversation.threadId, "none");
    const controller = new CodexNativeTurnController({ appServer: manager });
    try {
      await controller.startTurn({ ...conversation, text: "hello", clientUserMessageId: "send" });
      expect(requests).toHaveBeenCalledWith("turn/start", expect.not.objectContaining({ summary: expect.anything() }), 30_000);
    } finally {
      controller.close();
    }
  });

  test("a supported existing conversation without a choice omits summary and keeps its turn visible after choosing None", async () => {
    const { manager, requests } = mockManager("0.174.0");
    await manager.startThread({ cwd: conversation.cwd });
    const controller = new CodexNativeTurnController({ appServer: manager });
    try {
      const input = { ...conversation, text: "hello", clientUserMessageId: "inherited-send" };
      await controller.startTurn(input);
      expect(requests).toHaveBeenCalledWith("turn/start", expect.not.objectContaining({ summary: expect.anything() }), 30_000);
      setCodexReasoningSummary(conversation.threadId, "none");
      await expect(controller.startTurn(input)).resolves.toBe("turn-new");
      expect(requests.mock.calls.filter(([method]) => method === "turn/start" || method === "turn/steer")).toHaveLength(1);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "turn-new")).toBe(false);
    } finally {
      controller.close();
    }
  });

  test("preserves the new thread config when retrying without a storage permission profile", async () => {
    const { manager, requests } = mockManager("0.174.0", true);
    await manager.startThread({ cwd: conversation.cwd, sandbox: "read-only", developerInstructions: "test",
      reasoningSummary: "concise" });
    const starts = requests.mock.calls.filter(([method]) => method === "thread/start");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.[1]).toMatchObject({ config: { model_reasoning_summary: "concise" }, permissions: expect.any(String) });
    expect(starts[1]?.[1]).toMatchObject({ config: { model_reasoning_summary: "concise" }, sandbox: "read-only" });
  });

  test.each([
    { phase: "before the initial submission", afterReviewerRejection: false, alreadyPending: false },
    { phase: "before the fallback", afterReviewerRejection: true, alreadyPending: false },
    { phase: "before the fallback of an earlier unresolved submission", afterReviewerRejection: true, alreadyPending: true },
  ])("retains the connection when cwd changes $phase", async ({ afterReviewerRejection, alreadyPending }) => {
    const cwd = makeTempDir("codex-summary-expected-cwd");
    const changedCwd = makeTempDir("codex-summary-changed-cwd");
    const { manager, requests } = mockManager("0.180.0");
    let reportedCwd = cwd;
    const original = requests.getMockImplementation()!;
    requests.mockImplementation(async (method, params) => {
      if (method === "thread/read") {
        return { thread: { id: conversation.threadId, cwd: reportedCwd, status: { type: "idle" }, turns: [] } };
      }
      if (method === "config/read" && !afterReviewerRejection) reportedCwd = changedCwd;
      if (method === "turn/start") {
        expect(params).toMatchObject({ approvalsReviewer: "user", summary: "none" });
        expect(pendingCodexReasoningSummary(conversation.threadId, "send")).toBe("none");
        reportedCwd = changedCwd;
        throw new CodexAppServerRpcRejectedError("Invalid request: unknown field `approvalsReviewer`", -32600);
      }
      return original(method, params);
    });
    await manager.startThread({ cwd, reasoningSummary: "none" });
    recordPendingCodexReasoningSummary(conversation.threadId, "other-send", "detailed");
    if (alreadyPending) recordPendingCodexReasoningSummary(conversation.threadId, "send", "none");
    const onDisconnect = vi.fn();
    const controller = new CodexNativeTurnController({ appServer: manager, onDisconnect });
    try {
      await expect(controller.startTurn({
        ...conversation, cwd, expectedCwd: cwd, text: "hello", clientUserMessageId: "send",
        sandbox: null, approvalPolicy: "on-request",
      })).rejects.toThrow("会話の作業フォルダが変わりました");
      expect(requests.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(afterReviewerRejection ? 1 : 0);
      expect(pendingCodexReasoningSummary(conversation.threadId, "send")).toBe(alreadyPending ? "none" : undefined);
      expect(pendingCodexReasoningSummary(conversation.threadId, "other-send")).toBe("detailed");
      expect(onDisconnect).not.toHaveBeenCalled();
    } finally {
      controller.close();
    }
  });

  test("reads the latest setting when sending and stages early summaries only until the start response", async () => {
    const onChatItem = vi.fn();
    const prepare = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<string>();
    let notify: CodexAppServerThreadOptions["onNotification"];
    const controller = new CodexNativeTurnController({
      onChatItem,
      appServer: { openThread: async (options) => {
        notify = options.onNotification;
        return testThread(async (...args) => {
          await prepare.promise;
          expect(args[8]?.()).toBe("none");
          started.resolve();
          return response.promise;
        });
      } },
    });
    try {
      expect(getCodexReasoningSummary(conversation.threadId)).toBeUndefined();
      setCodexReasoningSummary(conversation.threadId, "auto");
      const starting = controller.startTurn({ ...conversation, text: "hello", clientUserMessageId: "send" });
      setCodexReasoningSummary(conversation.threadId, "none");
      prepare.resolve();
      await started.promise;
      notify!(summaryNotification("new-turn", "unexpected"));
      notify!(summaryNotification("external", "external summary"));
      expect(onChatItem).not.toHaveBeenCalled();
      setCodexReasoningSummary(conversation.threadId, "detailed");
      response.resolve("new-turn");
      await expect(starting).resolves.toBe("new-turn");
      expect(onChatItem.mock.calls).toEqual([[expect.objectContaining({
        payload: expect.objectContaining({ turnId: "external", paragraphs: ["external summary"] }),
      })]]);
      notify!(summaryNotification("new-turn", "late unexpected"));
      expect(onChatItem).toHaveBeenCalledTimes(1);
      expect(hasPendingCodexReasoningSummary(conversation.threadId)).toBe(false);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "new-turn")).toBe(true);
    } finally {
      controller.close();
    }
  });

  test("recovers a lost start response by the first user item's exact ID after restart", async () => {
    setCodexReasoningSummary(conversation.threadId, "none");
    const lost = new CodexNativeTurnController({
      appServer: { openThread: async () => testThread(async (...args) => {
        expect(args[8]?.()).toBe("none");
        throw new Error("Codex App Server request timed out: turn/start");
      }) },
    });
    await expect(lost.startTurn({ ...conversation, text: "hello", clientUserMessageId: "lost-send" }))
      .rejects.toThrow("timed out");
    lost.close();
    expect(hasPendingCodexReasoningSummary(conversation.threadId)).toBe(true);
    setCodexReasoningSummary(conversation.threadId, "detailed");

    const history: Record<string, unknown>[] = [
      { type: "userMessage", id: "external-user", clientId: "external" },
      { type: "reasoning", id: "old-summary", summary: ["old summary"] },
      { type: "userMessage", id: "sent-user", clientId: "lost-send" },
      { type: "reasoning", id: "unexpected-summary", summary: ["unexpected"] },
    ];
    for (const item of history.slice(0, 2)) tagCodexItemTurn(item, "old-turn");
    for (const item of history.slice(2)) tagCodexItemTurn(item, "new-turn");
    const restored = new CodexNativeTurnController({
      appServer: { openThread: async () => testThread(async () => "not used", history) },
    });
    try {
      const snapshot = await restored.subscribeSession(conversation);
      expect(snapshot.reasoningHistory?.map((item) => item.paragraphs)).toEqual([["old summary"]]);
      expect(hasPendingCodexReasoningSummary(conversation.threadId)).toBe(false);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "new-turn")).toBe(true);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "old-turn")).toBe(false);
    } finally {
      restored.close();
    }
  });

  test("holds live reasoning after reconnect until matching the user item and never overwrites a lost send's choice", async () => {
    setCodexReasoningSummary(conversation.threadId, "none");
    const failed = new CodexNativeTurnController({
      appServer: { openThread: async () => testThread(async (...args) => {
        expect(args[8]?.()).toBe("none");
        throw new Error("Codex App Server request timed out: turn/start");
      }) },
    });
    const send = { ...conversation, text: "hello", clientUserMessageId: "lost-send" };
    await expect(failed.startTurn(send)).rejects.toThrow("timed out");
    failed.close();

    setCodexReasoningSummary(conversation.threadId, "detailed");
    const onChatItem = vi.fn();
    let notify: CodexAppServerThreadOptions["onNotification"];
    const start = vi.fn<CodexThreadClient["startTurn"]>(async (...args) => {
      expect(args[8]?.()).toBe("none");
      return "retried-turn";
    });
    const incompleteFirstUser = { type: "userMessage", id: "user-lost-turn" };
    tagCodexItemTurn(incompleteFirstUser, "lost-turn");
    const restored = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        notify = options.onNotification;
        return testThread(start, [incompleteFirstUser]);
      } },
      onChatItem,
    });
    try {
      await restored.subscribeSession(conversation);
      notify!(summaryNotification("external-turn", "External"));
      notify!(summaryNotification("lost-turn", "Hidden"));
      expect(onChatItem).not.toHaveBeenCalled();
      await expect(restored.startTurn(send)).resolves.toBe("retried-turn");
      expect(start).toHaveBeenCalledTimes(1);
      expect(getCodexReasoningSummary(conversation.threadId)).toBe("detailed");
      notify!({ method: "item/started", params: {
        threadId: conversation.threadId, turnId: "lost-turn", item: incompleteFirstUser,
      } });
      for (const [turnId, clientId] of [["external-turn", "another-send"], ["lost-turn", "lost-send"]]) {
        notify!({
          method: "item/completed",
          params: { threadId: conversation.threadId, turnId,
            item: { type: "userMessage", clientId, id: `user-${turnId}` } },
        });
      }
      const summaries = onChatItem.mock.calls.map(([item]) => item.payload).filter((payload) => payload.type === "codex_reasoning_summary");
      expect(summaries).toEqual([expect.objectContaining({ paragraphs: ["External"] })]);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "lost-turn")).toBe(true);
      expect(isCodexReasoningSummarySuppressed(conversation.threadId, "retried-turn")).toBe(true);
      await expect(restored.startTurn(send)).resolves.toBe("retried-turn");
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      restored.close();
    }
  });
});
