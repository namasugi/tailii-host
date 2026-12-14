import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireInstallLock, defaultCommandRunner, npmEnvironment, OFFICIAL_REGISTRY, resolveNpm, type CommandRunner } from "../apiAgent/sdkInstaller.js";
import { ensureDirectory0700 } from "../shared/paths.js";

export const DEFAULT_WEB_PACKAGE = "tailii-web";
export const DEFAULT_WEB_PORT = 47832;
const USAGE = [
  "使い方：tailii web [status|stop] [--port <port>] [--allow-origin <origin>...] [--bg|-d] [--verbose|-v] [--package <name>] [--version <ver>] [--package-dir <dir>] [--install-dir <dir>] [--update] [--help]",
  "",
  "  --port <port>           待ち受けポート番号（既定: 47832）",
  "  --allow-origin <origin> 許可する WebSocket Origin（複数指定可）",
  "  --bg, --background, -d  バックグラウンドで起動する（既定はフォアグラウンド）",
  "  --verbose, -v           ホストエンジンの通常ログも含めて詳細表示する",
  "  status                  バックグラウンド実行中の状態を表示する",
  "  stop                    バックグラウンド実行中の Web サーバーを停止する",
  "  --update                導入済みの Web パッケージを最新へ更新する",
  "  --package <name>        使用する npm パッケージ名（既定: tailii-web）",
  "  --version <ver>         使用する版（既定: latest）",
  "  --package-dir <dir>     ローカルの Web パッケージディレクトリを使う",
  "  --install-dir <dir>     Web パッケージのインストール先を指定する",
  "  --help, -h              このヘルプを表示する",
].join("\n");

interface WebInstallOptions {
  packageName: string;
  version: string;
  packageDir?: string;
  installDir?: string;
  update?: boolean;
}

interface WebCommandOptions extends WebInstallOptions {
  action: "start" | "status" | "stop";
  background: boolean;
  port: number;
  portExplicit: boolean;
  forwardedArgs: string[];
}

export interface WebDaemonState {
  pid: number;
  port: number;
  logPath: string;
  startedAt: string;
  entryPath?: string;
}

interface WebInstallDeps {
  runner?: CommandRunner;
  npm?: string | null;
  home?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

interface WebLaunchDeps {
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  env?: NodeJS.ProcessEnv;
  cliPath?: string;
  home?: string;
  log?: (line: string) => void;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => void;
  startupGraceMs?: number;
  stopTimeoutMs?: number;
}

export function defaultWebInstallDir(home = os.homedir()): string {
  return path.join(home, ".tailii", "web");
}

export function isValidWebPackageName(value: string): boolean {
  return /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(value)
    && value.replace(/^@/, "").split("/").every((segment) =>
      segment !== "." && segment !== ".." && !segment.startsWith("--"));
}

export function isValidWebVersion(value: string): boolean {
  return value === "latest" || /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(value);
}

export function parseWebPort(value: string | undefined): number | undefined {
  if (!value || /\D/.test(value)) return undefined;
  const port = Number(value);
  return port <= 65_535 ? port : undefined;
}

function webDaemonStateDir(home = os.homedir(), installDir?: string): string {
  const defaultDir = path.resolve(defaultWebInstallDir(home));
  if (!installDir) return path.join(home, ".tailii");
  const resolved = path.resolve(installDir);
  if (resolved === defaultDir) return path.join(home, ".tailii");
  // promoteWebPackage が installDir を丸ごと置換するため、状態ファイルは installDir の外へ置く。
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 12);
  return path.join(path.dirname(resolved), `.tailii-web-state-${hash}`);
}

export function defaultWebStatePath(home = os.homedir(), installDir?: string): string {
  return path.join(webDaemonStateDir(home, installDir), "web-server.json");
}

export function defaultWebLogPath(home = os.homedir(), installDir?: string): string {
  return path.join(webDaemonStateDir(home, installDir), "web-server.log");
}

