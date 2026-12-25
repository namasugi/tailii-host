// Linux のホストで会話を始めるための決まり。zsh が無い・利用者のシェルが bash や zsh でない・Node と claude が nvm などの
// 下にある・SSH から渡される PATH が狭い、のどれでも会話を始められることを、手元のシェルを実際に動かして確かめる。
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { defaultHerdrPath, findHerdr, herdrInstalled } from "../src/backend/herdr.js";
import { herdrPaneRunCommand, launchCore, resolveLaunchShell, type LaunchShell, type ProcessRunner } from "../src/commands/launch.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { conversationPath, defaultInjectedPath, extendProcessPath } from "../src/shared/executablePath.js";
import { makeTempDir } from "./helpers.js";

const BASH: LaunchShell = { file: "/bin/bash", login: false };
const NVM_NODE = "/home/alice/.nvm/versions/node/v24.1.0/bin";

afterEach(() => vi.unstubAllEnvs());

/** 名前だけの実行ファイルを置く。 */
function install(dir: string, name: string, body = ""): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

test("起動用のシェルは、zsh があればログインシェル、無ければ bash、それも無ければ sh", () => {
  const zsh = install(makeTempDir("shell-zsh"), "zsh"), bash = install(makeTempDir("shell-bash"), "bash");
  const empty = makeTempDir("shell-none"), noZsh = path.join(empty, "zsh");
  expect(resolveLaunchShell(path.dirname(bash), zsh)).toEqual({ file: zsh, login: true });
  expect(resolveLaunchShell(`${empty}:${path.dirname(bash)}`, noZsh)).toEqual({ file: bash, login: false });
  expect(resolveLaunchShell(empty, noZsh)).toEqual({ file: "/bin/sh", login: false });
});

test.each([["短い", ""], ["長い（一時スクリプト経由）", "x".repeat(1200)]])(
  "herdr・zsh なし・%sコマンド: ログインの設定が PATH を書き換えても、pane のシェルの PATH で起動する", (_, filler) => {
    const home = makeTempDir("bash-home"), bin = makeTempDir("bash-bin"), scripts = makeTempDir("bash-run");
    // Debian などの /etc/profile は、ログインシェルの PATH を丸ごと書き換える。
    fs.writeFileSync(path.join(home, ".bash_profile"), "export PATH=/usr/bin:/bin\n");
    install(bin, "claude", 'printf "%s|%s|%s" "$TAILII_CONVERSATION" "$1" "${HERDR_ENV-none}"');
    const command = herdrPaneRunCommand(`TAILII_CONVERSATION='s 1' claude 'it'\\''s' ${filler}`, "s-1", scripts, BASH);
    expect(command).not.toContain("zsh");
    if (filler !== "") expect(command).toBe(`exec env -u HERDR_ENV /bin/bash '${path.join(scripts, "herdr-launch-s-1.bash")}'`);
    const ran = spawnSync("/bin/sh", ["-c", command], {
      encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, HERDR_ENV: "1" },
    });
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toBe("s 1|it's|none");
    expect(fs.readdirSync(scripts)).toEqual([]);
  },
);

/** tmux に渡した起動コマンド（引数のまま）。 */
async function tmuxCommand(platform: NodeJS.Platform, innerCommand: string): Promise<string[]> {
  const recorded: string[][] = [];
  const runner: ProcessRunner = async (_exe, args) => {
    recorded.push(args);
    return { exitCode: args[0] === "has-session" ? 1 : 0, stdout: "" };
  };
  const dir = makeTempDir("tmux-launch");
  expect(await launchCore({
    dir, session: "s-1", baseDir: null, binaryPath: "/usr/local/bin/tailii", tmuxPath: "/usr/bin/tmux", innerCommand,
    path: "/usr/bin:/bin", store: new SessionMetadataStore(makeTempDir("tmux-store")), now: () => 1, errorSink: () => {}, runner,
    claudeJsonPath: path.join(dir, ".claude.json"), hookGlobalMarkerPath: dir, launchShell: BASH, platform,
  })).toBe(0);
  return recorded.find((args) => args[0] === "new")!.slice(4);
}

/** 引用符と感嘆符の入った会話名。fish は引用の中の \ を、csh は ! を、ほかのシェルとは違う意味で読む。 */
const AWKWARD_TITLE = "it's !abc";
const NAMED_CLAUDE = `claude --name 'it'\\''s !abc'`;

const USER_SHELLS = ["/bin/sh", "/bin/bash", "/bin/dash", "/bin/ksh", "/bin/csh", "/bin/tcsh", "/bin/zsh"].filter((shell) => fs.existsSync(shell));

