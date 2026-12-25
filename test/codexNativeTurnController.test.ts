// Codex App Server native turn / approval bridge の単体テスト。

import { describe, expect, test, vi } from "vitest";
import type {
  CodexAppServerApprovalPolicy,
  CodexAppServerThreadOptions,
} from "../src/codex/codexAppServer.js";
import {
  CodexNativeTurnController,
  CodexTurnNotStartedError,
  chatContentKey,
  type CodexNativeApproval,
  type CodexThreadClient,
} from "../src/codex/codexNativeTurnController.js";
import type { CodexCollaborationMode, CodexGoalInfo, ControlMessage } from "../src/protocol.js";
import { codexItemToolActivities, toolActivityMessage } from "../src/codex/codexToolActivity.js";
import limits from "./fixtures/codex-limit-notifications.json";

class FakeThread implements CodexThreadClient {
  readonly starts: { text: string; clientId?: string | null; effort?: string | null }[] = [];
  readonly steers: { turnId: string; text: string; clientId?: string | null }[] = [];
  readonly interrupts: string[] = [];
  activeTurnReads = 0;
  activeTurnReadResult: string | null | undefined = undefined;
  activeTurnReadError: Error | null = null;
  nextTurnId = "turn-1";
  initialActiveTurnId: string | null = null;
  liveSubscriptionReady: boolean | undefined;
  steerError: Error | null = null;
  readonly steerFailures: Error[] = [];
  readonly interruptFailures: Error[] = [];
  closed = 0;

  async readActiveTurnId(): Promise<string | null | undefined> {
    this.activeTurnReads += 1;
    if (this.activeTurnReadError !== null) throw this.activeTurnReadError;
    return this.activeTurnReadResult;
  }

  async startTurn(text: string, clientId?: string | null, effort?: string | null): Promise<string> {
    this.starts.push({ text, clientId, effort });
    return this.nextTurnId;
  }

  async steerTurn(turnId: string, text: string, clientId?: string | null): Promise<void> {
    this.steers.push({ turnId, text, clientId });
    const failure = this.steerFailures.shift();
    if (failure !== undefined) throw failure;
    if (this.steerError !== null) throw this.steerError;
  }

  async interruptTurn(turnId: string): Promise<void> {
    this.interrupts.push(turnId);
    const failure = this.interruptFailures.shift();
    if (failure !== undefined) throw failure;
  }

  close(): void {
    this.closed += 1;
  }
}

