// doctor.test.ts — ホストシム生成と環境検査
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkTcpPort,
  collectDoctorChecks,
  ensureHostShim,
  findCommand,
  formatDoctorChecks,
  herdrRemediation,
  herdrStatusRestartNeeded,
  parseNumericVersion,
  probeVersion,
  quicServiceDoctorCheck,
  shimContent,
  sshServerRemediation,
  tmuxInstallRemediation,
  versionAtLeast,
  versionCompatibility,
} from "../src/commands/doctor.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tailii-${prefix}-`));
}

afterEach(() => vi.unstubAllEnvs());

describe("ensureHostShim", () => {
  it("シムを新規生成する(実行可能・node/cli 絶対パス固定)", () => {
    const bin = tempDir("shim");
    const result = ensureHostShim(bin, "/opt/node/bin/node", "/srv/host/dist/cli.js");
    expect(result).toBe("created");

    const shimPath = path.join(bin, "tailii-host");
    const body = fs.readFileSync(shimPath, "utf8");
    expect(body).toBe(shimContent("/opt/node/bin/node", "/srv/host/dist/cli.js"));
    expect(body).toContain('exec "/opt/node/bin/node" "/srv/host/dist/cli.js" "$@"');
    expect(fs.statSync(shimPath).mode & 0o111).not.toBe(0);
  });

  it("同一内容なら unchanged(冪等)", () => {
    const bin = tempDir("shim");
    ensureHostShim(bin, "/opt/node/bin/node", "/srv/cli.js");
    expect(ensureHostShim(bin, "/opt/node/bin/node", "/srv/cli.js")).toBe("unchanged");
  });

  it("node/cli パスが変われば updated で上書きする", () => {
    const bin = tempDir("shim");
    ensureHostShim(bin, "/opt/node18/bin/node", "/srv/cli.js");
    expect(ensureHostShim(bin, "/opt/node20/bin/node", "/srv/cli.js")).toBe("updated");
    expect(fs.readFileSync(path.join(bin, "tailii-host"), "utf8")).toContain("node20");
  });

  it("マーカーの無い手動ファイルは上書きしない", () => {
    const bin = tempDir("shim");
    const shimPath = path.join(bin, "tailii-host");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(shimPath, "#!/bin/sh\n# my custom launcher\nexec /custom/host \"$@\"\n");
    expect(ensureHostShim(bin, "/opt/node/bin/node", "/srv/cli.js")).toBe("skipped-foreign");
    expect(fs.readFileSync(shimPath, "utf8")).toContain("my custom launcher");
  });
});

describe("findCommand", () => {
  it("PATH 内の実行可能ファイルを見つける", () => {
    const dir = tempDir("path");
    const tool = path.join(dir, "sometool");
    fs.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    expect(findCommand("sometool", `/nonexistent:${dir}`)).toBe(tool);
  });

  it("見つからなければ null", () => {
    expect(findCommand("no-such-tool-xyz", tempDir("empty"))).toBeNull();
  });

  it("実行ビットの無いファイルは対象外", () => {
    const dir = tempDir("noexec");
    fs.writeFileSync(path.join(dir, "plainfile"), "data", { mode: 0o644 });
    expect(findCommand("plainfile", dir)).toBeNull();
  });
});

