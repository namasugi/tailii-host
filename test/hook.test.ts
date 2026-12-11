// hook.test.ts — Hook (PreToolUse 承認ゲート) テスト
// Swift 版 HookTests / HookTimeoutOrderingTests / HookRetryConnectTests の移植。
//
// hook は「クライアント」なので、テストは「偽 broker / iPhone」リスナ（サーバ）を立て、
// 細工した PreToolUse JSON を stdinData として runHookCore に渡し、
// allow / deny / 無応答 / 切断 / connect 失敗 / 不正行 / retry-connect を網羅する。

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type * as net from "node:net";
import {
  HOOK_INTERNAL_DEADLINE_SECONDS,
  approvalNotification,
  autoAllowReasonForMode,
  planTitleOf,
  PLAN_APPROVAL_WAIT_MS,
  defersToClaudeForMode,
  isInternalForkHook,
  runHookCore,
  type ApprovalPushRequest,
  type RunHookOptions,
} from "../src/approval/hook.js";
import { listPendingApprovals, pendingPlanApprovalId, takeApprovalResult, writeApprovalDecision } from "../src/approval/approvalMailbox.js";
import { takePreToolUse, watchExternalApproval } from "../src/approval/permissionRequest.js";
import {
  HOOK_EXTERNAL_TIMEOUT_SECONDS,
  PERMISSION_REQUEST_HOOK_TIMEOUT_SECONDS,
  claudeHookLaunchSettings,
  removeCodexHookSettings,
} from "../src/commands/hookSettings.js";
import { decodeControlMessage, type ControlMessage } from "../src/protocol.js";
import { readHeartbeat } from "../src/sessions/heartbeat.js";
import { startEngineRelaySocket, type EngineRelayMessage } from "../src/hub/engineRelaySocket.js";
import { botCliTokenEnv } from "../src/tailiiBot/runtime.js";
import { mainScope, tailiiBots } from "../src/tailiiBot/store.js";
import {
  SocketLineReader,
  canListenUnixSocket,
  startListener,
  tempSocketPath,
  writeLine,
  type FakeListener,
} from "./socketHelpers.js";

// MARK: - フック入力生成

function bashPreToolUse(command: string, cwd: string, permissionMode?: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: "sess-abc",
      tool_name: "Bash",
      tool_input: { command },
      cwd,
      ...(permissionMode !== undefined ? { permission_mode: permissionMode } : {}),
    }),
  );
}

function writePreToolUse(filePath: string, content: string, cwd: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: "sess-def",
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: filePath, content },
      cwd,
    }),
  );
}

function editPreToolUse(
  filePath: string,
  oldString: string,
  newString: string,
  cwd: string,
  permissionMode?: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: "sess-edit",
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: filePath, old_string: oldString, new_string: newString },
      cwd,
      ...(permissionMode !== undefined ? { permission_mode: permissionMode } : {}),
    }),
  );
}

function askUserQuestionPreToolUse(toolUseId: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: "sess-q",
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_use_id: toolUseId,
      tool_input: {
        questions: [
          {
            question: "どっち?",
            header: "選択",
            multiSelect: false,
            options: [{ label: "A", description: "前者" }],
          },
        ],
      },
      cwd: "/w",
    }),
  );
}

function postToolUse(toolName: string, toolUseId: string, decision: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: "sess-post",
      hook_event_name: "PostToolUse",
      tool_name: toolName,
      tool_use_id: toolUseId,
      tool_input: { command: "echo x" },
      tool_response: { permissionDecision: decision },
    }),
  );
}

/** フック入力へ `agent_id` / `agent_type` を足す（サブエージェント / CLI 内部の複製の再現）。 */
function withAgent(input: Buffer, fields: { agent_id?: string; agent_type?: string }): Buffer {
  return Buffer.from(JSON.stringify({ ...JSON.parse(input.toString("utf8")), ...fields }));
}

// MARK: - 出力パース

function parseDecision(stdout: string): { decision: string; reason?: string } {
  const obj = JSON.parse(stdout) as {
    hookSpecificOutput: {
      hookEventName: string;
      permissionDecision: string;
      permissionDecisionReason?: string;
    };
  };
  expect(obj.hookSpecificOutput.hookEventName).toBe("PreToolUse");
  const out: { decision: string; reason?: string } = {
    decision: obj.hookSpecificOutput.permissionDecision,
  };
  if (obj.hookSpecificOutput.permissionDecisionReason !== undefined) {
    out.reason = obj.hookSpecificOutput.permissionDecisionReason;
  }
  return out;
}

function tempDir(suffix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `hook-${suffix}-`));
}

/** 偽 broker: accept → approval_request を受信して decision を返す。受信 message を返す。 */
async function serveOnce(
  listener: FakeListener,
  respond: (id: string, socket: net.Socket) => void,
): Promise<ControlMessage> {
  const socket = await listener.nextConnection();
  const reader = new SocketLineReader(socket);
  const line = await reader.nextLine();
  const message = decodeControlMessage(line);
  if (message.type !== "approval_request") throw new Error(`approval_request ではない: ${line}`);
  respond(message.id, socket);
  return message;
}

function encodeDecision(id: string, decision: "allow" | "deny", reason?: string): string {
  const payload: Record<string, unknown> = { type: "approval_decision", v: 1, id, decision };
  if (reason !== undefined) payload["reason"] = reason;
  return JSON.stringify(payload);
}

// MARK: - SPY notifier

class SpyNotifier {
  readonly calls: ApprovalPushRequest[] = [];
  readonly notifier = async (request: ApprovalPushRequest): Promise<void> => {
    this.calls.push(request);
  };
}