describe("CodexNativeTurnController", () => {
  test("主 thread の reasoning 項目を最初の位置で更新し、確定後の差分と生の文は流さない", async () => {
    let connection: CodexAppServerThreadOptions | undefined;
    const rows: ControlMessage[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        connection = options;
        return new FakeThread();
      } },
      onChatItem: ({ payload }) => rows.push(payload),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const notify = (method: string, fields: Record<string, unknown>, threadId = "thread-1") =>
      connection?.onNotification?.({ method, params: { threadId, turnId: "reasoning-turn", ...fields } });
    const item = { type: "reasoning", id: "reasoning-item", content: ["PRIVATE"] };
    const delta = { itemId: item.id, summaryIndex: 1, delta: "後段" };
    notify("item/started", { item });
    notify("item/started", { item }); // 再送
    notify("item/reasoning/summaryTextDelta", delta);
    notify("item/reasoning/summaryPartAdded", { itemId: item.id, summaryIndex: 0 });
    notify("item/reasoning/summaryTextDelta", { ...delta, summaryIndex: 0, delta: "前段" });
    notify("item/reasoning/summaryTextDelta", { ...delta, summaryIndex: 0, delta: "前段" });
    notify("item/reasoning/textDelta", { ...delta, delta: "PRIVATE" });
    notify("item/reasoning/summaryTextDelta", { ...delta, delta: "CHILD" }, "child-thread");
    notify("item/completed", { item: { ...item, summary: ["確定", " ", "確定後段"] } });
    notify("item/reasoning/summaryTextDelta", delta);
    notify("item/completed", { item: { ...item, summary: ["重複"] } });
    notify("item/completed", { item: { type: "agentMessage", id: "reply", text: "返答" } });
    expect(rows).toMatchObject([
      { state: "receiving", paragraphs: [] },
      { state: "receiving", paragraphs: ["後段"] },
      { state: "receiving", paragraphs: ["前段", "後段"] },
      { state: "receiving", paragraphs: ["前段前段", "後段"] },
      { state: "complete", paragraphs: ["確定", "確定後段"] },
      { type: "chat_output", text: "返答" },
    ]);
    const reasoning = rows.filter((row) => row.type === "codex_reasoning_summary");
    expect(new Set(reasoning.map((row) => row.id)).size).toBe(1);
    expect(JSON.stringify(rows)).not.toContain("PRIVATE");
    controller.close();
  });

  test("中断は未確定項目を消し、切断では受信済みの本文を一時停止して旧接続を無視する", async () => {
    const connections: CodexAppServerThreadOptions[] = [];
    const rows: ControlMessage[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        connections.push(options);
        return new FakeThread();
      } },
      onChatItem: ({ payload }) => rows.push(payload),
    });
    const session = { session: "work", threadId: "thread-1", cwd: "/tmp/work" };
    await controller.subscribeSession(session);
    const notify = (method: string, fields: Record<string, unknown>) =>
      connections[0]?.onNotification?.({ method, params: { threadId: session.threadId, ...fields } });
    const summary = (turnId: string) => notify("item/reasoning/summaryTextDelta",
      { turnId, itemId: "partial", summaryIndex: 0, delta: "途中" });
    summary("interrupted");
    notify("turn/completed", { turn: { id: "interrupted", status: "interrupted" } });
    summary("disconnected");
    connections[0]?.onDisconnect?.(new Error("closed"));
    await controller.subscribeSession(session);
    summary("disconnected");
    expect(rows.filter((row) => row.type === "codex_reasoning_summary")).toMatchObject([
      { turnId: "interrupted", state: "receiving", paragraphs: ["途中"] },
      { turnId: "interrupted", state: "remove", paragraphs: [] },
      { turnId: "disconnected", state: "receiving", paragraphs: ["途中"] },
      { turnId: "disconnected", state: "paused", paragraphs: ["途中"] },
    ]);
    controller.close();
  });
  test("使用量の読み取りが保留でもターンを完了し、回復時刻が分かれば注記に載せる", async () => {
    let notify: CodexAppServerThreadOptions["onNotification"];
    const reset = Promise.withResolvers<string>();
    const onChatItem = vi.fn();
    const onProcessing = vi.fn();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        notify = options.onNotification;
        return new FakeThread();
      } },
      readUsageLimitResetAt: () => reset.promise,
      onChatItem,
      onProcessing,
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    notify!({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-usage" } } });
    notify!(limits.usageError);
    notify!(limits.usageCompleted);
    expect(onProcessing).toHaveBeenLastCalledWith("work", "done", {
      status: "failed", turnId: "turn-usage", errorKind: "usage_limit",
      errorMessage: "You've hit your usage limit.",
    });
    expect(onChatItem).not.toHaveBeenCalled();
    reset.resolve(new Date(2026, 10, 26, 18, 30).toISOString());
    await vi.waitFor(() => expect(onChatItem).toHaveBeenCalledWith(expect.objectContaining({
      itemId: "turn-error:turn-usage",
      payload: expect.objectContaining({ text: expect.stringContaining("18時30分に回復") }),
    })));
    controller.close();
  });

  test.each([
    [limits.spendCompleted, { errorKind: "spend_limit", spendScope: "project" }],
    [limits.legacyCompleted, { errorKind: "other" }],
    [limits.unknownCompleted, { errorKind: "other" }],
  ])("終端通知の構造化エラーを分類する %#", async (notification, kind) => {
    let notify: CodexAppServerThreadOptions["onNotification"];
    const onProcessing = vi.fn();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        notify = options.onNotification;
        return new FakeThread();
      } },
      onProcessing,
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    notify!(notification);
    expect(onProcessing).toHaveBeenLastCalledWith("work", "done", expect.objectContaining({
      ...kind, status: "failed", turnId: notification.params.turn.id, errorMessage: notification.params.turn.error.message,
    }));
    controller.close();
  });

  test("購読の応答は、終わっているカードの id を種類によらず含める", async () => {
    const thread = Object.assign(new FakeThread(), { initialItems: [
      { id: "exec-1", type: "commandExecution", command: "ls", status: "completed" },
      { id: "exec-2", type: "commandExecution", command: "npm test", status: "inProgress" },
      { id: "edit-1", type: "fileChange", status: "completed", changes: [
        { path: "/tmp/a", kind: { type: "add" }, diff: "a" }, { path: "/tmp/b", kind: { type: "add" }, diff: "b" },
      ] },
    ] });
    const controller = new CodexNativeTurnController({ appServer: { openThread: async () => thread } });
    const snapshot = await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(snapshot.toolIds).toEqual(new Set(["exec-1", "edit-1", "edit-1#1"]));
    controller.close();
  });

  test("購読時の画像 snapshot は境界照合で使うカード ID と出現数を含める", async () => {
    const images = [
      { id: "view-1", type: "imageView", path: "/tmp/design.png" },
      { id: "view-2", type: "imageView", path: "/tmp/design.png" },
      { id: "gen-1", type: "imageGeneration", status: "completed", failure: null, savedPath: "/tmp/design.png" },
    ];
    const thread = Object.assign(new FakeThread(), { initialItems: images });
    const controller = new CodexNativeTurnController({ appServer: { openThread: async () => thread } });
    const snapshot = await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(snapshot.itemIds).toEqual(new Set([
      "view-1", "view-1#tool-0", "view-2", "view-2#tool-0", "gen-1", "gen-1#tool-0",
    ]));
    const keys = images.map((item) => chatContentKey(toolActivityMessage(codexItemToolActivities(item)[0]!))!);
    expect(new Set(keys).size).toBe(3);
    expect(snapshot.contentCounts).toEqual(new Map(keys.map((key) => [key, 1])));
    controller.close();
  });

  test("userMessage / agentMessage completed を rollout と同じ chat_output へ写像する", async () => {
    const thread = Object.assign(new FakeThread(), {
      initialItems: [{ id: "old", type: "agentMessage", text: "履歴" }],
    });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: unknown[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });

    await expect(controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }))
      .resolves.toMatchObject({ itemIds: new Set(["old"]), liveSubscribed: true });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "質問" }] },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      item: { id: "a1", type: "agentMessage", text: "回答" },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      item: { id: "u2", clientId: "client-attachment", type: "userMessage",
        content: [{ type: "text", text: "/Users/me/.tailii/uploads/img.jpg この画像を見て" }] },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      item: { id: "r1", type: "reasoning", summary: ["非表示"] },
    } });

    expect(chats).toEqual([
      { session: "work", itemId: "u1", payload: { type: "chat_output", v: 1,
        streamId: "codex-item-u1", role: "user", text: "質問", eof: true } },
      { session: "work", itemId: "a1", payload: { type: "chat_output", v: 1,
        streamId: "codex-item-a1", role: "assistant", text: "回答", eof: true } },
      { session: "work", itemId: "u2", payload: { type: "chat_output", v: 1,
        streamId: "codex-user-client-attachment", role: "user",
        text: "/Users/me/.tailii/uploads/img.jpg この画像を見て", eof: true } },
    ]);
  });

  test("子 thread（サブエージェント）の本文・操作カードは親会話に流さず、workflow tree だけ更新する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    // 子 thread の生成は、子の item より先に thread/started で届く（この会話の木に入る）。
    openOptions?.onNotification?.({ method: "thread/started", params: {
      thread: { id: "thread-child", parentThreadId: "thread-root", status: { type: "active" } },
    } });
    // 子の最終報告・途中経過・コマンド実行・入れ子 spawn は同じ接続に届く。
    for (const item of [
      { id: "child-final", type: "agentMessage", text: "調査結果です。", phase: "final_answer" },
      { id: "child-comment", type: "agentMessage", text: "読んでいます", phase: "commentary" },
      { id: "child-exec", type: "commandExecution", command: "/bin/zsh -lc 'ls'", status: "completed",
        exitCode: 0, aggregatedOutput: "a.txt\n" },
      { id: "child-spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
        senderThreadId: "thread-child", receiverThreadIds: ["thread-grandchild"], prompt: "孫タスク" },
    ]) {
      openOptions?.onNotification?.({ method: "item/completed", params: {
        threadId: "thread-child", turnId: "turn-child", item,
      } });
    }
    // 親 thread 自身の応答は従来どおり出す。
    openOptions?.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-root", turnId: "turn-root",
      item: { id: "root-final", type: "agentMessage", text: "まとめ", phase: "final_answer" },
    } });

    const chatItems = chats.filter((event) =>
      (event.payload as { type?: string }).type !== "subagent_node");
    expect(chatItems).toEqual([
      { session: "work", itemId: "root-final", payload: { type: "chat_output", v: 1,
        streamId: "codex-item-root-final", role: "assistant", text: "まとめ", eof: true } },
    ]);
    // 入れ子 spawn は子 thread 由来でも workflow tree へ反映する。
    expect(chats.some((event) => {
      const payload = event.payload as { type?: string; node?: { nodeId?: string } };
      return payload.type === "subagent_node" && payload.node?.nodeId === "thread-grandchild";
    })).toBe(true);
  });

  test("commandExecution / fileChange completed を tool_activity として流す（codex-tool-cards）", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    // inProgress（item/started 相当）はカードにしない。completed で 1 カード。
    openOptions?.onNotification?.({ method: "item/started", params: { item: {
      id: "exec-1", type: "commandExecution", command: "/bin/zsh -lc 'ls'", status: "inProgress",
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: { item: {
      id: "exec-1", type: "commandExecution", command: "/bin/zsh -lc 'ls'", status: "completed",
      exitCode: 0, aggregatedOutput: "a.txt\n",
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: { item: {
      id: "exec-2", type: "fileChange", status: "completed", changes: [
        { path: "/tmp/work/a.txt", kind: { type: "update", move_path: null },
          diff: "@@ -1 +1 @@\n-old\n+new\n" },
      ],
    } } });

    expect(chats).toEqual([
      { session: "work", itemId: "exec-1#tool-0", payload: { type: "tool_activity", v: 1,
        activity: expect.objectContaining({ id: "exec-1", name: "Bash", command: "ls" }) } },
      { session: "work", itemId: "exec-2#tool-0", payload: { type: "tool_activity", v: 1,
        activity: expect.objectContaining({ id: "exec-2", name: "Edit",
          label: "編集済み a.txt", addedLines: 1, removedLines: 1 }) } },
    ]);
  });

  test("画像の閲覧・生成完了をサムネのアンカーになる Read カードとして流す", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const view = { id: "view-1", type: "imageView", path: "file:///tmp/view.png" };
    openOptions?.onNotification?.({ method: "item/started", params: { item: view } });
    expect(chats).toEqual([]);
    for (const item of [view, { id: "gen-1", type: "imageGeneration", status: "completed",
      failure: null, savedPath: "/tmp/generated.png", result: "base64" }]) {
      openOptions?.onNotification?.({ method: "item/completed", params: { item } });
    }
    expect(chats).toEqual([
      { session: "work", itemId: "view-1#tool-0", payload: { type: "tool_activity", v: 1,
        activity: expect.objectContaining({ id: "view-1", name: "Read", file: "/tmp/view.png" }) } },
      { session: "work", itemId: "gen-1#tool-0", payload: { type: "tool_activity", v: 1,
        activity: expect.objectContaining({ id: "gen-1", name: "Read", file: "/tmp/generated.png" }) } },
    ]);
    controller.close();
  });

  test("MCP は操作カード、App Server の error / warning は system 注記として流す", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-1",
      item: {
        id: "mcp-1", type: "mcpToolCall", server: "drive", tool: "search",
        status: "failed", error: { message: "permission denied" },
      },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-1", item: {
        id: "mcp-unverified", type: "mcpToolCall", server: "logic_pro", tool: "logic_transport",
        status: "failed", error: null,
        result: { structuredContent: { success: true, verified: false, reason: "readback_unavailable" } },
      },
    } });
    openOptions?.onNotification?.({ method: "mcpServer/startupStatus/updated", params: {
      threadId: "thread-1", name: "notion", status: "failed", error: "handshake failed",
    } });
    openOptions?.onNotification?.({ method: "error", params: {
      threadId: "thread-1", turnId: "turn-1", willRetry: true,
      error: { message: "connection lost" },
    } });
    openOptions?.onNotification?.({ method: "warning", params: {
      threadId: "thread-1", message: "context is nearly full",
    } });
    // 別 thread 宛ての通知はこの会話へ混ぜない。
    openOptions?.onNotification?.({ method: "warning", params: {
      threadId: "thread-other", message: "not for this thread",
    } });

    const texts = chats.flatMap((event) => {
      const payload = event.payload as { type?: string; role?: string; text?: string };
      return payload.type === "chat_output" && payload.role === "system" && payload.text
        ? [payload.text]
        : [];
    });
    expect(texts).toEqual([
      "❌ MCP サーバー「notion」の起動に失敗しました: handshake failed",
      "⚠️ Codex エラー（自動再試行中）: connection lost",
      "⚠️ Codex 警告: context is nearly full",
    ]);
    expect(chats[0]).toMatchObject({ itemId: "mcp-1#tool-0", payload: {
      type: "tool_activity", activity: { id: "mcp-mcp-1", name: "MCP", outcome: "connection_failed", description: "permission denied" },
    } });
    expect(chats[1]).toMatchObject({ payload: {
      type: "tool_activity", activity: { outcome: "unverified", description: "readback_unavailable" },
    } });
  });

  test("MCP の成功通知から結果が欠落しても詳細付きのカードを差し替えない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const item = { id: "call-1", type: "mcpToolCall", server: "drive", tool: "search", status: "completed" };
    for (const result of [{ content: [{ type: "text", text: "search result" }] }, null]) {
      openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-1", item: { ...item, result } } });
    }
    expect(chats).toMatchObject([{ itemId: "call-1#tool-0", payload: {
      type: "tool_activity", activity: { id: "mcp-call-1", outcome: "completed", description: "search result" },
    } }]);
    controller.close();
  });

  test("deprecationNotice は chat へ流さず、同文はログへ 1 回だけ記録する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const logs: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
      log: (message) => logs.push(message),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    const params = {
      summary: "Full-history hydration is deprecated for paginated threads; use `excludeTurns: true`, " +
        "then page with `thread/turns/list` and `thread/items/list`.",
      details: null,
    };
    openOptions?.onNotification?.({ method: "deprecationNotice", params });
    openOptions?.onNotification?.({ method: "deprecationNotice", params });
    openOptions?.onNotification?.({ method: "deprecationNotice", params: { summary: "another", details: null } });

    expect(chats).toEqual([]);
    expect(logs).toEqual([
      "Codex App Server 非推奨通知（利用者には表示しない）: Full-history hydration is deprecated for " +
      "paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`.",
      "Codex App Server 非推奨通知（利用者には表示しない）: another",
    ]);
  });

  test("deprecationNotice の記憶は 64 件で打ち切り、以後は同文でも再記録する（有界）", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const logs: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      log: (message) => logs.push(message),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    for (let index = 0; index < 64; index += 1) {
      openOptions?.onNotification?.({ method: "deprecationNotice", params: { summary: `n-${index}`, details: null } });
    }
    openOptions?.onNotification?.({ method: "deprecationNotice", params: { summary: "n-0", details: null } });
    expect(logs).toHaveLength(64); // 64 件までは同文を記録しない
    openOptions?.onNotification?.({ method: "deprecationNotice", params: { summary: "n-64", details: null } });
    openOptions?.onNotification?.({ method: "deprecationNotice", params: { summary: "n-0", details: null } });
    expect(logs).toHaveLength(66); // 上限到達で記憶を空にするため n-0 は再記録される
  });

  test("turn/plan/updated をプラン tool_activity として流す", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "turn/plan/updated", params: {
      threadId: "thread-1", turnId: "turn-9",
      plan: [{ step: "実装", status: "inProgress" }, { step: "検証", status: "pending" }],
    } });
    // plan が空の更新はカードにしない。
    openOptions?.onNotification?.({ method: "turn/plan/updated", params: {
      threadId: "thread-1", turnId: "turn-9", plan: [],
    } });
    // 子 thread（サブエージェント）のプラン更新は親会話のカードにしない。
    openOptions?.onNotification?.({ method: "turn/plan/updated", params: {
      threadId: "thread-1-child", turnId: "turn-child", plan: [{ step: "子の作業", status: "inProgress" }],
    } });

    expect(chats).toEqual([
      { session: "work", itemId: "plan:turn-9:0", payload: { type: "tool_activity", v: 1,
        activity: expect.objectContaining({ name: "TodoWrite", todos: [
          { content: "実装", status: "in_progress" },
          { content: "検証", status: "pending" },
        ] }) } },
    ]);
  });

  test("Codex collab lifecycle を Claude と共通の subagent_node へ写像する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { session: string; itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      // thread/started 時点では最初の user message が未永続化で preview が空になり得る。
      id: "thread-child", parentThreadId: "thread-root", preview: "", model: "gpt-5.6-terra",
      agentRole: "explorer", agentNickname: "maple", status: { type: "active", activeFlags: [] },
      source: { subAgent: { thread_spawn: {
        parent_thread_id: "thread-root", depth: 1, agent_path: null,
        agent_nickname: "maple", agent_role: "explorer",
      } } },
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-root",
      item: {
        id: "collab-spawn", type: "collabAgentToolCall", tool: "spawnAgent",
        status: "completed", senderThreadId: "thread-root", receiverThreadIds: ["thread-child"],
        prompt: "型安全性を調査する", model: "gpt-5.6-terra",
        agentsStates: { "thread-child": { status: "running", message: "関連箇所を検索中" } },
      },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-root",
      item: {
        id: "collab-wait", type: "collabAgentToolCall", tool: "wait",
        status: "completed", senderThreadId: "thread-root", receiverThreadIds: ["thread-child"],
        prompt: null, model: null,
        agentsStates: { "thread-child": { status: "completed", message: "調査完了" } },
      },
    } });

    const nodes = chats.map((event) => event.payload).filter((payload): payload is {
      type: "subagent_node";
      v: number;
      node: Record<string, unknown>;
    } => typeof payload === "object" && payload !== null &&
      (payload as Record<string, unknown>)["type"] === "subagent_node");
    expect(nodes).toHaveLength(3);
    expect(nodes[0]).toMatchObject({ type: "subagent_node", v: 2, node: {
      nodeId: "thread-child", toolUseId: "thread:thread-child", parentNodeId: "root",
      agentType: "explorer", label: "Codex sub-agent", depth: 1, status: "running",
      model: "gpt-5.6-terra",
    } });
    expect(nodes[1]).toMatchObject({ node: {
      nodeId: "thread-child", toolUseId: "collab-spawn", status: "running",
      label: "型安全性を調査する", currentActivity: "関連箇所を検索中", model: "gpt-5.6-terra",
    } });
    expect(nodes[2]).toMatchObject({ node: {
      nodeId: "thread-child", toolUseId: "collab-spawn", status: "completed",
      currentActivity: null, model: "gpt-5.6-terra",
    } });
    expect(chats.map((event) => event.itemId)).toEqual([
      "subagent:thread-child:0", "subagent:thread-child:1", "subagent:thread-child:2",
    ]);
  });

  test("Codex の子 thread status と入れ子 spawn を workflow tree へ反映する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "item/completed", params: { item: {
      id: "spawn-parent", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-parent"], prompt: "親タスク",
      model: "gpt-5.6-sol",
      agentsStates: { "thread-parent": { status: "running", message: null } },
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: { item: {
      id: "spawn-child", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-parent", receiverThreadIds: ["thread-child"], prompt: "子タスク",
      agentsStates: { "thread-child": { status: "running", message: null } },
    } } });
    openOptions?.onNotification?.({ method: "thread/status/changed", params: {
      threadId: "thread-child", status: { type: "systemError" },
    } });

    const payloads = chats.map((event) => event.payload as {
      type: string;
      node: Record<string, unknown>;
    });
    expect(payloads).toHaveLength(3);
    expect(payloads[0]?.node).toMatchObject({
      nodeId: "thread-parent", parentNodeId: "root", depth: 1, status: "running",
      model: "gpt-5.6-sol",
    });
    expect(payloads[1]?.node).toMatchObject({
      nodeId: "thread-child", parentNodeId: "thread-parent", depth: 2, status: "running",
    });
    // spawn item に model が無く thread/started も未着なら未判明（省略）のまま。
    expect(payloads[1]?.node["model"]).toBeUndefined();
    expect(payloads[2]?.node).toMatchObject({
      nodeId: "thread-child", parentNodeId: "thread-parent", depth: 2, status: "error",
    });
  });

  test("Codex 子 thread のモデル変更を subagent_node へ反映し、親会話のモデルには混ぜない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const models: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
      onModel: (session, model) => models.push(`${session}:${model}`),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-child", parentThreadId: "thread-root", preview: "", model: "gpt-5.6-terra",
      agentRole: "explorer", status: { type: "active", activeFlags: [] },
    } } });
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-child", threadSettings: { model: "gpt-5.6-luna" },
    } });
    openOptions?.onNotification?.({ method: "model/rerouted", params: {
      threadId: "thread-child", fromModel: "gpt-5.6-luna", toModel: "gpt-5.6-sol",
    } });
    // 未知 thread / threadId 無しのモデル変更は無視する。
    openOptions?.onNotification?.({ method: "model/rerouted", params: {
      threadId: "thread-unknown", toModel: "ignored",
    } });
    openOptions?.onNotification?.({ method: "model/rerouted", params: { toModel: "ignored" } });
    // 以後の wait item（model null）が thread/started 時点の古い値へ戻さない。
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "collab-wait", type: "collabAgentToolCall", tool: "wait", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-child"], prompt: null, model: null,
      agentsStates: { "thread-child": { status: "running", message: "継続中" } },
    } } });

    const nodes = chats.map((event) => event.payload).filter((payload): payload is {
      type: "subagent_node";
      node: Record<string, unknown>;
    } => typeof payload === "object" && payload !== null &&
      (payload as Record<string, unknown>)["type"] === "subagent_node");
    expect(nodes.map((payload) => payload.node["model"])).toEqual([
      "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-sol",
    ]);
    expect(nodes.map((payload) => payload.node["status"])).toEqual([
      "running", "running", "running", "running",
    ]);
    expect(nodes.at(-1)?.node).toMatchObject({ agentType: "explorer", currentActivity: "継続中" });
    expect(models).toEqual([]);
  });

  test("role / nickname の無い Codex サブエージェントは種別 Codex + model で送る（種別へ流用しない）", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "collab-spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-plain"], prompt: "調査",
      model: "gpt-5.6-terra",
      agentsStates: { "thread-plain": { status: "running", message: null } },
    } } });

    const payload = chats[0]?.payload as { type: string; node: Record<string, unknown> } | undefined;
    expect(payload?.node).toMatchObject({
      nodeId: "thread-plain", agentType: "Codex", model: "gpt-5.6-terra", label: "調査",
    });
  });

  test("Codex 再オープンでは thread/read の model を子ノードへ復元する（spawn item に model が無くても）", async () => {
    const thread = Object.assign(new FakeThread(), {
      initialItems: [{
        id: "spawn-history", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
        senderThreadId: "thread-root", receiverThreadIds: ["thread-history"], prompt: "履歴を調査",
        agentsStates: { "thread-history": { status: "completed", message: "完了" } },
      }],
      readThreadStatus: async (threadId: string) => {
        expect(threadId).toBe("thread-history");
        return { status: { type: "idle" }, timestampMs: 1_000, model: "gpt-5.6-terra" };
      },
    });
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onChatItem: (event) => chats.push(event),
    });

    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.node).toMatchObject({
      nodeId: "thread-history", status: "completed", ts: 1_000, model: "gpt-5.6-terra",
    });
  });

  test("wait / sendInput item の model は子ノードのモデルに採らない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "collab-spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-w"], prompt: "調査",
      model: "gpt-5.6-terra",
      agentsStates: { "thread-w": { status: "running", message: null } },
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "collab-wait", type: "collabAgentToolCall", tool: "wait", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-w"], prompt: null,
      model: "gpt-5.6-sol",
      agentsStates: { "thread-w": { status: "running", message: "待機中" } },
    } } });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes.map((payload) => payload.node["model"])).toEqual(["gpt-5.6-terra", "gpt-5.6-terra"]);
    expect(nodes.at(-1)?.node).toMatchObject({ currentActivity: "待機中" });
  });

  test("ノード生成前に届いた子 thread のモデル変更は保留し、生成時に採る（thread/started の申告が優先）", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-early", threadSettings: { model: "gpt-5.6-luna" },
    } });
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-late", threadSettings: { model: "gpt-5.6-luna" },
    } });
    expect(chats).toHaveLength(0);
    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-early", parentThreadId: "thread-root", preview: "", model: null,
      agentRole: "explorer", status: { type: "active", activeFlags: [] },
    } } });
    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-late", parentThreadId: "thread-root", preview: "", model: "gpt-5.6-terra",
      agentRole: "explorer", status: { type: "active", activeFlags: [] },
    } } });
    // 保留から採った子自身の申告は、後続の spawnAgent item の要求 slug で巻き戻らない。
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "collab-spawn-early", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-early"], prompt: "早い子",
      model: "gpt-5.6-terra",
      agentsStates: { "thread-early": { status: "running", message: "開始" } },
    } } });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes.map((payload) => [payload.node["nodeId"], payload.node["model"]])).toEqual([
      ["thread-early", "gpt-5.6-luna"],
      ["thread-late", "gpt-5.6-terra"],
      ["thread-early", "gpt-5.6-luna"],
    ]);
    expect(nodes.at(-1)?.node).toMatchObject({ currentActivity: "開始", toolUseId: "collab-spawn-early" });
  });

  test("保留モデルは spawnAgent item がノードを新規生成する経路でも採られる（到着順に依らない）", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    const spawn = (receiver: string, id: string) => ({
      id, type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: [receiver], prompt: "調査",
      model: "gpt-5.6-sol",
      agentsStates: { [receiver]: { status: "running", message: null } },
    });
    // A: 子の settings/updated → 親の SpawnEnd（spawn item）が先にノードを作る。
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-a", threadSettings: { model: "gpt-5.6-terra" },
    } });
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: spawn("thread-a", "spawn-a") } });
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: {
      id: "wait-a", type: "collabAgentToolCall", tool: "wait", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-a"], prompt: null, model: null,
      agentsStates: { "thread-a": { status: "running", message: "待機中" } },
    } } });
    // B: 間に subAgentActivity(started) が挟まる順序でも同じ結果になる。
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-b", threadSettings: { model: "gpt-5.6-terra" },
    } });
    openOptions?.onNotification?.({ method: "item/started", params: { threadId: "thread-root", item: {
      id: "activity-b", type: "subAgentActivity", kind: "started", agentThreadId: "thread-b", agentPath: "/root/b_task",
    } } });
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: spawn("thread-b", "spawn-b") } });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes.map((payload) => [payload.node["nodeId"], payload.node["model"]])).toEqual([
      ["thread-a", "gpt-5.6-terra"],
      ["thread-a", "gpt-5.6-terra"],
      ["thread-b", "gpt-5.6-terra"],
      ["thread-b", "gpt-5.6-terra"],
    ]);
  });

  test("再オープン後に再生された spawn item の要求 slug は thread/read の実モデルを上書きしない", async () => {
    const spawnItem = {
      id: "spawn-history", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-history"], prompt: "履歴を調査",
      model: "gpt-5.6-sol",
      agentsStates: { "thread-history": { status: "completed", message: "完了" } },
    };
    const thread = Object.assign(new FakeThread(), {
      initialItems: [spawnItem],
      readThreadStatus: async () => ({ status: { type: "idle" }, timestampMs: 1_000, model: "gpt-5.6-terra" }),
    });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });
    // resume〜snapshot の窓で完了した spawn の item/completed が buffered 再生で届く形。
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-root", item: spawnItem } });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes.map((payload) => payload.node["model"])).toEqual(["gpt-5.6-terra"]);
    expect(nodes[0]?.node).toMatchObject({ nodeId: "thread-history", status: "completed", ts: 1_000 });
  });

  test("保留モデルは上限付きで turn 完了時に破棄され、無関係な thread の分が溜まり続けない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    for (let index = 1; index <= 40; index += 1) {
      openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
        threadId: `thread-p${index}`, threadSettings: { model: `m${index}` },
      } });
    }
    expect(chats).toHaveLength(0);
    // 最古（p1）は上限（32）で捨てられ、最新（p40）は残る。
    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-p1", parentThreadId: "thread-root", preview: "", model: null,
      status: { type: "active", activeFlags: [] },
    } } });
    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-p40", parentThreadId: "thread-root", preview: "", model: null,
      status: { type: "active", activeFlags: [] },
    } } });
    // turn 完了で残りの保留は全て破棄される。
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: {
      threadId: "thread-q", threadSettings: { model: "mq" },
    } });
    openOptions?.onNotification?.({ method: "turn/completed", params: {
      threadId: "thread-root", turn: { id: "turn-1", status: "completed" },
    } });
    openOptions?.onNotification?.({ method: "thread/started", params: { thread: {
      id: "thread-q", parentThreadId: "thread-root", preview: "", model: null,
      status: { type: "active", activeFlags: [] },
    } } });

    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    // turn 完了の settle でも既知の model は保持される（p40 の 2 件目）。
    expect(nodes.map((payload) => [payload.node["nodeId"], payload.node["model"] ?? null])).toEqual([
      ["thread-p1", null],
      ["thread-p40", "m40"],
      ["thread-p1", null],
      ["thread-p40", "m40"],
      ["thread-q", null],
    ]);
  });

  test("子の自己停止と再開を子自身の turn で反映し、古い終端と別の会話は無視する", async () => {
    const thread = Object.assign(new FakeThread(), { initialActiveTurnId: "parent-turn" });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
      onProcessing: (_session, state) => processing.push(state),
    });
    await controller.subscribeSession({ session: "work", threadId: "parent", cwd: "/tmp/work" });
    const notify = (method: string, params: Record<string, unknown>) => openOptions?.onNotification?.({ method, params });
    notify("item/completed", {
      threadId: "parent", turnId: "parent-turn",
      item: {
        id: "spawn", type: "subAgentActivity", kind: "started",
        agentThreadId: "child", agentPath: "/root/child",
      },
    });
    // 0.174.0 の自己停止は子の turn/completed が completed になる。親側の活動通知や
    // 子 thread の status を受け取れなくても止まり、再開後は過去の終端で止まらない。
    notify("turn/started", { threadId: "child", turn: { id: "first-child-turn", status: "inProgress" } });
    notify("turn/completed", { threadId: "child", turn: { id: "first-child-turn", status: "completed" } });
    notify("turn/started", { threadId: "child", turn: { id: "next-child-turn", status: "inProgress" } });
    notify("turn/completed", { threadId: "child", turn: { id: "first-child-turn", status: "completed" } });
    notify("turn/completed", { threadId: "foreign", turn: { id: "next-child-turn", status: "interrupted" } });
    notify("turn/completed", { threadId: "child", turn: { id: "next-child-turn", status: "interrupted" } });
    const nodes = chats
      .map((event) => event.payload as { type: string; node: Record<string, unknown> })
      .filter((payload) => payload.type === "subagent_node");
    expect(nodes.map(({ node }) => [node["nodeId"], node["status"]])).toEqual([
      ["child", "running"], ["child", "completed"], ["child", "running"], ["child", "completed"],
    ]);
    expect(controller.activeTurnId("work")).toBe("parent-turn");
    expect(processing).toEqual(["active"]);
  });

  test("Codex 会話の再購読時も initial collab item から完了済み workflow を復元する", async () => {
    const thread = Object.assign(new FakeThread(), { initialItems: [{
      id: "spawn-history", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: "thread-root", receiverThreadIds: ["thread-history"], prompt: "履歴を調査",
      model: "gpt-5.6-terra",
      agentsStates: { "thread-history": { status: "completed", message: "完了" } },
    }] });
    const chats: { itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onChatItem: (event) => chats.push(event),
    });

    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    expect(chats).toEqual([expect.objectContaining({
      itemId: "subagent:thread-history:0",
      payload: expect.objectContaining({ type: "subagent_node", v: 2, node: expect.objectContaining({
        nodeId: "thread-history", label: "履歴を調査", status: "completed", model: "gpt-5.6-terra",
      }) }),
    })]);
  });

  test("完了済み会話の initial subAgentActivity.started は履歴状態へ収束する", async () => {
    const childThreadId = "019fc076-4c1f-7fb3-bd89-a9a417451788";
    const thread = Object.assign(new FakeThread(), {
      initialActiveTurnId: null,
      initialItems: [{
        id: "spawn-history", type: "subAgentActivity", kind: "started",
        agentThreadId: childThreadId, agentPath: "/root/background_view_test",
      }],
    });
    const chats: { itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onChatItem: (event) => chats.push(event),
    });

    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    expect(chats).toEqual([expect.objectContaining({
      itemId: `subagent:${childThreadId}:0`,
      payload: expect.objectContaining({ type: "subagent_node", v: 2, node: expect.objectContaining({
        nodeId: childThreadId,
        label: "background_view_test",
        status: "completed",
        ts: Number.parseInt("019fc0764c1f", 16),
      }) }),
    })]);
  });

  test("親に新しい active turn があっても過去の idle sub-agent は完了として復元する", async () => {
    const thread = Object.assign(new FakeThread(), {
      initialActiveTurnId: "turn-current",
      initialItems: [{
        id: "spawn-old", type: "subAgentActivity", kind: "started",
        agentThreadId: "thread-old", agentPath: "/root/old_task",
      }],
      readThreadStatus: async (threadId: string) => {
        expect(threadId).toBe("thread-old");
        return { status: { type: "idle" }, timestampMs: 1_000 };
      },
    });
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onChatItem: (event) => chats.push(event),
    });

    await controller.subscribeSession({ session: "work", threadId: "thread-root", cwd: "/tmp/work" });

    expect(chats).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ node: expect.objectContaining({
        nodeId: "thread-old", label: "old_task", status: "completed", ts: 1_000,
      }) }),
    })]);
  });

  test("snapshot 構築中のlive通知は後から適用して新しい状態を保持する", async () => {
    let resolveStatus: ((value: { status: unknown; timestampMs: number }) => void) | null = null;
    const status = new Promise<{ status: unknown; timestampMs: number }>((resolve) => {
      resolveStatus = resolve;
    });
    let statusReadStarted = false;
    const thread = Object.assign(new FakeThread(), {
      initialActiveTurnId: "turn-current",
      initialItems: [{
        id: "spawn-old", type: "subAgentActivity", kind: "started",
        agentThreadId: "thread-old", agentPath: "/root/old_task",
      }],
      readThreadStatus: async () => {
        statusReadStarted = true;
        return await status;
      },
    });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const statuses: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => {
        if (event.payload.type === "subagent_node") statuses.push(event.payload.node.status);
      },
    });

    const subscription = controller.subscribeSession({
      session: "work", threadId: "thread-root", cwd: "/tmp/work",
    });
    await vi.waitFor(() => expect(statusReadStarted).toBe(true));
    openOptions?.onNotification?.({ method: "thread/status/changed", params: {
      threadId: "thread-old", status: { type: "systemError" },
    } });
    resolveStatus?.({ status: { type: "idle" }, timestampMs: 1_000 });
    await subscription;

    expect(statuses).toEqual(["completed", "error"]);
  });

  test("同一 thread を購読して turn/start し、turn lifecycle を処理中状態へ反映する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return thread;
        },
      },
      approvalBroker: async () => "allow",
      onProcessing: (session, state) => processing.push(`${session}:${state}`),
    });

    await expect(controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "run tests",
      clientUserMessageId: "client-1",
      effort: "xhigh",
    })).resolves.toBe("turn-1");
    expect(thread.starts).toEqual([{ text: "run tests", clientId: "client-1", effort: "xhigh" }]);
    expect(processing).toEqual(["work:active"]);

    openOptions?.onNotification?.({ method: "turn/completed", params: { turn: { id: "turn-1" } } });
    expect(processing).toEqual(["work:active", "work:done"]);
    controller.close();
    expect(thread.closed).toBe(1);
  });

  test("最初の user turn 成功後だけタイトル生成を非同期起動する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const generations: { threadId: string; cwd: string; prompt: string }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return thread;
        },
        generateThreadTitle: async (options) => {
          generations.push(options);
          return { title: "短いタイトル", source: "model" };
        },
      },
    });

    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "最初の質問",
    });
    expect(generations).toEqual([{
      threadId: "thread-1",
      cwd: "/tmp/work",
      prompt: "最初の質問",
    }]);

    openOptions?.onNotification?.({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1" } },
    });
    thread.nextTurnId = "turn-2";
    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "二番目の質問",
    });
    expect(generations).toHaveLength(1);
  });

  test("履歴の有無に依存せずApp Serverへ一度だけ命名判定を委ねる", async () => {
    const thread = Object.assign(new FakeThread(), {
      initialItems: [{ id: "old-user", type: "userMessage", content: [] }],
    });
    const generations: unknown[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async () => thread,
        generateThreadTitle: async (options) => {
          generations.push(options);
          return { title: "上書き禁止", source: "model" };
        },
      },
    });

    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "続きの質問",
    });
    expect(generations).toEqual([{
      threadId: "thread-1",
      cwd: "/tmp/work",
      prompt: "続きの質問",
    }]);
  });

  test("既存active turnへのsteerが最初の入力ならタイトル生成も起動する", async () => {
    const thread = new FakeThread();
    thread.initialActiveTurnId = "turn-active";
    const generations: { threadId: string; cwd: string; prompt: string }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async () => thread,
        generateThreadTitle: async (options) => {
          generations.push(options);
          return { title: "steerのタイトル", source: "model" };
        },
      },
    });

    await expect(controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "実行中ターンへの追加入力",
    })).resolves.toBe("turn-active");
    expect(generations).toEqual([{
      threadId: "thread-1",
      cwd: "/tmp/work",
      prompt: "実行中ターンへの追加入力",
    }]);
  });

  test("新しい sandbox が必要な入力は実行中のターンに渡さず、通常の追送は引き続きできる", async () => {
    const thread = new FakeThread();
    thread.initialActiveTurnId = "turn-active";
    const controller = new CodexNativeTurnController({ appServer: { openThread: async () => thread } });
    const input = { session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "続き" };
    const onNewTurn = vi.fn();
    await expect(controller.startTurn({ ...input, sandbox: "read-only", requireNewTurn: true, onNewTurn }))
      .rejects.toBeInstanceOf(CodexTurnNotStartedError);
    expect(thread.steers).toEqual([]);
    expect(onNewTurn).not.toHaveBeenCalled();
    await expect(controller.startTurn(input)).resolves.toBe("turn-active");
    expect(thread.steers).toMatchObject([{ turnId: "turn-active", text: "続き" }]);
    controller.close();
  });

  test("開始が確認済みのターンへ同じ sandbox を指定した時は追送できる", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({ appServer: { openThread: async () => thread } });
    const input = { session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "続き", sandbox: "read-only", requireNewTurn: true } as const;
    await expect(controller.startTurn(input)).resolves.toBe("turn-1");
    await expect(controller.startTurn(input)).resolves.toBe("turn-1");
    expect(thread.starts).toHaveLength(1);
    expect(thread.steers).toMatchObject([{ turnId: "turn-1", text: "続き" }]);
    thread.steerFailures.push(new Error("expected active turn id turn-1 but found turn-other"));
    await expect(controller.startTurn(input)).rejects.toBeInstanceOf(CodexTurnNotStartedError);
    expect(thread.steers.map(({ turnId }) => turnId)).toEqual(["turn-1", "turn-1"]);
    controller.close();
  });

  test("タイトル生成の一時エラーは最大3回まで自動再試行する", async () => {
    const thread = new FakeThread();
    let attempts = 0;
    let resolveEvent: ((event: {
      title: string | null;
      source: string | null;
      attempts: number;
      error: string | null;
    }) => void) | undefined;
    const event = new Promise<{
      title: string | null;
      source: string | null;
      attempts: number;
      error: string | null;
    }>((resolve) => {
      resolveEvent = resolve;
    });
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async () => thread,
        generateThreadTitle: async () => {
          attempts += 1;
          if (attempts < 3) throw new Error(`temporary-${attempts}`);
          return { title: "再試行後タイトル", source: "model" };
        },
      },
      onThreadTitle: (result) => resolveEvent?.(result),
    });

    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "再試行を確認",
    });

    await expect(event).resolves.toMatchObject({
      title: "再試行後タイトル",
      source: "model",
      attempts: 3,
      error: null,
    });
    expect(attempts).toBe(3);
  });

  test("実行中の startTurn は既存 turn へ steer し、同じ turnId を返す", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "first",
    });
    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "追加指示",
      clientUserMessageId: "client-steer-1",
      effort: "xhigh", sandbox: "workspace-write",
    })).resolves.toBe("turn-1");

    expect(thread.steers).toEqual([{
      turnId: "turn-1", text: "追加指示", clientId: "client-steer-1",
    }]);
    expect(thread.starts).toEqual([{ text: "first", clientId: undefined, effort: undefined }]);
  });

  test("steer 失敗時は turn/start へフォールバックし、activeTurnId を更新する", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "first",
    });
    thread.nextTurnId = "turn-2";
    thread.steerError = new Error("no active turn to steer");
    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "retry",
      clientUserMessageId: "client-retry",
    })).resolves.toBe("turn-2");
    await controller.interruptTurn("work");

    expect(thread.steers).toEqual([{
      turnId: "turn-1", text: "retry", clientId: "client-retry",
    }]);
    expect(thread.starts).toEqual([
      { text: "first", clientId: undefined, effort: undefined },
      { text: "retry", clientId: "client-retry", effort: undefined },
    ]);
    expect(thread.interrupts).toEqual(["turn-2"]);
  });

  test("未materialize再接続は実行中turnを読み直し、新規startではなくsteerする", async () => {
    const thread = new FakeThread();
    thread.liveSubscriptionReady = false;
    thread.activeTurnReadResult = "turn-real";
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "追加指示",
      clientUserMessageId: "client-reconnected",
    })).resolves.toBe("turn-real");
    await controller.interruptTurn("work");

    expect(thread.activeTurnReads).toBe(1);
    expect(thread.starts).toEqual([]);
    expect(thread.steers).toEqual([{
      turnId: "turn-real", text: "追加指示", clientId: "client-reconnected",
    }]);
    expect(thread.interrupts).toEqual(["turn-real"]);
  });

  test("未materializeのままなら従来どおり最初のturnを開始する", async () => {
    const thread = new FakeThread();
    thread.liveSubscriptionReady = false;
    thread.activeTurnReadResult = undefined;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "最初の入力",
    })).resolves.toBe("turn-1");

    expect(thread.activeTurnReads).toBe(1);
    expect(thread.starts).toEqual([{
      text: "最初の入力", clientId: undefined, effort: undefined,
    }]);
    expect(thread.steers).toEqual([]);
  });

  test("steerのturn ID不一致はApp Serverの実IDへ同期して一度だけ再試行する", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "first",
    });
    thread.steerFailures.push(new Error(
      "expected active turn id turn-1 but found turn-real",
    ));

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "追加",
      clientUserMessageId: "client-retry",
    })).resolves.toBe("turn-real");

    expect(thread.starts).toHaveLength(1);
    expect(thread.steers).toEqual([
      { turnId: "turn-1", text: "追加", clientId: "client-retry" },
      { turnId: "turn-real", text: "追加", clientId: "client-retry" },
    ]);
  });

  test("中断のturn ID不一致はApp Serverの実IDへ同期して一度だけ再試行する", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run",
    });
    thread.interruptFailures.push(new Error(
      "expected active turn id turn-1 but found turn-real",
    ));

    await expect(controller.interruptTurn("work")).resolves.toBeUndefined();
    expect(thread.interrupts).toEqual(["turn-1", "turn-real"]);

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "続き",
    })).resolves.toBe("turn-real");
    expect(thread.steers.at(-1)).toEqual({
      turnId: "turn-real", text: "続き", clientId: undefined,
    });
  });

  test("未materialize再接続直後の中断は実行中turnを読み直す", async () => {
    const thread = new FakeThread();
    thread.liveSubscriptionReady = false;
    thread.activeTurnReadResult = "turn-real";
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });
    await controller.subscribeSession({
      session: "work", threadId: "thread-1", cwd: "/tmp/work",
    });

    await expect(controller.interruptTurn("work")).resolves.toBeUndefined();

    expect(thread.activeTurnReads).toBe(1);
    expect(thread.interrupts).toEqual(["turn-real"]);
  });

  test.each([false, true])("制御復旧の本文送信は目標の再取得を待たず、目標通知の上書きも防ぐ（通知=%s）", async (notify) => {
    const goal: CodexGoalInfo = {
      threadId: "thread-1", objective: "テストを緑にする", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const stale = Object.assign(new FakeThread(), { goalGet: async () => goal });
    stale.liveSubscriptionReady = false;
    stale.activeTurnReadError = new Error("Codex App Server request timed out: thread/turns/list");
    let finishGoal!: (goal: CodexGoalInfo | null) => void;
    const goalResult = new Promise<CodexGoalInfo | null>((resolve) => { finishGoal = resolve; });
    const recovered = Object.assign(new FakeThread(), {
      initialTurnStateKnown: true,
      goalGet: vi.fn(() => goalResult),
    });
    const threads = [stale, recovered];
    let openOptions: CodexAppServerThreadOptions | undefined;
    const goals: (CodexGoalInfo | null)[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return threads.shift()!; } },
      onGoal: (_session, value) => goals.push(value),
    });
    const session = { session: "work", threadId: "thread-1", cwd: "/tmp/work" };
    await controller.subscribeSession(session);
    const sent = vi.fn();
    const send = controller.startTurn({ ...session, text: "続けて" }).then(sent);
    try {
      await vi.waitFor(() => expect(sent).toHaveBeenCalledWith("turn-1"), { timeout: 500 });
      expect(controller.hasActiveGoal("work")).toBe(true);
      expect(recovered.goalGet).toHaveBeenCalledTimes(1);
      if (notify) {
        openOptions?.onNotification?.({ method: "thread/goal/updated", params: {
          threadId: "thread-1", goal: { ...goal, tokensUsed: 100, updatedAt: 2 },
        } });
      }
      finishGoal(null);
      await goalResult; // 遅い取得結果の継続処理まで進めてから、新しい通知が残ることを確かめる。
      await vi.waitFor(() => expect(controller.hasActiveGoal("work")).toBe(notify));
      expect(goals.at(-1)?.tokensUsed ?? null).toBe(notify ? 100 : null);
    } finally {
      finishGoal(null);
      await send;
      controller.close();
    }
  });

  test("turn/start の到達不明は再送せず接続を捨て、明示の再送で現在の turn に戻る", async () => {
    const stale = new FakeThread();
    stale.startTurn = async (text, clientId) => {
      stale.starts.push({ text, clientId });
      throw new Error("Codex App Server request timed out: turn/start");
    };
    // timeout 後に App Server が受理した turn が、接続し直した時点で見つかる。
    const recovered = new FakeThread();
    recovered.initialActiveTurnId = "turn-accepted";
    const threads = [stale, recovered];
    const disconnected = vi.fn();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        const thread = threads.shift();
        if (!thread) throw new Error("自動再送した");
        return thread;
      } },
      onDisconnect: disconnected,
    });
    const message = {
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "一度だけ",
      clientUserMessageId: "client-ambiguous-timeout",
    };
    await expect(controller.startTurn(message)).rejects.toThrow("timed out: turn/start");
    expect(stale.closed).toBe(1);
    expect(stale.starts).toHaveLength(1);
    expect(recovered.starts).toEqual([]);
    expect(threads).toHaveLength(1);
    expect(controller.hasOpenSession("work")).toBe(false);
    expect(disconnected).toHaveBeenCalledTimes(1);

    await expect(controller.startTurn(message)).resolves.toBe("turn-accepted");
    expect(recovered.starts).toEqual([]);
    expect(recovered.steers).toEqual([{
      turnId: "turn-accepted", text: message.text, clientId: message.clientUserMessageId,
    }]);
    controller.close();
  });

  test("steer timeoutはturn/startへフォールバックせず到達不明として返す", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "first",
    });
    thread.steerError = new Error("Codex App Server request timed out: turn/steer");

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "一度だけ",
      clientUserMessageId: "client-ambiguous-timeout",
    })).rejects.toThrow("timed out");

    expect(thread.closed).toBe(1);
    expect(controller.hasOpenSession("work")).toBe(false);

    expect(thread.steers).toEqual([{
      turnId: "turn-1", text: "一度だけ", clientId: "client-ambiguous-timeout",
    }]);
    expect(thread.starts).toEqual([
      { text: "first", clientId: undefined, effort: undefined },
    ]);
  });

  test("idle の startTurn は従来どおり turn/start を呼ぶ", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
    });

    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "start",
      clientUserMessageId: "client-1", effort: "high", sandbox: "read-only",
    })).resolves.toBe("turn-1");

    expect(thread.steers).toEqual([]);
    expect(thread.starts).toEqual([{ text: "start", clientId: "client-1", effort: "high" }]);
  });

  test("実行中 turnId を追跡して中断し、完了後と未 open session は no-op にする", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
    });

    await controller.interruptTurn("not-open");
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run",
    });
    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-1"]);

    openOptions?.onNotification?.({
      method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1" } },
    });
    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-1"]);
  });

  test("rollout task_completeは現在のturnIdと一致する場合だけ処理完了へ補完する", async () => {
    const thread = new FakeThread();
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onProcessing: (session, state) => processing.push(`${session}:${state}`),
    });
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run",
    });

    expect(controller.reconcileCompletedTurn("work", "turn-old")).toBe(false);
    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-1"]);
    expect(processing).toEqual(["work:active"]);

    expect(controller.reconcileCompletedTurn("work", "turn-1")).toBe(true);
    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-1"]);
    expect(processing).toEqual(["work:active", "work:done"]);
    expect(controller.reconcileCompletedTurn("work", "turn-1")).toBe(false);
  });

  test("別 client の turn/started 通知から turnId を追跡して中断する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });

    openOptions?.onNotification?.({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-external", status: "inProgress" } },
    });
    await controller.interruptTurn("work");

    expect(thread.interrupts).toEqual(["turn-external"]);
  });

  test("古いturn/completed通知は新しいactive turnと処理中状態を維持する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onProcessing: (session, state) => processing.push(`${session}:${state}`),
    });
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "first",
    });
    openOptions?.onNotification?.({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-2", status: "inProgress" } },
    });
    openOptions?.onNotification?.({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    });

    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-2"]);
    expect(processing).toEqual(["work:active", "work:active"]);
  });

  test("別threadのlifecycle通知はactive turnを上書きしない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
    });
    await controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run",
    });
    openOptions?.onNotification?.({
      method: "turn/started",
      params: { threadId: "thread-other", turn: { id: "turn-other", status: "inProgress" } },
    });
    openOptions?.onNotification?.({
      method: "turn/completed",
      params: { threadId: "thread-other", turn: { id: "turn-other", status: "completed" } },
    });

    await controller.interruptTurn("work");
    expect(thread.interrupts).toEqual(["turn-1"]);
  });

  test("再購読時の実行中 turnId を復元して中断する", async () => {
    const thread = new FakeThread();
    thread.initialActiveTurnId = "turn-resumed";
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onProcessing: (session, state) => processing.push(`${session}:${state}`),
    });

    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    await controller.interruptTurn("work");

    expect(processing).toEqual(["work:active"]);
    expect(thread.interrupts).toEqual(["turn-resumed"]);
  });

  test("subscribeSession は購読時の thread モデルを snapshot に含める", async () => {
    const withModel = Object.assign(new FakeThread(), { model: "gpt-current" });
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => withModel },
    });
    await expect(controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }))
      .resolves.toMatchObject({ model: "gpt-current" });

    // 旧 App Server（応答に model が無い）は null で、Hub は購読時配信を行わない。
    const legacy = new CodexNativeTurnController({
      appServer: { openThread: async () => new FakeThread() },
    });
    await expect(legacy.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }))
      .resolves.toMatchObject({ model: null });
  });

  test("App Server の利用中モデルと token usage を session callback へ反映する", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const models: string[] = [];
    const usages: { session: string; totalTokens: number; contextWindow: number | null }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return thread;
        },
      },
      onModel: (session, model) => models.push(`${session}:${model}`),
      onTokenUsage: (session, totalTokens, contextWindow) => {
        usages.push({ session, totalTokens, contextWindow });
      },
    });
    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "run",
    });

    openOptions?.onNotification?.({
      method: "thread/settings/updated",
      params: { threadId: "thread-1", threadSettings: { model: "gpt-5.6-sol" } },
    });
    // 子 thread（サブエージェント）の設定更新は親会話のモデル表示に反映しない。
    openOptions?.onNotification?.({
      method: "thread/settings/updated",
      params: { threadId: "thread-1-child", threadSettings: { model: "ignored-child-model" } },
    });
    openOptions?.onNotification?.({
      method: "model/rerouted",
      params: { threadId: "other-thread", toModel: "ignored-model" },
    });
    openOptions?.onNotification?.({
      method: "model/rerouted",
      params: { threadId: "thread-1", toModel: "gpt-5.6-terra" },
    });
    openOptions?.onNotification?.({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        tokenUsage: {
          total: { totalTokens: 987_654 },
          last: { totalTokens: 12_345 },
          modelContextWindow: 353_400,
        },
      },
    });
    openOptions?.onNotification?.({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        tokenUsage: {
          total: { totalTokens: 999_999 },
          last: { totalTokens: 12_500 },
          modelContextWindow: null,
        },
      },
    });
    // 子 thread の使用量で親会話のコンテキスト表示を上書きしない。
    openOptions?.onNotification?.({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1-child",
        tokenUsage: { total: { totalTokens: 50 }, last: { totalTokens: 50 }, modelContextWindow: 100 },
      },
    });

    expect(models).toEqual(["work:gpt-5.6-sol", "work:gpt-5.6-terra"]);
    expect(usages).toEqual([
      { session: "work", totalTokens: 12_345, contextWindow: 353_400 },
      { session: "work", totalTokens: 12_500, contextWindow: null },
    ]);
  });

  test("command approval を既存 iPhone broker 形式へ変換し、App Server decision を返す", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const approvals: CodexNativeApproval[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return thread;
        },
      },
      approvalBroker: async (approval) => {
        approvals.push(approval);
        return "allow";
      },
    });
    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "run",
    });

    const result = await openOptions?.onServerRequest?.({
      id: 42,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        command: "npm test",
        cwd: "/tmp/work",
      },
    });

    expect(result).toEqual({ decision: "accept" });
    expect(approvals).toEqual([{
      id: expect.stringMatching(/^codex:[\da-f-]+:[\da-f-]+$/),
      session: "work",
      tool: "Bash",
      summary: "npm test",
      cwd: "/tmp/work",
      // 通知の上で許可できるかを hub が決めるのに、コマンドの全文を渡す。
      command: "npm test",
    }]);

    // 子 thread（サブエージェント）からの承認には、どのエージェントかを添える（subagent-control）。
    await openOptions?.onServerRequest?.({
      id: 43,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-child", turnId: "turn-c", itemId: "item-c", command: "make", cwd: "/tmp/work" },
    });
    expect(approvals.at(-1)).toMatchObject({ agentId: "thread-child" });
    expect(approvals[1]?.id).not.toBe(approvals[0]?.id);
  });

  test("同じ itemId の承認でも sandbox-retry の印が付いたコマンドだけを区別する", async () => {
    let openOptions: CodexAppServerThreadOptions | undefined;
    const approvalBroker = vi.fn(async (_approval: CodexNativeApproval) => "deny" as const);
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        openOptions = options;
        return new FakeThread();
      } },
      approvalBroker,
    });
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" });
    const command = { kind: "command", threadId: "thread-1", itemId: "item-1", turnId: "turn-1",
      command: "npm test", cwd: "/tmp/work" };
    const retry = { approvalId: "sandbox-retry:retry-id" };
    for (const [index, params] of [
      { ...command, reason: "必要な操作" },
      { ...command, approvalId: null },
      { ...command, ...retry, reason: "command failed; retry without sandbox?" },
      { ...command, ...retry },
    ].entries()) {
      await expect(openOptions!.onServerRequest?.({
        id: index, method: "item/commandExecution/requestApproval", params,
      })).resolves.toEqual({ decision: "decline" });
    }
    await openOptions!.onServerRequest?.({
      id: 5, method: "item/fileChange/requestApproval", params: { ...command, ...retry },
    });
    const approvals = approvalBroker.mock.calls.map(([approval]) => approval);
    expect(approvals[0]).not.toHaveProperty("sandboxRetry");
    expect(approvals[0]).not.toHaveProperty("reason");
    expect(approvals[0]).not.toHaveProperty("command");
    expect(approvals[1]).toHaveProperty("command", "npm test");
    expect(approvals[2]).toMatchObject({ sandboxRetry: true, reason: "command failed; retry without sandbox?", summary: "npm test" });
    expect(approvals[3]).toHaveProperty("sandboxRetry", true);
    expect(approvals[2]).not.toHaveProperty("command");
    expect(approvals[3]).not.toHaveProperty("command");
    expect(approvals[3]).not.toHaveProperty("reason");
    expect(approvals[4]).not.toHaveProperty("sandboxRetry");
    expect(new Set(approvals.map(({ id }) => id)).size).toBe(5);
  });

  test.each(["allow", "deny", null] as const)("追加権限の判断 %s をターン限りの App Server 応答に変換する", async (decision) => {
    let openOptions: CodexAppServerThreadOptions | null = null;
    const approvalBroker = vi.fn(async (_approval: CodexNativeApproval) => decision);
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        openOptions = options;
        return new FakeThread();
      } },
      approvalBroker,
    });
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" });
    const permissions = {
      network: { enabled: true },
      fileSystem: {
        read: ["/tmp/input"],
        write: ["/tmp/output"],
        entries: [
          { access: "read", path: { type: "path", path: "/tmp/input" } },
          { access: "write", path: { type: "glob_pattern", pattern: "/tmp/output/\n\u202e/**" } },
          { access: "deny", path: { type: "special", value: { kind: "project_roots", subpath: "private" } } },
        ],
        globScanMaxDepth: 3,
      },
    };
    const result = await openOptions!.onServerRequest?.({
      id: 44,
      method: "item/permissions/requestApproval",
      params: {
        threadId: "thread-child", turnId: "turn-c", itemId: "item-c",
        cwd: "/tmp/child", startedAtMs: 1234, reason: "入力を変換する", permissions,
      },
    });
    expect(result).toEqual({ permissions: decision === "allow" ? permissions : {}, scope: "turn" });
    expect(approvalBroker.mock.calls).toEqual([[{
      id: expect.stringMatching(/^codex:[\da-f-]+:[\da-f-]+$/),
      session: "work",
      agentId: "thread-child",
      tool: "Permissions",
      cwd: "/tmp/child",
      summary: [
        "このターンの追加権限", "ネットワークアクセス",
        '読み取り: "/tmp/input"', '書き込み: "/tmp/output/\\n\\u{202e}/**"', '拒否: "project_roots/private"',
        "パターン探索の深さ: 3", "理由: 入力を変換する",
      ].join("\n"),
    }, undefined]]);
  });

  test("MCP ツールの承認だけを broker に渡し、1 回限りの MCP 応答を返す", async () => {
    let openOptions: CodexAppServerThreadOptions | null = null;
    const approvalBroker = vi.fn(async (_approval: CodexNativeApproval): Promise<"allow" | "deny" | null> => "allow");
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => {
        openOptions = options;
        return new FakeThread();
      } },
      approvalBroker,
    });
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" });
    const request = {
      id: 45,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-child", turnId: "turn-c", serverName: "test-server",
        mode: "form", message: "Allow test-server to run example_tool?",
        requestedSchema: { type: "object", properties: {} },
        _meta: {
          codex_approval_kind: "mcp_tool_call", codex_conversation_grant: true, persist: "session",
          tool_params: { undisclosed: "secret" },
          tool_params_display: [
            { display_name: "対象", name: "target", value: { title: "会議", room: 10 } },
            { display_name: "", name: "notify", value: false },
          ],
        },
      },
    };
    const handleRequest = openOptions!.onServerRequest!;
    expect(await handleRequest(request)).toEqual({ action: "accept" });
    expect(approvalBroker.mock.calls[0]?.[0]).toEqual({
      id: expect.stringMatching(/^codex:[\da-f-]+:[\da-f-]+$/),
      session: "work",
      agentId: "thread-child",
      tool: "MCP",
      cwd: "/tmp/work",
      summary: [request.params.message, '対象: {"title":"会議","room":10}', "notify: false"].join("\n"),
      pendingSummary: request.params.message,
    });
    approvalBroker.mockResolvedValueOnce("deny").mockResolvedValueOnce(null);
    expect(await handleRequest(request)).toEqual({ action: "decline" });
    expect(await handleRequest(request)).toEqual({ action: "decline" });

    approvalBroker.mockClear();
    for (const params of [
      { mode: "form", _meta: undefined },
      { mode: "url", _meta: { codex_approval_kind: "browser_auth" }, url: "https://example.test", elicitationId: "auth" },
      { mode: "form", _meta: { codex_approval_kind: "tool_suggestion" } },
      { mode: "url", _meta: request.params._meta, url: "https://example.test", elicitationId: "url" },
      { mode: "openai/form", _meta: request.params._meta },
      { mode: "openaiForm", _meta: request.params._meta },
    ]) {
      expect(await handleRequest({ ...request, params: { ...request.params, ...params } })).toEqual({ action: "decline" });
    }
    expect(approvalBroker).not.toHaveBeenCalled();
  });

  test("requestUserInput を既存 question_prompt へ変換し、iOS 回答を native response に戻す", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const prompts: unknown[] = [];
    const dismissed: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return thread;
        },
      },
      onQuestion: (event) => prompts.push(event),
      onQuestionDismiss: (_session, id) => dismissed.push(id),
    });
    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "ask",
    });

    const responsePromise = openOptions?.onServerRequest?.({
      id: "rpc-q1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-q1",
        questions: [{
          id: "language",
          header: "言語",
          question: "どちらにしますか？",
          isOther: true,
          isSecret: false,
          options: [
            { label: "Swift", description: "iOS" },
            { label: "TypeScript", description: "Host" },
          ],
        }],
        autoResolutionMs: null,
      },
    });
    expect(prompts).toEqual([{
      session: "work",
      id: "codex-question:thread-1:rpc-q1",
      questions: [{
        header: "言語",
        question: "どちらにしますか？",
        multiSelect: false,
        options: [
          { label: "Swift", description: "iOS" },
          { label: "TypeScript", description: "Host" },
        ],
      }],
    }]);

    expect(controller.answerQuestion("codex-question:thread-1:rpc-q1", [{
      questionIndex: 0,
      selectedOptionIndexes: [1],
      otherText: "補足",
      multiSelect: false,
    }])).toBe(true);
    await expect(responsePromise).resolves.toEqual({
      answers: { language: { answers: ["TypeScript", "補足"] } },
    });
    expect(dismissed).toEqual(["codex-question:thread-1:rpc-q1"]);
  });
});