describe("診断バージョン判定", () => {
  it("CLI の飾りを無視して数値版を比較する", () => {
    expect(parseNumericVersion("codex-cli 0.145.0")).toEqual([0, 145, 0]);
    expect(versionAtLeast("2.1.220 (Claude Code)", "2.1.215")).toBe(true);
    expect(versionAtLeast("0.144.4", "0.144.5")).toBe(false);
    expect(versionAtLeast("3.7", "3.7.0")).toBe(true);
    expect(versionAtLeast("unknown", "1.0.0")).toBeNull();
  });

  it("解析できないバージョンを互換扱いしない", () => {
    expect(versionCompatibility("/bin/tool", "development build", "1.0.0")).toBe("unknown");
    expect(versionCompatibility("/bin/tool", null, "1.0.0")).toBe("unknown");
    expect(versionCompatibility("/bin/tool", "0.9.9", "1.0.0")).toBe("outdated");
    expect(versionCompatibility("/bin/tool", "1.0.0", "1.0.0")).toBe("compatible");
    expect(versionCompatibility(null, null, "1.0.0")).toBe("missing");
  });

  it("env node シバンへ診断用 PATH を引き継ぐ", async () => {
    const dir = tempDir("probe-path");
    const runtimeName = "tailii-test-node-runtime";
    fs.symlinkSync(process.execPath, path.join(dir, runtimeName));
    const tool = path.join(dir, "version-tool");
    fs.writeFileSync(
      tool,
      `#!/usr/bin/env ${runtimeName}\nprocess.stdout.write("version-tool 1.2.3\\n");\n`,
      { mode: 0o755 },
    );
    await expect(probeVersion(tool, ["--version"], dir)).resolves.toBe("version-tool 1.2.3");
  });

  it("ホストOSと利用可能なパッケージマネージャーに合う手順を返す", () => {
    const aptPath = tempDir("apt-path");
    fs.writeFileSync(path.join(aptPath, "apt-get"), "#!/bin/sh\n", { mode: 0o755 });
    expect(tmuxInstallRemediation(aptPath)).toBe("sudo apt-get install -y tmux");
    expect(sshServerRemediation(aptPath, "linux")).toContain("openssh-server");
    expect(sshServerRemediation(aptPath, "darwin")).toContain("リモートログイン");
  });

  it("herdr の導入方式に合う更新手順を返す", () => {
    expect(herdrRemediation(null)).toContain("herdr.dev/install.sh");
    expect(herdrRemediation("/opt/homebrew/bin/herdr")).toBe("brew upgrade herdr");
    expect(herdrRemediation("/nix/store/abc-herdr/bin/herdr")).toContain("Nix");
    expect(herdrRemediation("/home/alice/.local/bin/herdr")).toBe("herdr update");
  });

  it("対処を診断本文と別行に出す", () => {
    expect(formatDoctorChecks([{
      id: "tmux",
      label: "tmux",
      ok: false,
      required: true,
      detail: "見つかりません",
      remediation: "brew install tmux",
    }])).toBe("  ✗ tmux : 見つかりません\n      対処: brew install tmux");
  });
});

describe("このターミナルの PATH にだけあるコマンド", () => {
  it("「見つかりません」で終わらせず、場所と、ホストからも見つかる置き方を案内する", async () => {
    const names = ["tmux", "herdr", "claude", "codex"], dir = tempDir("terminal-only");
    for (const name of names) fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("PATH", dir);
    const checks = await collectDoctorChecks(tempDir("no-commands"), {
      agyAvailability: { available: false, executablePath: null, detail: "" },
    });
    for (const name of names) {
      expect(checks.find(({ id }) => id === name)).toMatchObject({
        ok: false,
        detail: `${dir}/${name} にありますが、アプリから使うホストには見つからないことがあります`,
        remediation: `mkdir -p ~/.local/bin && ln -s '${dir}/${name}' ~/.local/bin/${name}`,
      });
    }
  });
});

describe("herdrStatusRestartNeeded", () => {
  it("herdr 更新後の旧サーバー（0.9.3 CLI × 0.7.5 server の実出力）は再起動が必要", () => {
    const out = [
      "client:", "  version: 0.9.3", "  protocol: 22", "",
      "server:", "  status: running", "  version: 0.7.5", "  private_protocol_compatible: no", "",
      "update:", "  restart_needed: yes", "  server_binary_stale: yes",
    ].join("\n");
    expect(herdrStatusRestartNeeded(out)).toBe(true);
  });

  it("同じ版なら不要。書式が読めなければ null", () => {
    expect(herdrStatusRestartNeeded("update:\n  restart_needed: no\n")).toBe(false);
    expect(herdrStatusRestartNeeded("server:\n  status: running\n")).toBeNull();
  });
});

describe("checkTcpPort", () => {
  it("待受中のポートに true", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await expect(checkTcpPort("127.0.0.1", port)).resolves.toBe(true);
    server.close();
  });

  it("閉じたポートに false", async () => {
    // エフェメラルポートを一瞬だけ確保して閉じ、確実に閉じているポートを得る。
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(checkTcpPort("127.0.0.1", port)).resolves.toBe(false);
  });
});

