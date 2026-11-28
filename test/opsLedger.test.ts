import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpsLedger } from "../src/ops/ledger.js";
import { opsOwner, readOpsToken } from "../src/ops/privateFiles.js";
import { callOps, openOpsSocket } from "../src/ops/socket.js";

let directory: string;
const uid = opsOwner();

beforeEach(() => {
  // Unix socket のパス長上限に収める。
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tol-"));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe("ops 台帳", () => {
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
});