/** collaboration mode を受け取る fake thread（FakeThread は 3 引数までしか記録しない）。 */
class PlanFakeThread extends FakeThread {
  readonly planStarts: { text: string; collaborationMode: CodexCollaborationMode | null | undefined }[] = [];
  override async startTurn(
    text: string,
    clientId?: string | null,
    effort?: string | null,
    _sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null,
    _approvalPolicy?: CodexAppServerApprovalPolicy | null,
    collaborationMode?: CodexCollaborationMode | null,
  ): Promise<string> {
    this.planStarts.push({ text, collaborationMode });
    return super.startTurn(text, clientId, effort);
  }
}

describe("CodexNativeTurnController plan mode / goal（codex-plan-mode / codex-goal）", () => {
  test("collaborationMode を turn/start へ渡し、plan item を codex-plan- streamId の assistant chat_output へ写像する", async () => {
    const thread = new PlanFakeThread();
    thread.nextTurnId = "turn-plan";
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
    });
    await expect(controller.startTurn({
      session: "work", threadId: "thread-1", cwd: "/tmp/work",
      text: "計画して", clientUserMessageId: "client-plan", collaborationMode: "plan",
    })).resolves.toBe("turn-plan");
    expect(thread.planStarts).toEqual([{ text: "計画して", collaborationMode: "plan" }]);
    openOptions?.onNotification?.({ method: "item/completed", params: { threadId: "thread-1", item: {
      id: "turn-plan-plan", type: "plan", text: "- README を作る\n- 1 文だけにする\n",
    } } });
    expect(chats.map((event) => event.payload)).toContainEqual({
      type: "chat_output", v: 1, streamId: "codex-plan-turn-plan-plan", role: "assistant",
      text: "- README を作る\n- 1 文だけにする", eof: true,
    });
    // turn 完了後の未指定は従来どおり null（thread の現状のまま）で新規 turn を開始する。
    openOptions?.onNotification?.({ method: "turn/completed", params: {
      threadId: "thread-1", turn: { id: "turn-plan", status: "completed" },
    } });
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "続けて" });
    expect(thread.planStarts.at(-1)).toEqual({ text: "続けて", collaborationMode: null });
  });

  test("thread/goal/updated を onGoal と 🎯 注記へ写像し、進捗だけの更新では注記を繰り返さない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { payload: unknown }[] = [];
    const goals: (CodexGoalInfo | null)[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
      onGoal: (_session, goal) => goals.push(goal),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const goal = {
      threadId: "thread-1", objective: "テストを緑にする", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    openOptions?.onNotification?.({ method: "thread/goal/updated", params: { threadId: "thread-1", turnId: null, goal } });
    expect(controller.hasActiveGoal("work")).toBe(true);
    openOptions?.onNotification?.({ method: "thread/goal/updated", params: {
      threadId: "thread-1", turnId: "t", goal: { ...goal, tokensUsed: 500, timeUsedSeconds: 30, updatedAt: 2 },
    } });
    openOptions?.onNotification?.({ method: "thread/goal/updated", params: {
      threadId: "thread-1", turnId: "t", goal: { ...goal, status: "complete", updatedAt: 3 },
    } });
    openOptions?.onNotification?.({ method: "thread/goal/cleared", params: { threadId: "thread-1" } });
    // 別 thread の目標は無視する。
    openOptions?.onNotification?.({ method: "thread/goal/updated", params: { threadId: "thread-other", goal } });
    // 先頭の null は購読確立時の現在値配信（目標なし）。以後は通知ごとに配る。
    expect(goals.map((value) => value?.status ?? null)).toEqual([null, "active", "active", "complete", null]);
    expect(controller.hasActiveGoal("work")).toBe(false);
    const notices = chats
      .map((event) => event.payload as ControlMessage)
      .filter((payload): payload is Extract<ControlMessage, { type: "chat_output" }> =>
        payload.type === "chat_output" && payload.role === "system");
    expect(notices.map((notice) => notice.text)).toEqual([
      "🎯 目標（追求中）: テストを緑にする",
      "🎯 目標（達成）: テストを緑にする",
      "🎯 目標を解除しました",
    ]);
  });

  test("turn/completed の中断・失敗を注記にし、予算到達で止まった turn と別 thread の中断は出さない", async () => {
    const thread = new FakeThread();
    let openOptions: CodexAppServerThreadOptions | null = null;
    const chats: { itemId: string; payload: unknown }[] = [];
    const processing: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onChatItem: (event) => chats.push(event),
      onProcessing: (_session, state) => processing.push(state),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const notify = (method: string, params: Record<string, unknown>): void => {
      openOptions?.onNotification?.({ method, params });
    };

    // 利用者の停止。
    notify("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    notify("turn/completed", {
      threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [], error: null },
    });
    // 目標のトークン予算に到達: goal の更新（budgetLimited + turnId）に続いて interrupted で終わる。
    notify("turn/started", { threadId: "thread-1", turn: { id: "turn-2" } });
    notify("thread/goal/updated", { threadId: "thread-1", turnId: "turn-2", goal: {
      threadId: "thread-1", objective: "テストを緑にする", status: "budgetLimited", tokenBudget: 1000,
      tokensUsed: 1000, timeUsedSeconds: 60, createdAt: 1, updatedAt: 2,
    } });
    notify("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "interrupted", items: [] } });
    // サブエージェント（別 thread）の中断はこの会話の注記にしない。
    notify("turn/completed", { threadId: "thread-child", turn: { id: "turn-child", status: "interrupted" } });
    // 失敗（自動圧縮が混雑で失敗した実例）。
    notify("turn/started", { threadId: "thread-1", turn: { id: "turn-3" } });
    notify("turn/completed", { threadId: "thread-1", turn: {
      id: "turn-3", status: "failed", items: [],
      error: {
        message: "Error running remote compact task: Selected model is at capacity. Please try a different model.",
        codexErrorInfo: "serverOverloaded", additionalDetails: null,
      },
    } });

    const notices = chats
      .map((event) => event.payload as ControlMessage)
      .filter((payload): payload is Extract<ControlMessage, { type: "chat_output" }> =>
        payload.type === "chat_output" && payload.role === "system");
    expect(notices.map((notice) => notice.text)).toEqual([
      "⏹️ 中断しました",
      "🎯 目標（トークン予算に到達）: テストを緑にする",
      "❌ Codex エラー: Error running remote compact task: Selected model is at capacity. Please try a different model.",
    ]);
    expect(processing.filter((state) => state === "done")).toHaveLength(3);
  });

  test("goal() は thread の goalGet / goalSet / goalClear を呼び、結果を onGoal と hasActiveGoal へ反映する", async () => {
    const calls: unknown[] = [];
    const goal = {
      threadId: "thread-1", objective: "ベンチ整備", status: "active", tokenBudget: 1000,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const thread = Object.assign(new FakeThread(), {
      goalGet: async (): Promise<CodexGoalInfo | null> => { calls.push("get"); return null; },
      goalSet: async (params: unknown): Promise<CodexGoalInfo> => { calls.push(["set", params]); return goal; },
      goalClear: async (): Promise<boolean> => { calls.push("clear"); return true; },
    });
    const goals: (CodexGoalInfo | null)[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onGoal: (_session, value) => goals.push(value),
    });
    const base = { session: "work", threadId: "thread-1", cwd: "/tmp/work" } as const;
    await expect(controller.goal({ ...base, action: "get" })).resolves.toEqual({ goal: null });
    await expect(controller.goal({
      ...base, action: "set", objective: "ベンチ整備", status: "active", tokenBudget: 1000,
    })).resolves.toEqual({ goal });
    expect(controller.hasActiveGoal("work")).toBe(true);
    await expect(controller.goal({ ...base, action: "clear" })).resolves.toEqual({ goal: null, cleared: true });
    expect(controller.hasActiveGoal("work")).toBe(false);
    // open 直後の自動読み取り（get）+ 明示 get + set + clear。
    expect(calls).toEqual([
      "get", "get", ["set", { objective: "ベンチ整備", status: "active", tokenBudget: 1000 }], "clear",
    ]);
    expect(goals).toEqual([null, goal, null]);
  });

  test("thread/settings/updated の collaborationMode を onCollaborationMode と thread.noteThreadSettings へ渡す", async () => {
    const noted: Record<string, unknown>[] = [];
    const thread = Object.assign(new FakeThread(), {
      noteThreadSettings: (settings: Record<string, unknown>): void => { noted.push(settings); },
    });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const modes: string[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (options) => { openOptions = options; return thread; } },
      onCollaborationMode: (session, mode) => modes.push(`${session}:${mode}`),
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: { threadId: "thread-1",
      threadSettings: {
        model: "gpt-6-astra", effort: "low", collaborationMode: { mode: "plan", settings: { model: "gpt-6-astra" } },
      } } });
    // 子 thread の設定は親に混ぜない。
    openOptions?.onNotification?.({ method: "thread/settings/updated", params: { threadId: "thread-child",
      threadSettings: { model: "gpt-5.6-luna", collaborationMode: { mode: "default" } } } });
    expect(modes).toEqual(["work:plan"]);
    expect(noted).toHaveLength(1);
    expect(noted[0]).toMatchObject({ effort: "low" });
  });
});

