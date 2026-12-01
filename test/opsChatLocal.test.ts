// opsChatLocal.test.ts — `tailii-host ops chat` の会話を読む・答える動詞（旧 chat の実装を ops の信頼の決め方で呼ぶ）

import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { botMayApprove, readApprovalDecision, removePendingApproval, writePendingApproval } from "../src/approval/approvalMailbox.js";
import type { ChatDeps } from "../src/commands/chat/chatCommand.js";
import { runChatCommand } from "../src/commands/chat/chatCommand.js";
import { opsTrustedChatConfig, rememberOpsSendWatchBaseline, runOpsLocalChat, toOpsResult } from "../src/ops/chatLocal.js";
import { runOpsCommand } from "../src/ops/command.js";
import type { OpsResult } from "../src/ops/contract.js";
import type { callOps } from "../src/ops/socket.js";
import { makeTempDir, makeTempStore } from "./helpers.js";

const CONV = "conv-ops-0001";
const SESSION = `s-ops${"0a".repeat(12)}`;

function settingsRpc(opsApprovalBypass: boolean | undefined, calls: string[] = []): typeof callOps {
  return (async (call: { operation: string }) => {
    calls.push(call.operation);
    if (call.operation !== "task.settings") throw new Error(`unexpected ${call.operation}`);
    return { status: "ok", settings: opsApprovalBypass === undefined ? {} : { opsApprovalBypass } } as OpsResult;
  }) as typeof callOps;
}

function fixture(): Partial<ChatDeps> & { approvalsBase: string } {
  const store = makeTempStore();
  store.put({ name: SESSION, cwd: "/tmp", createdAt: 1, backend: "herdr", claudeSessionId: CONV, providerSessionId: CONV });
  const file = path.join(makeTempDir("ops-chat-transcript"), "c.jsonl");
  fs.writeFileSync(file, "");
  return {
    store: () => store, state: () => "waiting", transcript: () => ({ file, cwd: "/tmp" }),
    approvalsBase: makeTempDir("ops-chat-approvals"), sleep: async () => {}, now: () => 1_000_000,
    connect: async () => { throw new Error("engine は使わない"); },
  };
}

function pending(base: string, id: string): void {
  writePendingApproval({ id, session: SESSION, tool: "Bash", summary: "rm -rf build", cwd: "/tmp", atMs: 1, pid: process.pid }, base);
}

