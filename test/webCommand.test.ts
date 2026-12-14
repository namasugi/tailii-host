import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/apiAgent/sdkInstaller.js";
import {
  DEFAULT_WEB_PACKAGE, defaultWebInstallDir, defaultWebLogPath, defaultWebStatePath, ensureWebPackageInstalled, isValidWebPackageName, isValidWebVersion,
  launchWebPackage, parseWebPort, resolveWebPackageEntry, runWebCommand,
} from "../src/commands/webCommand.js";

vi.mock("node:fs", { spy: true });

let home: string;
const installOptions = { packageName: DEFAULT_WEB_PACKAGE, version: "latest" };
const npmSuccess = { code: 0, stderr: "", stdout: "" };

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tailii-web-test-")));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function writePackage(dir: string, manifest: Record<string, unknown> = {}): string {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: DEFAULT_WEB_PACKAGE, version: "1.2.3", bin: "./bin/run.js", ...manifest,
  }));
  const entry = path.join(dir, "bin", "run.js");
  fs.writeFileSync(entry, "");
  return entry;
}

function installedPackageDir(prefix = defaultWebInstallDir(home), name = DEFAULT_WEB_PACKAGE): string {
  return path.join(prefix, "node_modules", name);
}

function fakeInstaller(manifest: Record<string, unknown> = {}): CommandRunner {
  return async (_npm, args) => {
    writePackage(installedPackageDir(args[2]), manifest);
    return npmSuccess;
  };
}

describe("web の引数", () => {
  it.each(["tailii-web", "@team/tailii-web", "a.b_c-d", "@a.b_c-d/pkg", "p..kg"])("パッケージ名 %s を受理する", (name) => {
    expect(isValidWebPackageName(name)).toBe(true);
  });

  it.each([
    "", "Tailii", "http://example.test/pkg", "./pkg", "../pkg", "a/b", "a\\b", "@team/pkg/extra", "@team",
    "@../pkg", "@team/..", ".", "..", "--flag", "@--scope/pkg", "@team/--flag", "tailii@latest", "name\n",
  ])("パッケージ名 %s を拒否する", (name) => {
    expect(isValidWebPackageName(name)).toBe(false);
  });

  it.each(["latest", "1.2.3", "1.2.3-rc.1", "1.2.3-pre-release.1"])("版 %s を受理する", (version) => {
    expect(isValidWebVersion(version)).toBe(true);
  });

  it.each(["", "next", "LATEST", "v1.2.3", "^1.2.3", "1.2", "1.2.3-", "1.2.3+build", "1.2.3\n"])("版 %s を拒否する", (version) => {
    expect(isValidWebVersion(version)).toBe(false);
  });

  it.each([["0", 0], ["0001", 1], ["65535", 65535]])("ポート %s を受理する", (value, parsed) => {
    expect(parseWebPort(value)).toBe(parsed);
  });

  it.each([undefined, "", "-1", "+1", "1.0", "1e3", "1\n", "65536", " 80", "abc"])("ポート %s を拒否する", (value) => {
    expect(parseWebPort(value)).toBeUndefined();
  });
});

describe("Web パッケージの検証", () => {
  it("bin の文字列を解決する", () => {
    const entryPath = writePackage(home);
    expect(resolveWebPackageEntry(home, DEFAULT_WEB_PACKAGE)).toBe(entryPath);
  });

  it("bin のオブジェクトではパッケージ名の項目を優先し、無ければ最初の項目を使う", () => {
    const entryPath = writePackage(home, { bin: { other: "missing.js", [DEFAULT_WEB_PACKAGE]: "./bin/run.js" } });
    expect(resolveWebPackageEntry(home, DEFAULT_WEB_PACKAGE)).toBe(entryPath);
    writePackage(home, { bin: { first: "./bin/run.js", second: "missing.js" } });
    expect(resolveWebPackageEntry(home, DEFAULT_WEB_PACKAGE)).toBe(entryPath);
  });

  it.each([
    { name: "other" }, { bin: undefined }, { bin: {} }, { bin: "./bin" }, { bin: "missing.js" },
    { bin: "../sibling.js" }, { bin: "/absolute.js" }, { bin: "." },
  ])("不正なマニフェスト %j を拒否する", (manifest) => {
    writePackage(home, manifest);
    expect(() => resolveWebPackageEntry(home, DEFAULT_WEB_PACKAGE)).toThrow();
  });

  it("パッケージ内のシンボリックリンクを受理し、外に出るリンクを拒否する", () => {
    const dir = path.join(home, "package");
    const entryPath = writePackage(dir, { bin: "link.js" });
    const link = path.join(dir, "link.js");
    fs.symlinkSync("bin/run.js", link);
    expect(resolveWebPackageEntry(dir, DEFAULT_WEB_PACKAGE)).toBe(entryPath);

    const outside = path.join(home, "outside.js");
    fs.writeFileSync(outside, "");
    fs.unlinkSync(link);
    fs.symlinkSync(outside, link);
    expect(() => resolveWebPackageEntry(dir, DEFAULT_WEB_PACKAGE)).toThrow("パッケージの外");
  });
});

