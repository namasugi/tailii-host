import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { ChatInjectionDeferredError, opsComposerMode, opsComposerModeMatches } from "../src/backend/tmux.js";
import { apiAgentConfigDigest } from "../src/apiAgent/config.js";
import { utteranceDigest } from "../src/hub/chatDeliveryLog.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { createOpsChatApprovalReopen, createOpsChatHandler } from "../src/ops/chat.js";
import { readOpsClaudeTurn, readOpsCodexActiveTurn, readOpsCodexTurn, type OpsChatAnchor } from "../src/ops/chatProgress.js";
import { OPS_ANY_PERMISSION_MODE, opsTerminalPromptSafe } from "../src/ops/chatSafety.js";
import { OpsLedger } from "../src/ops/ledger.js";
import type { ApiAgentConfig } from "../src/protocol/messages.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const mockedEngine = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("../src/tasks/conversation.js", async (original) => ({
  ...await original<typeof import("../src/tasks/conversation.js")>(),
  connectTaskEngine: async () => mockedEngine,
}));

const session = "s-ops-test";
const conversationId = "56a2fd29-1f16-422b-97d8-59982442a670";
const clientMessageId = "ops-" + "1".repeat(64);
const startedAt = 1_720_000_000_000;
const text = "同じ本文";
const timestamp = (delta: number): string => new Date(startedAt + delta).toISOString();
const user = (delta: number, uuid: string, content = text) => ({
  type: "user", timestamp: timestamp(delta), uuid, message: { role: "user", content },
});
const assistant = (delta: number, content: string) => ({
  type: "assistant", timestamp: timestamp(delta), message: { role: "assistant", content },
});
const rows = (file: string, ...records: unknown[]): void => {
  fs.appendFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
};

function makeAnchor(cwd: string): OpsChatAnchor {
  return { session, conversationId, cwd, clientMessageId, agent: "claude", route: "terminal", boot: "test",
    startedAt, textHash: utteranceDigest(text) };
}

describe("承認なしの実行設定を許可しているときのオート", () => {
  test("端末の入力欄はオートでも送れるのは許可しているときだけ", () => {
    const acceptEdits = fs.readFileSync(new URL("./fixtures/pane/accept-edits.ansi", import.meta.url), "utf8");
    const auto = acceptEdits.replace("accept edits on", "auto mode on");
    expect(opsComposerMode(auto)).toBe("auto");
    expect(opsComposerModeMatches(auto)).toBe(false);
    expect(opsComposerModeMatches(auto, "acceptEdits")).toBe(false);
    expect(opsComposerModeMatches(auto, OPS_ANY_PERMISSION_MODE)).toBe(true);
    expect(opsComposerModeMatches(acceptEdits, OPS_ANY_PERMISSION_MODE)).toBe(true);
    const dialog = fs.readFileSync(new URL("./fixtures/pane/approval-dialog.ansi", import.meta.url), "utf8");
    expect(opsComposerModeMatches(dialog, OPS_ANY_PERMISSION_MODE)).toBe(false);
  });

  test.each(["claude", "codex"] as const)("%s の新しい会話はオンの間だけオートで始め、送信にも許可を渡す", async (agent) => {
    const cwd = makeTempDir(`ops-auto-${agent}`);
    let allowed = false;
    mockedEngine.request.mockReset().mockImplementation(async (request: Record<string, unknown>) => ({
      type: "session_list_response", adoptedName: request.name, sessions: [{ name: request.name, providerSessionId: conversationId }],
    }));
    const submit = vi.fn(async () => ({ status: "accepted" }));
    const handler = createOpsChatHandler({ submitOpsChat: submit } as unknown as SessionHub, () => allowed);
    const args = { cwd, agent, permissionMode: "auto", text };
    expect(await handler("chat.new", args, "auto-off")).toMatchObject({ status: "invalid_state",
      reason: expect.stringContaining("承認なしの実行設定を許可") });
    allowed = true;
    const plan = await handler("chat.new", args, "auto-on");
    expect(plan).toHaveProperty("apply");
    expect(await (plan as { apply: () => Promise<unknown> }).apply()).toMatchObject({ status: "accepted" });
    expect(mockedEngine.request).toHaveBeenCalledWith(expect.objectContaining({ type: "session_start",
      ...(agent === "claude" ? { permissionMode: "auto" } : {}) }), expect.any(Function), expect.any(Number));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ conversationId }), expect.any(String),
      agent === "codex" ? expect.objectContaining({ approvalPolicy: "never" }) : undefined, undefined,
      agent === "claude" ? OPS_ANY_PERMISSION_MODE : undefined, true);
  });
});