function defaultWebDaemonLockDir(home = os.homedir(), installDir?: string): string {
  return path.join(webDaemonStateDir(home, installDir), ".web-server.lock");
}

function stopCommandHint(installDir?: string): string {
  return installDir ? `tailii web stop --install-dir ${installDir}` : "tailii web stop";
}

function defaultIsProcessAlive(pid: number, expectedEntryPath?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    // ESRCH (不存在) や EPERM (別ユーザー所有の再利用 PID) は自分の tailii-web ではない。
    return false;
  }
  if (process.platform === "win32") return true;
  try {
    const cmdline = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    if (!cmdline) return false;
    if (expectedEntryPath) return cmdline.includes(expectedEntryPath);
    return cmdline.includes("tailii-web") || cmdline.includes("dist-server/cli.js");
  } catch (error) {
    // ps が存在しない環境（ENOENT）のみ kill(pid, 0) にフォールバックし、終了コード 1 等は生存していないとみなす。
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function readDaemonState(statePath: string): WebDaemonState | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<WebDaemonState>;
    if (
      typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
      && typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65_535
      && typeof raw.logPath === "string" && raw.logPath.length > 0
      && typeof raw.startedAt === "string"
      && (raw.entryPath === undefined || typeof raw.entryPath === "string")
    ) {
      return raw as WebDaemonState;
    }
  } catch {
    // 状態ファイルが無い・破損時は未起動として扱う。
  }
  return undefined;
}

function writeDaemonStateAtomic(statePath: string, state: WebDaemonState): void {
  const tmpPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmpPath, statePath);
  } catch (error) {
    removeQuietly(tmpPath);
    throw error;
  }
}

function parseBoundPortFromLog(logPath: string, startOffset: number): number | undefined {
  try {
    const stat = fs.statSync(logPath);
    if (stat.size <= startOffset) return undefined;
    // 起動ログが 8KB を超える場合も末尾 64KB まで走査する。
    const totalNew = stat.size - startOffset;
    const maxScan = 65_536;
    const readOffset = totalNew > maxScan ? stat.size - maxScan : startOffset;
    const length = stat.size - readOffset;
    const fd = fs.openSync(logPath, "r");
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, readOffset);
      const text = buffer.toString("utf8");
      const match = /HTTP:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
      if (!match) return undefined;
      return parseWebPort(match[1]);
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return undefined;
  }
}

function parseWebArgs(args: string[]): WebCommandOptions | "help" | null {
  const options: WebCommandOptions = {
    action: "start",
    background: false,
    port: DEFAULT_WEB_PORT,
    portExplicit: false,
    packageName: DEFAULT_WEB_PACKAGE,
    version: "latest",
    forwardedArgs: [],
  };
  let startOnlyFlag = false;
  let portArgValue: string | undefined;
  let verbose = false;
  const allowOrigins: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--help" || flag === "-h") return "help";
    if (flag === "status" || flag === "--status") {
      if (options.action !== "start") return null;
      options.action = "status";
      continue;
    }
    if (flag === "stop" || flag === "--stop") {
      if (options.action !== "start") return null;
      options.action = "stop";
      continue;
    }
    if (flag === "--bg" || flag === "--background" || flag === "-d") {
      options.background = true;
      startOnlyFlag = true;
      continue;
    }
    if (flag === "--verbose" || flag === "-v") {
      verbose = true;
      startOnlyFlag = true;
      continue;
    }
    if (flag === "--update") {
      options.update = true;
      startOnlyFlag = true;
      continue;
    }
    const value = args[i + 1];
    if (!value || value.startsWith("--") || value === "-h" || value === "-d" || value === "-v") return null;
    if ((flag === "--port" || flag === "--allow-origin" || flag === "--package" || flag === "--version") && value.startsWith("-")) {
      return null;
    }
    switch (flag) {
      case "--port": {
        const parsedPort = parseWebPort(value);
        if (parsedPort === undefined) return null;
        options.port = parsedPort;
        options.portExplicit = true;
        portArgValue = value;
        startOnlyFlag = true;
        break;
      }
      case "--allow-origin":
        allowOrigins.push(value);
        startOnlyFlag = true;
        break;
      case "--package":
        if (!isValidWebPackageName(value)) return null;
        options.packageName = value;
        startOnlyFlag = true;
        break;
      case "--version":
        if (!isValidWebVersion(value)) return null;
        options.version = value;
        startOnlyFlag = true;
        break;
      case "--package-dir":
        options.packageDir = value;
        startOnlyFlag = true;
        break;
      case "--install-dir":
        options.installDir = value;
        break;
      default:
        return null;
    }
    i += 1;
  }
  if (options.action !== "start" && startOnlyFlag) return null;
  if (portArgValue !== undefined) options.forwardedArgs.push("--port", portArgValue);
  for (const origin of allowOrigins) options.forwardedArgs.push("--allow-origin", origin);
  if (verbose) options.forwardedArgs.push("--verbose");
  return options;
}

