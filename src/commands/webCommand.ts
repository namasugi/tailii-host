import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireInstallLock, defaultCommandRunner, npmEnvironment, OFFICIAL_REGISTRY, resolveNpm, type CommandRunner } from "../apiAgent/sdkInstaller.js";
import { ensureDirectory0700 } from "../shared/paths.js";

export const DEFAULT_WEB_PACKAGE = "tailii-web";
const USAGE = "使い方：tailii web [--port <port>] [--allow-origin <origin>...] [--package <name>] [--version <ver>] [--package-dir <dir>] [--install-dir <dir>] [--update] [--help]";

interface WebInstallOptions {
  packageName: string;
  version: string;
  packageDir?: string;
  installDir?: string;
  update?: boolean;
}

interface WebCommandOptions extends WebInstallOptions {
  forwardedArgs: string[];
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
  log?: (line: string) => void;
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

function parseWebArgs(args: string[]): WebCommandOptions | "help" | null {
  const options: WebCommandOptions = { packageName: DEFAULT_WEB_PACKAGE, version: "latest", forwardedArgs: [] };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--help" || flag === "-h") return "help";
    if (flag === "--update") {
      options.update = true;
      continue;
    }
    const value = args[i + 1];
    if (!value || value.startsWith("--") || value === "-h") return null;
    switch (flag) {
      case "--port":
        if (parseWebPort(value) === undefined) return null;
        options.forwardedArgs.push(flag, value);
        break;
      case "--allow-origin":
        options.forwardedArgs.push(flag, value);
        break;
      case "--package":
        if (!isValidWebPackageName(value)) return null;
        options.packageName = value;
        break;
      case "--version":
        if (!isValidWebVersion(value)) return null;
        options.version = value;
        break;
      case "--package-dir":
        options.packageDir = value;
        break;
      case "--install-dir":
        options.installDir = value;
        break;
      default:
        return null;
    }
    i += 1;
  }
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

export async function runWebCommand(args: string[], deps: WebInstallDeps & WebLaunchDeps = {}): Promise<number> {
  const log = deps.log ?? logToStderr;
  const options = parseWebArgs(args);
  if (!options || options === "help") {
    log(USAGE);
    return options === "help" ? 0 : 64;
  }
  try {
    const entryPath = await ensureWebPackageInstalled(options, deps);
    return await launchWebPackage(entryPath, options.forwardedArgs, deps);
  } catch (error) {
    log(`Web パッケージを起動できませんでした。${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
