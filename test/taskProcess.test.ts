import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { defaultTmuxPath, tmuxInstalled } from "../src/backend/tmux.js";
import { decodeControlMessage } from "../src/protocol.js";
import { LineQueue } from "./helpers.js";

describe.skipIf(process.env["TAILII_TEST_TASK_PROCESS"] !== "1")("タスクの実プロセス", () => {
  it("engine で登録し、本物の hub が子 engine を経由して偽 Claude を起動する", async () => {
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    expect(fs.existsSync(cli), "このワークツリーでビルドした dist/cli.js が必要").toBe(true);
    expect(tmuxInstalled(), "host が使う tmux が必要").toBe(true);
    const tmuxCommand = defaultTmuxPath();
    // Unix socket のパス長を抑え、実 HOME・実 tmux とパスを共有しない。
    const root = fs.mkdtempSync("/tmp/tq-");
    const home = path.join(root, "home");
    const tmux = path.join(root, "tmux");
    const bin = path.join(home, ".local", "bin");
    const cwd = path.join(home, "work");
    const fakeStarted = path.join(root, "claude-started");
    const resolvedClaude = path.join(root, "claude-path");
    const tmuxConfig = path.join(home, ".tmux.conf");
    const fakeShell = path.join(bin, "task-smoke-shell");
    const env = { HOME: home, TMPDIR: root, TMUX_TMPDIR: tmux, SHELL: "/bin/sh",
      PATH: [bin, path.dirname(tmuxCommand), "/usr/bin", "/bin"].join(":") };
    const children: ReturnType<typeof spawn>[] = [];
    const logs: string[] = [];
    try {
      for (const directory of [bin, tmux, cwd]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2.1.322 (Claude Code)'; exit 0; fi
printf '%s\\n' "$@" > '${fakeStarted}'
exec /bin/sleep 90
`, { mode: 0o700 });
      // 起動器が PATH を作り直すので、隔離 tmux の pane シェルでも偽物を最優先にする。
      fs.writeFileSync(fakeShell, `#!/bin/sh
export PATH='${bin}':"$PATH"
exec /bin/sh "$@"
`, { mode: 0o700 });
      fs.writeFileSync(tmuxConfig, `set-option -g default-shell '${fakeShell}'\n`);
      execFileSync(tmuxCommand, ["-f", tmuxConfig, "new-session", "-d", "-s", "task-smoke-keeper", "sleep 90"], { env, cwd });
      execFileSync(tmuxCommand, ["new-window", "-d", "-t", "task-smoke-keeper",
        `command -v claude > '${resolvedClaude}'`], { env: { ...env, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" }, cwd });
      await vi.waitFor(() => expect(fs.readFileSync(resolvedClaude, "utf8").trim()).toBe(path.join(bin, "claude")));

      function start(args: string[]) {
        const child = spawn(process.execPath, [cli, ...args], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
        children.push(child);
        child.stderr.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
        return child;
      }
      const hub = start(["hub", "--interval-seconds", "1"]);
      hub.stdout.resume();
      await vi.waitFor(() => expect(fs.existsSync(path.join(home, ".tailii", "run", "hub.sock"))).toBe(true), { timeout: 10_000 });
      console.log("タスクの通し確認: 隔離 hub の socket が起動");

      const engine = start(["engine"]);
      const lines = new LineQueue();
      createInterface({ input: engine.stdout }).on("line", (line) => lines.push(line));
      const send = (message: object) => engine.stdin.write(JSON.stringify({ v: 1, ...message }) + "\n");
      expect(decodeControlMessage(await lines.nextOfType("channel_hello"))).toMatchObject({ taskQueue: 1 });
      send({ type: "channel_hello", maxVersion: 2 });
      let taskId = "";
      await vi.waitFor(async () => {
        send({ type: "task_put", id: "smoke-put", task: { cwd, prompt: "通し確認用の指示", createWorktree: false } });
        const response = decodeControlMessage(await lines.nextOfType("task_put_result", 3_000));
        expect(response).toMatchObject({ ok: true });
        if (response.type === "task_put_result" && response.ok) taskId = response.task.id;
      }, { timeout: 12_000, interval: 250 });
      console.log("タスクの通し確認: engine 経由で登録済み");

      await vi.waitFor(() => {
        const ledger = JSON.parse(fs.readFileSync(path.join(home, ".tailii", "tasks", "tasks.json"), "utf8")) as {
          id: string; sessionName?: string; sessionId?: string; launch?: { phase: string };
        }[];
        const current = ledger.find((entry) => entry.id === taskId);
        expect(current?.sessionName).toMatch(/^s-tsk[a-f0-9]{16}$/);
        expect(current?.sessionId).toBeTruthy();
        expect(["started", "sent"]).toContain(current?.launch?.phase);
        expect(fs.readFileSync(fakeStarted, "utf8")).toContain(current!.sessionId);
      }, { timeout: 30_000 });
      console.log("タスクの通し確認: 子 engine が偽 Claude を起動し、台帳に会話 ID を保存済み");

      async function runTaskClient(args: string[]) {
        const client = start(args);
        const exited = once(client, "close");
        let output = "";
        client.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
        client.stdin.end("コマンドからの提案です\n");
        const [code] = await exited;
        return { code, response: JSON.parse(output) as Record<string, unknown> };
      }
      const draftRequest = "smoke-cli-draft";
      const flags = ["--json", "--cwd", cwd, "--request-id", draftRequest];
      expect(await runTaskClient(["task", "add", ...flags])).toMatchObject({
        code: 2, response: { ok: false, error: "task_command_removed" },
      });
      const propose = ["ops", "task", "create", "--draft", "--agent", "claude", "--permission-mode", "default", ...flags];
      const draft = await runTaskClient(propose);
      expect(draft).toMatchObject({
        code: 0, response: { ok: true, status: "completed", requestId: draftRequest,
          task: { id: expect.any(String), status: "draft", createdBy: "command" } },
      });
      expect(await runTaskClient(propose)).toEqual(draft);
      const saved = JSON.parse(fs.readFileSync(path.join(home, ".tailii", "tasks", "tasks.json"), "utf8")) as {
        status: string; requestId: string; createdBy: string;
      }[];
      expect(saved.filter((task) => task.status === "draft")).toMatchObject([{ requestId: draftRequest, createdBy: "command" }]);
    } catch (error) {
      throw new Error(`通し確認の停止位置と子プロセスのログ\n${logs.join("")}`, { cause: error });
    } finally {
      // hub の後継起動を呼ばず、このテスト専用のプロセスグループと tmux サーバーだけを片付ける。
      for (const child of children.reverse()) {
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) continue;
        const closed = once(child, "close");
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* 起動の途中で終わった子も許容する。 */ }
        await closed;
      }
      try { execFileSync(tmuxCommand, ["kill-server"], { env, stdio: "ignore" }); } catch { /* すでに終了したサーバー。 */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