describe("承認なしの実行設定の許可と、既存の会話への送信", () => {
  function sendHarness(agent: "claude" | "codex", switchOn: boolean) {
    const cwd = makeTempDir(`ops-send-${agent}`);
    mockedEngine.request.mockReset().mockImplementation(async (request: Record<string, unknown>) => ({
      type: "claude_session_list_response", id: request.id, liveSessionsResolved: true,
      claudeSessions: [{ sessionId: conversationId, agent, cwd, liveSessionName: session, title: "会話", updatedAtMs: 1 }],
    }));
    const submit = vi.fn(async () => ({ status: "accepted" }));
    const hub = { submitOpsChat: submit, opsChatRuntime: () => "runtime" } as unknown as SessionHub;
    const handler = createOpsChatHandler(hub, () => switchOn);
    const run = async (permissionMode?: string) => {
      const plan = await handler("chat.send", { conversationId, text, ...(permissionMode !== undefined ? { permissionMode } : {}) }, "send");
      return "apply" in plan ? (plan as { apply: () => Promise<unknown> }).apply() : plan;
    };
    return { run, submit };
  }

  test("Claude はオンの間だけオートの会話にも送れ、会話の許可モードは送信では変えない", async () => {
    const on = sendHarness("claude", true);
    expect(await on.run()).toMatchObject({ status: "accepted" });
    expect(on.submit).toHaveBeenCalledWith(expect.anything(), expect.any(String), undefined, undefined, OPS_ANY_PERMISSION_MODE, false);
    expect(await on.run("auto")).toMatchObject({ status: "invalid_arguments", reason: expect.stringContaining("set-mode") });
    const off = sendHarness("claude", false);
    expect(await off.run()).toMatchObject({ status: "accepted" });
    expect(off.submit).toHaveBeenCalledWith(expect.anything(), expect.any(String), undefined, undefined, undefined, false);
  });

  test("Codex はオートだけ強制を外し、モードの省略と通常のモードの明示は安全な設定へ寄せる", async () => {
    expect(await sendHarness("codex", false).run("auto")).toMatchObject({ status: "invalid_state",
      reason: expect.stringContaining("承認なしの実行設定を許可") });
    const cases = [["auto", true, "never"], [undefined, false, undefined], ["default", false, "untrusted"], ["plan", false, "on-request"]] as const;
    for (const [mode, bypass, policy] of cases) {
      const h = sendHarness("codex", true);
      expect(await h.run(mode)).toMatchObject({ status: "accepted" });
      expect(h.submit).toHaveBeenCalledWith(expect.anything(), text,
        policy === undefined ? undefined : expect.objectContaining({ approvalPolicy: policy }), undefined, undefined, bypass);
    }
    // Codex のオートは旧 chat と同じく、作業フォルダの中だけ書ける sandbox で送る。
    const auto = sendHarness("codex", true);
    await auto.run("auto");
    expect(auto.submit).toHaveBeenCalledWith(expect.anything(), text, expect.objectContaining({ approvalPolicy: "never", sandbox: "workspace-write" }),
      undefined, undefined, true);
    const off = sendHarness("codex", false);
    expect(await off.run()).toMatchObject({ status: "accepted" });
    expect(off.submit).toHaveBeenCalledWith(expect.anything(), text, undefined, undefined, undefined, false);
  });

  test("オンでも通常のモードで始める新しい Claude の会話は、そのモードを確かめて送る", async () => {
    const cwd = makeTempDir("ops-new-default");
    mockedEngine.request.mockReset().mockImplementation(async (request: Record<string, unknown>) => ({
      type: "session_list_response", adoptedName: request.name, sessions: [{ name: request.name, providerSessionId: conversationId }],
    }));
    const submit = vi.fn(async () => ({ status: "accepted" }));
    const handler = createOpsChatHandler({ submitOpsChat: submit } as unknown as SessionHub, () => true);
    const plan = await handler("chat.new", { cwd, agent: "claude", permissionMode: "plan", text }, "new-plan");
    await (plan as { apply: () => Promise<unknown> }).apply();
    expect(submit).toHaveBeenCalledWith(expect.anything(), expect.any(String), undefined, undefined, "plan", false);
  });
});