describe("CodexNativeTurnController plan mode（実行中 turn への送信）", () => {
  test("plan turn が実行中に default を送ると steer になり、mode 未反映の注記を出す（新規 turn は開始しない）", async () => {
    const thread = Object.assign(new PlanFakeThread(), { collaborationMode: "plan" as const });
    thread.nextTurnId = "turn-plan";
    const chats: { payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onChatItem: (event) => chats.push(event),
    });
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work",
      text: "計画して", clientUserMessageId: "c1", collaborationMode: "plan" });
    // turn/completed が来る前に「実装して」（default）を送る = plan item 直後の操作。
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work",
      text: "実装して", clientUserMessageId: "c2", collaborationMode: "default" });
    expect(thread.planStarts).toHaveLength(1);
    expect(thread.steers.map((s) => s.text)).toEqual(["実装して"]);
    const notices = chats
      .map((event) => event.payload as ControlMessage)
      .filter((payload): payload is Extract<ControlMessage, { type: "chat_output" }> =>
        payload.type === "chat_output" && payload.role === "system");
    expect(notices.map((n) => n.text)).toEqual([
      "⚠️ 実行中の turn には通常モードを反映できません。今の応答が終わってからの送信で切り替わります。",
    ]);
    // 同じ mode の steer（plan のまま追加指示）は注記しない。
    await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work",
      text: "もう少し詳しく", clientUserMessageId: "c3", collaborationMode: "plan" });
    const noticesAfter = chats
      .map((event) => event.payload as ControlMessage)
      .filter((payload) => payload.type === "chat_output" && payload.role === "system");
    expect(noticesAfter).toHaveLength(1);
  });

  test("subscribeSession は既存 thread の再購読でも目標の現在値と collaboration mode を返す", async () => {
    const goal = {
      threadId: "thread-1", objective: "ベンチ整備", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const thread = Object.assign(new FakeThread(), {
      goalGet: async (): Promise<CodexGoalInfo | null> => goal,
      collaborationMode: "plan" as const,
    });
    const goals: (CodexGoalInfo | null)[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => thread },
      onGoal: (_session, value) => goals.push(value),
    });
    const first = await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    const second = await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(first.collaborationMode).toBe("plan");
    expect(second.collaborationMode).toBe("plan");
    // 初回読み取り（notice 無し）+ 購読ごとに現在値を配る = 2 回。
    expect(goals).toEqual([goal, goal]);
    expect(controller.hasActiveGoal("work")).toBe(true);
  });
});