describe("Hook — PermissionRequest 承認", () => {
  const tool = { session_id: "claude-work", tool_name: "Bash", tool_input: { command: "echo hello" }, cwd: "/work" };
  const input = (event: string, fields: Record<string, unknown> = {}) =>
    Buffer.from(JSON.stringify({ ...tool, hook_event_name: event, ...fields }));
  const roots: string[] = [];
  afterEach(() => {
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(): Omit<RunHookOptions, "stdinData"> & { approvalsBase: string; session: string } {
    const dir = tempDir("permission-request");
    roots.push(dir);
    return {
      approvalsBase: dir, session: "cs-work", socketPath: null, deadlineSeconds: 4,
      usePermissionRequest: true, engineRelaySocketPath: null, approvalsPollMs: 10,
      // プランの承認のフックは決着まで居残る。テストでは短い上限で印を残して返す。
      planApprovalWaitMs: 50, planApprovalPollMs: 10,
    };
  }

  function appendResult(file: string, toolUseId: string, isError: boolean): void {
    fs.appendFileSync(file, JSON.stringify({
      type: "user", timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError }] },
    }) + "\n");
  }

  it("Claude の /clear は起動時の版を引き継ぎ、会話中の reload を取り消す", async () => {
    const opts = setup();
    const parentId = randomUUID();
    const childId = randomUUID();
    const bot = tailiiBots.save({ name: "Bot", execution: { method: "claude" } });
    const initial = tailiiBots.currentVersion(bot.id);
    const parent = tailiiBots.linkConversation({ botId: bot.id, sessionId: parentId, provider: "claude",
      scopes: [mainScope], snapshotVersion: initial });
    tailiiBots.save({ id: bot.id, persona: "更新版" });
    tailiiBots.reload(parent, "persona");
    const environmentFile = path.join(opts.approvalsBase, "claude-env");
    vi.stubEnv(botCliTokenEnv, parent.token);
    vi.stubEnv("CLAUDE_ENV_FILE", environmentFile);
    try {
      await runHookCore({ ...opts, stdinData: input("SessionStart", { session_id: childId, source: "clear" }) });
      const child = tailiiBots.conversation(childId)!;
      expect(child.snapshotVersion).toBe(initial);
      expect(child.reloadedVersion).toEqual({ persona: initial, rules: initial });
      expect(tailiiBots.stale(child)).toEqual(["persona"]);
      expect(tailiiBots.stale(parent)).toEqual([]);
      expect(fs.readFileSync(environmentFile, "utf8")).toContain(child.token);
    } finally {
      vi.unstubAllEnvs();
      tailiiBots.forgetConversation(parentId);
      tailiiBots.forgetConversation(childId);
    }
  });

  it.each(["default", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"])(
    "PreToolUse は %s モードでも判定せず、モード表に問い合わせない", async (mode) => {
      const opts = setup();
      const permissionModeProvider = vi.fn(async () => "auto");
      expect(await runHookCore({ ...opts, permissionModeProvider,
        stdinData: input("PreToolUse", { permission_mode: mode, tool_use_id: "toolu_bash" }) }))
        .toEqual({ exitCode: 0, stdout: "" });
      expect(permissionModeProvider).not.toHaveBeenCalled();
      expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
    });

  it("PreToolUse は処理中の通知を行い、画像は投入せず（承認を出すときだけ）、設問には従来どおり allow を返す", async () => {
    const opts = setup();
    const imagesPendingBase = path.join(opts.approvalsBase, "images");
    const heartbeatDir = path.join(opts.approvalsBase, "heartbeat");
    const pre = await runHookCore({ ...opts, heartbeatDir, imagesPendingBase,
      stdinData: input("PreToolUse", { tool_name: "Read", tool_input: { file_path: "/work/pic.png" }, tool_use_id: "toolu_img" }) });
    expect(pre.stdout).toBe("");
    expect(readHeartbeat(heartbeatDir, opts.session)).toMatchObject({ state: "active", event: "PreToolUse" });
    // 確認の出ないツール呼び出しでは画像を投入しない（auto の Read などで毎回投入しない）。
    expect(fs.existsSync(imagesPendingBase)).toBe(false);
    const question = await runHookCore({ ...opts, stdinData: askUserQuestionPreToolUse("toolu_q") });
    expect(parseDecision(question.stdout).decision).toBe("allow");
  });

  it.each([
    { tool_name: "AskUserQuestion" },
    { tool_name: "ExitPlanMode" },
    { agent_id: "internal" },
  ])("PermissionRequest は対象外の入力 %j では無出力で終わる", async (fields) => {
    const opts = setup();
    expect(await runHookCore({ ...opts, stdinData: input("PermissionRequest", fields) }))
      .toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it("PermissionRequest の ExitPlanMode: 判定は返さず承認待ちを知らせ、通知を頼み、次の本体のフックで片付ける（plan-approval-wait）", async () => {
    const opts = setup();
    const events: EngineRelayMessage[] = [];
    const relayPath = tempSocketPath("plan-relay");
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => events.push(message) });
    const approvalEvents = () => events.filter((event) => event.type === "approval_event");
    try {
      const notifier = vi.fn(async (_request: ApprovalPushRequest, _limit: number) => {});
      const plan = { tool_name: "ExitPlanMode", tool_input: { plan: "# CLI 更新の精査報告\n\n本文" } };
      expect(await runHookCore({ ...opts, engineRelaySocketPath: relayPath, notifier,
        stdinData: input("PermissionRequest", plan) })).toEqual({ exitCode: 0, stdout: "" });
      await vi.waitFor(() => expect(approvalEvents()).toHaveLength(1));
      const request = approvalEvents()[0] as { id: string };
      expect(request).toEqual({ type: "approval_event", session: opts.session, id: expect.stringMatching(/^plan-/),
        event: "request", tool: "ExitPlanMode" });
      expect(notifier).toHaveBeenCalledWith({ approvalId: request.id, tool: "ExitPlanMode", session: opts.session,
        summary: "CLI 更新の精査報告" }, expect.any(Number));
      // 通常の承認の受け渡し口には載せない（`chat approve` で答えられる承認ではない）。
      expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);

      // 承認の画面が出ている間に動くサブエージェントのツールでは片付けない。
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath,
        stdinData: input("PreToolUse", { tool_name: "Read", agent_id: "a1", agent_type: "worker", tool_use_id: "toolu_sub" }) });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(approvalEvents()).toHaveLength(1);

      // 承認された（ExitPlanMode が実行された）ら片付ける。
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath,
        stdinData: input("PostToolUse", { ...plan, tool_use_id: "toolu_plan" }) });
      await vi.waitFor(() => expect(approvalEvents()).toHaveLength(2));
      expect(approvalEvents()[1]).toEqual({ type: "approval_event", session: opts.session, id: request.id, event: "resolved" });

      // 片付けは 1 回だけ。
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath, stdinData: input("Stop") });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(approvalEvents()).toHaveLength(2);
    } finally {
      await relay?.close();
    }
  });

  it("プランの承認のフックは決着まで居残る: 承認（PostToolUse が印を消す）で黙って終わり、却下（SIGTERM）で片付ける", async () => {
    const opts = { ...setup(), planApprovalWaitMs: 60_000 };
    const events: EngineRelayMessage[] = [];
    const relayPath = tempSocketPath("plan-wait");
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => events.push(message) });
    const approvalEvents = () => events.filter((event) => event.type === "approval_event") as { event: string; id: string }[];
    const plan = { tool_name: "ExitPlanMode", tool_input: { plan: "計画" } };
    try {
      // 承認: 待っている間は返らず、PostToolUse が印を消したら無出力で終わる（resolved は 1 回だけ）。
      let settled = false;
      const waiting = runHookCore({ ...opts, engineRelaySocketPath: relayPath, stdinData: input("PermissionRequest", plan) })
        .then((result) => { settled = true; return result; });
      await vi.waitFor(() => expect(approvalEvents().map((e) => e.event)).toEqual(["request"]));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath, stdinData: input("PostToolUse", { ...plan, tool_use_id: "toolu_p" }) });
      expect(await waiting).toEqual({ exitCode: 0, stdout: "" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(approvalEvents().map((e) => e.event)).toEqual(["request", "resolved"]);

      // 却下・Esc: どのフックも走らず、待っているフックに SIGTERM（cancelSignal）が届く → 片付けて無出力。
      const cancel = new AbortController();
      const rejected = runHookCore({ ...opts, engineRelaySocketPath: relayPath, cancelSignal: cancel.signal,
        stdinData: input("PermissionRequest", plan) });
      await vi.waitFor(() => expect(approvalEvents()).toHaveLength(3));
      cancel.abort();
      expect(await rejected).toEqual({ exitCode: 0, stdout: "" });
      await vi.waitFor(() => expect(approvalEvents().map((e) => e.event)).toEqual(["request", "resolved", "request", "resolved"]));
      expect(approvalEvents()[3]!.id).toBe(approvalEvents()[2]!.id);
      // 印も消えている（次のフックで二重に片付けない）。
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath, stdinData: input("Stop") });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(approvalEvents()).toHaveLength(4);
    } finally {
      await relay?.close();
    }
  });

  it("印が書けなくても、却下（SIGTERM）で片付けを送る。印はタスクの復元からも読める", async () => {
    const opts = setup();
    const events: EngineRelayMessage[] = [];
    const relayPath = tempSocketPath("plan-nomark");
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => events.push(message) });
    try {
      // 受け渡し口の置き場がファイル = 印のフォルダを作れない。
      const blocked = path.join(opts.approvalsBase, "not-a-dir");
      fs.writeFileSync(blocked, "");
      const cancel = new AbortController();
      const waiting = runHookCore({ ...opts, approvalsBase: blocked, planApprovalWaitMs: 60_000, engineRelaySocketPath: relayPath,
        cancelSignal: cancel.signal, stdinData: input("PermissionRequest", { tool_name: "ExitPlanMode", tool_input: { plan: "計画" } }) });
      await vi.waitFor(() => expect(events.filter((e) => e.type === "approval_event")).toHaveLength(1));
      cancel.abort();
      expect(await waiting).toEqual({ exitCode: 0, stdout: "" });
      await vi.waitFor(() => expect(events.filter((e) => e.type === "approval_event").map((e) => (e as { event: string }).event))
        .toEqual(["request", "resolved"]));

      // 書けた印は pendingPlanApprovalId で読める（hub の再起動後にタスクを「承認待ち」へ戻す材料）。
      await runHookCore({ ...opts, stdinData: input("PermissionRequest", { tool_name: "ExitPlanMode", tool_input: { plan: "計画" } }) });
      expect(pendingPlanApprovalId(opts.session, opts.approvalsBase)).toMatch(/^plan-/);
    } finally {
      await relay?.close();
    }
  });

  it("外部の時間切れは PermissionRequest だけ、プランの承認の待ちの上限より長い", () => {
    expect(PERMISSION_REQUEST_HOOK_TIMEOUT_SECONDS * 1000).toBeGreaterThan(PLAN_APPROVAL_WAIT_MS);
    expect(HOOK_EXTERNAL_TIMEOUT_SECONDS).toBe(600);
  });

  it.each([
    ["UserPromptSubmit", { prompt: "直してほしい" }],
    ["PreToolUse", { tool_name: "Read", tool_use_id: "toolu_next" }],
  ] as const)("却下のあとの本体の %s でもプランの承認待ちを片付ける", async (event, fields) => {
    const opts = setup();
    const events: EngineRelayMessage[] = [];
    const relayPath = tempSocketPath("plan-relay2");
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => events.push(message) });
    try {
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath,
        stdinData: input("PermissionRequest", { tool_name: "ExitPlanMode", tool_input: { plan: "計画" } }) });
      await runHookCore({ ...opts, engineRelaySocketPath: relayPath, stdinData: input(event, fields) });
      await vi.waitFor(() => expect(events.filter((e) => e.type === "approval_event").map((e) => (e as { event: string }).event))
        .toEqual(["request", "resolved"]));
    } finally {
      await relay?.close();
    }
  });

  it("プランの承認の通知本文は見出しを添え、通知の上で許可させない", () => {
    expect(approvalNotification({ approvalId: "plan-1", tool: "ExitPlanMode", session: "s", summary: "CLI 更新の精査報告" }))
      .toEqual({ body: "プランの承認待ち · CLI 更新の精査報告", complete: false });
    expect(approvalNotification({ approvalId: "plan-2", tool: "ExitPlanMode", session: "s" }))
      .toEqual({ body: "プランの承認待ち", complete: false });
    expect(planTitleOf("前置き\n## 手順\n- a")).toBe("手順");
    expect(planTitleOf("最初の行\n本文")).toBe("最初の行");
    expect(planTitleOf("  \n")).toBeUndefined();
  });

  it("同時の PreToolUse を会話・エージェント・ツール・入力で照合し、各 id を一度だけ使う", async () => {
    const opts = setup();
    const makeRecord = (toolUseId: string, fields: Record<string, unknown> = {}, session = opts.session) =>
      runHookCore({ ...opts, session, stdinData: input("PreToolUse", { tool_use_id: toolUseId, ...fields }) });
    const base = { sessionId: tool.session_id, toolName: tool.tool_name, toolInput: tool.tool_input };
    const anotherTool = { toolName: "Mcp", toolInput: { args: [1, 2], object: { a: 3, b: 4 } } };
    await Promise.all([
      makeRecord("toolu_main"),
      makeRecord("toolu_sub", { agent_id: "a1", agent_type: "worker" }),
      makeRecord("toolu_other_session", { session_id: "other-claude" }),
      makeRecord("toolu_other_app_session", {}, "cs-other"),
      makeRecord("toolu_mcp", { tool_name: anotherTool.toolName, tool_input: anotherTool.toolInput }),
    ]);
    const take = (fields = {}, session = opts.session) => takePreToolUse(opts.approvalsBase, session, { ...base, ...fields })?.toolUseId;
    expect(take({ toolInput: { command: "echo different" } })).toBeUndefined();
    expect(take({ toolName: "Write" })).toBeUndefined();
    expect(take({ agentId: "a1" })).toBe("toolu_sub");
    expect(take({ sessionId: "other-claude" })).toBe("toolu_other_session");
    expect(take({}, "cs-other")).toBe("toolu_other_app_session");
    expect(take({ ...anotherTool, toolInput: { object: { b: 4, a: 3 }, args: [1, 2] } })).toBe("toolu_mcp");
    expect(take()).toBe("toolu_main");
    expect(take()).toBeUndefined();
    await Promise.all([makeRecord("toolu_same_1"), makeRecord("toolu_same_2")]);
    expect(take()).toBeUndefined();
    expect(take()).toBeUndefined();
  });

  it("実行されたツールの記録は PostToolUse で消し、後の同じ入力と紛れない", async () => {
    const opts = setup();
    const base = { sessionId: tool.session_id, toolName: tool.tool_name, toolInput: tool.tool_input };
    const take = () => takePreToolUse(opts.approvalsBase, opts.session, base)?.toolUseId;
    // 1 回目は確認なしで実行された（PermissionRequest は走らない）→ PostToolUse で記録が消える。
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_first" }) });
    await runHookCore({ ...opts, stdinData: input("PostToolUse", { tool_use_id: "toolu_first" }) });
    // 2 回目は確認が出る。残っているのは 2 回目の記録だけなので、取り違えずに引ける。
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_second" }) });
    expect(take()).toBe("toolu_second");
    expect(take()).toBeUndefined();
  });

  it("同じ入力の記録が並んでいれば、片方が失効していても別の呼び出しの記録を使わない", async () => {
    const opts = setup();
    const base = { sessionId: tool.session_id, toolName: tool.tool_name, toolInput: tool.tool_input };
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_old" }) });
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_new" }) });
    // 古い方だけを失効させる（記録の時刻を期限より前へ書き換える）。
    const dir = path.join(opts.approvalsBase, ".pre-tool-use");
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      if (record.toolUseId === "toolu_old") fs.writeFileSync(file, JSON.stringify({ ...record, atMs: Date.now() - 3_600_000 }));
    }
    expect(takePreToolUse(opts.approvalsBase, opts.session, base)).toBeNull();
  });

  it("打ち切り済みなら、確定済みの答えがあっても出力しない", async () => {
    const opts = setup();
    const cancel = new AbortController();
    const pending = runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      cancelSignal: cancel.signal, stdinData: input("PermissionRequest") });
    const [record] = await vi.waitFor(() => {
      const records = listPendingApprovals(opts.session, opts.approvalsBase);
      expect(records).toHaveLength(1);
      return records;
    });
    // 受け渡し口の決定と打ち切りが重なった場合も、画面側の決着（打ち切り）を優先する。
    cancel.abort();
    writeApprovalDecision(opts.session, record!.id, { decision: "allow", atMs: Date.now() }, opts.approvalsBase);
    expect(await pending).toEqual({ exitCode: 0, stdout: "" });
  });

  it("同じ入力の古い記録（前の呼び出しの残り）は、新しい記録を残すときに消す", async () => {
    const opts = setup();
    const base = { sessionId: tool.session_id, toolName: tool.tool_name, toolInput: tool.tool_input };
    const dir = path.join(opts.approvalsBase, ".pre-tool-use");
    // 1 回目は確認なしで拒否された（PermissionRequest も PostToolUse も走らない）→ 記録が残る。
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_denied" }) });
    const [stale] = fs.readdirSync(dir);
    // 2 分前の記録にする（名前の先頭が記録した時刻）。別の入力の古い記録は消さない。
    const aged = (name: string, tag = "") => `${Date.now() - 120_000}${tag}${name.slice(name.indexOf("-"))}`;
    fs.renameSync(path.join(dir, stale!), path.join(dir, aged(stale!)));
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_other", tool_input: { command: "echo other" } }) });
    const other = fs.readdirSync(dir).find((name) => name !== aged(stale!) && !name.startsWith(aged(stale!).split("-")[0]!));
    fs.renameSync(path.join(dir, other!), path.join(dir, aged(other!)));
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { tool_use_id: "toolu_again" }) });
    expect(takePreToolUse(opts.approvalsBase, opts.session, base)?.toolUseId).toBe("toolu_again");
    expect(takePreToolUse(opts.approvalsBase, opts.session, { ...base, toolInput: { command: "echo other" } })?.toolUseId)
      .toBe("toolu_other");
  });

  const dialogScreen = " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend\n";
  const idleScreen = "⏺ done\n\n────\n❯ \n────\n  ⏸ manual mode on\n";

  it("画面の確認ダイアログが消えたら（端末で Yes）、会話ログに結果が出る前でも待ちをやめる", async () => {
    const opts = setup();
    let screen = dialogScreen;
    const paneCapture = vi.fn(async () => screen);
    const pending = runHookCore({ ...opts, deadlineSeconds: 30, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      paneCapture, panePollEveryTicks: 1, stdinData: input("PermissionRequest") });
    await vi.waitFor(() => expect(paneCapture).toHaveBeenCalled());
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toHaveLength(1);
    screen = idleScreen; // 端末で答えた。ツールは実行中で、会話ログにはまだ何も書かれない。
    expect(await pending).toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it("確認を見たあとでも、閉じたと言えない画面（上へスクロール・別のダイアログ・空・取得の失敗）では待ちをやめない", async () => {
    const opts = setup();
    const scrolledAway = "⏺ working\n\n                    Jump to bottom: fn+↓ to scroll                    \n────\n❯ \n────\n  ⏸ manual mode on · esc to interrupt\n";
    const question = " Which color?\n ❯ 1. Red\n   2. Blue\n\n Enter to select · ↑/↓ to navigate · Esc to cancel\n";
    // 入力欄が戻った画面は 1 回だけ（続かない）。間に判定できない画面が挟まるたびに数え直す。
    const login = " Select login method:\n ❯ 1. Claude account with subscription\n   2. Anthropic Console account\n\n Esc to cancel\n";
    const frames: (string | null)[] = [dialogScreen, scrolledAway, idleScreen, "", idleScreen, question, idleScreen, null, idleScreen, login, idleScreen];
    let calls = 0;
    const paneCapture = vi.fn(async () => {
      const frame = calls < frames.length ? frames[calls]! : scrolledAway;
      calls += 1;
      if (frame === null) throw new Error("capture failed"); // 取得の失敗（連続を数え直す）
      return frame;
    });
    const { stdout } = await runHookCore({ ...opts, deadlineSeconds: 4, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      paneCapture, panePollEveryTicks: 1, stdinData: input("PermissionRequest") });
    expect(calls).toBeGreaterThan(frames.length);
    expect(JSON.parse(stdout).hookSpecificOutput.decision.behavior).toBe("deny"); // 期限まで待って、今までどおり拒否
  });

  it("会話ログの追記が 1 回の読み取りより大きくても、追い付いてから決着を判定する", () => {
    const opts = setup();
    const file = path.join(opts.approvalsBase, "big.jsonl");
    fs.writeFileSync(file, "");
    const record = { toolUseId: "toolu_big", approvalId: "ap", fingerprint: "f", atMs: Date.now(),
      positions: [{ file, inode: fs.statSync(file).ino, offset: 0 }] };
    const watch = watchExternalApproval({ sessionId: "s", transcriptPath: file, toolName: "Bash", toolInput: {} }, record, Date.now());
    expect(watch.check()).toBe(false);
    // 約 700 KiB の別の行の後ろに、対象の結果行が続く。
    fs.appendFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(700 * 1024) } }) + "\n");
    appendResult(file, "toolu_big", false);
    expect(watch.check()).toBe(true);
  });

  it("確認ダイアログを一度も見ていなければ、画面の様子では待ちをやめない（取得の失敗も数えない）", async () => {
    const opts = setup();
    const screens: (string | null)[] = [idleScreen, null, idleScreen, idleScreen];
    const paneCapture = vi.fn(async () => {
      const next = screens.shift();
      if (next === undefined) throw new Error("capture failed");
      return next;
    });
    const { stdout } = await runHookCore({ ...opts, deadlineSeconds: 1.5, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      paneCapture, panePollEveryTicks: 1, stdinData: input("PermissionRequest") });
    expect(paneCapture.mock.calls.length).toBeGreaterThan(4);
    expect(JSON.parse(stdout).hookSpecificOutput.decision.behavior).toBe("deny"); // 期限まで待って、今までどおり拒否
  });

  it.each(["allow", "deny"] as const)("照合できなくても CLI の %s を PermissionRequest の形で返す", async (decision) => {
    const opts = setup();
    const pending = runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      stdinData: input("PermissionRequest", { permission_mode: "auto" }) });
    const [record] = listPendingApprovals(opts.session, opts.approvalsBase);
    expect(record?.permissionRequestUntilMs).toBeGreaterThan(Date.now());
    writeApprovalDecision(opts.session, record!.id, { decision, reason: "指定した理由", atMs: Date.now() }, opts.approvalsBase);
    expect(JSON.parse((await pending).stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: "PermissionRequest", decision: decision === "allow"
        ? { behavior: "allow" } : { behavior: "deny", message: "指定した理由" },
    } });
    expect(takeApprovalResult(opts.session, record!.id, opts.approvalsBase)).toEqual({ decision, by: "cli" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it("承認できる人のいない Bot はすぐに拒否する", async () => {
    const opts = setup();
    const { stdout } = await runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      session: "s-cli0123456789abcdef", approverAvailable: () => false, stdinData: input("PermissionRequest") });
    expect(JSON.parse(stdout).hookSpecificOutput.decision).toEqual({
      behavior: "deny", message: expect.stringContaining("No one can approve this right now"),
    });
  });

  it("再接続の時間切れでは PermissionRequest の deny を返す", async () => {
    const opts = setup();
    const { stdout } = await runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      deadlineSeconds: 0.05, stdinData: input("PermissionRequest") });
    expect(JSON.parse(stdout).hookSpecificOutput.decision).toEqual({
      behavior: "deny", message: expect.stringContaining("iPhone unavailable (no reconnect"),
    });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it("打ち切り（SIGTERM = 画面で No・中断）で待ちをやめ、無出力で受け渡し口を片付ける", async () => {
    const opts = setup();
    const cancel = new AbortController();
    const pending = runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      cancelSignal: cancel.signal, stdinData: input("PermissionRequest") });
    await vi.waitFor(() => expect(listPendingApprovals(opts.session, opts.approvalsBase)).toHaveLength(1));
    cancel.abort();
    expect(await pending).toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
    // 打ち切り済みで始まった場合は、承認を出さずに終わる。
    expect(await runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      cancelSignal: cancel.signal, stdinData: input("PermissionRequest") })).toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it("tool_use_id が無ければ新しいターン終了で待ちを解除する", async () => {
    const opts = setup();
    const file = path.join(opts.approvalsBase, "turn.jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "system", subtype: "turn_duration", timestamp: "2025-01-01T00:00:00Z" }) + "\n");
    const pending = runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"),
      stdinData: input("PermissionRequest", { transcript_path: file }) });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toHaveLength(1);
    fs.appendFileSync(file, JSON.stringify({ type: "system", subtype: "turn_duration", timestamp: new Date().toISOString() }) + "\n");
    expect(await pending).toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it.each([false, true])("未接続時も端末側の結果（is_error=%s）で再接続待ちを打ち切る", async (isError) => {
    const opts = setup();
    const transcript = path.join(opts.approvalsBase, "claude-work.jsonl");
    const fields = { transcript_path: transcript, tool_name: "Read", tool_input: { file_path: "/work/pic.png" } };
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { ...fields, tool_use_id: "toolu_waiting" }) });
    const notifier = vi.fn(async () => {});
    const pending = runHookCore({ ...opts, socketPath: path.join(opts.approvalsBase, "missing.sock"), notifier,
      stdinData: input("PermissionRequest", fields) });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toHaveLength(1);
    await vi.waitFor(() => expect(notifier).toHaveBeenCalledOnce());
    appendResult(transcript, "toolu_waiting", isError);
    expect(await pending).toEqual({ exitCode: 0, stdout: "" });
    expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
  });

  it.each([false, true])("端末側の決着（is_error=%s）で承認ソケットを閉じてアプリと受け渡し口を片付ける", async (isError) => {
    const opts = setup();
    const file = path.join(opts.approvalsBase, "claude-work.jsonl");
    const child = path.join(opts.approvalsBase, "claude-work", "subagents", "agent-a1.jsonl");
    fs.mkdirSync(path.dirname(child), { recursive: true });
    fs.writeFileSync(file, "");
    fs.writeFileSync(child, "");
    const agent = isError ? { agent_id: "a1", agent_type: "worker" } : {};
    const fields = { ...agent, transcript_path: file };
    const target = isError ? child : file;
    await runHookCore({ ...opts, stdinData: input("PreToolUse", { ...fields, tool_use_id: "toolu_waiting" }) });
    const pendingEvents: EngineRelayMessage[] = [];
    const socketPath = tempSocketPath("pr-gate");
    const relayPath = tempSocketPath("pr-relay");
    const listener = await startListener(socketPath);
    try {
      const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => pendingEvents.push(message) });
      try {
        const result = runHookCore({ ...opts, socketPath, engineRelaySocketPath: relayPath, stdinData: input("PermissionRequest", fields) });
        const socket = await listener.nextConnection();
        const reader = new SocketLineReader(socket);
        const request = decodeControlMessage(await reader.nextLine());
        expect(request.type).toBe("approval_request");
        if (request.type !== "approval_request") throw new Error("承認要求が無い");
        appendResult(target, "toolu_other", isError);
        // 結果の id が異なる間は閉じない。拒否のケースでも PostToolUse は送らない。
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(listPendingApprovals(opts.session, opts.approvalsBase).map(({ id }) => id)).toEqual([request.id]);
        appendResult(target, "toolu_waiting", isError);
        expect(await result).toEqual({ exitCode: 0, stdout: "" });
        await reader.waitForEOF();
        // 承認の始めと終わりの知らせ（approval_event）は、会話の出来事の記録用に別に届く。
        await vi.waitFor(() => expect(pendingEvents.filter((event) => event.type !== "approval_event")).toEqual([{
          type: "remote_pending_cleared", v: 1, session: opts.session, id: request.id, kind: "approval",
        }]));
        expect(pendingEvents.filter((event) => event.type === "approval_event")).toEqual([
          { type: "approval_event", session: opts.session, id: request.id, event: "request", tool: expect.any(String) },
          { type: "approval_event", session: opts.session, id: request.id, event: "resolved", by: "terminal" },
        ]);
        expect(listPendingApprovals(opts.session, opts.approvalsBase)).toEqual([]);
      } finally {
        await relay?.close();
      }
    } finally {
      await listener.close();
    }
  });
});