describe("quicServiceDoctorCheck", () => {
  it("未登録 → 未常駐・tailii setup", () => {
    const check = quicServiceDoctorCheck({ loaded: false });
    expect(check.ok).toBe(false);
    expect(check.required).toBe(false);
    expect(check.detail).toBe("未常駐");
    expect(check.remediation).toBe("tailii setup");
  });

  it("登録済みだが一度も起動していない（runs = 0 = launchd が保留）→ 稼働中と区別し kickstart を案内する", () => {
    const check = quicServiceDoctorCheck({ loaded: true, running: false, pid: null, runs: 0, lastExitCode: null, spawnType: null });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("一度も起動していない");
    expect(check.remediation).toBe("launchctl kickstart gui/$(id -u)/com.tailii.quic-gw");
  });

  it("起動したが終了した（runs > 0）→ 保留と区別し、終了コードとログ確認を案内する", () => {
    const check = quicServiceDoctorCheck({ loaded: true, running: false, pid: null, runs: 3, lastExitCode: 1, spawnType: null });
    expect(check.ok).toBe(false);
    expect(check.detail).toBe("com.tailii.quic-gw は登録済みだが停止中（起動 3 回、直近の終了コード 1）");
    expect(check.remediation).toBe("tail -n 50 ~/.tailii/quic-gw.log");
  });

  it("runs が読めない停止中は保留と断定せずログ確認へ", () => {
    const check = quicServiceDoctorCheck({ loaded: true, running: false, pid: null, runs: null, lastExitCode: null, spawnType: null });
    expect(check.ok).toBe(false);
    expect(check.detail).toBe("com.tailii.quic-gw は登録済みだが停止中（起動 ? 回）");
    expect(check.remediation).toBe("tail -n 50 ~/.tailii/quic-gw.log");
  });

  it("稼働中 → ok・pid を添える", () => {
    const check = quicServiceDoctorCheck({ loaded: true, running: true, pid: 12796, runs: 1, lastExitCode: null, spawnType: null });
    expect(check.ok).toBe(true);
    expect(check.detail).toBe("com.tailii.quic-gw 稼働中 (pid 12796)");
    expect(check.remediation).toBeUndefined();
  });

  it("interactive の稼働を表示し、それ以外は接続を失敗扱いにせず載せ直しを案内する", () => {
    const state = { loaded: true, running: true, pid: 123, runs: 1, lastExitCode: null } as const;
    const interactive = quicServiceDoctorCheck({ ...state, spawnType: "interactive" });
    expect(interactive.ok).toBe(true);
    expect(interactive.detail).toContain("優先度 interactive");
    expect(interactive.remediation).toBeUndefined();
    for (const spawnType of ["daemon", "noninteractive"]) {
      const old = quicServiceDoctorCheck({ ...state, spawnType });
      expect(old.ok).toBe(true);
      expect(old.detail).toContain(`優先度 ${spawnType}（古い設定のまま`);
      expect(old.remediation).toBe("tailii setup");
    }
  });
});

describe("Node の対応下限（22.13。hub の単一起動の保証）", () => {
  it("22.13 未満は ✗ で、hub の単一起動を保証できないことを伝える", async () => {
    const { nodeVersionCheck } = await import("../src/commands/doctor.js");
    for (const version of ["20.19.0", "22.12.0"]) {
      const check = nodeVersionCheck(version, "fix");
      expect(check).toMatchObject({ id: "node", ok: false, required: true, remediation: "fix" });
      expect(check.detail).toContain("単一起動を保証できません");
    }
    for (const version of ["22.13.0", "24.22.2"]) {
      expect(nodeVersionCheck(version, "fix", true)).toMatchObject({ ok: true, detail: `v${version}` });
    }
  });

  it("版が足りていても node:sqlite が実際に使えなければ同じ警告（--no-experimental-sqlite・Node 23.0〜23.3）", async () => {
    const { nodeVersionCheck } = await import("../src/commands/doctor.js");
    const check = nodeVersionCheck("24.22.2", "fix", false);
    expect(check).toMatchObject({ ok: false, required: true });
    expect(check.detail).toContain("node:sqlite が使えない");
    expect(check.detail).toContain("単一起動を保証できません");
  });
});
