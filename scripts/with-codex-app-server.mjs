// 実 CLI を使うスモークテスト用。共有 daemon の自動起動を切り、子の終了を確認してから一時 HOME を消す。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function start(executable, args, options) {
  const child = spawn(executable, args, options);
  let error;
  child.on("error", (failure) => { error = failure; });
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal, error }));
  });
  return { child, closed };
}

async function stop(run, graceMs = 1_000) {
  if (run === undefined) return;
  const { child, closed } = run;
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const timeout = new AbortController();
    try {
      const exited = await Promise.race([
        closed.then(() => true),
        delay(graceMs, false, { signal: timeout.signal }),
      ]);
      // 処理中のターンがあると、接続を閉じても SIGTERM だけでは終了しないことがある。
      if (!exited && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } finally {
      timeout.abort();
    }
  }
  await closed;
}

async function waitForSocket(socket, server, stopping) {
  const deadline = Date.now() + 10_000;
  while (!statSync(socket, { throwIfNoEntry: false })?.isSocket()) {
    const result = await Promise.race([server.closed, stopping, delay(25)]);
    if (result?.interrupted) return;
    if (result !== undefined) {
      throw result.error ?? new Error(`App Server exited before listening (${result.signal ?? result.code})`);
    }
    if (Date.now() >= deadline) throw new Error("App Server failed to create its test socket");
  }
}

function exitStatus({ code, signal }) {
  return signal === null ? (code ?? 1) : 128 + constants.signals[signal];
}

function reserveSocketCleanup(socket) {
  // Codex 0.171 以降の Unix transport は、指定したパスを共有ディレクトリへの symlink として公開する。
  // bind の途中で終了して symlink がまだなくても、今回の一時 HOME に対応する 2 ファイルだけ特定できる。
  const uid = process.geteuid();
  const dir = path.join(realpathSync("/tmp"), `codex-daemon-${uid}`);
  const canonicalSocket = path.join(realpathSync(path.dirname(socket)), path.basename(socket));
  const file = path.join(dir, createHash("sha256").update(canonicalSocket).digest("hex"));
  const lock = `${file}.lock`;
  function validateDirectory() {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat !== undefined && (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700)) {
      throw new Error(`Unexpected Codex socket directory: ${dir}`);
    }
  }
  validateDirectory();
  if (lstatSync(file, { throwIfNoEntry: false }) || lstatSync(lock, { throwIfNoEntry: false })) {
    throw new Error("Codex test socket or lock already exists");
  }
  return () => {
    validateDirectory();
    for (const [entry, isSocket] of [[file, true], [lock, false]]) {
      const stat = lstatSync(entry, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (stat.uid !== uid || !(isSocket ? stat.isSocket() : stat.isFile())) {
        throw new Error(`Unexpected Codex test socket or lock: ${entry}`);
      }
      unlinkSync(entry);
    }
  };
}

async function main(args) {
  const options = new Set();
  while (args[0] === "--sqlite-home" || args[0] === "--no-plugins") options.add(args.shift());
  const [codex, separator, command, ...commandArgs] = args;
  if (!path.isAbsolute(codex ?? "") || separator !== "--" || command === undefined) {
    throw new Error("Usage: node scripts/with-codex-app-server.mjs [--no-plugins] [--sqlite-home] /path/to/native/codex -- command [args...]");
  }
  const executable = realpathSync(codex);
  // macOS の Unix socket の長さ制限と、TUI の endpoint に使える文字に合わせる。
  const home = mkdtempSync("/tmp/tcas-");
  let cleanupSocket;
  let server;
  let smoke;
  let interruption;
  let resolveStopping;
  const stopping = new Promise((resolve) => { resolveStopping = resolve; });
  function onSignal(signal) {
    interruption ??= { interrupted: true, code: null, signal };
    resolveStopping(interruption);
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const codexHome = path.join(home, ".codex");
    const controlDir = path.join(codexHome, "app-server-control");
    const bin = path.join(home, ".local", "bin");
    const tmuxTmpDir = path.join(home, "tmux");
    mkdirSync(controlDir, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(tmuxTmpDir);
    symlinkSync(executable, path.join(bin, "codex"));
    const socket = path.join(controlDir, "app-server-control.sock");
    cleanupSocket = reserveSocketCleanup(socket);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(CODEX_|OPENAI_|TAILII_|XDG_|TMUX$)/.test(name)),
    );
    Object.assign(env, {
      HOME: home,
      CODEX_HOME: codexHome,
      TAILII_CODEX_APP_SERVER_HOME: codexHome,
      TAILII_CODEX_APP_SERVER_AUTO_START: "off",
      TAILII_CODEX_APP_SERVER_REPLACE: "off",
      TMUX_TMPDIR: tmuxTmpDir,
      PATH: `${bin}${path.delimiter}${env.PATH ?? ""}`,
    });
    if (options.has("--sqlite-home")) {
      env.CODEX_SQLITE_HOME = path.join(home, "sqlite");
      mkdirSync(env.CODEX_SQLITE_HOME);
    }
    const serverArgs = ["app-server", "--listen", `unix://${socket}`];
    if (options.has("--no-plugins")) serverArgs.push("-c", "features.plugins=false");
    server = start(executable, serverArgs, {
      cwd: home,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    await waitForSocket(socket, server, stopping);
    if (interruption !== undefined) return exitStatus(interruption);

    smoke = start(command, commandArgs, { env, stdio: "inherit" });
    const result = await Promise.race([
      smoke.closed,
      stopping,
      server.closed.then(({ code, signal, error }) => {
        throw error ?? new Error(`App Server exited during smoke check (${signal ?? code})`);
      }),
    ]);
    if (result.error !== undefined) throw result.error;
    return exitStatus(result);
  } finally {
    try {
      // スモークが stdio の操作専用サーバーを停止して終了を待つ時間を取る。
      await stop(smoke, 3_000);
    } finally {
      try {
        await stop(server);
        cleanupSocket?.();
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        rmSync(home, { recursive: true, force: true });
      }
    }
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
