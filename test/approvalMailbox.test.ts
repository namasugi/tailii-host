// approvalMailbox.test.ts — 承認の受け渡し口（tailii-chat-cli 第 2 段）: 承認フックと `tailii-host chat approve` の間

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NO_APPROVER_REASON,
  runHookCore,
} from "../src/approval/hook.js";
import {
  findPendingApproval,
  isCliSession,
  takeApprovalResult,
  listPendingApprovals,
  readApprovalDecision,
  removePendingApproval,
  waitForMailboxDecision,
  writeApprovalDecision,
  writePendingApproval,
} from "../src/approval/approvalMailbox.js";
import { decodeControlMessage } from "../src/protocol.js";
import { requestCodexApprovalViaBroker } from "../src/codex/codexNativeTurnController.js";
import { resolveSocketPath } from "../src/shared/socketPath.js";
import { SocketLineReader, startListener, tempSocketPath, type FakeListener } from "./socketHelpers.js";

const tempBase = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "approvals-"));
const CLI_SESSION = "s-cli0123456789abcdef";

function bash(command: string): Buffer {
  return Buffer.from(JSON.stringify({ session_id: "sess", tool_name: "Bash", tool_input: { command }, cwd: "/w" }));
}

function decisionOf(stdout: string): { decision: string; reason?: string } {
  const out = (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } })
    .hookSpecificOutput;
  return { decision: out.permissionDecision, ...(out.permissionDecisionReason !== undefined ? { reason: out.permissionDecisionReason } : {}) };
}

describe("承認の受け渡し口", () => {
  it("書き出した承認は一覧・id で見つかり、決定は 1 回だけ置ける。片付けで消える", () => {
    const base = tempBase();
    writePendingApproval({ id: "a1", session: CLI_SESSION, tool: "Bash", summary: "ls", cwd: "/w", atMs: 1, pid: process.pid }, base);
    expect(listPendingApprovals(CLI_SESSION, base).map((r) => r.id)).toEqual(["a1"]);
    expect(findPendingApproval("a1", base)?.session).toBe(CLI_SESSION);
    expect(writeApprovalDecision(CLI_SESSION, "a1", { decision: "deny", atMs: 2 }, base)).toEqual({ status: "written" });
    expect(writeApprovalDecision(CLI_SESSION, "a1", { decision: "allow", atMs: 3 }, base))
      .toMatchObject({ status: "exists", existing: { decision: "deny" } });
    expect(readApprovalDecision(CLI_SESSION, "a1", base)?.decision).toBe("deny");
    removePendingApproval(CLI_SESSION, "a1", base);
    expect(listPendingApprovals(CLI_SESSION, base)).toEqual([]);
    // 記録が消えた後に置いた決定は残さない（誰も読まない）。
    expect(writeApprovalDecision(CLI_SESSION, "a1", { decision: "allow", atMs: 4 }, base)).toEqual({ status: "exists", existing: null });
    expect(readApprovalDecision(CLI_SESSION, "a1", base)).toBeNull();
    expect(readApprovalDecision(CLI_SESSION, "a1", base)).toBeNull();
  });

  it("待っているフックが居ない記録（残骸）は一覧に出さない。会話名・id で外へ出られない", () => {
    const base = tempBase();
    writePendingApproval({ id: "dead", session: CLI_SESSION, tool: "Bash", summary: "x", cwd: "/w", atMs: 1, pid: 2_147_483_000 }, base);
    expect(listPendingApprovals(CLI_SESSION, base)).toEqual([]);
    writePendingApproval({ id: "x", session: "..", tool: "Bash", summary: "x", cwd: "/w", atMs: 1, pid: process.pid }, base);
    expect(fs.readdirSync(base)).toEqual([CLI_SESSION]);
    expect(writeApprovalDecision(CLI_SESSION, "../evil", { decision: "allow", atMs: 1 }, base)).toEqual({ status: "invalid" });
  });

  it("決定ファイルを待つ（置かれたら返り、中止・期限で null）", async () => {
    const base = tempBase();
    const stop = new AbortController();
    writePendingApproval({ id: "w1", session: CLI_SESSION, tool: "Bash", summary: "x", cwd: "/w", atMs: 1, pid: process.pid }, base);
    const waiting = waitForMailboxDecision(CLI_SESSION, "w1", Date.now() + 5_000, stop.signal, { base, intervalMs: 20 });
    setTimeout(() => writeApprovalDecision(CLI_SESSION, "w1", { decision: "allow", atMs: 1 }, base), 50);
    expect((await waiting)?.decision).toBe("allow");
    const aborted = new AbortController();
    const never = waitForMailboxDecision(CLI_SESSION, "w2", Date.now() + 5_000, aborted.signal, { base, intervalMs: 20 });
    aborted.abort();
    expect(await never).toBeNull();
  });

  it("CLI の会話名を見分ける", () => {
    expect(isCliSession(CLI_SESSION)).toBe(true);
    expect(isCliSession("s-1234abcd")).toBe(false);
    expect(isCliSession(`s-ops${"0a".repeat(12)}`)).toBe(true);
    expect(isCliSession(`s-ops${"0a".repeat(11)}`)).toBe(false);
  });
});