describe("Hook — PreToolUse 承認ゲート", () => {
  let listener: FakeListener | null = null;
  let socketPath = "";

  afterEach(async () => {
    if (listener) {
      await listener.close();
      listener = null;
    }
    if (socketPath) {
      fs.rmSync(socketPath, { force: true });
      socketPath = "";
    }
  });

  it("allow 決定 → permissionDecision allow（approval_request の形状も検証・connect 成功では push しない 7.1）", async () => {
    socketPath = tempSocketPath("allow");
    listener = await startListener(socketPath);
    const spy = new SpyNotifier();

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo hello", "/work/dir"),
      socketPath,
      deadlineSeconds: 5,
      notifier: spy.notifier,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("allow");
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(message.tool).toBe("Bash");
    expect(message.summary).toBe("echo hello");
    expect(message.cwd).toBe("/work/dir");
    // 相互排他 7.1: connect 成功経路では push しない。
    expect(spy.calls.length).toBe(0);
  });

  it("SendUserFile の承認要求は summary にファイル名を載せる（file-download）", async () => {
    socketPath = tempSocketPath("send-user-file");
    listener = await startListener(socketPath);

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const stdinData = Buffer.from(JSON.stringify({
      session_id: "sess-abc",
      tool_name: "SendUserFile",
      tool_input: { files: ["/Users/alice/tmp/報告書.pdf", "/Users/alice/tmp/data.csv"], caption: "報告書" },
      cwd: "/work/dir",
    }));
    const { exitCode } = await runHookCore({
      stdinData, socketPath, deadlineSeconds: 5, notifier: new SpyNotifier().notifier,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.tool).toBe("SendUserFile");
    expect(message.summary).toBe("Send file: 報告書.pdf, data.csv");
  });

  it("deny 決定（理由あり）→ permissionDecision deny + 理由", async () => {
    socketPath = tempSocketPath("deny");
    listener = await startListener(socketPath);

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "deny", "Denied on iPhone"));
    });
    const { exitCode, stdout } = await runHookCore({
      stdinData: writePreToolUse("/work/secret.txt", "hello", "/work"),
      socketPath,
      deadlineSeconds: 5,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toBe("Denied on iPhone");
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.tool).toBe("Write");
    expect(message.summary).toContain("/work/secret.txt");
  });

  it("無応答でデッドラインに達したら deny（Req 5.1）", async () => {
    socketPath = tempSocketPath("deadline");
    listener = await startListener(socketPath);
    void listener.nextConnection().catch(() => {}); // accept はするが決定を返さない

    const start = Date.now();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("sleep 1", "/work"),
      socketPath,
      deadlineSeconds: 0.2,
    });
    const elapsed = (Date.now() - start) / 1000;

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
    expect(elapsed).toBeLessThan(0.9);
  });

  it("決定待ち中の切断（EOF）→ 即 deny せず、再接続後に同一 id で送り直して決定を受理（Req 8.2）", async () => {
    socketPath = tempSocketPath("disconnect-resend");
    listener = await startListener(socketPath);

    const served = (async () => {
      // 1 回目: request を受けてから即切断（iOS の chat 離脱＝serve チャネル close 相当）。
      const first = await listener!.nextConnection();
      const firstReader = new SocketLineReader(first);
      const firstMessage = decodeControlMessage(await firstReader.nextLine());
      if (firstMessage.type !== "approval_request") throw new Error("approval_request ではない");
      first.destroy();
      // 2 回目: 再接続（chat 開き直し相当）→ 送り直された request に allow を返す。
      const second = await listener!.nextConnection();
      const secondReader = new SocketLineReader(second);
      const secondMessage = decodeControlMessage(await secondReader.nextLine());
      if (secondMessage.type !== "approval_request") throw new Error("approval_request ではない");
      writeLine(second, encodeDecision(secondMessage.id, "allow", "approved-after-reopen"));
      return { firstId: firstMessage.id, secondId: secondMessage.id };
    })();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 5,
      retryConnectIntervalSeconds: 0.05,
      engineRelaySocketPath: null,
    });
    const { firstId, secondId } = await served;

    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("allow");
    expect(parsed.reason).toBe("approved-after-reopen");
    // iOS 側が一覧の pending と突合できるよう、送り直しは同一 id で行う。
    expect(secondId).toBe(firstId);
  });

  it("決定待ち中の切断後、再接続できないままデッドライン → 安全側 deny（Req 8.3）", async () => {
    socketPath = tempSocketPath("disconnect-gone");
    listener = await startListener(socketPath);

    const served = (async () => {
      const socket = await listener!.nextConnection();
      const reader = new SocketLineReader(socket);
      await reader.nextLine(); // request を読み捨てる
      await listener!.close(); // 接続ごと listener を落とす（再接続先なし）
      listener = null;
      fs.rmSync(socketPath, { force: true });
    })();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 0.5,
      retryConnectIntervalSeconds: 0.05,
      engineRelaySocketPath: null,
    });
    await served;

    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toContain("iPhone unavailable");
  });

  it("接続失敗（broker 不在）→ deny（fail-safe）", async () => {
    socketPath = tempSocketPath("noexist");
    fs.rmSync(socketPath, { force: true });

    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 0.4,
      retryConnectIntervalSeconds: 0.05,
      engineRelaySocketPath: null,
    });

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("不正な決定行（解析不能 JSON）→ deny（Req 3.3）", async () => {
    socketPath = tempSocketPath("malformed");
    listener = await startListener(socketPath);

    void (async () => {
      const socket = await listener!.nextConnection();
      const reader = new SocketLineReader(socket);
      await reader.nextLine();
      writeLine(socket, "{not valid json");
    })();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 1,
    });

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("id 不一致の決定 → 有効決定なしでデッドライン deny", async () => {
    socketPath = tempSocketPath("idmismatch");
    listener = await startListener(socketPath);

    void (async () => {
      const socket = await listener!.nextConnection();
      const reader = new SocketLineReader(socket);
      await reader.nextLine();
      writeLine(socket, encodeDecision("totally-different-id", "allow"));
    })();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 0.3,
    });

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("Write → approval_request.diff は create + newText 全文（Req 6.2）", async () => {
    socketPath = tempSocketPath("wdiff");
    listener = await startListener(socketPath);

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode } = await runHookCore({
      stdinData: writePreToolUse("/w/new.txt", "line1\nline2", "/w"),
      socketPath,
      deadlineSeconds: 5,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.diff?.kind).toBe("create");
    expect(message.diff?.path).toBe("/w/new.txt");
    expect(message.diff?.newText).toBe("line1\nline2");
    expect(message.diff?.oldString).toBeUndefined();
  });

  it("Edit → approval_request.diff は edit + oldString/newString（Req 6.2）", async () => {
    socketPath = tempSocketPath("ediff");
    listener = await startListener(socketPath);

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode } = await runHookCore({
      stdinData: editPreToolUse("/w/edit.txt", "foo", "bar", "/w"),
      socketPath,
      deadlineSeconds: 5,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.diff?.kind).toBe("edit");
    expect(message.diff?.path).toBe("/w/edit.txt");
    expect(message.diff?.oldString).toBe("foo");
    expect(message.diff?.newString).toBe("bar");
    expect(message.diff?.newText).toBeUndefined();
  });

  it("Bash → approval_request.diff は無し（summary のみ）", async () => {
    socketPath = tempSocketPath("bdiff");
    listener = await startListener(socketPath);

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode } = await runHookCore({
      stdinData: bashPreToolUse("ls", "/w"),
      socketPath,
      deadlineSeconds: 5,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    if (message.type !== "approval_request") throw new Error("unreachable");
    expect(message.diff).toBeUndefined();
  });

  it("broadcast された他 id / 非対応 v の決定を無視し、自 id の allow で確定（Req 5.4）", async () => {
    socketPath = tempSocketPath("bcast");
    listener = await startListener(socketPath);

    void (async () => {
      const socket = await listener!.nextConnection();
      const reader = new SocketLineReader(socket);
      const line = await reader.nextLine();
      const message = decodeControlMessage(line);
      if (message.type !== "approval_request") return;
      // 1) 他 id の deny（無視されるべき）
      writeLine(socket, encodeDecision("other-hook-id", "deny", "not me"));
      // 2) 非対応 v の決定行（無視されるべき）
      writeLine(socket, `{"type":"approval_decision","v":99,"id":"${message.id}","decision":"deny"}`);
      // 3) 自 id の allow（受理されるべき）
      writeLine(socket, encodeDecision(message.id, "allow"));
    })();

    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w"),
      socketPath,
      deadlineSeconds: 5,
    });

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("allow");
  });

  it("非対応 v の決定のみ → 有効決定なしでデッドライン deny（Req 4.4/5.4）", async () => {
    socketPath = tempSocketPath("badv");
    listener = await startListener(socketPath);

    void (async () => {
      const socket = await listener!.nextConnection();
      const reader = new SocketLineReader(socket);
      const line = await reader.nextLine();
      const message = decodeControlMessage(line);
      if (message.type !== "approval_request") return;
      writeLine(socket, `{"type":"approval_decision","v":99,"id":"${message.id}","decision":"allow"}`);
    })();

    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w"),
      socketPath,
      deadlineSeconds: 0.3,
    });

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("PostToolUse → ObservationLog に監査行が1件追記される（Req 5.8）", async () => {
    const obsBase = tempDir("obs");

    const { exitCode, stdout } = await runHookCore({
      stdinData: postToolUse("Bash", "tuid-123", "allow"),
      socketPath: null,
      deadlineSeconds: 5,
      session: "sess1",
      observationBase: obsBase,
    });

    expect(exitCode).toBe(0);
    expect(stdout.includes("permissionDecision")).toBe(false);

    const content = fs.readFileSync(path.join(obsBase, "sess1.ndjson"), "utf8");
    const lines = content.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBe(1);
    expect(content).toContain("mac.tool.executed");
    expect(content).toContain("tuid-123");
  });

  it("画像パスの Write → pending レコードが1件作られる（Req 8.1/8.5）", async () => {
    socketPath = tempSocketPath("img");
    listener = await startListener(socketPath);
    const pendingBase = path.join(tempDir("pending"), "pending");

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode } = await runHookCore({
      stdinData: writePreToolUse("/w/shot.PNG", "binary", "/w"),
      socketPath,
      deadlineSeconds: 5,
      session: "sess-img",
      imagesPendingBase: pendingBase,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    if (message.type !== "approval_request") throw new Error("unreachable");
    const files = fs.readdirSync(pendingBase).filter((name) => name.endsWith(".json"));
    expect(files.length).toBe(1);
    const record = JSON.parse(fs.readFileSync(path.join(pendingBase, files[0]!), "utf8")) as {
      imageId: string;
      path: string;
      relatedApprovalId: string;
    };
    expect(record.path).toBe("/w/shot.PNG");
    expect(record.imageId.length).toBeGreaterThan(0);
    expect(record.relatedApprovalId).toBe(message.id);
  });

  it("非画像パスの Write → pending レコードは作られない（Req 8.5）", async () => {
    socketPath = tempSocketPath("noimg");
    listener = await startListener(socketPath);
    const pendingBase = path.join(tempDir("pending-none"), "pending");

    const served = serveOnce(listener, (id, socket) => {
      writeLine(socket, encodeDecision(id, "allow"));
    });
    const { exitCode } = await runHookCore({
      stdinData: writePreToolUse("/w/code.swift", "code", "/w"),
      socketPath,
      deadlineSeconds: 5,
      session: "sess-noimg",
      imagesPendingBase: pendingBase,
    });
    await served;

    expect(exitCode).toBe(0);
    const files = fs.existsSync(pendingBase)
      ? fs.readdirSync(pendingBase).filter((name) => name.endsWith(".json"))
      : [];
    expect(files.length).toBe(0);
  });

  it("socket パス未決定（null）→ 即 deny", async () => {
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w"),
      socketPath: null,
      deadlineSeconds: 5,
    });
    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toBe("iPhone unavailable (no socket path)");
  });
});