describe("ops chat の読む・答える動詞", () => {
  test("ops の信頼の決め方: 作業フォルダとモデルは絞らず、オートと承認の許可は設定に従う", () => {
    expect(opsTrustedChatConfig(false)).toMatchObject({ allowedRoots: ["/"], allowAuto: false, allowApprove: false,
      allowTakeOver: false, allowSetModel: false });
    expect(opsTrustedChatConfig(true)).toMatchObject({ allowAuto: true, allowApprove: true });
    expect(opsTrustedChatConfig(true)).not.toHaveProperty("allowedModels");
  });

  test("旧 chat の JSON を ops の形に直す", () => {
    expect(toOpsResult('{"v":1,"ok":true,"state":"idle"}\n')).toEqual({ status: "ok", state: "idle" });
    expect(toOpsResult('{"v":1,"ok":false,"error":{"code":"approve_not_allowed","message":"だめ","hint":"人に伝える"},"x":1}'))
      .toEqual({ status: "approve_not_allowed", reason: "だめ", hint: "人に伝える", x: 1 });
    expect(toOpsResult("壊れた出力")).toMatchObject({ status: "host_error" });
  });

  test("承認の拒否はいつでもでき、許可は設定がオンの間だけ", async () => {
    const deps = fixture();
    pending(deps.approvalsBase, "ap-deny");
    const denied = await runOpsLocalChat("approve", [CONV, "ap-deny", "deny", "--reason", "危ない"], settingsRpc(false), deps);
    expect(denied).toMatchObject({ code: 0, result: { status: "ok", decision: "deny" } });
    expect(readApprovalDecision(SESSION, "ap-deny", deps.approvalsBase)).toMatchObject({ decision: "deny", reason: "危ない", by: "cli" });

    pending(deps.approvalsBase, "ap-off");
    for (const rpc of [settingsRpc(false), settingsRpc(undefined)]) {
      const refused = await runOpsLocalChat("approve", [CONV, "ap-off", "allow"], rpc, deps);
      expect(refused.code).toBe(5);
      expect(refused.result.status).toBe("approve_not_allowed");
    }
    expect(readApprovalDecision(SESSION, "ap-off", deps.approvalsBase)).toBeNull();

    pending(deps.approvalsBase, "ap-on");
    const allowed = await runOpsLocalChat("approve", [CONV, "ap-on", "allow"], settingsRpc(true), {
      ...deps, sleep: async () => { removePendingApproval(SESSION, "ap-on", deps.approvalsBase, { decision: "allow", by: "cli" }); },
    });
    expect(allowed).toMatchObject({ code: 0, result: { status: "ok", decision: "allow", applied: true } });
  });

  test("許可モードをオートへ変えるのは設定がオンの間だけで、依頼 ID は省けば発番する", async () => {
    const deps = fixture();
    const refused = await runOpsLocalChat("set-mode", [CONV, "--permission-mode", "auto"], settingsRpc(false), deps);
    expect(refused.code).toBe(5);
    expect(refused.result.status).toBe("auto_not_allowed");
    expect(refused.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("許可モードをオートへ変えるのは、設定がオンなら方針では断らない", async () => {
    const result = await runOpsLocalChat("set-mode", [CONV, "--permission-mode", "auto", "--request-id=mode-on"], settingsRpc(true), fixture());
    expect(result.result.status).not.toBe("auto_not_allowed");
    expect(result.requestId).toBe("mode-on");
  });

  test("承認フックは設定のファイルの opsApprovalBypass で、コマンドの承認の許可を決める", () => {
    const dir = makeTempDir("ops-bypass-settings");
    const file = path.join(dir, "settings.json");
    expect(botMayApprove(file)).toBe(false);
    for (const [value, expected] of [[true, true], [false, false], ["true", false]] as const) {
      fs.writeFileSync(file, JSON.stringify({ opsApprovalBypass: value }));
      expect(botMayApprove(file)).toBe(expected);
    }
    fs.writeFileSync(file, "{壊れた");
    expect(botMayApprove(file)).toBe(false);
  });

  test("読むだけの動詞は設定を読まず、hub が止まっていても会話を読める", async () => {
    const calls: string[] = [];
    const read = await runOpsLocalChat("read", [CONV, "--last", "3"], settingsRpc(true, calls), fixture());
    expect(read).toMatchObject({ code: 0, result: { status: "ok", messages: [] } });
    expect(calls).toEqual([]);
  });

  test("ops chat の入口から呼べて、終了コードと JSON は ops の形で返る", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let printed = "";
    stdout.on("data", (chunk) => { printed += String(chunk); });
    const io = { stdin: process.stdin, stdout, stderr };
    const code = await runOpsCommand(["chat", "watch", "list", "--json"], io, settingsRpc(false));
    expect(code).toBe(0);
    expect(JSON.parse(printed)).toMatchObject({ status: "ok", v: 1, ok: true });
  });

  test("--watch は送信が会話に届いたら登録し、待ちが時間切れでも登録し、断られたら登録しない理由を返す", async () => {
    const run = async (argv: string[], rpc: typeof callOps) => {
      const stdout = new PassThrough();
      let printed = "";
      stdout.on("data", (chunk) => { printed += String(chunk); });
      const code = await runOpsCommand(argv, { stdin: process.stdin, stdout, stderr: new PassThrough() }, rpc);
      return { code, output: JSON.parse(printed) as Record<string, unknown> };
    };
    const cwd = makeTempDir("ops-watch-new");
    const accepted = (conversationId: string): typeof callOps => (async (call: { operation: string }) =>
      call.operation === "chat.new" ? { status: "accepted", conversationId } : { status: "in_progress" }) as typeof callOps;
    const done = await run(["chat", "new", "--cwd", cwd, "--text", "最初の指示", "--watch", "notify", "--watch-ttl", "30", "--json"],
      accepted("11111111-1111-4111-8111-111111111111"));
    expect(done).toMatchObject({ code: 0, output: { status: "accepted", watch: { status: "ok", mode: "notify" } } });
    const waited = await run(["chat", "new", "--cwd", cwd, "--text", "長い指示", "--watch", "continue", "--wait", "0.2", "--json"],
      accepted("22222222-2222-4222-8222-222222222222"));
    expect(waited).toMatchObject({ code: 7, output: { status: "wait_timeout", watch: { status: "ok", mode: "continue" } } });
    const listed = await runOpsLocalChat("watch", ["list"], settingsRpc(false));
    expect(listed.result).toMatchObject({ status: "ok" });
    expect(JSON.stringify(listed.result)).toContain("22222222-2222-4222-8222-222222222222");
    const refused = await run(["chat", "send", "33333333-3333-4333-8333-333333333333", "--text", "続き", "--watch", "notify", "--json"],
      (async () => ({ status: "invalid_state", reason: "だめ" })) as unknown as typeof callOps);
    expect(refused.output).toMatchObject({ status: "invalid_state", watch: { status: "not_registered" } });
    expect((await run(["chat", "send", "33333333-3333-4333-8333-333333333333", "--text", "続き", "--watch-ttl", "30", "--json"], accepted("x"))).code).toBe(2);
    // API 作業のアプリでの承認待ちは、まだ会話に届いていないので見張りを付けない。
    const pendingApproval = await run(["chat", "new", "--cwd", cwd, "--text", "API", "--watch", "notify", "--json"],
      (async () => ({ status: "approval_required", conversationId: "44444444-4444-4444-8444-444444444444" })) as unknown as typeof callOps);
    expect(pendingApproval.output).toMatchObject({ status: "approval_required", watch: { status: "not_registered" } });
  });

  test("同じ依頼 ID の打ち直しは、最初に控えた送る前の基準を使って打ち直しとして登録する", () => {
    const deps = fixture();
    const directory = makeTempDir("ops-watch-baselines");
    const first = rememberOpsSendWatchBaseline("again-1", CONV, deps, directory);
    expect(first.duplicate).toBe(false);
    const second = rememberOpsSendWatchBaseline("again-1", CONV, { ...deps, state: () => "busy" }, directory);
    expect(second).toEqual({ before: first.before, duplicate: true });
    expect(rememberOpsSendWatchBaseline("again-2", CONV, deps, directory).duplicate).toBe(false);
  });

  test("旧 chat は何もせず移った先を案内する", async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string, done?: () => void) => { writes.push(String(chunk)); done?.(); return true; }) as typeof process.stdout.write;
    try {
      expect(await runChatCommand(["send", CONV, "--json"])).toBe(2);
    } finally {
      process.stdout.write = original;
    }
    expect(JSON.parse(writes.join(""))).toMatchObject({ ok: false, error: { code: "chat_command_removed" } });
    expect(JSON.parse(writes.join("")).error.message).toContain("ops chat answer");
  });
});