describe("CodexNativeTurnController threadFor の同時呼び出し / plan 前設定の引き継ぎ", () => {
  test("購読と目標 get が同時に来ても openThread は 1 回で、同じ OpenThread を共有する", async () => {
    let openCount = 0;
    const goal = {
      threadId: "thread-1", objective: "ベンチ整備", status: "active",
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const thread = Object.assign(new FakeThread(), {
      goalGet: async (): Promise<CodexGoalInfo | null> => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return goal;
      },
    });
    const goals: (CodexGoalInfo | null)[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => { openCount += 1; return thread; } },
      onGoal: (_session, value) => goals.push(value),
    });
    const [snapshot, result] = await Promise.all([
      controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }),
      controller.goal({ session: "work", threadId: "thread-1", cwd: "/tmp/work", action: "get" }),
    ]);
    expect(openCount).toBe(1);
    expect(snapshot.liveSubscribed).toBe(true);
    expect(result.goal).toEqual(goal);
    // 購読は読み込み済みの現在値（null ではなく goal）を配る。
    expect(goals.every((value) => value !== null)).toBe(true);
    expect(thread.closed).toBe(0);
  });

  test("plan 直前の設定は接続を畳んで作り直しても引き継がれる", async () => {
    const seeds: unknown[] = [];
    const makeThread = (): FakeThread => Object.assign(new FakeThread(), {
      planRestoreSnapshot: { model: "gpt-6-astra", effort: "high" },
      seedPlanRestoreSnapshot: (snapshot: unknown): void => { seeds.push(snapshot); },
    });
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => makeThread() },
    });
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    controller.closeSession("work");
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(seeds).toEqual([{ model: "gpt-6-astra", effort: "high" }]);
  });
});