describe("Hook — permission mode 自動許可（mode-picker 連動）", () => {
  it("hook 入力 permission_mode=auto を pane 判定より優先して即 allow", async () => {
    let providerCalled = false;
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w", "auto"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => {
        providerCalled = true;
        return null;
      },
    });
    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("allow");
    expect(providerCalled).toBe(false);
  });

  it("hook 入力 permission_mode=acceptEdits + Edit → 即 allow", async () => {
    const { stdout } = await runHookCore({
      stdinData: editPreToolUse("/w/a.swift", "old", "new", "/w", "acceptEdits"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => null,
    });
    expect(parseDecision(stdout).decision).toBe("allow");
  });

  it("hook 入力の default は provider の古い auto より優先してゲートする", async () => {
    let providerCalled = false;
    const { stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w", "default"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => {
        providerCalled = true;
        return "auto";
      },
    });
    expect(parseDecision(stdout).decision).toBe("deny");
    expect(providerCalled).toBe(false);
  });

  it("hook 入力の未知 mode は provider で上書きせず安全側へ倒す", async () => {
    let providerCalled = false;
    const { stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w", "futureMode"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => {
        providerCalled = true;
        return "auto";
      },
    });
    expect(parseDecision(stdout).decision).toBe("deny");
    expect(providerCalled).toBe(false);
  });

  it("auto モード → iPhone 接続なしで即 allow", async () => {
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => "auto",
    });
    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("allow");
    expect(parsed.reason).toContain("auto mode on");
  });

  it.each([
    ["mcp__playwright__browser_click", "auto", "default"],
    ["mcp__xcodebuildmcp__tap", undefined, "auto"],
  ] as const)("旧フックで auto の %s は Claude Code に判定を委ねる", async (toolName, inputMode, paneMode) => {
    const permissionModeProvider = vi.fn(async () => paneMode);
    const data = (permissionMode: string | undefined) => Buffer.from(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "sess-mcp", tool_name: toolName, tool_input: {}, cwd: "/w",
      ...(permissionMode === undefined ? {} : { permission_mode: permissionMode }),
    }));
    const options = { socketPath: null, deadlineSeconds: 5, permissionModeProvider };
    expect(await runHookCore({ ...options, stdinData: data(inputMode) })).toEqual({ exitCode: 0, stdout: "" });
    expect(permissionModeProvider).toHaveBeenCalledTimes(inputMode === undefined ? 1 : 0);
    const { stdout } = await runHookCore({ ...options, stdinData: data("default") });
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("acceptEdits モード + Edit → 即 allow", async () => {
    const { exitCode, stdout } = await runHookCore({
      stdinData: editPreToolUse("/w/a.swift", "old", "new", "/w"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => "acceptEdits",
    });
    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("allow");
    expect(parsed.reason).toContain("accept edits on");
  });

  it("acceptEdits モード + Bash → 従来どおりゲート（socket 不能なら deny）", async () => {
    const { stdout } = await runHookCore({
      stdinData: bashPreToolUse("rm -rf /", "/w"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => "acceptEdits",
    });
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("default / plan / null（判定不能）→ 従来どおりゲート", async () => {
    for (const mode of ["default", "plan", null]) {
      const { stdout } = await runHookCore({
        stdinData: bashPreToolUse("echo x", "/w"),
        socketPath: null,
        deadlineSeconds: 5,
        permissionModeProvider: async () => mode,
      });
      expect(parseDecision(stdout).decision).toBe("deny");
    }
  });

  it("provider が throw → 判定不能として従来どおりゲート", async () => {
    const { stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => {
        throw new Error("capture failed");
      },
    });
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("接続可能でも auto モードなら approval_request を送らない", async () => {
    const socketPath = tempSocketPath("auto");
    const listener = await startListener(socketPath);
    let connected = false;
    // 接続が来ないことを期待するテストのため、accept タイムアウト（5s 後）は握り潰す
    // （握り潰さないと後続テストファイル実行中に unhandled rejection として漏れる）。
    void listener
      .nextConnection()
      .then(() => {
        connected = true;
      })
      .catch(() => {});
    try {
      const { stdout } = await runHookCore({
        stdinData: bashPreToolUse("echo x", "/w"),
        socketPath,
        deadlineSeconds: 5,
        permissionModeProvider: async () => "auto",
      });
      expect(parseDecision(stdout).decision).toBe("allow");
      expect(connected).toBe(false);
    } finally {
      await listener.close();
    }
  });

  it("AskUserQuestion → 接続なし・mode 判定なしで即 allow（設問は承認ゲートしない）", async () => {
    let providerCalled = false;
    const { exitCode, stdout } = await runHookCore({
      stdinData: askUserQuestionPreToolUse("toolu_q1"),
      socketPath: null,
      deadlineSeconds: 5,
      engineRelaySocketPath: null,
      permissionModeProvider: async () => {
        providerCalled = true;
        return "default";
      },
    });
    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("allow");
    expect(parsed.reason).toContain("AskUserQuestion");
    expect(providerCalled).toBe(false);
  });

  it("AskUserQuestion PreToolUse → engine relay へ question_event(prompt) を送ってから allow", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("q-relay-prompt");
    fs.rmSync(relayPath, { force: true });
    const received: EngineRelayMessage[] = [];
    const relay = await startEngineRelaySocket({
      socketPath: relayPath,
      onMessage: (m) => received.push(m),
    });
    expect(relay).not.toBeNull();
    try {
      const { stdout } = await runHookCore({
        stdinData: askUserQuestionPreToolUse("toolu_q2"),
        socketPath: null,
        deadlineSeconds: 5,
        session: "sess-q",
        engineRelaySocketPath: relayPath,
      });
      expect(parseDecision(stdout).decision).toBe("allow");
      // onMessage は data イベント経由（非同期）なので短く待つ。
      await new Promise((resolve) => setTimeout(resolve, 100));
      const events = received.filter((m) => m.type === "question_event");
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.type).toBe("question_event");
      if (event.type === "question_event") {
        expect(event.event).toBe("prompt");
        expect(event.session).toBe("sess-q");
        expect(event.id).toBe("toolu_q2");
        expect(event.questions).toHaveLength(1);
        expect(event.questions?.[0]?.question).toBe("どっち?");
        expect(event.questions?.[0]?.options).toEqual([{ label: "A", description: "前者" }]);
      }
    } finally {
      await relay?.close();
    }
  });

  it("AskUserQuestion PostToolUse → engine relay へ question_event(dismiss) を送る", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("q-relay-dismiss");
    fs.rmSync(relayPath, { force: true });
    const received: EngineRelayMessage[] = [];
    const relay = await startEngineRelaySocket({
      socketPath: relayPath,
      onMessage: (m) => received.push(m),
    });
    expect(relay).not.toBeNull();
    try {
      const { exitCode } = await runHookCore({
        stdinData: Buffer.from(
          JSON.stringify({
            session_id: "sess-q",
            hook_event_name: "PostToolUse",
            tool_name: "AskUserQuestion",
            tool_use_id: "toolu_q3",
            tool_input: {},
            tool_response: {},
          }),
        ),
        socketPath: null,
        deadlineSeconds: 5,
        session: "sess-q",
        engineRelaySocketPath: relayPath,
      });
      expect(exitCode).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const events = received.filter((m) => m.type === "question_event");
      expect(events).toHaveLength(1);
      const event = events[0]!;
      if (event.type === "question_event") {
        expect(event.event).toBe("dismiss");
        expect(event.session).toBe("sess-q");
        expect(event.id).toBe("toolu_q3");
      }
    } finally {
      await relay?.close();
    }
  });

  it("AskUserQuestion で relay 不達でも allow は阻害されない", async () => {
    const { stdout } = await runHookCore({
      stdinData: askUserQuestionPreToolUse("toolu_q4"),
      socketPath: null,
      deadlineSeconds: 5,
      engineRelaySocketPath: tempSocketPath("q-relay-absent"),
    });
    expect(parseDecision(stdout).decision).toBe("allow");
  });

  it("AskUserQuestion: 本物のサブエージェント（agent_id + agent_type）は従来どおり question_event(prompt) を送る", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("q-relay-subagent");
    fs.rmSync(relayPath, { force: true });
    const received: EngineRelayMessage[] = [];
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (m) => received.push(m) });
    expect(relay).not.toBeNull();
    try {
      const { stdout } = await runHookCore({
        stdinData: withAgent(askUserQuestionPreToolUse("toolu_qsub"), {
          agent_id: "a09595cadd6fc3e34", agent_type: "general-purpose",
        }),
        socketPath: null,
        deadlineSeconds: 5,
        session: "sess-q",
        engineRelaySocketPath: relayPath,
      });
      expect(parseDecision(stdout).decision).toBe("allow");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const events = received.filter((m) => m.type === "question_event");
      expect(events).toHaveLength(1);
      expect(events[0]?.type === "question_event" && events[0].event).toBe("prompt");
    } finally {
      await relay?.close();
    }
  });

  it("hook 入力 permission_mode=dontAsk → 判定を返さず Claude Code に任せる（iPhone に聞かない）", async () => {
    let providerCalled = false;
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w", "dontAsk"),
      // socket が無いので、ゲートへ進んでいれば deny が出る。空の出力 = ゲートへ進んでいない。
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => {
        providerCalled = true;
        return "auto";
      },
    });
    expect(exitCode).toBe(0);
    expect(stdout).toBe("");
    expect(providerCalled).toBe(false);
  });

  it("hook 入力 permission_mode=bypassPermissions → 素通しせず従来どおりゲート（広げない）", async () => {
    const { stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/w", "bypassPermissions"),
      socketPath: null,
      deadlineSeconds: 5,
      permissionModeProvider: async () => "auto",
    });
    expect(parseDecision(stdout).decision).toBe("deny");
  });

  it("defersToClaudeForMode 純ロジック（6 つのモード + 未知 + 判定不能）", () => {
    expect(defersToClaudeForMode("dontAsk", "Bash")).toBe(true);
    expect(defersToClaudeForMode("auto", "mcp__playwright__browser_click")).toBe(true);
    expect(defersToClaudeForMode("default", "mcp__playwright__browser_click")).toBe(false);
    for (const mode of ["default", "plan", "acceptEdits", "auto", "bypassPermissions", "futureMode", null]) {
      expect(defersToClaudeForMode(mode, "Bash")).toBe(false);
    }
    // 任せるモードは、即 allow の対象にもならない（許可を広げない）。
    expect(autoAllowReasonForMode("dontAsk", "Bash")).toBeNull();
    expect(autoAllowReasonForMode("bypassPermissions", "Bash")).toBeNull();
  });

  it("autoAllowReasonForMode 純ロジック", () => {
    expect(autoAllowReasonForMode("auto", "Bash")).toContain("auto mode on");
    expect(autoAllowReasonForMode("auto", "Read")).toContain("auto mode on");
    expect(autoAllowReasonForMode("auto", "mcp__playwright__browser_click")).toBeNull();
    expect(autoAllowReasonForMode("acceptEdits", "Write")).toContain("accept edits on");
    expect(autoAllowReasonForMode("acceptEdits", "Edit")).toContain("accept edits on");
    expect(autoAllowReasonForMode("acceptEdits", "MultiEdit")).toContain("accept edits on");
    expect(autoAllowReasonForMode("acceptEdits", "NotebookEdit")).toContain("accept edits on");
    expect(autoAllowReasonForMode("acceptEdits", "Bash")).toBeNull();
    expect(autoAllowReasonForMode("plan", "Bash")).toBeNull();
    expect(autoAllowReasonForMode("default", "Edit")).toBeNull();
    expect(autoAllowReasonForMode(null, "Bash")).toBeNull();
  });
});