describe("承認フックと受け渡し口", () => {
  let listener: FakeListener | null = null;
  afterEach(async () => {
    await listener?.close();
    listener = null;
  });

  it("アプリがつながって待っていても、受け渡し口の決定が先ならそれで決める（記録は片付ける）", async () => {
    const base = tempBase();
    const socketPath = tempSocketPath("mailbox-first");
    listener = await startListener(socketPath);
    const requested = (async () => {
      const socket = await listener!.nextConnection();
      const message = decodeControlMessage(await new SocketLineReader(socket).nextLine());
      if (message.type !== "approval_request") throw new Error("not approval_request");
      return message.id;
    })();
    const run = runHookCore({
      stdinData: bash("rm -rf build"), socketPath, deadlineSeconds: 5, session: CLI_SESSION,
      approvalsBase: base, approvalsPollMs: 20, engineRelaySocketPath: null,
    });
    const id = await requested;
    // アプリへ送った承認と同じ id で受け渡し口に出ている。
    expect(listPendingApprovals(CLI_SESSION, base).map((r) => r.id)).toEqual([id]);
    writeApprovalDecision(CLI_SESSION, id, { decision: "deny", reason: "Bot が拒否", atMs: 1 }, base);
    const result = await run;
    expect(decisionOf(result.stdout)).toEqual({ decision: "deny", reason: "Bot が拒否" });
    expect(listPendingApprovals(CLI_SESSION, base)).toEqual([]);
    // CLI の決定で決まったことを結果に残す（CLI が読んで消す）。
    expect(takeApprovalResult(CLI_SESSION, id, base)).toEqual({ decision: "deny", by: "cli" });
    expect(takeApprovalResult(CLI_SESSION, id, base)).toBeNull();
  });

  it("CLI が決定を置いた直後にアプリが先に答えたら、結果はアプリの決定（CLI の applied と取り違えない）", async () => {
    const base = tempBase();
    const socketPath = tempSocketPath("app-first");
    listener = await startListener(socketPath);
    const run = runHookCore({
      stdinData: bash("make"), socketPath, deadlineSeconds: 5, session: CLI_SESSION,
      approvalsBase: base, approvalsPollMs: 5_000, engineRelaySocketPath: null,
    });
    const socket = await listener.nextConnection();
    const message = decodeControlMessage(await new SocketLineReader(socket).nextLine());
    if (message.type !== "approval_request") throw new Error("not approval_request");
    writeApprovalDecision(CLI_SESSION, message.id, { decision: "deny", atMs: 1 }, base);
    socket.write(JSON.stringify({ type: "approval_decision", v: 1, id: message.id, decision: "allow" }) + "\n");
    expect(decisionOf((await run).stdout).decision).toBe("allow");
    expect(takeApprovalResult(CLI_SESSION, message.id, base)).toEqual({ decision: "allow", by: "app" });
  });

  it("CLI の会話で、アプリがつながっておらず承認できる人も居なければ、待たずに拒否する", async () => {
    const started = Date.now();
    const result = await runHookCore({
      stdinData: bash("curl example.com"), socketPath: tempSocketPath("no-approver"), deadlineSeconds: 30,
      session: CLI_SESSION, approvalsBase: tempBase(), engineRelaySocketPath: null, approverAvailable: () => false,
    });
    expect(decisionOf(result.stdout)).toEqual({ decision: "deny", reason: NO_APPROVER_REASON });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("承認できる人が居る、または CLI の会話でなければ、従来どおり待つ（受け渡し口の許可で決まる）", async () => {
    for (const [session, available] of [[CLI_SESSION, true], ["s-1234abcd", false], ["s-tsk1234567890123456", false]] as const) {
      const base = tempBase();
      const run = runHookCore({
        stdinData: bash("make"), socketPath: tempSocketPath("wait"), deadlineSeconds: 10, session,
        approvalsBase: base, approvalsPollMs: 20, engineRelaySocketPath: null, retryConnectIntervalSeconds: 0.05,
        approverAvailable: () => available,
      });
      let pending = listPendingApprovals(session, base);
      for (let i = 0; i < 50 && pending.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        pending = listPendingApprovals(session, base);
      }
      expect(pending).toHaveLength(1);
      writeApprovalDecision(session, pending[0]!.id, { decision: "allow", atMs: 1 }, base);
      expect(decisionOf((await run).stdout).decision).toBe("allow");
    }
  });
});

describe("Codex の承認と受け渡し口", () => {
  const approval = (session: string) => ({
    id: "codex:thread-1:7", session, tool: "Bash", summary: "rm -rf build", cwd: "/w",
  });

  it("サーバーの取り下げでアプリと受け渡し口の待機を閉じ、直前の CLI 回答も拒否として記録しない", async () => {
    const base = tempBase();
    const session = "s-cli00112233445566cc";
    const pending = approval(session);
    const app = await startListener(resolveSocketPath(session));
    const abort = new AbortController();
    const events: unknown[] = [];
    try {
      const run = requestCodexApprovalViaBroker(pending, {
        approvalsBase: base, approvalsPollMs: 1_000, signal: abort.signal,
        onApprovalEvent: (event) => events.push(event),
      });
      const socket = await app.nextConnection();
      await new SocketLineReader(socket).nextLine();
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      writeApprovalDecision(session, pending.id, { decision: "deny", atMs: 1 }, base);
      abort.abort();
      expect(await run).toBeNull();
      await closed;
      expect(listPendingApprovals(session, base)).toEqual([]);
      expect(takeApprovalResult(session, pending.id, base)).toBeNull();
      expect(events).toEqual([
        { session, id: pending.id, event: "request", tool: "Bash" },
        { session, id: pending.id, event: "resolved" },
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([true, false])("回答の記録は App Server への応答送出が決まってから片付ける（送出=%s）", async (sent) => {
    const base = tempBase();
    const session = "s-cli00112233445566dd";
    const pending = approval(session);
    const abort = new AbortController();
    const events: unknown[] = [];
    let onResponse: ((sent: boolean) => void) | undefined;
    const run = requestCodexApprovalViaBroker(pending, {
      approvalsBase: base, approvalsPollMs: 20, approverAvailable: () => true, signal: abort.signal,
      onResponse: (callback) => { onResponse = callback; },
      onApprovalEvent: (event) => events.push(event),
    });
    writeApprovalDecision(session, pending.id, { decision: "allow", atMs: 1 }, base);
    expect(await run).toBe("allow");
    expect(listPendingApprovals(session, base)).toHaveLength(1);
    expect(takeApprovalResult(session, pending.id, base)).toBeNull();
    if (!sent) abort.abort();
    expect(onResponse).toBeTypeOf("function");
    onResponse?.(sent);
    expect(listPendingApprovals(session, base)).toEqual([]);
    expect(takeApprovalResult(session, pending.id, base)).toEqual(sent ? { decision: "allow", by: "cli" } : null);
    // アプリに届けられない間の「承認待ち」の知らせ（pending）は、受け渡し口の決定との前後が決まらないので除いて比べる。
    expect(events.filter((event) => (event as { event: string }).event !== "pending")).toEqual([
      { session, id: pending.id, event: "request", tool: "Bash" },
      { session, id: pending.id, event: "resolved", ...(sent ? { decision: "allow", by: "cli" } : {}) },
    ]);
  });

  it("会話を開いていなくてもすぐ拒否せず、1 回だけ承認待ちを知らせ、期限まで誰も答えなければ拒否する", async () => {
    const base = tempBase();
    const events: unknown[] = [];
    const started = Date.now();
    const decision = await requestCodexApprovalViaBroker({ ...approval("s-codex-a"), command: "rm -rf build" }, {
      decisionTimeoutMs: 600, approvalsBase: base, approvalsPollMs: 20, onApprovalEvent: (event) => events.push(event),
    });
    expect(decision).toBe("deny");
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(listPendingApprovals("s-codex-a", base)).toEqual([]);
    expect(events).toEqual([
      { session: "s-codex-a", id: "codex:thread-1:7", event: "request", tool: "Bash" },
      { session: "s-codex-a", id: "codex:thread-1:7", event: "pending", tool: "Bash", summary: "rm -rf build", cwd: "/w", command: "rm -rf build" },
      { session: "s-codex-a", id: "codex:thread-1:7", event: "resolved", decision: "deny", by: "timeout" },
    ]);
  });

  it("CLI の会話では、アプリにつながれなくても受け渡し口の決定を待って使う", async () => {
    const base = tempBase();
    const session = "s-cli00112233445566aa";
    const run = requestCodexApprovalViaBroker(approval(session), {
      decisionTimeoutMs: 5_000, approvalsBase: base, approvalsPollMs: 20, approverAvailable: () => true,
    });
    // アプリにつながらないまましばらく経ってから決める。
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(listPendingApprovals(session, base).map((r) => r.id)).toEqual(["codex:thread-1:7"]);
    writeApprovalDecision(session, "codex:thread-1:7", { decision: "allow", atMs: 1 }, base);
    expect(await run).toBe("allow");
    expect(takeApprovalResult(session, "codex:thread-1:7", base)).toEqual({ decision: "allow", by: "cli" });
  });

  it("MCP の表示用引数は承認カードに届き、一覧と通知の要約には含まれない", async () => {
    const base = tempBase();
    const session = "s-codex-mcp-details";
    const message = "Allow Calendar to create an event?";
    const pending = {
      ...approval(session),
      tool: "MCP",
      summary: message + '\n出席者: ["person@example.test"]',
      pendingSummary: message,
    };
    const abort = new AbortController();
    const events: unknown[] = [];
    let signalPending!: () => void;
    const announced = new Promise<void>((resolve) => { signalPending = resolve; });
    const run = requestCodexApprovalViaBroker(pending, {
      approvalsBase: base,
      decisionTimeoutMs: 2_000,
      signal: abort.signal,
      onApprovalEvent: (event) => {
        events.push(event);
        if (event.event === "pending") signalPending();
      },
    });
    let app: FakeListener | undefined;
    try {
      await Promise.race([announced, run]);
      expect(events).toContainEqual({
        session, id: pending.id, event: "pending", tool: "MCP", cwd: "/w", summary: message,
      });
      expect(listPendingApprovals(session, base)).toMatchObject([{ summary: message }]);

      app = await startListener(resolveSocketPath(session));
      const socket = await app.nextConnection();
      const request = decodeControlMessage(await new SocketLineReader(socket).nextLine());
      expect(request).toMatchObject({ type: "approval_request", tool: "MCP", summary: pending.summary });
    } finally {
      abort.abort();
      await run;
      await app?.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("アプリが一度つながって切れても拒否にせず、受け渡し口の決定を使う", async () => {
    const base = tempBase();
    const session = "s-cli00112233445566bb";
    const app = await startListener(resolveSocketPath(session));
    try {
      const run = requestCodexApprovalViaBroker(approval(session), {
        decisionTimeoutMs: 5_000, approvalsBase: base, approvalsPollMs: 20,
      });
      const socket = await app.nextConnection();
      await new SocketLineReader(socket).nextLine();
      socket.destroy(); // アプリが切れる。
      await new Promise((resolve) => setTimeout(resolve, 100));
      writeApprovalDecision(session, "codex:thread-1:7", { decision: "allow", atMs: 1 }, base);
      expect(await run).toBe("allow");
    } finally {
      await app.close();
    }
  });

  it("コマンドが始めた会話で、アプリにつながらず承認できる人も居なければ、待たずに拒否して承認待ちも知らせない", async () => {
    const base = tempBase();
    const events: Array<{ event: string; by?: string }> = [];
    const started = Date.now();
    const decision = await requestCodexApprovalViaBroker(approval("s-cli00112233445566ee"), {
      decisionTimeoutMs: 5_000, approvalsBase: base, approvalsPollMs: 20, approverAvailable: () => false,
      onApprovalEvent: (event) => events.push(event),
    });
    expect(decision).toBe("deny");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(events.map(({ event }) => event)).toEqual(["request", "resolved"]);
    expect(events[1]).toMatchObject({ decision: "deny", by: "timeout" });
  });

  it("会話を開いていないアプリの会話でも、後から承認チャネルが開けば同じ id で送り、決定を受けて反映を返す", async () => {
    const base = tempBase();
    const session = "s-1234abcd";
    const events: Array<{ event: string }> = [];
    const run = requestCodexApprovalViaBroker(approval(session), {
      decisionTimeoutMs: 5_000, approvalsBase: base, approvalsPollMs: 20, onApprovalEvent: (event) => events.push(event),
    });
    // 以前の 10 秒の打ち切りより長く待っても拒否にならない前提で、まず届けられないことを確かめる。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events.map(({ event }) => event)).toEqual(["request", "pending"]);
    // 通知の「許可」で短い接続が承認チャネルを開く。
    const app = await startListener(resolveSocketPath(session));
    try {
      const socket = await app.nextConnection();
      const reader = new SocketLineReader(socket);
      expect(decodeControlMessage(await reader.nextLine())).toMatchObject({ type: "approval_request", id: "codex:thread-1:7" });
      socket.write(JSON.stringify({ type: "approval_decision", v: 1, id: "codex:thread-1:7", decision: "allow" }) + "\n");
      expect(decodeControlMessage(await reader.nextLine())).toMatchObject({ type: "approval_decision_result", id: "codex:thread-1:7", status: "applied" });
      expect(await run).toBe("allow");
      expect(events.map(({ event }) => event)).toEqual(["request", "pending", "resolved"]);
    } finally {
      await app.close();
    }
  });

  it("アプリへの反映通知は Codex への配送まで返さず、承認待ちを残す", async () => {
    const base = tempBase();
    const session = "s-codex-receipt";
    const pending = { ...approval(session), sandboxRetry: true as const, reason: "command failed" };
    const app = await startListener(resolveSocketPath(session));
    const events: string[] = [];
    let onResponse: ((sent: boolean) => void) | undefined;
    try {
      const run = requestCodexApprovalViaBroker(pending, {
        approvalsBase: base,
        onResponse: (callback) => { onResponse = callback; },
        onApprovalEvent: ({ event }) => events.push(event),
      });
      const socket = await app.nextConnection();
      const reader = new SocketLineReader(socket);
      expect(decodeControlMessage(await reader.nextLine())).toMatchObject({
        type: "approval_request", id: pending.id, sandboxRetry: true, reason: "command failed",
      });
      socket.write(JSON.stringify({ type: "approval_decision", v: 1, id: pending.id, decision: "allow" }) + "\n");
      await expect(run).resolves.toBe("allow");
      const reply = reader.nextLine();
      const early = await Promise.race([reply, new Promise((resolve) => setTimeout(() => resolve(null), 100))]);
      expect(early).toBeNull();
      expect(listPendingApprovals(session, base)).toMatchObject([
        { id: pending.id, sandboxRetry: true, reason: "command failed" },
      ]);
      expect(events).not.toContain("resolved");

      expect(onResponse).toBeTypeOf("function");
      onResponse?.(true);
      expect(decodeControlMessage(await reply)).toMatchObject({ type: "approval_decision_result", id: pending.id, status: "applied" });
      expect(listPendingApprovals(session, base)).toEqual([]);
      expect(events).toContain("resolved");
    } finally {
      await app.close();
    }
  });

  it("アプリがつながっていても、受け渡し口の決定が先ならそれで決める", async () => {
    const base = tempBase();
    const session = "s-codex-c";
    const socketPath = resolveSocketPath(session);
    const app = await startListener(socketPath);
    try {
      const run = requestCodexApprovalViaBroker(approval(session), { approvalsBase: base, approvalsPollMs: 20 });
      const socket = await app.nextConnection();
      const message = decodeControlMessage(await new SocketLineReader(socket).nextLine());
      expect(message).toMatchObject({ type: "approval_request", id: "codex:thread-1:7" });
      writeApprovalDecision(session, "codex:thread-1:7", { decision: "deny", atMs: 1 }, base);
      expect(await run).toBe("deny");
    } finally {
      await app.close();
    }
  });
});