describe("CodexNativeTurnController threadFor（3 周目: 別 threadId の競合 / 開始中の close）", () => {
  test("同じ session に別 threadId の open が重なっても、同じ threadId の open は 1 回で孤児接続を残さない", async () => {
    const opened: FakeThread[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const thread = new FakeThread();
        opened.push(thread);
        return thread;
      } },
    });
    await Promise.all([
      controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }),
      controller.subscribeSession({ session: "work", threadId: "thread-2", cwd: "/tmp/work" }),
      controller.subscribeSession({ session: "work", threadId: "thread-2", cwd: "/tmp/work" }),
    ]);
    // thread-1 と thread-2 の 2 回だけ開き、閉じられなかった接続は最後の 1 本だけ。
    expect(opened).toHaveLength(2);
    expect(opened.filter((thread) => thread.closed === 0)).toHaveLength(1);
  });

  test("開始中に closeSession されたら、開き終わった時点で畳む", async () => {
    const thread = new FakeThread();
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return thread;
      } },
    });
    const subscribing = controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    controller.closeSession("work");
    await subscribing;
    expect(thread.closed).toBe(1);
    expect(controller.hasActiveGoal("work")).toBe(false);
    // 次の open は普通に開ける（close 要求が残らない）。
    const again = new FakeThread();
    const controller2 = controller as unknown as { appServer: { openThread: () => Promise<FakeThread> } };
    controller2.appServer.openThread = async () => again;
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(again.closed).toBe(0);
  });

  test("open 失敗の後は次の呼び出しで開き直せる", async () => {
    let attempts = 0;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("boom");
        return new FakeThread();
      } },
    });
    await expect(controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }))
      .rejects.toThrow("boom");
    await expect(controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }))
      .resolves.toMatchObject({ liveSubscribed: true });
    expect(attempts).toBe(2);
  });
});