describe("Hook — CLI 内部の複製（返答案など, internal-fork-hook）", () => {
  // 返答案の複製の実例: agent_id だけが付き agent_type が無い（2.1.309 / 2.1.311 実測）。
  const FORK = { agent_id: "a7c1f0e2b3d4a5968" };

  async function withRelay(
    name: string,
    body: (relayPath: string, received: EngineRelayMessage[]) => Promise<void>,
  ): Promise<void> {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath(name);
    fs.rmSync(relayPath, { force: true });
    const received: EngineRelayMessage[] = [];
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (m) => received.push(m) });
    expect(relay).not.toBeNull();
    try {
      await body(relayPath, received);
    } finally {
      await relay?.close();
    }
  }

  it("AskUserQuestion PreToolUse → 設問も処理中も知らせず、判定を返さない（CLI 自身の拒否に任せる）", async () => {
    await withRelay("fork-q-prompt", async (relayPath, received) => {
      const heartbeatDir = tempDir("fork-hb");
      const { exitCode, stdout } = await runHookCore({
        stdinData: withAgent(askUserQuestionPreToolUse("toolu_fork1"), FORK),
        socketPath: null,
        deadlineSeconds: 5,
        session: "sess-q",
        engineRelaySocketPath: relayPath,
        heartbeatDir,
      });
      expect(exitCode).toBe(0);
      expect(stdout).toBe("");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(received).toEqual([]);
      // ターン終了後の複製で「処理中」を再点灯させない（reaper の heartbeat も触らない）。
      expect(readHeartbeat(heartbeatDir, "sess-q")).toBeNull();
    });
  });

  it("Bash PreToolUse（default モード）→ iPhone へ承認を求めず（接続しない）、判定を返さない", async () => {
    const socketPath = tempSocketPath("fork-approval");
    const listener = await startListener(socketPath);
    let connected = false;
    void listener.nextConnection().then(() => { connected = true; }).catch(() => {});
    try {
      const { stdout } = await runHookCore({
        stdinData: withAgent(bashPreToolUse("echo x", "/w", "default"), FORK),
        socketPath,
        deadlineSeconds: 5,
        engineRelaySocketPath: null,
      });
      expect(stdout).toBe("");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(connected).toBe(false);
    } finally {
      await listener.close();
    }
  });

  it("PostToolUse → 設問の片付け・処理中を知らせず、監査だけ残す", async () => {
    await withRelay("fork-q-post", async (relayPath, received) => {
      const observationBase = tempDir("fork-audit");
      const { exitCode } = await runHookCore({
        stdinData: withAgent(postToolUse("AskUserQuestion", "toolu_fork2", "allow"), FORK),
        socketPath: null,
        deadlineSeconds: 5,
        session: "sess-q",
        engineRelaySocketPath: relayPath,
        observationBase,
      });
      expect(exitCode).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(received).toEqual([]);
      const audit = fs.readFileSync(path.join(observationBase, "sess-q.ndjson"), "utf8");
      expect(audit).toContain("toolu_fork2");
    });
  });

  it("isInternalForkHook: agent_id だけ = 複製 / 両方 = サブエージェント / 無し・agent_type だけ = メイン", () => {
    expect(isInternalForkHook({ agentId: "a1" })).toBe(true);
    expect(isInternalForkHook({ agentId: "a1", agentType: "general-purpose" })).toBe(false);
    expect(isInternalForkHook({})).toBe(false);
    // `--agent` で起動したメインスレッドは agent_type だけが付く。
    expect(isInternalForkHook({ agentType: "reviewer" })).toBe(false);
  });
});