test.each(USER_SHELLS)("tmux・Linux: 利用者のシェルが %s でも、会話の印と名前つきで起動し、間にシェルを残さない", async (shell) => {
  const bin = makeTempDir("tmux-bin");
  install(bin, "claude", 'printf "%s|%s|%s" "$$" "$TAILII_CONVERSATION" "$2"');
  // tmux は、1 つの文字列なら利用者のシェルに渡し、分かれていれば、シェルを通さずに動かす。
  const command = await tmuxCommand("linux", NAMED_CLAUDE);
  const [file, ...args] = command.length === 1 ? [shell, "-c", command[0]!] : command;
  const ran = spawnSync(file!, args, {
    encoding: "utf8", env: { HOME: makeTempDir("tmux-home"), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.stderr).toBe("");
  // 前面のプログラムがシェルのままだと、開き直したときに会話が終わったと見なされる。
  expect(ran.stdout).toBe(`${ran.pid}|s-1|${AWKWARD_TITLE}`);
});

test("tmux・Linux: 引用の読み方が違う fish に当たらないよう、利用者のシェルを通さない", async () => {
  const [file, flag, inner, ...rest] = await tmuxCommand("linux", NAMED_CLAUDE);
  expect([file, flag, ...rest]).toEqual(["/bin/bash", "-c"]);
  expect(inner).toMatch(/^TAILII_CONVERSATION='s-1' claude --name /);
});

test("tmux・macOS: 今までどおり、起動コマンドをそのまま渡す", async () => {
  const command = await tmuxCommand("darwin", "claude");
  expect(command).toHaveLength(1);
  expect(command[0]).toMatch(/^TAILII_CONVERSATION='s-1' claude/);
});

test.each(USER_SHELLS)("herdr: 利用者のシェルが %s でも、名前に引用符や感嘆符の入った会話を始められる", (shell) => {
  const bin = makeTempDir("herdr-bin"), scripts = makeTempDir("herdr-run");
  install(bin, "claude", 'printf "%s|%s" "$TAILII_CONVERSATION" "$2"');
  const ran = spawnSync(shell, ["-c", herdrPaneRunCommand(`TAILII_CONVERSATION='s-1' ${NAMED_CLAUDE}`, "s-1", scripts, BASH)], {
    encoding: "utf8", env: { HOME: makeTempDir("herdr-home"), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.stderr).toBe("");
  expect(ran.stdout).toBe(`s-1|${AWKWARD_TITLE}`);
});

test("herdr: 二重の引用になるコマンドは、fish でも読めるよう一時スクリプトで渡す", () => {
  const scripts = makeTempDir("herdr-fish");
  const typed = herdrPaneRunCommand(`TAILII_CONVERSATION='s-1' ${NAMED_CLAUDE}`, "s-1", scripts, BASH);
  expect(typed).toBe(`exec env -u HERDR_ENV /bin/bash '${path.join(scripts, "herdr-launch-s-1.bash")}'`);
});

test("会話へ渡す PATH に、ホストを動かしている Node の場所を入れる", () => {
  const dirs = defaultInjectedPath(`${NVM_NODE}/node`).split(":");
  // 同じ npm で入れた claude と、フックの Node がここにある。OS に付いてくる古い Node よりは先に見る。
  expect(dirs.indexOf(NVM_NODE)).toBeGreaterThan(dirs.indexOf("/usr/local/bin"));
  expect(dirs.indexOf(NVM_NODE)).toBeLessThan(dirs.indexOf("/usr/bin"));
  expect(defaultInjectedPath("/usr/bin/node").split(":").filter((dir) => dir === "/usr/bin")).toHaveLength(1);
});

test("Node が決まった場所に無いホストでも、会話へ渡す PATH でフックのコマンドが動く", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const dirs = defaultInjectedPath().split(":").filter((dir) => dir !== "/usr/local/bin" && dir !== "/opt/homebrew/bin");
  const ran = spawnSync(cli, ["--version"], { encoding: "utf8", env: { HOME: makeTempDir("hook-home"), PATH: dirs.join(":") } });
  expect({ status: ran.status, stderr: ran.stderr }).toEqual({ status: 0, stderr: "" });
});

test("会話へ渡す PATH は、決まった場所の後ろに自分の PATH を足す", () => {
  const known = defaultInjectedPath().split(":");
  expect(conversationPath("/snap/bin:/usr/bin::relative:/opt/tools").split(":")).toEqual([...known, "/snap/bin", "/opt/tools"]);
});

test("狭い PATH で起こされたら、決まった場所を後ろに足す（見つかっていたコマンドは変えない）", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/opt/tools:/usr/bin" };
  extendProcessPath(env);
  const dirs = env["PATH"]!.split(":");
  expect(dirs.slice(0, 2)).toEqual(["/opt/tools", "/usr/bin"]);
  expect(dirs).toEqual(expect.arrayContaining(defaultInjectedPath().split(":")));
  expect(new Set(dirs).size).toBe(dirs.length);
});

test("どのサブコマンドも、足した後の PATH で動く", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const home = makeTempDir("cli-path");
  const report = 'process.on("exit", () => console.error(process.env.PATH))';
  const ran = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(report)}`, cli, "--version"], {
    encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" },
  });
  expect(ran.status).toBe(0);
  expect(ran.stderr.trim().split(":")).toContain(path.join(home, ".local/bin"));
});

test("herdr は公式の導入先を先に見て、無ければ PATH を探す", () => {
  const home = makeTempDir("herdr-home"), onPath = makeTempDir("herdr-path"), official = path.join(home, ".local", "bin");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", onPath);
  expect(findHerdr(onPath)).toBeNull();
  const other = install(onPath, "herdr");
  expect(findHerdr(onPath)).toBe(other);
  expect(herdrInstalled()).toBe(true);
  const installed = install(official, "herdr");
  expect(findHerdr(onPath)).toBe(installed);
  expect(defaultHerdrPath()).toBe(installed);
});