describe("CodexNativeTurnController threadFor（4 周目 should-fix）", () => {
  test("同じ thread の open 失敗は待ち手にも同じエラーで伝え、順番に開き直さない", async () => {
    let attempts = 0;
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        attempts += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("boom");
      } },
    });
    const results = await Promise.allSettled([
      controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" }),
      controller.goal({ session: "work", threadId: "thread-1", cwd: "/tmp/work", action: "get" }),
      controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" }),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(attempts).toBe(1);
  });

  test("開始中に close 要求で畳まれても、turn 開始は生きた接続で行う（購読は畳まれたまま返す）", async () => {
    const threads: FakeThread[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const thread = new FakeThread();
        threads.push(thread);
        return thread;
      } },
    });
    const starting = controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" });
    controller.closeSession("work");
    await expect(starting).resolves.toBe("turn-1");
    expect(threads).toHaveLength(2);
    expect(threads[0]!.closed).toBe(1);
    expect(threads[1]!.starts.map((start) => start.text)).toEqual(["run"]);
    expect(threads[1]!.closed).toBe(0);
  });

  test("開くたびに閉じられ続けたら、際限なく開き直さずに失敗を返す（tailii-host chat の Codex 送信で再現）", async () => {
    let opens = 0;
    let controller: CodexNativeTurnController;
    controller = new CodexNativeTurnController({
      appServer: { openThread: async () => {
        opens += 1;
        // 開き終わる前に閉じる要求が来る（目標の読み取りから hub が idle と見て畳む状況の再現）。
        queueMicrotask(() => controller.closeSession("work"));
        await new Promise((resolve) => setTimeout(resolve, 1));
        return new FakeThread();
      } },
    });
    await expect(controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" }))
      .rejects.toThrow(/直後に閉じられました/);
    // turn を始める前の失敗は「届いていないと確か」の型で返す（hub が配送不明にしない）。
    await expect(controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "run" }))
      .rejects.toBeInstanceOf(CodexTurnNotStartedError);
    expect(opens).toBe(8);
  });

  test("進行中 items は fileChange のみ保持し、item/completed と turn/completed で破棄する", async () => {
    let openOptions: CodexAppServerThreadOptions | null = null;
    const approvals: CodexNativeApproval[] = [];
    const controller = new CodexNativeTurnController({
      appServer: {
        openThread: async (options) => {
          openOptions = options;
          return new FakeThread();
        },
      },
      approvalBroker: async (approval) => {
        approvals.push(approval);
        return "allow";
      },
    });
    await controller.startTurn({
      session: "work",
      threadId: "thread-1",
      cwd: "/tmp/work",
      text: "edit",
    });

    const openItems = (controller as unknown as {
      open: Map<string, { items: Map<string, Record<string, unknown>> }>;
    }).open.get("work")!.items;

    openOptions!.onNotification?.({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1" } },
    });
    openOptions!.onNotification?.({
      method: "item/started",
      params: { threadId: "thread-1", item: { id: "msg-1", type: "agentMessage", text: "hi" } },
    });
    openOptions!.onNotification?.({
      method: "item/started",
      params: { threadId: "thread-1", item: { id: "cmd-1", type: "commandExecution", command: "ls" } },
    });
    expect(openItems.size).toBe(0);

    openOptions!.onNotification?.({
      method: "item/started",
      params: {
        threadId: "thread-1",
        item: {
          id: "fc-1",
          type: "fileChange",
          status: "inProgress",
          changes: [{ path: "src/a.ts", kind: { type: "update" } }],
        },
      },
    });
    expect(openItems.size).toBe(1);

    const decision = await openOptions!.onServerRequest?.({
      id: 1,
      method: "item/fileChange/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "fc-1", cwd: "/tmp/work" },
    });
    expect(decision).toEqual({ decision: "accept" });
    expect(approvals[0]?.summary).toBe("ファイル変更: src/a.ts");

    openOptions!.onNotification?.({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        item: {
          id: "fc-1",
          type: "fileChange",
          status: "completed",
          changes: [{ path: "src/a.ts", kind: { type: "update" } }],
        },
      },
    });
    expect(openItems.size).toBe(0);

    // item/completed が届かないまま turn/completed が来ても残りを持たない。
    openOptions!.onNotification?.({
      method: "item/started",
      params: {
        threadId: "thread-1",
        item: { id: "fc-2", type: "fileChange", status: "inProgress", changes: [{ path: "src/b.ts" }] },
      },
    });
    expect(openItems.size).toBe(1);
    openOptions!.onNotification?.({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    });
    expect(openItems.size).toBe(0);

    // reconcileCompletedTurn でも root の fileChange だけを片付け、子 thread の進行中 item は残す。
    openOptions!.onNotification?.({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-2" } },
    });
    openOptions!.onNotification?.({
      method: "item/started",
      params: {
        threadId: "thread-1",
        item: { id: "fc-3", type: "fileChange", status: "inProgress", changes: [{ path: "src/c.ts" }] },
      },
    });
    openOptions!.onNotification?.({
      method: "item/started",
      params: {
        threadId: "child-thread-1",
        item: { id: "fc-child", type: "fileChange", status: "inProgress", changes: [{ path: "src/child.ts" }] },
      },
    });
    expect(openItems.size).toBe(2);
    expect(controller.reconcileCompletedTurn("work", "turn-2")).toBe(true);
    expect([...openItems.keys()]).toEqual(["fc-child"]);

    // 子 thread 自身の turn/completed で子側の残りも片付く。
    openOptions!.onNotification?.({
      method: "turn/completed",
      params: { threadId: "child-thread-1", turn: { id: "child-turn-1", status: "completed" } },
    });
    expect(openItems.size).toBe(0);

    controller.close();
  });
});