function strictlyInside(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

interface WebPackage {
  entryPath: string;
  version: string | null;
}

function resolveWebPackage(packageDir: string, packageName: string): WebPackage {
  let directory: string;
  let manifestPath: string;
  try {
    directory = fs.realpathSync(packageDir);
    manifestPath = fs.realpathSync(path.join(directory, "package.json"));
  } catch {
    throw new Error("パッケージの package.json が見つかりません。");
  }
  if (!strictlyInside(directory, manifestPath)) throw new Error("package.json がパッケージの外を指しています。");
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("パッケージの package.json を読み込めません。");
  }
  if (manifest === null || typeof manifest !== "object") throw new Error("package.json の内容が不正です。");
  const { name, version, bin } = manifest as Record<string, unknown>;
  if (name !== packageName) throw new Error(`package.json のパッケージ名が ${packageName} と一致しません。`);

  let entry = bin;
  if (bin !== null && typeof bin === "object" && !Array.isArray(bin)) {
    const entries = bin as Record<string, unknown>;
    entry = Object.hasOwn(entries, packageName) ? entries[packageName] : Object.values(entries)[0];
  }
  if (typeof entry !== "string" || entry === "" || path.isAbsolute(entry)) {
    throw new Error("package.json の bin に相対パスで起動ファイルを指定してください。");
  }
  const lexicalEntry = path.resolve(directory, entry);
  if (!strictlyInside(directory, lexicalEntry)) throw new Error("bin がパッケージの外を指しています。");
  let entryPath: string;
  let isFile: boolean;
  try {
    entryPath = fs.realpathSync(lexicalEntry);
    isFile = fs.statSync(entryPath).isFile();
  } catch {
    throw new Error("bin の起動ファイルが見つかりません。");
  }
  if (!strictlyInside(directory, entryPath)) throw new Error("bin がパッケージの外を指しています。");
  if (!isFile) throw new Error("bin の起動ファイルが見つかりません。");
  return { entryPath, version: typeof version === "string" ? version : null };
}

export function resolveWebPackageEntry(packageDir: string, packageName: string): string {
  return resolveWebPackage(packageDir, packageName).entryPath;
}

function resolveInstalledWebPackage(prefix: string, packageName: string, version: string): WebPackage {
  const pkg = resolveWebPackage(path.join(prefix, "node_modules", packageName), packageName);
  if (!strictlyInside(fs.realpathSync(prefix), pkg.entryPath)) throw new Error("bin がインストール先の外を指しています。");
  if (version !== "latest" && pkg.version !== version) throw new Error(`インストールした版が ${version} と一致しません。`);
  return pkg;
}

function reuseWebPackage(installDir: string, options: WebInstallOptions): WebPackage | undefined {
  if (options.update) return undefined;
  try {
    return resolveInstalledWebPackage(installDir, options.packageName, options.version);
  } catch {
    return undefined;
  }
}

