import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runOpsCommand } from "../src/ops/command.js";
import type { OpsCall } from "../src/ops/socket.js";

function commandIO(isTTY = false, input = "") {
  let stdout = "";
  let stderr = "";
  const io = {
    stdin: Object.assign(Readable.from(input ? [input] : []), { isTTY }) as unknown as NodeJS.ReadStream,
    stdout: { write: (value: string, done: () => void) => { stdout += value; done(); } } as unknown as typeof process.stdout,
    stderr: { write: (value: string, done: () => void) => { stderr += value; done(); } } as unknown as typeof process.stderr,
  };
  return { io, output: () => ({ stdout, stderr }) };
}

describe("ops の CLI 契約", () => {
  it.each([
    [["chat", "take-over", "conv"], "chat.take-over", { conversationId: "conv" }],
    [["chat", "stop", "conv"], "chat.stop", { conversationId: "conv" }],
    [["chat", "delete", "conv"], "chat.delete", { conversationId: "conv" }],
    [["chat", "set-model", "conv", "--model", "sonnet"], "chat.set-model", { conversationId: "conv", model: "sonnet" }],
    [["worktree", "delete", "/example"], "worktree.delete", { path: "/example" }],
    [["settings", "set-backend", "--backend", "herdr"], "settings.set-backend", { backend: "herdr" }],
  ])("承認対象の操作を型付きの引数で送り、承認待ちを返す", async (argv, operation, args) => {
    const { io, output } = commandIO();
    const rpc = vi.fn().mockResolvedValue({ status: "approval_required" });
    expect(await runOpsCommand([...argv, "--request-id", "id", "--json"], io, rpc)).toBe(8);
    expect(rpc.mock.calls).toEqual([[{ operation, requestId: "id", args }]]);
    expect(JSON.parse(output().stdout)).toMatchObject({ status: "approval_required", requestId: "id" });
  });

  it("送信の --wait は初回承認待ちをすぐ返し、状態確認の --wait は同じ依頼を追う", async () => {
    const { io } = commandIO();
    const rpc = vi.fn().mockResolvedValue({ status: "approval_required" });
    expect(await runOpsCommand(["chat", "send", "conv", "--permission-mode", "auto", "--text", "本文", "--wait", "--request-id", "id"], io, rpc)).toBe(8);
    expect(rpc).toHaveBeenCalledTimes(1);
    rpc.mockResolvedValueOnce({ status: "approval_required" }).mockResolvedValueOnce({ status: "approval_denied" });
    expect(await runOpsCommand(["request", "status", "id", "--wait=2"], io, rpc)).toBe(9);
    expect(rpc.mock.calls.slice(1).map(([call]) => call)).toEqual([
      { operation: "request.status", requestId: "id", args: {} },
      { operation: "request.status", requestId: "id", args: {} },
    ]);
  });
  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])("task create の登録は JSON 形式・TTY の有無で変わらない (%s, %s)", async (json, tty) => {
    const { io, output } = commandIO(tty, "共通本文");
    const rpc = vi.fn(async () => ({ status: "completed" }));
    for (const draft of [false, true]) {
      const args = ["task", "create", "--cwd", "/ops/root", "--prompt", "共通本文",
        ...(json ? ["--json"] : []), ...(draft ? ["--draft"] : [])];
      expect(await runOpsCommand(args, io, rpc)).toBe(0);
      const call = rpc.mock.lastCall as unknown as [OpsCall];
      expect(call[0]).toMatchObject({ operation: "task.create", requestId: expect.any(String),
        args: { draft, task: { cwd: "/ops/root", prompt: "共通本文" } } });
      expect(call[0].args).not.toHaveProperty("json");
    }
    expect(output().stderr).toBe("");
  });

  it("待機指定は論理引数に含めず、0 秒で通常の状態照会を行う", async () => {
    const { io, output } = commandIO(false, "入力");
    const rpc = vi.fn()
      .mockResolvedValueOnce({ status: "accepted", conversationId: "chat" })
      .mockResolvedValueOnce({ status: "awaiting_input" });
    expect(await runOpsCommand(["chat", "send", "chat", "--request-id=id", "--wait=0", "--json"], io, rpc)).toBe(17);
    expect(rpc.mock.calls).toEqual([
      [{ operation: "chat.send", requestId: "id", args: { conversationId: "chat", text: "入力" } }],
      [{ operation: "request.status", requestId: "id", args: {} }],
    ]);
    expect(JSON.parse(output().stdout)).toEqual({ v: 1, ok: false, status: "awaiting_input", requestId: "id" });
  });
  it("通常出力と JSON に同じ依頼状態と会話内の入力待ちを出す", async () => {
    const status = {
      status: "awaiting_input", stage: "turn", reply: "選択してください",
      waiting: { question: { id: "question-id", options: ["はい", "いいえ"] } },
      latest: { status: "in_progress" },
    };
    const plain = commandIO();
    const json = commandIO();
    const rpc = vi.fn().mockResolvedValue(status);
    const args = ["request", "status", "id"];
    expect(await runOpsCommand(args, plain.io, rpc)).toBe(17);
    expect(await runOpsCommand([...args, "--json"], json.io, rpc)).toBe(17);
    expect(plain.output().stdout).toBe("");
    expect(json.output().stderr).toBe("");
    expect(JSON.parse(plain.output().stderr)).toEqual(JSON.parse(json.output().stdout));
    expect(JSON.parse(plain.output().stderr)).toEqual({ ...status, requestId: "id", ok: false, v: 1 });
  });
});
