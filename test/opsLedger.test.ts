import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpsLedger, opsArgsDigest } from "../src/ops/ledger.js";
import type { OpsPlan } from "../src/ops/contract.js";
import { opsOwner, readOpsToken, setupOpsToken } from "../src/ops/privateFiles.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";
import { callOps, openOpsSocket } from "../src/ops/socket.js";

let directory: string;
const uid = opsOwner();

beforeEach(() => {
  // Unix socket のパス長上限に収める。
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tol-"));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe("ops 台帳", () => {
  function approvalPlan(target = { path: "/verified" }): OpsPlan {
    return { target, approval: { summary: { target: target.path, impact: "削除" } },
      apply: async () => { throw new Error("apply must reopen the saved target"); } };
  }

  it("未登録の受付を再試行でき、再起動後も保存した対象と最初の決定だけを使う", async () => {
    let registered = false;
    let applied = 0;
    let preflight = 0;
    const options = { hasApprover: () => registered, reopen: async (_operation: string, target: Record<string, unknown>) => {
      expect(target).toEqual({ path: "/verified" });
      return { apply: async () => { applied++; return { status: "completed", deleted: true }; } };
    } };
    const start = () => new OpsLedger(directory, async () => ({ status: "turn_completed" }), async () => undefined, () => 1000, options);
    const handler = async () => { preflight++; return approvalPlan(); };
    const ledger = start();
    expect(await ledger.execute(uid, "worktree.delete", { path: "/supplied" }, "id", handler)).toEqual({ status: "app_update_required" });
    expect(await ledger.status(uid, "id")).toEqual({ status: "not_found" });
    expect(ledger.listApprovals()).toEqual([]);
    registered = true;
    expect(await ledger.execute(uid, "worktree.delete", { path: "/supplied" }, "id", handler)).toMatchObject({ status: "approval_required" });
    const restarted = start();
    const snapshot = restarted.getApproval("id")!;
    const notifications: number[] = [];
    restarted.subscribeApprovals((approval) => { notifications.push(approval.revision); });
    expect(snapshot).toMatchObject({ status: "approval_required", expiresAt: 1_801_000, revision: 1 });
    expect(restarted.decideApproval("id", "bad", snapshot.expiresAt, "allow").status).toBe("invalid_arguments");
    expect(restarted.decideApproval("id", snapshot.digest, snapshot.expiresAt + 1, "allow").status).toBe("invalid_arguments");
    expect(restarted.decideApproval("id", snapshot.digest, snapshot.expiresAt, "allow").status).toBe("in_progress");
    expect(restarted.decideApproval("id", snapshot.digest, snapshot.expiresAt, "deny").status).toBe("already_decided");
    await Promise.all(restarted.pendingWork());
    expect(restarted.getApproval("id")).toMatchObject({ status: "completed", revision: 3 });
    expect(await restarted.execute(uid, "worktree.delete", { path: "/supplied" }, "id", handler)).toEqual({ status: "completed", deleted: true });
    expect(notifications).toEqual([2, 3]);
    expect({ applied, preflight }).toEqual({ applied: 1, preflight: 2 });
  });

  it("拒否と期限切れを同じ行に保存し、期限ちょうどの許可を受け付けない", async () => {
    let now = 1_000;
    const reopen = async () => { throw new Error("must not run"); };
    const ledger = new OpsLedger(directory, async () => ({ status: "completed" }), async () => undefined, () => now,
      { hasApprover: () => true, reopen });
    for (const id of ["deny", "expire"]) await ledger.execute(uid, "chat.delete", {}, id, async () => approvalPlan());
    const denied = ledger.getApproval("deny")!;
    const expires = ledger.getApproval("expire")!;
    expect(ledger.decideApproval("deny", denied.digest, denied.expiresAt, "deny").status).toBe("approval_denied");
    now = expires.expiresAt;
    expect(ledger.decideApproval("expire", expires.digest, expires.expiresAt, "allow").status).toBe("approval_expired");
    expect(ledger.listApprovals()).toMatchObject([
      { requestId: "deny", revision: 2, status: "approval_denied" },
      { requestId: "expire", revision: 2, status: "approval_expired" },
    ]);
    expect(await ledger.status(uid, "expire")).toEqual({ status: "approval_expired" });
    expect(ledger.pendingWork()).toEqual([]);
  });

  it.each([
    ["pending", "partially_failed"],
    ["in_progress", "outcome_unknown"],
    ["completed", "completed"],
  ])("再起動時に段階の永続記録を使い、%s の段階を繰り返さない", async (stageState, expectedStatus) => {
    const reached = Promise.withResolvers<void>();
    const stranded = new Promise<never>(() => {});
    let attempts = 0;
    const start = () => new OpsLedger(directory, async () => ({ status: "completed" }), async () => undefined, Date.now, {
      hasApprover: () => true,
      reopen: async (): Promise<OpsPlan> => ({ apply: async (context) => {
        attempts++;
        await context!.stage("stop", async () => ({ status: "completed", stopped: true }));
        if (stageState === "pending") { reached.resolve(); await stranded; }
        await context!.stage("start", async () => {
          if (stageState === "in_progress") { reached.resolve(); await stranded; }
          return { status: "completed", session: "new-session" };
        });
        reached.resolve();
        return stranded;
      } }),
    });
    const ledger = start();
    const plan = approvalPlan();
    plan.approval!.stages = ["stop", "start"];
    await ledger.execute(uid, "chat.take-over", {}, "id", async () => plan);
    const approval = ledger.getApproval("id")!;
    ledger.decideApproval("id", approval.digest, approval.expiresAt, "allow");
    await reached.promise;
    const restarted = start();
    expect(await restarted.status(uid, "id")).toMatchObject({
      status: expectedStatus,
      stages: [{ name: "stop", status: "completed" }, { name: "start", status: stageState }],
      ...(stageState === "completed" ? { session: "new-session" } : { failedStage: "start" }),
    });
    expect(restarted.getApproval("id")?.revision).toBeGreaterThan(approval.revision);
    expect(attempts).toBe(1);
  });
  it("実体を再解決せず結果を再送し、別 UID の照会と異なる内容の再送を分ける", async () => {
    const reopen = () => new OpsLedger(directory, async () => ({ status: "completed" }), async () => undefined);
    let checks = 0;
    const handler = async () => {
      checks++;
      return { target: { cwd: "/confirmed-dir" }, apply: async () => ({ status: "completed", id: "task-id" }) };
    };
    const first = reopen();
    expect(await first.execute(uid, "task.create", { draft: true, extra: { b: 1, a: 2 } }, "id", handler))
      .toEqual({ status: "completed", id: "task-id" });
    const restarted = reopen();
    expect(await restarted.execute(uid, "task.create", { extra: { a: 2, b: 1 }, draft: true }, "id", handler))
      .toEqual({ status: "completed", id: "task-id" });
    expect(await restarted.status(uid, "id")).toEqual({ status: "completed", id: "task-id" });
    expect(await restarted.status(uid + 1, "id")).toEqual({ status: "not_found" });
    expect(await restarted.execute(uid + 1, "task.create", { draft: true }, "id", handler))
      .toEqual({ status: "request_id_conflict" });
    expect(await restarted.execute(uid, "task.create", { draft: false }, "id", handler))
      .toEqual({ status: "request_id_conflict" });
    expect(checks).toBe(1);
  });

  it("受付前の失敗では ID を確保せず、不明な適用は再起動で再実行しない", async () => {
    const existing = new OpsLedger(directory, async () => ({ status: "completed" }), async () => undefined);
    let checks = 0;
    const handler = async () => {
      if (++checks === 1) return { status: "busy" };
      return { target: { id: "task" }, apply: () => new Promise<never>(() => {}) };
    };
    expect(await existing.execute(uid, "task.retry", {}, "id", handler)).toEqual({ status: "busy" });
    expect(await existing.status(uid, "id")).toEqual({ status: "not_found" });
    void existing.execute(uid, "task.retry", {}, "id", handler);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const restarted = new OpsLedger(directory, async () => ({ status: "completed" }), async () => undefined);
    expect(await restarted.execute(uid, "task.retry", {}, "id", handler)).toEqual({ status: "outcome_unknown" });
    expect(await restarted.status(uid, "id")).toEqual({ status: "outcome_unknown" });
    expect(checks).toBe(2);
  });

  it("送信受付とターン結果を個別に保持し、期限後も ID を再使用しない", async () => {
    let now = 1000;
    let turn = "in_progress";
    const reopen = () => new OpsLedger(directory, async () => ({ status: turn, reply: "reply" }), async () => undefined, () => now);
    const ledger = reopen();
    const receipt = { status: "accepted", turnId: "turn-id" };
    const handler = async () => ({ turn: true as const, apply: async () => receipt });
    expect(await ledger.execute(uid, "chat.send", {}, "id", handler)).toEqual(receipt);
    expect(await ledger.status(uid, "id")).toMatchObject({ status: "in_progress" });
    turn = "awaiting_input";
    expect(await ledger.status(uid, "id")).toMatchObject({ status: "awaiting_input" });
    turn = "turn_completed";
    expect(await ledger.status(uid, "id")).toEqual({ status: "turn_completed", reply: "reply" });
    const restarted = reopen();
    turn = "not_found";
    expect(await restarted.status(uid, "id")).toEqual({ status: "turn_completed", reply: "reply" });
    expect(await restarted.execute(uid, "chat.send", {}, "id", handler)).toEqual(receipt);
    now += 30 * 24 * 60 * 60 * 1000;
    expect(await restarted.status(uid, "id")).toEqual({ status: "request_history_expired" });
    expect(await restarted.execute(uid, "chat.send", {}, "id", handler)).toEqual({ status: "request_history_expired" });
    const files = fs.readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(directory, files[0]!), "utf8"))).toEqual({ owner: uid, expired: true });
  });

  it("実ソケットで資格情報を確認し、切断後の再送で適用を繰り返さない", async () => {
    const base = path.join(directory, "run");
    const auth = path.join(directory, "auth");
    const ledger = new OpsLedger(path.join(directory, "records"), async () => ({ status: "completed" }), async () => undefined);
    let applied = 0;
    let start: () => void;
    let finish: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const server = await openOpsSocket(ledger, async () => ({
      apply: async () => { applied++; start(); await finished; return { status: "completed", taskId: "task" }; },
    }), () => {}, { base, directory: auth });
    const rpc = (operation: string) => callOps({ operation, requestId: "id", args: { draft: true } }, { base, directory: auth });
    try {
      const socketPath = path.join(base, "ops.sock");
      const untrusted = net.createConnection(socketPath);
      await once(untrusted, "connect");
      untrusted.write(JSON.stringify({ operation: "task.create", requestId: "id", args: {}, uid }) + "\n");
      const [invalid] = await once(untrusted, "data");
      expect(JSON.parse(String(invalid))).toEqual({ status: "authentication_failed" });
      untrusted.destroy();

      const client = net.createConnection(socketPath);
      await once(client, "connect");
      client.write(JSON.stringify({ operation: "task.create", requestId: "id", args: { draft: true }, token: readOpsToken(auth), uid: uid + 1 }) + "\n");
      await started;
      client.destroy();
      expect(await rpc("request.status")).toEqual({ status: "in_progress" });
      expect(await rpc("task.create")).toEqual({ status: "in_progress" });
      expect(await callOps({ operation: "task.create", requestId: "id", args: { draft: false } }, { base, directory: auth }))
        .toEqual({ status: "request_id_conflict" });
      finish!();
      await Promise.all(ledger.pendingWork());
      expect(await rpc("task.create")).toEqual({ status: "completed", taskId: "task" });
      expect(applied).toBe(1);
    } finally {
      finish!();
      await server.close();
    }
  });

  it("Codex の初回送信待ちで接続が切れても、同じ依頼の台帳を確認する", async () => {
    const base = path.join(directory, "run");
    const auth = path.join(directory, "auth");
    const operation = "chat.new";
    const requestId = "slow-codex";
    const args = { agent: "codex", text: "first message" };
    const receipt = { status: "accepted", conversationId: "codex-thread" };
    const completed = { ...receipt, status: "turn_completed" };
    let turn = { ...receipt, status: "in_progress" };
    const ledger = new OpsLedger(path.join(directory, "records"), async () => turn, async () => undefined);
    const sending = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    let starts = 0;
    let sends = 0;
    const server = await openOpsSocket(ledger, async () => ({
      turn: true,
      apply: async () => {
        starts++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        sends++;
        sending.resolve();
        await delivered.promise;
        return receipt;
      },
    }), () => {}, { base, directory: auth });
    const options = { base, directory: auth };
    const lookup = (lookupArgs = args) => callOps({
      operation: "request.receipt", requestId, args: { operation, digest: opsArgsDigest(lookupArgs) },
    }, options);
    try {
      const response = callOps({ operation, requestId, args }, { ...options, timeoutMs: 100 });
      await sending.promise;
      expect(await response).toEqual({ status: "in_progress" });
      expect(await lookup({ ...args, text: "different request" })).toEqual({ status: "request_id_conflict" });
      delivered.resolve();
      await Promise.all(ledger.pendingWork());
      expect(await lookup()).toEqual(receipt);
      turn = completed;
      expect(await callOps({ operation: "request.status", requestId, args: {} }, options)).toEqual(completed);
      expect(await lookup()).toEqual(completed);
      expect({ starts, sends }).toEqual({ starts: 1, sends: 1 });
    } finally {
      delivered.resolve();
      await Promise.all(ledger.pendingWork());
      await server.close();
    }
  });

  it("Codex の初回送信の受付応答が EOF で失われても、同じ依頼の受付を返す", async () => {
    const auth = path.join(directory, "auth");
    const token = setupOpsToken(auth);
    const operation = "chat.new";
    const requestId = "lost-codex-response";
    const args = { agent: "codex", text: "first message" };
    const receipt = { status: "accepted", conversationId: "codex-thread" };
    const ledger = new OpsLedger(path.join(directory, "records"), async () => ({ status: "in_progress" }), async () => undefined);
    const seen: Record<string, unknown>[] = [];
    let applied = 0;
    const server = net.createServer((socket) => {
      const splitter = new NdjsonLineSplitter();
      socket.on("data", (chunk: Buffer) => splitter.push(chunk, (line) => {
        const request = JSON.parse(line.toString("utf8"));
        seen.push(request);
        if (request.operation === operation) {
          void ledger.execute(uid, operation, request.args, request.requestId, async () => ({
            turn: true, apply: async () => { applied++; return receipt; },
          })).then(() => socket.end(), () => socket.destroy());
        } else if (request.operation === "request.receipt") {
          void ledger.status(uid, request.requestId, request.args)
            .then((result) => socket.end(JSON.stringify(result) + "\n"), () => socket.destroy());
        } else socket.destroy();
      }));
    });
    server.listen(path.join(directory, "ops.sock"));
    await once(server, "listening");
    try {
      expect(await callOps({ operation, requestId, args }, { base: directory, directory: auth, timeoutMs: 1_000 })).toEqual(receipt);
      expect(seen).toEqual([
        { operation, requestId, args, token },
        { operation: "request.receipt", requestId, args: { operation, digest: opsArgsDigest(args) }, token },
      ]);
      expect(applied).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