function removeQuietly(target: string): void {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 取り除けなければ手元に残す。 */ }
}

function promoteWebPackage(staging: string, installDir: string, options: WebInstallOptions): string {
  const parent = path.dirname(installDir);
  const lockDir = path.join(parent, `.${path.basename(installDir)}-promotion.lock`);
  const release = acquireInstallLock(lockDir);
  if (release === null) {
    throw new Error("別の tailii web がインストール先を更新中です。もう一度お試しください。");
  }
  try {
    const existing = reuseWebPackage(installDir, options);
    if (existing) return existing.entryPath;
    const backup = path.join(parent, `backup-${randomUUID()}`);
    let backedUp = false;
    try {
      fs.renameSync(installDir, backup);
      backedUp = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let installedEntry: string;
    let promoted = false;
    try {
      fs.renameSync(staging, installDir);
      promoted = true;
      // 一時フォルダ内の絶対パスを指すシンボリックリンクは、移動後に使えなくなる。
      installedEntry = resolveInstalledWebPackage(installDir, options.packageName, options.version).entryPath;
    } catch (error) {
      if (promoted) {
        try { fs.renameSync(installDir, staging); } catch { /* 退避した旧版の復元は続ける。 */ }
      }
      if (backedUp) {
        try { fs.renameSync(backup, installDir); } catch { /* 復元できなければ退避先に旧版を残す。 */ }
      }
      throw error;
    }
    if (backedUp) removeQuietly(backup);
    return installedEntry;
  } finally {
    release();
    try { fs.rmdirSync(lockDir); } catch { /* 別のプロセスが使っていれば残す。 */ }
  }
}

export async function ensureWebPackageInstalled(options: WebInstallOptions, deps: WebInstallDeps = {}): Promise<string> {
  const { packageName, version } = options;
  if (!isValidWebPackageName(packageName)) throw new Error("パッケージ名が不正です。");
  if (!isValidWebVersion(version)) throw new Error("パッケージの版が不正です。");
  const env = deps.env ?? process.env;
  const packageDir = options.packageDir ?? env["TAILII_WEB_PACKAGE_DIR"];
  if (packageDir) return resolveWebPackageEntry(packageDir, packageName);

  const home = deps.home ?? os.homedir();
  const installDir = path.resolve(options.installDir ?? defaultWebInstallDir(home));
  const cached = reuseWebPackage(installDir, options);
  if (cached) return cached.entryPath;

  const npm = deps.npm === undefined ? resolveNpm(process.execPath, home) : deps.npm;
  if (npm === null) throw new Error("npm が見つかりません。npm を含む Node.js をインストールしてから、もう一度お試しください。");
  const staging = path.join(path.dirname(installDir), `staging-${randomUUID()}`);
  try {
    ensureDirectory0700(staging);
    const action = options.update ? "更新" : "インストール";
    (deps.log ?? logToStderr)(`Web パッケージ ${packageName}@${version} を${action}します。`);
    const result = await (deps.runner ?? defaultCommandRunner())(npm, [
      "install", "--prefix", staging, "--no-audit", "--no-fund", "--ignore-scripts",
      "--registry", OFFICIAL_REGISTRY, `${packageName}@${version}`,
    ], { cwd: staging, timeoutMs: 180_000, env: npmEnvironment(env) });
    if (result.timedOut) throw new Error("Web パッケージのインストールが時間内に終わりませんでした。");
    if (result.code !== 0) throw new Error(`npm による Web パッケージのインストールに失敗しました（終了コード ${result.code}）。`);
    resolveInstalledWebPackage(staging, packageName, version);
    return promoteWebPackage(staging, installDir, options);
  } finally {
    removeQuietly(staging);
  }
}

function logToStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

export async function launchWebPackage(entryPath: string, forwardedArgs: string[], deps: WebLaunchDeps = {}): Promise<number> {
  const cliPath = deps.cliPath ?? process.argv[1];
  if (cliPath === undefined) throw new Error("Tailii CLI の起動パスが分かりません。");
  const child = (deps.spawn ?? spawn)(process.execPath, [entryPath, ...forwardedArgs], {
    stdio: "inherit",
    env: { ...(deps.env ?? process.env), TAILII_HOST_CLI: path.resolve(cliPath), TAILII_HOST_NODE: process.execPath },
  });
  const forwardSignal = (signal: NodeJS.Signals): void => {
    if (child.killed || child.exitCode !== null) return;
    try { child.kill(signal); } catch { /* 子が終了するタイミングと重なっても終了通知を待つ。 */ }
  };
  const forwardInterrupt = () => forwardSignal("SIGINT");
  const forwardTerminate = () => forwardSignal("SIGTERM");
  process.on("SIGINT", forwardInterrupt);
  process.on("SIGTERM", forwardTerminate);
  try {
    return await new Promise<number>((resolve) => {
      child.once("error", (error) => {
        (deps.log ?? logToStderr)(`Web パッケージの起動に失敗しました。${error.message}`);
        resolve(1);
      });
      child.once("exit", (code, signal) => {
        resolve(code ?? (signal && os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1));
      });
    });
  } finally {
    process.off("SIGINT", forwardInterrupt);
    process.off("SIGTERM", forwardTerminate);
  }
}

function checkDaemonAlive(state: WebDaemonState, deps: WebLaunchDeps): boolean {
  return deps.isProcessAlive ? deps.isProcessAlive(state.pid) : defaultIsProcessAlive(state.pid, state.entryPath);
}

export async function launchWebPackageBackground(
  entryPath: string,
  forwardedArgs: string[],
  options: { port: number; portExplicit?: boolean; installDir?: string },
  deps: WebLaunchDeps = {},
): Promise<number> {
  const log = deps.log ?? logToStderr;
  const home = deps.home ?? os.homedir();
  const statePath = defaultWebStatePath(home, options.installDir);
  const logPath = defaultWebLogPath(home, options.installDir);
  const lockDir = defaultWebDaemonLockDir(home, options.installDir);
  const stopHint = stopCommandHint(options.installDir);

  ensureDirectory0700(path.dirname(statePath));
  const release = acquireInstallLock(lockDir);
  if (release === null) {
    log("別の tailii web が起動または停止処理中です。少し待ってからもう一度お試しください。");
    return 1;
  }

  try {
    const existing = readDaemonState(statePath);
    if (existing && checkDaemonAlive(existing, deps)) {
      if (options.portExplicit && options.port !== existing.port) {
        log(`Tailii Web はすでに別ポートで実行中です (PID: ${existing.pid}, http://127.0.0.1:${existing.port})。先に ${stopHint} で停止してください。`);
        return 1;
      }
      log(`Tailii Web はすでにバックグラウンドで実行中です (PID: ${existing.pid}, http://127.0.0.1:${existing.port})`);
      log(`ログ: ${existing.logPath}`);
      log(`停止: ${stopHint}`);
      return 0;
    }

    const cliPath = deps.cliPath ?? process.argv[1];
    if (cliPath === undefined) throw new Error("Tailii CLI の起動パスが分かりません。");

    try {
      if (fs.lstatSync(logPath).isSymbolicLink()) {
        throw new Error("ログ出力先がシンボリックリンクのため起動を中止しました。");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    let logStartOffset = 0;
    try { logStartOffset = fs.statSync(logPath).size; } catch { /* 新規作成時は 0 */ }

    const logFd = fs.openSync(logPath, "a", 0o600);
    let child: ChildProcess;
    try {
      try { fs.fchmodSync(logFd, 0o600); } catch { /* ignore */ }
      child = (deps.spawn ?? spawn)(process.execPath, [entryPath, ...forwardedArgs], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
        env: { ...(deps.env ?? process.env), TAILII_HOST_CLI: path.resolve(cliPath), TAILII_HOST_NODE: process.execPath },
      });
    } finally {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }

    const graceMs = deps.startupGraceMs ?? 5000;
    const outcome = await new Promise<{ ok: true; boundPort: number } | { ok: false; message: string; timedOut?: boolean }>((resolve) => {
      let settled = false;
      const finish = (result: { ok: true; boundPort: number } | { ok: false; message: string; timedOut?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        child.off("error", onError);
        child.off("exit", onExit);
        resolve(result);
      };
      const onError = (error: Error) => finish({ ok: false, message: `Web パッケージの起動に失敗しました。${error.message}` });
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish({
        ok: false,
        message: `Web サーバーが起動直後に終了しました (code=${code ?? "null"}, signal=${signal ?? "none"})。ログを確認してください: ${logPath}`,
      });
      child.once("error", onError);
      child.once("exit", onExit);
      const poll = setInterval(() => {
        const boundPort = parseBoundPortFromLog(logPath, logStartOffset);
        if (boundPort !== undefined && boundPort > 0) finish({ ok: true, boundPort });
      }, 25);
      poll.unref();
      const timer = setTimeout(() => {
        const boundPort = parseBoundPortFromLog(logPath, logStartOffset);
        if (boundPort !== undefined && boundPort > 0) {
          finish({ ok: true, boundPort });
        } else {
          finish({
            ok: false,
            timedOut: true,
            message: `Web サーバーの待ち受け開始を確認できませんでした。ログを確認してください: ${logPath}`,
          });
        }
      }, graceMs);
    });

    if (!outcome.ok) {
      if (outcome.timedOut && child.pid !== undefined && child.pid > 0) {
        try { (deps.killProcess ?? ((p, s) => process.kill(p, s)))(child.pid, "SIGTERM"); } catch { /* ignore */ }
      }
      log(outcome.message);
      return 1;
    }

    const pid = child.pid;
    if (pid === undefined || pid <= 0 || child.exitCode !== null || child.signalCode !== null) {
      log(`Web サーバーのプロセス ID を取得できませんでした。ログを確認してください: ${logPath}`);
      return 1;
    }

    const actualPort = outcome.boundPort;
    const state: WebDaemonState = {
      pid,
      port: actualPort,
      logPath,
      startedAt: new Date().toISOString(),
      entryPath,
    };
    try {
      writeDaemonStateAtomic(statePath, state);
    } catch (error) {
      try { (deps.killProcess ?? ((p, s) => process.kill(p, s)))(pid, "SIGTERM"); } catch { /* ignore */ }
      throw error;
    }
    child.unref();
    log(`Tailii Web をバックグラウンドで起動しました (PID: ${pid}, http://127.0.0.1:${actualPort})`);
    log(`ログ: ${logPath}`);
    log(`停止: ${stopHint}`);
    return 0;
  } finally {
    release();
  }
}

export function statusWebBackground(installDir: string | undefined, deps: WebLaunchDeps = {}): number {
  const log = deps.log ?? logToStderr;
  const home = deps.home ?? os.homedir();
  const statePath = defaultWebStatePath(home, installDir);
  const state = readDaemonState(statePath);
  if (!state) {
    log("バックグラウンドで実行中の Tailii Web はありません。");
    return 1;
  }
  if (!checkDaemonAlive(state, deps)) {
    removeQuietly(statePath);
    log("バックグラウンドで実行中の Tailii Web はありません（古い状態ファイルを片付けました）。");
    return 1;
  }
  log(`Tailii Web はバックグラウンドで実行中です (PID: ${state.pid}, http://127.0.0.1:${state.port})`);
  log(`ログ: ${state.logPath}`);
  return 0;
}

export async function stopWebBackground(installDir: string | undefined, deps: WebLaunchDeps = {}): Promise<number> {
  const log = deps.log ?? logToStderr;
  const home = deps.home ?? os.homedir();
  const statePath = defaultWebStatePath(home, installDir);
  const lockDir = defaultWebDaemonLockDir(home, installDir);
  const killFn = deps.killProcess ?? ((pid: number, signal?: NodeJS.Signals | number) => { process.kill(pid, signal); });

  ensureDirectory0700(path.dirname(statePath));
  const release = acquireInstallLock(lockDir);
  if (release === null) {
    log("別の tailii web が起動または停止処理中です。少し待ってからもう一度お試しください。");
    return 1;
  }

  try {
    const state = readDaemonState(statePath);
    if (!state) {
      log("バックグラウンドで実行中の Tailii Web はありません。");
      return 0;
    }
    if (!checkDaemonAlive(state, deps)) {
      removeQuietly(statePath);
      log("Tailii Web はすでに停止しています。");
      return 0;
    }
    try {
      killFn(state.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        log(`Tailii Web (PID: ${state.pid}) を停止できませんでした。${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    const timeoutMs = deps.stopTimeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    while (checkDaemonAlive(state, deps) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    let forceKilled = false;
    if (checkDaemonAlive(state, deps)) {
      try {
        killFn(state.pid, "SIGKILL");
        forceKilled = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          log(`Tailii Web (PID: ${state.pid}) を強制終了できませんでした。${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      }
      const killDeadline = Date.now() + Math.min(2_000, Math.max(200, timeoutMs));
      while (checkDaemonAlive(state, deps) && Date.now() < killDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (checkDaemonAlive(state, deps)) {
      log(`Tailii Web (PID: ${state.pid}) に強制終了信号を送信しましたが、終了を確認できませんでした。`);
      return 1;
    }
    removeQuietly(statePath);
    log(forceKilled
      ? `Tailii Web (PID: ${state.pid}) が応答しなかったため強制終了しました。`
      : `Tailii Web (PID: ${state.pid}) を停止しました。`);
    return 0;
  } finally {
    release();
  }
}

export async function runWebCommand(args: string[], deps: WebInstallDeps & WebLaunchDeps = {}): Promise<number> {
  const log = deps.log ?? logToStderr;
  const options = parseWebArgs(args);
  if (!options || options === "help") {
    log(USAGE);
    return options === "help" ? 0 : 64;
  }
  if (options.action === "status") {
    return statusWebBackground(options.installDir, deps);
  }
  if (options.action === "stop") {
    return stopWebBackground(options.installDir, deps);
  }
  try {
    const home = deps.home ?? os.homedir();
    const statePath = defaultWebStatePath(home, options.installDir);
    const existing = readDaemonState(statePath);
    if (existing && checkDaemonAlive(existing, deps)) {
      const stopHint = stopCommandHint(options.installDir);
      if (options.update || options.version !== "latest") {
        log(`Tailii Web は実行中です (PID: ${existing.pid})。更新するには先に ${stopHint} で停止してください。`);
        return 1;
      }
      if (options.background) {
        if (options.portExplicit && options.port !== existing.port) {
          log(`Tailii Web はすでに別ポートで実行中です (PID: ${existing.pid}, http://127.0.0.1:${existing.port})。先に ${stopHint} で停止してください。`);
          return 1;
        }
        log(`Tailii Web はすでにバックグラウンドで実行中です (PID: ${existing.pid}, http://127.0.0.1:${existing.port})`);
        log(`ログ: ${existing.logPath}`);
        log(`停止: ${stopHint}`);
        return 0;
      }
    }
    const entryPath = await ensureWebPackageInstalled(options, deps);
    if (options.background) {
      return await launchWebPackageBackground(entryPath, options.forwardedArgs, {
        port: options.port,
        portExplicit: options.portExplicit,
        installDir: options.installDir,
      }, deps);
    }
    return await launchWebPackage(entryPath, options.forwardedArgs, deps);
  } catch (error) {
    log(`Web パッケージを起動できませんでした。${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