describe("Web パッケージのインストール", () => {
  it.each([
    { ...installOptions, customDir: false },
    { packageName: "@test/web", version: "1.2.3", customDir: true },
  ])("$packageName@$version を公式レジストリから一時フォルダへ入れる", async ({ packageName, version, customDir }) => {
    const installDir = customDir ? path.join(home, "custom", "web") : defaultWebInstallDir(home);
    const runner = vi.fn<CommandRunner>(async (_npm, args) => {
      const staging = args[2];
      expect(path.dirname(staging)).toBe(path.dirname(installDir));
      expect(path.basename(staging)).toMatch(/^staging-/);
      expect(fs.statSync(staging).mode & 0o777).toBe(0o700);
      writePackage(installedPackageDir(staging, packageName), { name: packageName });
      return npmSuccess;
    });
    const entry = await ensureWebPackageInstalled({ packageName, version, ...(customDir ? { installDir } : {}) }, {
      runner, npm: "/test/npm", home, env: { PATH: "relative:/example/bin" },
    });
    const staging = runner.mock.calls[0][1][2];
    expect(runner).toHaveBeenCalledExactlyOnceWith("/test/npm", [
      "install", "--prefix", staging, "--no-audit", "--no-fund", "--ignore-scripts", "--registry",
      "https://registry.npmjs.org/", `${packageName}@${version}`,
    ], {
      cwd: staging, timeoutMs: 180_000, env: expect.objectContaining({
        PATH: expect.stringContaining(path.dirname(process.execPath)), npm_config_update_notifier: "false", npm_config_fund: "false",
      }),
    });
    expect(entry).toBe(path.join(installedPackageDir(installDir, packageName), "bin", "run.js"));
    expect(fs.statSync(entry).isFile()).toBe(true);
    expect(fs.readdirSync(path.dirname(installDir))).toEqual(["web"]);
  });

  it("導入済みの最新版指定と一致する固定版を npm なしで使う", async () => {
    const expected = writePackage(installedPackageDir());
    for (const version of ["latest", "1.2.3"]) {
      await expect(ensureWebPackageInstalled({ ...installOptions, version }, { home, npm: null, env: {} })).resolves.toBe(expected);
    }
  });

  it("初回の導入を npm の実行前に案内し、再利用時は案内しない", async () => {
    const log = vi.fn();
    const runner = vi.fn<CommandRunner>(async (npm, args, options) => {
      expect(log).toHaveBeenCalledExactlyOnceWith("Web パッケージ tailii-web@latest をインストールします。");
      return fakeInstaller()(npm, args, options);
    });
    const deps = { home, npm: "/test/npm", env: {}, log, runner };
    const entry = await ensureWebPackageInstalled(installOptions, deps);
    log.mockClear();
    await expect(ensureWebPackageInstalled(installOptions, deps)).resolves.toBe(entry);
    expect(log).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledOnce();
  });

  it.each([{ update: true, version: "latest" }, { version: "2.0.0" }])("指定 %j で有効な既存版を置き換える", async (options) => {
    const dir = installedPackageDir();
    const expected = writePackage(dir);
    fs.writeFileSync(path.join(dir, "old"), "");
    const runner = vi.fn(fakeInstaller({ version: "2.0.0" }));
    const log = vi.fn();
    await expect(ensureWebPackageInstalled({ ...installOptions, ...options }, { home, runner, npm: "/test/npm", env: {}, log }))
      .resolves.toBe(expected);
    expect(log).toHaveBeenCalledExactlyOnceWith(options.update
      ? "Web パッケージ tailii-web@latest を更新します。"
      : "Web パッケージ tailii-web@2.0.0 をインストールします。");
    expect(runner).toHaveBeenCalledOnce();
    await expect(ensureWebPackageInstalled({ ...installOptions, version: "2.0.0" }, { home, npm: null, env: {} })).resolves.toBe(expected);
    expect(fs.existsSync(path.join(dir, "old"))).toBe(false);
    expect(fs.readdirSync(path.join(home, ".tailii"))).toEqual(["web"]);
  });

  it("移動後の検証に失敗し、新版を戻せなくても旧版の復元を試みる", async () => {
    const installDir = defaultWebInstallDir(home);
    const original = writePackage(installedPackageDir(installDir));
    fs.writeFileSync(original, "旧版");
    const { renameSync } = await vi.importActual<typeof fs>("node:fs");
    let staging: string | undefined;
    const rename = vi.spyOn(fs, "renameSync").mockClear().mockImplementation((from, to) => {
      if (from === installDir && to === staging) throw new Error("新版を一時フォルダへ戻せません。");
      return renameSync(from, to);
    });
    const runner: CommandRunner = async (_npm, args) => {
      staging = args[2];
      const newDir = installedPackageDir(staging);
      const target = writePackage(newDir, { bin: "link.js" });
      fs.symlinkSync(target, path.join(newDir, "link.js"));
      return npmSuccess;
    };
    try {
      await expect(ensureWebPackageInstalled({ ...installOptions, update: true }, { home, runner, npm: "/test/npm", env: {} }))
        .rejects.toThrow("bin の起動ファイルが見つかりません。");
      const backup = rename.mock.calls[0]?.[1];
      expect(backup).toMatch(/backup-/);
      expect(rename.mock.calls).toEqual([
        [installDir, backup], [staging, installDir], [installDir, staging], [backup, installDir],
      ]);
      expect(fs.readFileSync(path.join(String(backup), path.relative(installDir, original)), "utf8")).toBe("旧版");
    } finally {
      rename.mockRestore();
    }
  });

  it.each(["npm", "名前", "版", "移動後の bin"])("%s で失敗したら以前の版を保って一時フォルダを片付ける", async (failure) => {
    const dir = installedPackageDir();
    const original = writePackage(dir);
    fs.writeFileSync(original, "旧版");
    const runner: CommandRunner = async (_npm, args) => {
      const newDir = installedPackageDir(args[2]);
      switch (failure) {
        case "npm":
          writePackage(newDir);
          return { ...npmSuccess, code: 1 };
        case "名前":
          writePackage(newDir, { name: "other", version: "2.0.0" });
          break;
        case "版":
          writePackage(newDir, { version: "3.0.0" });
          break;
        default: {
          const target = writePackage(newDir, { version: "2.0.0", bin: "link.js" });
          fs.symlinkSync(target, path.join(newDir, "link.js"));
          break;
        }
      }
      return npmSuccess;
    };
    const installing = ensureWebPackageInstalled({ ...installOptions, version: "2.0.0" }, { home, runner, npm: "/test/npm", env: {} });
    if (failure === "移動後の bin") {
      await expect(installing).rejects.toThrow("bin の起動ファイルが見つかりません。");
    } else {
      await expect(installing).rejects.toThrow();
    }
    expect(fs.readFileSync(original, "utf8")).toBe("旧版");
    expect(fs.readdirSync(path.join(home, ".tailii"))).toEqual(["web"]);
  });

  it("同時に入れた有効な版を再利用する", async () => {
    let allowFirstInstall!: () => void;
    const stageReady = new Promise<void>((resolve) => { allowFirstInstall = resolve; });
    const first = ensureWebPackageInstalled(installOptions, {
      home, npm: "/test/npm", env: {},
      runner: async (_npm, args) => {
        writePackage(installedPackageDir(args[2]), { version: "1.0.0" });
        await stageReady;
        return npmSuccess;
      },
    });
    const second = await ensureWebPackageInstalled(installOptions, { home, npm: "/test/npm", env: {}, runner: fakeInstaller() });
    allowFirstInstall();
    await expect(first).resolves.toBe(second);
    await expect(ensureWebPackageInstalled({ ...installOptions, version: "1.2.3" }, { home, npm: null, env: {} })).resolves.toBe(second);
    expect(fs.readdirSync(path.join(home, ".tailii"))).toEqual(["web"]);
  });

  it("中断後に残った古いロックから復帰する", async () => {
    const parent = path.join(home, ".tailii");
    const lockDir = path.join(parent, ".web-promotion.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, "install.lock"), JSON.stringify({ pid: process.pid, startedAt: 0 }));
    const entry = await ensureWebPackageInstalled(installOptions, { home, npm: "/test/npm", env: {}, runner: fakeInstaller() });
    expect(fs.statSync(entry).isFile()).toBe(true);
    expect(fs.readdirSync(parent)).toEqual(["web"]);
  });
});

describe("tailii web の起動", () => {
  it.each(["--help", "-h"])("%s で使い方を表示する", async (flag) => {
    const log = vi.fn();
    const runner = vi.fn<CommandRunner>();
    await expect(runWebCommand([flag], { log, runner, home })).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("使い方"));
    expect(runner).not.toHaveBeenCalled();
  });

  it.each([
    ["--unknown"], ["--unknown", "x"], ["--port"], ["--port", "65536"], ["--allow-origin", "--update"],
    ["--package", "@scope/.."], ["--version", "1.x"], ["--package-dir"], ["--install-dir"], ["extra"],
  ].map((args) => [args]))("不正な引数 %j は使い方を表示して終了する", async (args) => {
    const log = vi.fn();
    const runner = vi.fn<CommandRunner>();
    await expect(runWebCommand(args, { log, runner, home })).resolves.toBe(64);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("使い方"));
    expect(runner).not.toHaveBeenCalled();
  });

  it("未導入で npm が無い場合に日本語で案内する", async () => {
    const log = vi.fn();
    await expect(runWebCommand([], { home, log, npm: null, env: {} })).resolves.toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("npm が見つかりません"));
  });

  it.each([true, false])("ローカル版を npm なしで起動する（明示指定 %s）", async (explicit) => {
    const dir = path.join(home, "local");
    const entry = writePackage(dir);
    const child = new ChildProcess();
    const spawn = vi.fn(() => {
      queueMicrotask(() => child.emit("exit", 17, null));
      return child;
    });
    const runner = vi.fn<CommandRunner>();
    const cliPath = "dist/cli.js";
    const forwarded = ["--port", "0001", "--allow-origin", "https://one.test", "--allow-origin", "https://two.test"];
    const args = explicit ? ["--package-dir", dir, "--update", ...forwarded] : forwarded;
    const env = { TAILII_WEB_PACKAGE_DIR: explicit ? path.join(home, "unused") : dir, TAILII_HOST_NODE: "other" };
    await expect(runWebCommand(args, { spawn, runner, home, env, cliPath, npm: null })).resolves.toBe(17);
    expect(runner).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [entry, ...forwarded], {
      stdio: "inherit",
      env: { ...env, TAILII_HOST_CLI: path.resolve(cliPath), TAILII_HOST_NODE: process.execPath },
    });
  });

  it("親へのシグナルを子に転送し、子の終了後に取り除く", async () => {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    const interrupts = process.listeners("SIGINT");
    const terminates = process.listeners("SIGTERM");
    const launching = launchWebPackage("/web.js", [], { cliPath: "/cli.js", spawn: () => child });
    process.listeners("SIGINT").find((listener) => !interrupts.includes(listener))?.("SIGINT");
    process.listeners("SIGTERM").find((listener) => !terminates.includes(listener))?.("SIGTERM");
    expect(kill.mock.calls).toEqual([["SIGINT"], ["SIGTERM"]]);
    child.emit("exit", null, "SIGTERM");
    await expect(launching).resolves.toBe(143);
    expect(process.listeners("SIGINT")).toEqual(interrupts);
    expect(process.listeners("SIGTERM")).toEqual(terminates);
  });

  it("転送時の例外を無視し、終了した子への転送を省く", async () => {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill").mockImplementation(() => { throw new Error("子が終了しました。"); });
    const interrupts = process.listeners("SIGINT");
    const launching = launchWebPackage("/web.js", [], { cliPath: "/cli.js", spawn: () => child });
    try {
      const listener = process.listeners("SIGINT").find((candidate) => !interrupts.includes(candidate));
      expect(listener).toBeDefined();
      expect(() => listener?.("SIGINT")).not.toThrow();
      Object.assign(child, { killed: true });
      listener?.("SIGINT");
      Object.assign(child, { killed: false, exitCode: 0 });
      listener?.("SIGINT");
      expect(kill).toHaveBeenCalledExactlyOnceWith("SIGINT");
    } finally {
      child.emit("exit", 0, null);
      await launching;
    }
  });

  it("子の起動エラーを報告してシグナルの監視を解除する", async () => {
    const log = vi.fn();
    const child = new ChildProcess();
    const interrupts = process.listeners("SIGINT");
    const launching = launchWebPackage("/web.js", [], { log, cliPath: "/cli.js", spawn: () => child });
    child.emit("error", new Error("起動エラー"));
    await expect(launching).resolves.toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Web パッケージの起動に失敗"));
    expect(process.listeners("SIGINT")).toEqual(interrupts);
  });

  it("--bg / -d でバックグラウンド起動し、status / stop で管理できる", async () => {
    const dir = path.join(home, "local");
    const entry = writePackage(dir);
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: 42424, configurable: true });
    const unref = vi.spyOn(child, "unref").mockImplementation(() => {});
    const spawn = vi.fn(() => {
      fs.appendFileSync(defaultWebLogPath(home), "HTTP: http://127.0.0.1:48000\n");
      return child;
    });
    const log = vi.fn();
    let alive = true;
    const isProcessAlive = vi.fn((pid: number) => pid === 42424 && alive);
    const killProcess = vi.fn((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === 42424 && signal === "SIGTERM") alive = false;
    });

    await expect(runWebCommand(["--package-dir", dir, "--port", "48000", "--bg"], {
      spawn, home, env: {}, cliPath: "dist/cli.js", npm: null, log, isProcessAlive, startupGraceMs: 200,
    })).resolves.toBe(0);
    expect(spawn).toHaveBeenCalledWith(process.execPath, [entry, "--port", "48000"], expect.objectContaining({
      detached: true,
    }));
    expect(unref).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("PID: 42424"));
    const statePath = defaultWebStatePath(home);
    expect(fs.existsSync(statePath)).toBe(true);

    // 二重起動時は既存プロセスを案内して spawn しない
    spawn.mockClear();
    log.mockClear();
    await expect(runWebCommand(["--package-dir", dir, "-d"], {
      spawn, home, env: {}, cliPath: "dist/cli.js", npm: null, log, isProcessAlive, startupGraceMs: 5,
    })).resolves.toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("すでにバックグラウンドで実行中"));

    // status
    log.mockClear();
    await expect(runWebCommand(["status"], { home, log, isProcessAlive })).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("http://127.0.0.1:48000"));

    // stop
    log.mockClear();
    await expect(runWebCommand(["stop"], { home, log, isProcessAlive, killProcess })).resolves.toBe(0);
    expect(killProcess).toHaveBeenCalledWith(42424, "SIGTERM");
    expect(fs.existsSync(statePath)).toBe(false);

    // 停止後の status は終了コード 1
    await expect(runWebCommand(["status"], { home, log, isProcessAlive })).resolves.toBe(1);
  });

  it("status / stop に起動専用フラグを混ぜた場合は不正引数として拒否する", async () => {
    const log = vi.fn();
    await expect(runWebCommand(["status", "--port", "48000"], { home, log })).resolves.toBe(64);
    await expect(runWebCommand(["stop", "--bg"], { home, log })).resolves.toBe(64);
    await expect(runWebCommand(["status", "--verbose"], { home, log })).resolves.toBe(64);
  });

  it("--verbose / -v を tailii-web へ引き渡し、重複 --port を最後の値に集約する", async () => {
    const dir = path.join(home, "local");
    const entry = writePackage(dir);
    const spawn = vi.fn(() => {
      const child = new ChildProcess();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });
    const log = vi.fn();

    await expect(runWebCommand(["--package-dir", dir, "--port", "48000", "--port", "49000", "-v", "--verbose"], {
      spawn, home, env: {}, cliPath: "dist/cli.js", npm: null, log,
    })).resolves.toBe(0);
    expect(spawn).toHaveBeenCalledWith(process.execPath, [entry, "--port", "49000", "--verbose"], expect.objectContaining({
      stdio: "inherit",
    }));
  });

  it("バックグラウンド起動の失敗・ポート0検出・停止タイムアウト時の状態保持・--install-dir 分離を扱う", async () => {
    const dir = path.join(home, "local");
    const installDir = path.join(home, "custom-install");
    writePackage(dir);
    const log = vi.fn();

    // 起動直後終了は失敗
    const crashChild = new ChildProcess();
    await expect(runWebCommand(["--package-dir", dir, "--install-dir", installDir, "--bg"], {
      spawn: () => {
        queueMicrotask(() => crashChild.emit("exit", 1, null));
        return crashChild;
      },
      home, env: {}, cliPath: "dist/cli.js", npm: null, log, startupGraceMs: 30,
    })).resolves.toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("起動直後に終了"));

    // --port 0 のときログから実バインドポートを検出し、state/log は installDir の外に書く（更新時に消えない）
    const zeroChild = new ChildProcess();
    Object.defineProperty(zeroChild, "pid", { value: 51515, configurable: true });
    vi.spyOn(zeroChild, "unref").mockImplementation(() => {});
    const statePath = defaultWebStatePath(home, installDir);
    const logPath = defaultWebLogPath(home, installDir);
    expect(path.dirname(statePath)).not.toBe(path.resolve(installDir));
    log.mockClear();
    await expect(runWebCommand(["--package-dir", dir, "--install-dir", installDir, "--port", "0", "--bg"], {
      spawn: () => {
        fs.appendFileSync(logPath, "HTTP: http://127.0.0.1:54321\n");
        return zeroChild;
      },
      home, env: {}, cliPath: "dist/cli.js", npm: null, log,
      isProcessAlive: (pid) => pid === 51515,
      startupGraceMs: 200,
    })).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("http://127.0.0.1:54321"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`--install-dir ${installDir}`));

    // 実行中の --bg --update や別ポート指定は拒否（上書きしない）
    await expect(runWebCommand(["--package-dir", dir, "--install-dir", installDir, "--bg", "--update"], {
      home, env: {}, cliPath: "dist/cli.js", npm: null, log, isProcessAlive: (pid) => pid === 51515,
    })).resolves.toBe(1);
    await expect(runWebCommand(["--package-dir", dir, "--install-dir", installDir, "--bg", "--port", "49999"], {
      home, env: {}, cliPath: "dist/cli.js", npm: null, log, isProcessAlive: (pid) => pid === 51515,
    })).resolves.toBe(1);

    // stop が SIGTERM タイムアウト後に SIGKILL へ昇格し、それでも生存中なら statePath を消さない (L-3)
    const stuckStopKill = vi.fn();
    await expect(runWebCommand(["stop", "--install-dir", installDir], {
      home, log, isProcessAlive: () => true, killProcess: stuckStopKill, stopTimeoutMs: 20,
    })).resolves.toBe(1);
    expect(stuckStopKill).toHaveBeenCalledWith(51515, "SIGTERM");
    expect(stuckStopKill).toHaveBeenCalledWith(51515, "SIGKILL");
    expect(fs.existsSync(statePath)).toBe(true);

    // SIGKILL で終了した場合は statePath を回収して 0 を返す (L-3)
    let killedBySigkill = false;
    await expect(runWebCommand(["stop", "--install-dir", installDir], {
      home, log,
      isProcessAlive: () => !killedBySigkill,
      killProcess: (_pid, sig) => { if (sig === "SIGKILL") killedBySigkill = true; },
      stopTimeoutMs: 20,
    })).resolves.toBe(0);
    expect(fs.existsSync(statePath)).toBe(false);

    // 固定ポート指定でも待受確認できないまま起動タイムアウトしたら失敗扱いにして子プロセスを終了し状態を書かない
    const stuckDir = path.join(home, "stuck-install");
    const stuckChild = new ChildProcess();
    Object.defineProperty(stuckChild, "pid", { value: 61616, configurable: true });
    const stuckKill = vi.fn();
    await expect(runWebCommand(["--package-dir", dir, "--install-dir", stuckDir, "--port", "48111", "--bg"], {
      spawn: () => stuckChild,
      home, env: {}, cliPath: "dist/cli.js", npm: null, log, killProcess: stuckKill, startupGraceMs: 30,
    })).resolves.toBe(1);
    expect(stuckKill).toHaveBeenCalledWith(61616, "SIGTERM");
    expect(fs.existsSync(defaultWebStatePath(home, stuckDir))).toBe(false);
  });
});
