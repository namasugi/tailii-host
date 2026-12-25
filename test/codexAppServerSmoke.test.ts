import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { CodexAppServerManager } from "../src/codex/codexAppServer.js";

const runner = fileURLToPath(new URL("../scripts/with-codex-app-server.mjs", import.meta.url));

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

test("Vitest では実物の App Server を自動起動しない", async () => {
  expect(process.env["TAILII_CODEX_APP_SERVER_AUTO_START"]).toBe("off");
  const dir = mkdtempSync(path.join(tmpdir(), "codex-no-start-"));
  try {
    const manager = new CodexAppServerManager({
      codexHome: dir,
      // ガードが退行しても実物の Codex を起動しない。
      codexPath: path.join(dir, "missing"),
      startupTimeoutMs: 100,
    });
    await expect(manager.ensureRunning()).rejects.toThrow("Codex App Server auto-start is disabled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("スモークの中断処理は稼働中の操作専用サーバーの終了を待つ", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-stop-operation-"));
  const codexPath = path.join(dir, "codex");
  const signalMarker = path.join(dir, "term");
  writeFileSync(codexPath, `#!/usr/bin/env node
    const { writeFileSync } = require("node:fs");
    const { createInterface } = require("node:readline");
    setInterval(() => {}, 1_000);
    process.on("SIGTERM", () => writeFileSync(${JSON.stringify(signalMarker)}, ""));
    createInterface(process.stdin).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        console.log(JSON.stringify({ id, result: { userAgent: "fixture/0.177.3", codexHome: process.env.CODEX_HOME } }));
      }
    });
  `, { mode: 0o700 });
  vi.stubEnv("TAILII_CODEX_APP_SERVER_AUTO_START", "on");
  const manager = new CodexAppServerManager({ codexHome: dir, codexPath });
  let ready!: (pid: number) => void;
  const activePid = new Promise<number>((resolve) => { ready = resolve; });
  let finish!: () => void;
  const active = new Promise<void>((resolve) => { finish = resolve; });
  const operation = manager.withArchiveOperationServer(async (_connection, _version, _home, [pid]) => {
    if (pid === undefined) throw new Error("operation pid missing");
    ready(pid);
    await active;
  });
  try {
    const pid = await Promise.race([activePid, operation.then(() => { throw new Error("operation not active"); })]);
    expect(processIsGone(pid)).toBe(false);
    await manager.stopArchiveOperationServers();
    expect(existsSync(signalMarker)).toBe(true);
    expect(processIsGone(pid)).toBe(true);
  } finally {
    await manager.stopArchiveOperationServers();
    finish();
    await operation;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("終わったプロセスの片付けを待つ間も、操作専用サーバーの操作を失敗にしない", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-operation-reap-"));
  const codexPath = path.join(dir, "codex");
  writeFileSync(codexPath, `#!/usr/bin/env node
    require("node:readline").createInterface(process.stdin).on("line", (line) => {
      const { id } = JSON.parse(line);
      if (id !== undefined) console.log(JSON.stringify({ id, result: { userAgent: "fixture/0.177.3" } }));
    });
  `, { mode: 0o700 });
  vi.stubEnv("TAILII_CODEX_APP_SERVER_AUTO_START", "on");
  const manager = new CodexAppServerManager({ codexHome: dir, codexPath });
  // macOS は、終わって片付け待ちのプロセスだけになったグループへの合図も確認も EPERM で断る。
  const kill = process.kill.bind(process);
  let refused = 0;
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid < 0 && refused++ < 3) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });
  try {
    expect(await manager.withArchiveOperationServer((connection) => connection.request("fixture/read", {}, 2_000)))
      .toEqual({ userAgent: "fixture/0.177.3" });
    expect(refused).toBeGreaterThan(3);
  } finally {
    spy.mockRestore();
    await manager.stopArchiveOperationServers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("操作専用サーバーの応答に U+2028 / U+2029 が入っていても受け取る", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-operation-separator-"));
  const codexPath = path.join(dir, "codex");
  // JSON.stringify は Codex と同じく、この 2 文字をエスケープせずに書く。
  writeFileSync(codexPath, `#!/usr/bin/env node
    const { createInterface } = require("node:readline");
    createInterface(process.stdin).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize"
        ? { userAgent: "fixture/0.177.3", codexHome: process.env.CODEX_HOME }
        : { title: "前\\u2028中\\u2029後" };
      process.stdout.write(JSON.stringify({ id, result }) + "\\n");
    });
  `, { mode: 0o700 });
  vi.stubEnv("TAILII_CODEX_APP_SERVER_AUTO_START", "on");
  const manager = new CodexAppServerManager({ codexHome: dir, codexPath });
  try {
    const result = await manager.withArchiveOperationServer((connection) => connection.request("fixture/read", {}, 2_000));
    expect(result).toEqual({ title: "前 中 後" });
  } finally {
    await manager.stopArchiveOperationServers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["成功", "success", 0],
  ["アサーション失敗", "assertion", 1],
  ["起動失敗", "startup", 1],
  ["起動中の SIGTERM", "signal-startup", 143],
  ["テスト中の SIGTERM", "signal-smoke", 143],
] as const)("%sの後、App Server の子と socket を残さない", async (_label, scenario, status) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-smoke-regression-"));
  const codex = path.join(dir, "codex");
  const stateFile = path.join(dir, "state.json");
  const signalMarker = path.join(dir, "term");
  const watchdogMarker = path.join(dir, "watchdog");
  const smokeMarker = path.join(dir, "smoke");
  // Codex と同じ socket の配置を使う子。SIGTERM を受けても終了しない。
  writeFileSync(codex, `#!/usr/bin/env node
    const assert = require("node:assert/strict");
    const { createHash } = require("node:crypto");
    const fs = require("node:fs");
    const net = require("node:net");
    const path = require("node:path");
    assert.equal(process.argv[2], "app-server");
    assert.equal(process.argv[3], "--listen");
    const socket = process.argv[4].slice("unix://".length);
    assert.equal(socket, path.join(process.env.CODEX_HOME, "app-server-control", "app-server-control.sock"));
    assert.equal(fs.realpathSync(process.env.HOME), process.cwd());
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    const shared = path.join(fs.realpathSync("/tmp"), "codex-daemon-" + process.geteuid());
    fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
    const canonical = path.join(fs.realpathSync(path.dirname(socket)), path.basename(socket));
    const physical = path.join(shared, createHash("sha256").update(canonical).digest("hex"));
    const lock = physical + ".lock";
    fs.writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(signalMarker)}, ""));
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ pid: process.pid, home: process.env.HOME, physical, lock }));
    const scenario = ${JSON.stringify(scenario)};
    if (scenario === "startup") process.exit(23);
    let listener;
    if (scenario !== "signal-startup") {
      listener = net.createServer().listen(physical, () => fs.symlinkSync(physical, socket));
    }
    // テスト用 runner が壊れたときも、この試験用の子自身は終了する。
    setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(watchdogMarker)}, "");
      function finish() {
        fs.rmSync(physical, { force: true });
        fs.rmSync(lock, { force: true });
        fs.rmSync(process.env.HOME, { recursive: true, force: true });
        process.exit(98);
      }
      if (listener === undefined) finish();
      else listener.close(finish);
    }, 8000);
  `, { mode: 0o700 });
  const smoke = `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const path = require("node:path");
    assert.equal(process.env.TAILII_CODEX_APP_SERVER_AUTO_START, "off");
    assert.equal(process.env.TAILII_CODEX_APP_SERVER_REPLACE, "off");
    assert.equal(process.env.TAILII_CODEX_APP_SERVER_HOME, process.env.CODEX_HOME);
    assert.equal(process.env.TAILII_CONVERSATION, undefined);
    assert.equal(process.env.CODEX_HOME, path.join(process.env.HOME, ".codex"));
    assert(fs.statSync(path.join(process.env.CODEX_HOME, "app-server-control", "app-server-control.sock")).isSocket());
    fs.writeFileSync(${JSON.stringify(smokeMarker)}, "");
    const scenario = ${JSON.stringify(scenario)};
    assert.notEqual(scenario, "assertion", "mock smoke assertion");
    if (scenario === "signal-smoke") setTimeout(() => process.exit(98), 8000);
  `;
  const child = spawn(process.execPath, [runner, codex, "--", process.execPath, "-e", smoke], {
    env: { ...process.env, OPENAI_API_KEY: "ambient-test-key", CODEX_HOME: dir, TAILII_CONVERSATION: "ambient-test" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    if (scenario === "signal-startup" || scenario === "signal-smoke") {
      const marker = scenario === "signal-startup" ? stateFile : smokeMarker;
      for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(20);
      expect(existsSync(marker), stderr).toBe(true);
      child.kill("SIGTERM");
    }
    expect(await closed, stderr).toEqual([status, null]);
    if (scenario === "assertion") expect(stderr).toContain("mock smoke assertion");
    if (scenario === "startup") expect(stderr).toContain("App Server exited before listening (23)");
    const { pid, home, physical, lock } = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(existsSync(signalMarker)).toBe(scenario !== "startup");
    expect(existsSync(watchdogMarker)).toBe(false);
    expect(existsSync(smokeMarker)).toBe(scenario !== "startup" && scenario !== "signal-startup");
    expect(processIsGone(pid)).toBe(true);
    expect(existsSync(home)).toBe(false);
    expect(existsSync(physical)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
    if (existsSync(stateFile)) {
      const { pid, home, physical, lock } = JSON.parse(readFileSync(stateFile, "utf8"));
      // runner が退行した場合は、試験用の子自身が終了してから既知のファイルを片付ける。
      for (let i = 0; i < 450 && !processIsGone(pid); i++) await delay(20);
      if (processIsGone(pid)) {
        rmSync(physical, { force: true });
        rmSync(lock, { force: true });
        rmSync(home, { recursive: true, force: true });
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
