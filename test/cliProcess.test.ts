// 実 Node を起動する CLI 契約・読み込みの回帰テスト。sandbox 外で実行する。
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { fork, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { expect, it } from "vitest";
import { makeTempDir } from "./helpers.js";
import { readPackageVersion } from "../src/shared/version.js";
import { writeRequest } from "../src/commands/chat/chatState.js";
import { OpsLedger } from "../src/ops/ledger.js";
import { openOpsSocket } from "../src/ops/socket.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dist = new URL("../dist/", import.meta.url).href;
const usage = "AI エージェントは `tailii-host agent-guide` を読んでください（通常操作は `tailii-host ops`、外部 Bot の互換入口は `tailii-host chat` / `tailii-host task`）。\n" +
  "usage: tailii <ops|chat|task|tailii-bot|agent-guide|engine|serve|standby|hook|launch|kick|push-token|setup|doctor|hub|self-update|api-agent> [options]\n";
function invoke(args: string[], input = "") {
  const home = makeTempDir("cli-process");
  const legacy = path.join(home, ".pocketclaude"); fs.mkdirSync(legacy); fs.writeFileSync(path.join(legacy, "marker"), "legacy");
  const loader = path.join(home, "loader.mjs"); const log = path.join(home, "modules.log");
  fs.writeFileSync(loader, String.raw`import fs from 'node:fs';
    export async function load(url, context, next) {
      const result = await next(url, context);
      if (url.startsWith(${JSON.stringify(dist)})) fs.appendFileSync(${JSON.stringify(log)}, url + '\n');
      return result;
    }`);
  const result = spawnSync(process.execPath, ["--experimental-loader", loader, cli, ...args], {
    input, encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home, NODE_NO_WARNINGS: "1" },
  });
  const modules = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((url) => url.slice(dist.length)) : [];
  const migrated = fs.existsSync(path.join(home, ".tailii", "marker"));
  fs.rmSync(home, { recursive: true, force: true });
  expect(result.error).toBeUndefined(); return { ...result, modules, migrated };
}
it.each(["--version", "-v"])("%s の出力と終了コード・移行を保つ", (flag) => {
  const result = invoke([flag]); expect(result.status).toBe(0);
  expect(result.stdout).toBe(`${readPackageVersion()}\n`); expect(result.stderr).toBe(""); expect(result.migrated).toBe(true);
  expect(result.modules.some((m) => m.startsWith("engine/") || m.startsWith("approval/") || m.startsWith("hub/"))).toBe(false);
});
it.each([[], ["--help"], ["-h"]])("help の出力・終了コード・移行を保つ: %j", (...args) => {
  const result = invoke(args); expect(result.status).toBe(64); expect(result.stdout).toBe(""); expect(result.stderr).toBe(usage); expect(result.migrated).toBe(true);
});
it("未知のサブコマンドは従来の文面と終了コードで返す", () => {
  const result = invoke(["unknown-command"]); expect(result.status).toBe(69); expect(result.stdout).toBe("");
  expect(result.stderr).toBe("tailii: subcommand 'unknown-command' は TypeScript 版に未移植です。当面は Swift 版 (tailii-host) を使用してください。\n");
  expect(result.migrated).toBe(true);
});
it("standby の無効な fd では移行しない", () => {
  const result = invoke(["standby"]); expect(result.status).toBe(1); expect(result.migrated).toBe(false);
});
it.each(["hook", "serve"])("%s は使うコマンドだけを読み込み、hub 本体を読み込まない", (command) => {
  const result = invoke([command], JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: {} }));
  expect(result.status).toBe(command === "hook" ? 0 : 1);
  expect(result.modules).toContain(command === "hook" ? "approval/hook.js" : "approval/broker.js");
  expect(result.modules).not.toContain("engine/engine.js"); expect(result.modules).not.toContain("hub/hubDaemon.js"); expect(result.modules).not.toContain("hub/sessionHub.js");
  expect(result.modules).not.toContain("commands/setup.js"); expect(result.modules).not.toContain("commands/doctor.js");
});

it("chat send は遅れて届く日本語の指示文を最後まで読む", async () => {
  const prompt = "短い指示文";
  const requestId = "probe-stdin";
  const conversationId = "probe-conversation";
  // 送信済みの依頼を用意する。同じ本文なら engine につながず、重複の応答を返す。
  writeRequest({ requestId, kind: "send", conversationId, session: "s-probe", cwd: process.cwd(), sentAtMs: 1,
    text: prompt, textHash: createHash("sha256").update(prompt).digest("hex").slice(0, 32), state: "sent" });

  // CLI が標準入力を参照した JS の処理が一段落してから親に知らせる。その時点までパイプを空にしておく。
  const notifyStdinAccess = `data:text/javascript,${encodeURIComponent(`
    const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", { ...descriptor, get() {
      Object.defineProperty(process, "stdin", descriptor);
      setImmediate(() => process.send("stdin-ready"));
      return process.stdin;
    } });
  `)}`;
  const child = fork(cli, ["chat", "send", conversationId, "--request-id", requestId, "--json"], {
    execArgv: ["--import", notifyStdinAccess], stdio: ["pipe", "pipe", "inherit", "ipc"], signal: AbortSignal.timeout(5_000),
  });
  const output: Buffer[] = [];
  child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
  child.stdin!.on("error", () => {});
  child.once("message", () => child.stdin!.end(`${prompt}\n`));
  const [code] = await once(child, "close");
  const stdout = Buffer.concat(output).toString("utf8");
  expect(code, stdout).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, duplicate: true, requestId });
});

it("実 CLI が専用ソケットを使い、出力形式を変えても同じ依頼を適用し直さない", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "toc-"));
  const settings = path.join(home, ".tailii", "ops");
  let applied = 0;
  const ledger = new OpsLedger(path.join(settings, "requests"), async () => ({ status: "completed" }), async () => undefined);
  const server = await openOpsSocket(ledger, async (operation, args) => {
    expect(operation).toBe("task.create");
    expect(args).toMatchObject({ draft: false, task: { cwd: home, prompt: "指示文" } });
    return { apply: async () => { applied++; return { status: "completed", taskId: "task-id" }; } };
  }, () => {}, { base: path.join(home, ".tailii", "run"), directory: settings });
  const run = async (args: string[]) => {
    const child = spawn(process.execPath, [cli, "ops", ...args], {
      env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(args[0] === "task" ? "指示文" : undefined);
    const [code] = await once(child, "close");
    expect(code).toBe(0);
    expect(stderr).toBe("");
    return JSON.parse(stdout);
  };
  try {
    const args = ["task", "create", "--cwd", home, "--request-id", "from-cli"];
    const receipt = await run([...args, "--json"]);
    expect(receipt).toEqual({ v: 1, ok: true, status: "completed", requestId: "from-cli", taskId: "task-id" });
    expect(await run(args)).toEqual(receipt);
    expect(await run(["request", "status", "from-cli", "--wait", "0", "--json"])).toEqual(receipt);
    expect(applied).toBe(1);
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