describe("Hook — タイムアウト順序不変条件（Req 5.7）", () => {
  it("内部デッドライン(540s) が外部タイムアウト(600s) より厳密に小さく、十分な余裕がある", () => {
    expect(HOOK_INTERNAL_DEADLINE_SECONDS).toBeLessThan(HOOK_EXTERNAL_TIMEOUT_SECONDS);
    // 決定出力・プロセス終了の余裕として最低 10s を要求（回帰ガード）。
    expect(HOOK_EXTERNAL_TIMEOUT_SECONDS - HOOK_INTERNAL_DEADLINE_SECONDS).toBeGreaterThanOrEqual(10);
  });

  it("--settings で渡す hook timeout は externalTimeoutSeconds と一致する（非空虚性）", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-timeout-ordering-"));
    const json = claudeHookLaunchSettings({
      dir,
      binaryPath: "/abs/tailii-host",
      session: "ordersess",
      globalMarkerPath: "/nonexistent-nohook-marker",
    });
    const settings = JSON.parse(json!) as {
      hooks: Record<string, { hooks: { timeout: number }[] }[]>;
    };
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const timeout = settings.hooks[event]?.[0]?.hooks[0]?.timeout;
      expect(timeout).toBe(HOOK_EXTERNAL_TIMEOUT_SECONDS);
      expect(timeout!).toBeGreaterThan(HOOK_INTERNAL_DEADLINE_SECONDS);
    }
  });
});