describe("承認付き API 作業", () => {
  const config: ApiAgentConfig = { model: "claude-sonnet-5-5", permissionMode: "default",
    budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 } };
  const initialState = { runtime: "runtime", revision: "revision", configDigest: apiAgentConfigDigest(config),
    idle: true, mode: config.permissionMode, model: config.model, budget: config.budget };
  const uid = process.getuid!();

  test("初回の発話は承認後だけ起動し、保存済みの設定と送信受付を使う", async () => {
    const cwd = makeTempDir("ops-approved-chat-new");
    mockedEngine.request.mockReset().mockImplementation(async (request: Record<string, unknown>) => ({
      type: "session_list_response", adoptedName: request.name, sessions: [{ name: request.name, providerSessionId: conversationId }],
    }));
    const submit = vi.fn(async (_receipt, _text, _state, unchanged: () => boolean) => {
      expect(unchanged()).toBe(true);
      return { status: "accepted" };
    });
    const hub = { opsApiApprovalState: () => initialState, submitApprovedOpsApiChat: submit } as unknown as SessionHub;
    const ledger = new OpsLedger(makeTempDir("ops-approved-ledger"), async () => ({ status: "turn_completed", reply: "private" }),
      async () => undefined, Date.now, { hasApprover: () => true, reopen: createOpsChatApprovalReopen(hub) });
    const args = { cwd, agent: "api", permissionMode: "auto", text };
    const handler = createOpsChatHandler(hub);
    expect(await ledger.execute(uid, "chat.new", args, "new-api", handler)).toMatchObject({ status: "approval_required" });
    expect(mockedEngine.request).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    const approval = ledger.getApproval("new-api")!;
    ledger.decideApproval(approval.requestId, approval.digest, approval.expiresAt, "allow");
    await Promise.all(ledger.pendingWork());
    expect(mockedEngine.request).toHaveBeenCalledTimes(1);
    expect(mockedEngine.request).toHaveBeenCalledWith(expect.objectContaining({
      type: "session_start", executionRoute: "api", apiAgent: config,
    }), expect.any(Function), expect.any(Number));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ conversationId }), text, initialState, expect.any(Function));
    expect(ledger.getApproval("new-api")?.status).toBe("accepted");
    expect(await ledger.status(uid, "new-api")).toEqual({ status: "turn_completed", reply: "private" });
    expect(ledger.getApproval("new-api")).toMatchObject({ status: "turn_completed", result: { status: "turn_completed" } });
    expect(ledger.getApproval("new-api")?.result).not.toHaveProperty("reply");
    expect(await ledger.execute(uid, "chat.new", args, "new-api", handler)).toMatchObject({ status: "accepted" });
    expect(mockedEngine.request).toHaveBeenCalledTimes(1);
  });

  test("実行中は ID を受け付けず、受付後に設定ファイルが差し替わると発話しない", async () => {
    const cwd = makeTempDir("ops-approved-chat-send");
    const local = path.join(cwd, ".claude");
    fs.mkdirSync(local);
    const configPath = path.join(local, "settings.json");
    fs.writeFileSync(configPath, "{}");
    mockedEngine.request.mockReset().mockResolvedValue({
      type: "claude_session_list_response", liveSessionsResolved: true, claudeSessions: [{
        sessionId: conversationId, liveSessionName: session, executionRoute: "api", cwd,
      }],
    });
    let idle = false;
    const submit = vi.fn();
    const hub = { opsApiApprovalState: () => ({ ...initialState, idle }), submitApprovedOpsApiChat: submit } as unknown as SessionHub;
    const ledger = new OpsLedger(makeTempDir("ops-approved-ledger"), async () => ({ status: "turn_completed" }),
      async () => undefined, Date.now, { hasApprover: () => true, reopen: createOpsChatApprovalReopen(hub) });
    const args = { conversationId, permissionMode: "auto", text };
    const handler = createOpsChatHandler(hub);
    expect(await ledger.execute(uid, "chat.send", args, "send-api", handler)).toMatchObject({ status: "busy" });
    expect(await ledger.status(uid, "send-api")).toEqual({ status: "not_found" });
    idle = true;
    expect(await ledger.execute(uid, "chat.send", args, "send-api", handler)).toMatchObject({ status: "approval_required" });
    fs.renameSync(configPath, configPath + ".before");
    fs.writeFileSync(configPath, "{}");
    const approval = ledger.getApproval("send-api")!;
    ledger.decideApproval(approval.requestId, approval.digest, approval.expiresAt, "allow");
    await Promise.all(ledger.pendingWork());
    expect(await ledger.status(uid, "send-api")).toMatchObject({ status: "target_changed" });
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("通常 CLI の会話", () => {
  test("制御入力とキーバインドを拒否し、通常の本文に含まれるコマンド名は保つ", () => {
    for (const text of [" /model", "\u200b/model", "!echo x", "hello\u001b", "abc\u0003", "␣\u001b[200~x"]) {
      expect(opsTerminalPromptSafe(text)).toBe(false);
    }
    expect(opsTerminalPromptSafe("操作例は /model です。")).toBe(true);
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/idle.ansi", import.meta.url), "utf8"))).toBe("default");
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/approval-dialog.ansi", import.meta.url), "utf8"))).toBeNull();
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/shell-mode.ansi", import.meta.url), "utf8"))).toBeNull();
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/queued-herdr-2.1.327.ansi", import.meta.url), "utf8"))).toBeNull();
  });

  test("同じ発話が次のターンで再度送られても、依頼ごとの返答を分ける", () => {
    const cwd = makeTempDir("ops-chat-transcript");
    const file = path.join(cwd, "chat.jsonl");
    rows(file, user(1, "first"), assistant(10, "最初の返答"),
      { type: "system", subtype: "turn_duration", timestamp: timestamp(11) },
      user(20, "second"), assistant(21, "次の返答"));
    expect(readOpsClaudeTurn(file, makeAnchor(cwd))).toMatchObject({ turnId: "first", reply: "最初の返答", outcome: "completed" });
    expect(readOpsClaudeTurn(file, { ...makeAnchor(cwd), startedAt: startedAt + 19 })).toMatchObject({ turnId: "second", reply: "次の返答" });
    expect(readOpsClaudeTurn(file, { ...makeAnchor(cwd), textHash: utteranceDigest("別の本文") })).toMatchObject({ reply: null, superseded: true });
  });

  test("Codex の返答と中断は同じ turn_id に結び付ける", () => {
    const cwd = makeTempDir("ops-chat-rollout");
    const file = path.join(cwd, "rollout.jsonl");
    const event = (delta: number, payload: unknown) => ({ type: "event_msg", timestamp: timestamp(delta), payload });
    rows(file, event(1, { type: "task_started", turn_id: "one" }),
      event(2, { type: "item_completed", turn_id: "one", item: { type: "UserMessage", client_id: clientMessageId } }),
      event(3, { type: "agent_message", turn_id: "one", message: "ひとつ目" }),
      event(4, { type: "turn_aborted", turn_id: "one" }),
      event(5, { type: "task_started", turn_id: "two" }),
      event(6, { type: "agent_message", turn_id: "two", message: "ふたつ目" }));
    expect(readOpsCodexActiveTurn(file)).toBe("two");
    expect(readOpsCodexTurn(file, { ...makeAnchor(cwd), agent: "codex" }))
      .toMatchObject({ turnId: "one", reply: "ひとつ目", outcome: "interrupted" });
  });

  test("確定した返答は会話ログが消えても依頼 ID から読める", async () => {
    const cwd = makeTempDir("ops-chat-reply");
    const transcript = path.join(cwd, "chat.jsonl");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: session, cwd, claudeSessionId: conversationId, createdAt: 1 });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("ops-chat-heartbeat"), metadataStore, timeoutSeconds: 1_800,
      nowMs: () => startedAt, transcriptPathFor: () => transcript,
      chatInjector: async (_text, _session, context) => context.opsBeforeSubmit?.(),
    });
    const receipt = await hub.submitOpsChat(makeAnchor(cwd), text, undefined);
    expect(receipt.status).toBe("accepted");
    rows(transcript, user(1, "prompt"), assistant(20, "照合した返答"));
    hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit",
      atMs: startedAt + 2, promptDigest: utteranceDigest(text) });
    hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: startedAt + 21 });
    fs.unlinkSync(transcript);
    expect(await hub.opsChatStatus(receipt)).toMatchObject({ status: "turn_completed", turnId: "prompt", reply: "照合した返答" });
    hub.close();
  });

  test("事前照合後に次のターンが始まったら中断キーを送らない", async () => {
    const cwd = makeTempDir("ops-chat-interrupt");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: session, cwd, claudeSessionId: conversationId, createdAt: 1 });
    const sent = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("ops-interrupt-heartbeat"), metadataStore, timeoutSeconds: 1_800,
      opsTerminalInterrupt: async (_session, valid) => {
        hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: startedAt + 2 });
        hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit", atMs: startedAt + 3 });
        if (!valid()) throw new ChatInjectionDeferredError();
        sent();
      },
    });
    hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit", atMs: startedAt + 1 });
    const turn = hub.opsInterruptTarget(session, conversationId);
    expect(await turn?.apply()).toMatchObject({ status: "target_changed" });
    expect(sent).not.toHaveBeenCalled();
    hub.close();
  });
});