describe("Hook — 待機延長・retry-connect（Req 8.1/8.2/8.3）", () => {
  let socketPath = "";
  let listener: FakeListener | null = null;

  afterEach(async () => {
    if (listener) {
      await listener.close();
      listener = null;
    }
    if (socketPath) {
      fs.rmSync(socketPath, { force: true });
      socketPath = "";
    }
  });

  /** 遅れて listener を bind し、request に decision を返す（iPhone 復帰役）。 */
  function bindLateAndRespond(
    delayMs: number,
    decision: "allow" | "deny",
    reason?: string,
  ): Promise<ControlMessage | null> {
    return (async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      listener = await startListener(socketPath);
      const socket = await listener.nextConnection();
      const reader = new SocketLineReader(socket);
      const line = await reader.nextLine();
      const message = decodeControlMessage(line);
      if (message.type !== "approval_request") return null;
      writeLine(socket, encodeDecision(message.id, decision, reason));
      return message;
    })();
  }

  it("connect 不能 → push → 遅れて bind → 再接続し approval_request 送出・allow 反映（8.1/8.2）", async () => {
    socketPath = tempSocketPath(`reconnect-allow-${randomUUID().slice(0, 8)}`);
    fs.rmSync(socketPath, { force: true });
    const spy = new SpyNotifier();

    const served = bindLateAndRespond(300, "allow");
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 2,
      session: "sess-reconnect-1",
      notifier: spy.notifier,
      notifierTimeLimitMs: 1000,
      engineRelaySocketPath: null,
      retryConnectIntervalSeconds: 0.05,
    });
    const message = await served;

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("allow");
    expect(message?.type).toBe("approval_request");
    if (message?.type === "approval_request") expect(message.tool).toBe("Bash");
    // push は connect 不能でちょうど1回。
    expect(spy.calls.length).toBe(1);
    expect(spy.calls[0]!.session).toBe("sess-reconnect-1");
  });

  it("connect 不能 → push → 遅れて bind → 再接続し deny を反映（8.2）", async () => {
    socketPath = tempSocketPath(`reconnect-deny-${randomUUID().slice(0, 8)}`);
    fs.rmSync(socketPath, { force: true });
    const spy = new SpyNotifier();

    const served = bindLateAndRespond(300, "deny", "Denied late");
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("rm -rf /x", "/work"),
      socketPath,
      deadlineSeconds: 2,
      session: "sess-reconnect-2",
      notifier: spy.notifier,
      notifierTimeLimitMs: 1000,
      engineRelaySocketPath: null,
      retryConnectIntervalSeconds: 0.05,
    });
    await served;

    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toBe("Denied late");
  });

  it("connect 不能のまま socket が現れず → deadline で deny（8.3）", async () => {
    socketPath = tempSocketPath(`reconnect-never-${randomUUID().slice(0, 8)}`);
    fs.rmSync(socketPath, { force: true });
    const spy = new SpyNotifier();

    const start = Date.now();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 0.6,
      session: "sess-reconnect-3",
      notifier: spy.notifier,
      notifierTimeLimitMs: 1000,
      engineRelaySocketPath: null,
      retryConnectIntervalSeconds: 0.05,
    });
    const elapsed = (Date.now() - start) / 1000;

    expect(exitCode).toBe(0);
    const parsed = parseDecision(stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toContain("no reconnect within");
    // deadline（0.6s）まで retry-connect し続ける（即 deny ではない）。
    expect(elapsed).toBeGreaterThanOrEqual(0.5);
    expect(elapsed).toBeLessThan(10);
    expect(spy.calls.length).toBe(1);
  });

  it("connect 不能 → engine relay socket へ remote_pending を best-effort 送出する", async () => {
    if (!(await canListenUnixSocket())) return;
    socketPath = tempSocketPath(`relay-target-${randomUUID().slice(0, 8)}`);
    const relayPath = tempSocketPath(`engine-relay-${randomUUID().slice(0, 8)}`);
    fs.rmSync(socketPath, { force: true });
    fs.rmSync(relayPath, { force: true });
    const relay = await startListener(relayPath);
    try {
      const run = runHookCore({
        stdinData: bashPreToolUse("echo relay", "/work"),
        socketPath,
        deadlineSeconds: 0.4,
        session: "sess-relay",
        engineRelaySocketPath: relayPath,
        retryConnectIntervalSeconds: 0.05,
      });
      // PreToolUse はまず処理中ハートビート（session_processing）を relay へ送る（別接続）。
      const beatSocket = await relay.nextConnection();
      const beatLine = await new SocketLineReader(beatSocket).nextLine();
      expect(JSON.parse(beatLine)).toEqual({
        type: "session_processing",
        session: "sess-relay",
        state: "active",
        event: "PreToolUse",
        // 発火時刻（hook プロセスの開始時刻）。Hub の遅着 hook 判定（late-hook-before-turn-end）に使う。
        atMs: expect.any(Number),
      });
      // 承認の始めの知らせ（approval_event。別接続）は読み飛ばし、remote_pending の行を待つ。
      let pendingLine = "";
      for (;;) {
        pendingLine = await new SocketLineReader(await relay.nextConnection()).nextLine();
        if ((JSON.parse(pendingLine) as { type?: string }).type !== "approval_event") break;
      }
      const pending = decodeControlMessage(pendingLine);
      const { stdout } = await run;

      expect(pending).toMatchObject({
        type: "remote_pending",
        session: "sess-relay",
        kind: "approval",
        tool: "Bash",
        summary: "echo relay",
      });
      expect(parseDecision(stdout).decision).toBe("deny");
    } finally {
      await relay.close();
      fs.rmSync(relayPath, { force: true });
    }
  });

  it("UserPromptSubmit は session_processing(active) を relay へ送り無出力で終了する", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath(`relay-life-a-${randomUUID().slice(0, 8)}`);
    fs.rmSync(relayPath, { force: true });
    const relay = await startListener(relayPath);
    try {
      const run = runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" })),
        socketPath: null,
        deadlineSeconds: 1,
        session: "sess-life",
        engineRelaySocketPath: relayPath,
      });
      const socket = await relay.nextConnection();
      const line = await new SocketLineReader(socket).nextLine();
      const { exitCode, stdout } = await run;

      expect(JSON.parse(line)).toEqual({
        type: "session_processing",
        session: "sess-life",
        state: "active",
        event: "UserPromptSubmit",
        atMs: expect.any(Number),
      });
      // 発火時刻はプロセス開始時刻（node 起動遅延を含めない）なので、送出時刻より前。
      expect((JSON.parse(line) as { atMs: number }).atMs).toBeLessThanOrEqual(Date.now());
      expect(exitCode).toBe(0);
      // UserPromptSubmit の stdout はコンテキスト注入されるため必ず無出力。
      expect(stdout).toBe("");
    } finally {
      await relay.close();
      fs.rmSync(relayPath, { force: true });
    }
  });

  it("SubagentStart / SubagentStop は subagent_lifecycle を relay へ送り無出力で終了する（内部の複製は送らない）", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath(`relay-agent-${randomUUID().slice(0, 8)}`);
    fs.rmSync(relayPath, { force: true });
    const relay = await startListener(relayPath);
    try {
      for (const [event, expected] of [["SubagentStart", "start"], ["SubagentStop", "stop"]] as const) {
        const run = runHookCore({
          stdinData: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: "s1", agent_id: "a1", agent_type: "Explore" })),
          socketPath: null, deadlineSeconds: 1, session: "sess-agents", engineRelaySocketPath: relayPath,
        });
        const socket = await relay.nextConnection();
        const line = await new SocketLineReader(socket).nextLine();
        const { exitCode, stdout } = await run;
        expect(JSON.parse(line)).toEqual({ type: "subagent_lifecycle", session: "sess-agents", event: expected, agentId: "a1" });
        expect(exitCode).toBe(0);
        expect(stdout).toBe("");
      }
      // 終了は agent_type が空でも id だけで送る（CLI 実装: `agent_type ?? ""`）。
      const stopRun = runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "SubagentStop", session_id: "s1", agent_id: "a2" })),
        socketPath: null, deadlineSeconds: 1, session: "sess-agents", engineRelaySocketPath: relayPath,
      });
      const stopLine = await new SocketLineReader(await relay.nextConnection()).nextLine();
      await stopRun;
      expect(JSON.parse(stopLine)).toEqual({ type: "subagent_lifecycle", session: "sess-agents", event: "stop", agentId: "a2" });
      // agent_type の無い CLI 内部の複製は数えない（relay へ何も送らず終了する）。
      const internal = await runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "SubagentStart", session_id: "s1", agent_id: "x1" })),
        socketPath: null, deadlineSeconds: 1, session: "sess-agents", engineRelaySocketPath: relayPath,
      });
      expect(internal).toEqual({ exitCode: 0, stdout: "" });
    } finally {
      await relay.close();
      fs.rmSync(relayPath, { force: true });
    }
  });

  it("Claude Code のモデルと実測上限を本体のフックだけで通知する", async () => {
    if (!(await canListenUnixSocket())) return;
    const sessionId = randomUUID();
    const received: EngineRelayMessage<true>[] = [];
    const relayPath = tempSocketPath("hook-model");
    const relay = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => received.push(message) });
    const run = (event: string, fields: Record<string, unknown>) => runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: sessionId, ...fields })),
      socketPath: null, deadlineSeconds: 1, session: "work", engineRelaySocketPath: relayPath,
      usePermissionRequest: event !== "PermissionRequest",
    });
    const fields = { model: "claude-sonnet-4-6[1m]", context_window: { context_window_size: 1_000_000 } };
    try {
      for (const event of ["PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "StopFailure", "Interrupt"]) await run(event, fields);
      await run("Stop", { ...fields, agent_id: "helper", agent_type: "Explore" });
      await run("Stop", {});
      await run("Stop", { model: "<synthetic>", context_window: { context_window_size: -100 } });
      await vi.waitFor(() => expect(received).toHaveLength(9));
      const observations = received.filter((message) => "modelObservation" in message);
      expect(observations.map((message) => message.type === "session_processing" ? message.event : message.type)).toEqual([
        "PreToolUse", "claude_model_observed", "PostToolUse", "Stop", "StopFailure", "Interrupt",
      ]);
      for (const message of observations) {
        expect(message.modelObservation).toEqual({ sessionId, model: fields.model, contextWindow: 1_000_000 });
      }
    } finally {
      await relay?.close();
    }
  });

  it("Stop は session_processing(done) を relay へ送り無出力で終了する", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath(`relay-life-b-${randomUUID().slice(0, 8)}`);
    fs.rmSync(relayPath, { force: true });
    const relay = await startListener(relayPath);
    try {
      const run = runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "Stop", session_id: "s1" })),
        socketPath: null,
        deadlineSeconds: 1,
        session: "sess-life",
        engineRelaySocketPath: relayPath,
      });
      const socket = await relay.nextConnection();
      const line = await new SocketLineReader(socket).nextLine();
      const { exitCode, stdout } = await run;

      expect(JSON.parse(line)).toEqual({
        type: "session_processing",
        session: "sess-life",
        state: "done",
        event: "Stop",
        atMs: expect.any(Number),
      });
      expect(exitCode).toBe(0);
      expect(stdout).toBe("");
    } finally {
      await relay.close();
      fs.rmSync(relayPath, { force: true });
    }
  });

  it("Stop は残った予約（session_crons）を heartbeat に記録し、予約なしの Stop で消す", async () => {
    const heartbeatDir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-hb-"));
    const stop = (payload: Record<string, unknown>) => runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: "Stop", session_id: "s1", ...payload })),
      socketPath: null,
      deadlineSeconds: 1,
      session: "cs-cron",
      engineRelaySocketPath: null,
      heartbeatDir,
      resolveClaudePid: () => 4242,
    });
    try {
      await stop({
        background_tasks: [],
        session_crons: [{ id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "/loop tick" }],
      });
      expect(readHeartbeat(heartbeatDir, "cs-cron")).toMatchObject({
        state: "idle",
        event: "Stop",
        scheduled: { pid: 4242, sessionId: "s1", oneShotTs: [], recurring: [{ id: "c1" }], unparsed: false },
      });
      const firstSeenTs = readHeartbeat(heartbeatDir, "cs-cron")!.scheduled!.recurring[0]!.firstSeenTs;

      // 次のターンのツール hook は予約記録を保持する（Stop だけが書き換える）。
      await runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" })),
        socketPath: null,
        deadlineSeconds: 1,
        session: "cs-cron",
        engineRelaySocketPath: null,
        heartbeatDir,
      });
      expect(readHeartbeat(heartbeatDir, "cs-cron")?.scheduled?.recurring).toHaveLength(1);

      // 次の Stop でも同じ予約なら最初に見た時刻を引き継ぐ。
      await stop({ session_crons: [{ id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "/loop tick" }] });
      expect(readHeartbeat(heartbeatDir, "cs-cron")?.scheduled?.recurring).toEqual([{ id: "c1", firstSeenTs }]);

      await stop({ session_crons: [] });
      expect(readHeartbeat(heartbeatDir, "cs-cron")?.scheduled).toBeUndefined();
    } finally {
      fs.rmSync(heartbeatDir, { recursive: true, force: true });
    }
  });

  it("notifier 無しでも connect 不能→retry-connect→deadline deny（後方互換・8.3）", async () => {
    socketPath = tempSocketPath(`reconnect-nilnotif-${randomUUID().slice(0, 8)}`);
    fs.rmSync(socketPath, { force: true });

    const start = Date.now();
    const { exitCode, stdout } = await runHookCore({
      stdinData: bashPreToolUse("echo x", "/work"),
      socketPath,
      deadlineSeconds: 0.5,
      session: "sess-reconnect-4",
      engineRelaySocketPath: null,
      retryConnectIntervalSeconds: 0.05,
    });
    const elapsed = (Date.now() - start) / 1000;

    expect(exitCode).toBe(0);
    expect(parseDecision(stdout).decision).toBe("deny");
    expect(elapsed).toBeGreaterThanOrEqual(0.4);
  });
});

describe("Hook — presence による背景 push 抑制", () => {
  async function runWithPresence(
    presenceProbe: (session: string) => Promise<"mac-attached" | "client-live" | null>,
  ) {
    const absentSocket = tempSocketPath(`presence-${randomUUID().slice(0, 8)}`);
    fs.rmSync(absentSocket, { force: true });
    const notifier = vi.fn(async () => {});
    const recordSkipped = vi.fn();
    const result = await runHookCore({
      stdinData: bashPreToolUse("rm -rf /tmp/example", "/work"),
      socketPath: absentSocket,
      deadlineSeconds: 0.05,
      session: "sess-presence",
      notifier,
      presenceProbe,
      pushObserver: { recordSkipped },
      engineRelaySocketPath: null,
      retryConnectIntervalSeconds: 0.01,
    });
    return { ...result, notifier, recordSkipped };
  }

  for (const reason of ["mac-attached", "client-live"] as const) {
    it(`${reason} なら push を抑制し pushSkipped を記録する`, async () => {
      const result = await runWithPresence(async () => reason);
      expect(result.notifier).not.toHaveBeenCalled();
      expect(result.recordSkipped).toHaveBeenCalledOnce();
      expect(result.recordSkipped).toHaveBeenCalledWith(expect.any(String), reason, "sess-presence");
      expect(result.exitCode).toBe(0);
      expect(parseDecision(result.stdout).decision).toBe("deny");
    });
  }

  it("不在なら従来どおり push を送る", async () => {
    const result = await runWithPresence(async () => null);
    expect(result.notifier).toHaveBeenCalledOnce();
    expect(result.recordSkipped).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(parseDecision(result.stdout).decision).toBe("deny");
  });

  it("presence 判定の例外は fail-open で push を送る", async () => {
    const result = await runWithPresence(async () => { throw new Error("probe failed"); });
    expect(result.notifier).toHaveBeenCalledOnce();
    expect(result.recordSkipped).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(parseDecision(result.stdout).decision).toBe("deny");
  });

  it("presence 判定の超過は500msで fail-open し push を送る", async () => {
    const startedAt = Date.now();
    const result = await runWithPresence(() => new Promise(() => {}));
    const elapsedMs = Date.now() - startedAt;
    expect(result.notifier).toHaveBeenCalledOnce();
    expect(result.recordSkipped).not.toHaveBeenCalled();
    expect(elapsedMs).toBeGreaterThanOrEqual(450);
    expect(elapsedMs).toBeLessThan(1500);
    expect(result.exitCode).toBe(0);
    expect(parseDecision(result.stdout).decision).toBe("deny");
  });
});

describe("removeCodexHookSettings", () => {
  it("Tailii の旧 Codex hook だけを全 event から除去し、無関係な hook を保持する", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hooks-remove-"));
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    const hooksPath = path.join(dir, ".codex", "hooks.json");
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        custom: { keep: true },
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "/bin/pc hook --session old --agent codex" },
                { type: "command", command: "other.sh" },
              ],
            },
          ],
          Stop: [
            { hooks: [{ type: "command", command: "/bin/pc hook --agent codex" }] },
          ],
        },
      }),
    );

    removeCodexHookSettings({ dir, binaryPath: "/bin/pc" });

    const root = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    expect(root.custom).toEqual({ keep: true });
    expect(root.hooks.PreToolUse[0].hooks).toEqual([
      { type: "command", command: "other.sh" },
    ]);
    expect(root.hooks.Stop).toBeUndefined();
  });

  it("Tailii hook 以外に内容が無ければ hooks.json を削除する", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hooks-remove-empty-"));
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    const hooksPath = path.join(dir, ".codex", "hooks.json");
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { hooks: [{ type: "command", command: "/bin/pc hook --agent codex" }] },
          ],
        },
      }),
    );

    removeCodexHookSettings({ dir, binaryPath: "/bin/pc" });

    expect(fs.existsSync(hooksPath)).toBe(false);
  });
});
