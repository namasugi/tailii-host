// launch.test.ts — launchCore / resolveWorkdir / HookSettings のテスト
// Swift 版 LaunchTests / HookSettingsTests の要点を移植する（実 tmux は起動しない）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { claudeHookLaunchSettings } from "../src/commands/hookSettings.js";
import {
  DEFAULT_CODEX_COMMAND,
  claudeInnerCommand,
  codexInnerCommand,
  launchCore,
  makeSessionLauncher,
  rescueMissingWorktreeCwd,
  resolveWorkdir,
  shellSingleQuote,
  type ProcessRunner,
} from "../src/commands/launch.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { mainScope, TailiiBotStore } from "../src/tailiiBot/store.js";
import { makeTempDir } from "./helpers.js";

/** tmux 呼び出しを記録するモックランナー。 */
function mockRunner(
  handler?: (exe: string, args: string[]) => { exitCode: number; stdout: string },
): { runner: ProcessRunner; recorded: { exe: string; args: string[]; cwd?: string }[] } {
  const recorded: { exe: string; args: string[]; cwd?: string }[] = [];
  const runner: ProcessRunner = async (exe, args, options) => {
    recorded.push({ exe, args, cwd: options.cwd });
    return handler?.(exe, args) ?? { exitCode: args[0] === "has-session" ? 1 : 0, stdout: "" };
  };
  return { runner, recorded };
}

describe("resolveWorkdir", () => {
  test("絶対パスはそのまま採用（存在必須）", () => {
    const dir = makeTempDir("resolve-abs");
    const errors: string[] = [];
    expect(resolveWorkdir(dir, null, (m) => errors.push(m))).toBe(dir);
    expect(resolveWorkdir("/nope-not-exist", null, (m) => errors.push(m))).toBeNull();
    expect(errors.some((m) => m.includes("存在しません"))).toBe(true);
  });

  test("相対パスは baseDir 配下へ解決し、不在なら自動作成する", () => {
    const base = makeTempDir("resolve-rel");
    const errors: string[] = [];
    const resolved = resolveWorkdir("newdir/sub", base, (m) => errors.push(m));
    expect(resolved).toBe(path.join(base, "newdir", "sub"));
    expect(fs.statSync(resolved!).isDirectory()).toBe(true);
  });

  test("`..` 脱出と baseDir 未設定はエラー", () => {
    const base = makeTempDir("resolve-escape");
    const errors: string[] = [];
    expect(resolveWorkdir("../outside", base, (m) => errors.push(m))).toBeNull();
    expect(resolveWorkdir("relative", null, (m) => errors.push(m))).toBeNull();
  });

  test("既存だがファイルはエラー", () => {
    const base = makeTempDir("resolve-file");
    fs.writeFileSync(path.join(base, "f"), "x");
    const errors: string[] = [];
    expect(resolveWorkdir(path.join(base, "f"), null, (m) => errors.push(m))).toBeNull();
    expect(errors.some((m) => m.includes("ファイルです"))).toBe(true);
  });
});

describe("rescueMissingWorktreeCwd（deleted-worktree-resume）", () => {
  const SESSION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  test("削除済み worktree は repo ルートへ振り替え、transcript を root slug へ移設する", () => {
    const root = makeTempDir("rescue-root");
    const missing = path.join(root, ".claude", "worktrees", "20260728-000000");
    const projects = makeTempDir("rescue-projects");
    const srcDir = path.join(projects, "stale-worktree-slug");
    fs.mkdirSync(srcDir, { recursive: true });
    const src = path.join(srcDir, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(src, '{"cwd":"/x"}\n');
    // /rewind 用のセッション付帯ディレクトリ（jsonl と同名）も一緒に移設される。
    fs.mkdirSync(path.join(srcDir, SESSION_ID), { recursive: true });
    fs.writeFileSync(path.join(srcDir, SESSION_ID, "snapshot.txt"), "snap");

    const rescued = rescueMissingWorktreeCwd({
      cwd: missing,
      claudeSessionId: SESSION_ID,
      projectsDir: projects,
    });

    expect(rescued).toBe(root);
    const destDir = path.join(projects, claudeProjectSlug(root));
    // 元の行はそのまま、Claude の `/cd` と同じ relocated 行を書き足す（session-workdir-change と共通の移し替え）。
    expect(fs.readFileSync(path.join(destDir, `${SESSION_ID}.jsonl`), "utf8")).toBe(
      `{"cwd":"/x"}\n${JSON.stringify({ type: "relocated", sessionId: SESSION_ID, relocatedCwd: fs.realpathSync(root) })}\n`,
    );
    expect(fs.readFileSync(path.join(destDir, SESSION_ID, "snapshot.txt"), "utf8")).toBe("snap");
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.existsSync(path.join(srcDir, SESSION_ID))).toBe(false);
  });

  test("cwd が存在するなら振り替えない", () => {
    const root = makeTempDir("rescue-live");
    const wt = path.join(root, ".claude", "worktrees", "x");
    fs.mkdirSync(wt, { recursive: true });
    expect(rescueMissingWorktreeCwd({ cwd: wt, claudeSessionId: null })).toBeNull();
  });

  test("worktree 以外・repo ルート不在・相対パスは救済しない", () => {
    expect(rescueMissingWorktreeCwd({ cwd: "/nope-not-exist", claudeSessionId: null })).toBeNull();
    expect(
      rescueMissingWorktreeCwd({
        cwd: "/nope-not-exist/.claude/worktrees/x",
        claudeSessionId: null,
      }),
    ).toBeNull();
    expect(rescueMissingWorktreeCwd({ cwd: "relative/path", claudeSessionId: null })).toBeNull();
  });

  test("transcript 未発見でも振り替え自体は行う", () => {
    const root = makeTempDir("rescue-notranscript");
    const missing = path.join(root, ".claude", "worktrees", "gone");
    const projects = makeTempDir("rescue-empty-projects");
    expect(
      rescueMissingWorktreeCwd({ cwd: missing, claudeSessionId: SESSION_ID, projectsDir: projects }),
    ).toBe(root);
  });

  test("移設先に同名 transcript が既にあれば上書きしない", () => {
    const root = makeTempDir("rescue-dest-exists");
    const missing = path.join(root, ".claude", "worktrees", "gone");
    const projects = makeTempDir("rescue-dest-projects");
    const destDir = path.join(projects, claudeProjectSlug(root));
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(dest, "dest\n");
    const srcDir = path.join(projects, "old-slug");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, `${SESSION_ID}.jsonl`), "src\n");

    expect(
      rescueMissingWorktreeCwd({ cwd: missing, claudeSessionId: SESSION_ID, projectsDir: projects }),
    ).toBe(root);
    expect(fs.readFileSync(dest, "utf8")).toBe("dest\n");
    expect(fs.existsSync(path.join(srcDir, `${SESSION_ID}.jsonl`))).toBe(true);
  });
});

describe("launchCore", () => {
  test.each([
    ["2.1.334 (Claude Code)", false],
    ["2.1.335 (Claude Code)", true],
    ["wrapper 2.1.335", false],
  ])("現在の claude が %s のときに Interrupt の登録を判定する", async (version, expected) => {
    const dir = makeTempDir("launch-interrupt-version");
    fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\n[ "$1" = --version ] && echo '${version}'\n`, { mode: 0o700 });
    const { runner, recorded } = mockRunner();
    expect(await launchCore({
      dir, session: "work", baseDir: null, binaryPath: "/usr/local/bin/tailii", tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "claude", path: dir, store: new SessionMetadataStore(makeTempDir("launch-interrupt-store")),
      now: () => 1, errorSink: () => {}, runner, probeClaudeVersionOnLaunch: true,
      claudeJsonPath: path.join(dir, "claude.json"), hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    })).toBe(0);
    const launch = recorded.find(({ args }) => args[0] === "new")?.args.at(-1);
    expect(launch).toContain('"UserPromptSubmit"');
    expect(launch?.includes('"Interrupt"')).toBe(expected);
  });

  test("Claude Bot の起動は選択済み permission mode を保ち、sandbox を有効化しない", async () => {
    const dir = makeTempDir("launch-claude-bot");
    const store = new SessionMetadataStore(makeTempDir("launch-bot-store"));
    const { runner, recorded } = mockRunner();
    expect(await launchCore({
      dir, session: "work", baseDir: null, binaryPath: "/usr/local/bin/tailii", tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "claude --permission-mode acceptEdits",
      prepareClaudeBot: () => ({ prompt: "bot instructions", token: "b".repeat(64), version: 1 }),
      path: "/usr/bin:/bin", store, now: () => 42, runner,
      claudeJsonPath: path.join(dir, ".claude.json"), hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    })).toBe(0);
    const command = recorded.find(({ args }) => args[0] === "new")?.args[4];
    expect(command).toContain("claude --permission-mode acceptEdits --settings ");
    const json = command?.match(/ --settings '(.+)'$/)?.[1];
    expect(json).toBeDefined();
    const settings: unknown = JSON.parse(json!.replaceAll("'\\''", "'"));
    expect(settings).toMatchObject({
      permissions: { allow: ["Bash(tailii-host tailii-bot *)"], deny: expect.any(Array) },
      sandbox: { filesystem: { denyRead: expect.any(Array), denyWrite: expect.any(Array) },
        network: { allowUnixSockets: expect.any(Array) } },
    });
    expect(settings).not.toHaveProperty("sandbox.enabled");
    expect(settings).not.toHaveProperty("sandbox.allowUnsandboxedCommands");
  });

  test("tmux new -d で起動し cwd をメタデータへ権威記録する", async () => {
    const dir = makeTempDir("launch-ok");
    const store = new SessionMetadataStore(makeTempDir("launch-store"));
    const { runner, recorded } = mockRunner();
    const errors: string[] = [];

    const code = await launchCore({
      dir,
      session: "work",
      baseDir: null,
      binaryPath: "/usr/local/bin/tailii",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "sleep 300",
      path: "/usr/bin:/bin",
      store,
      now: () => 42,
      errorSink: (m) => errors.push(m),
      runner,
      claudeJsonPath: path.join(makeTempDir("launch-claudejson"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });

    expect(code).toBe(0);
    const newCall = recorded.find((c) => c.args[0] === "new");
    expect(newCall?.args.slice(0, 4)).toEqual(["new", "-d", "-s", "work"]);
    // 承認フックは settings.json へ書かず、この起動限定に `--settings '<json>'` で渡す。
    expect(newCall?.args[4]).toMatch(/^TAILII_CONVERSATION='work' sleep 300 --settings /);
    expect(newCall?.args[4]).toContain("hook --session work");
    expect(newCall?.args[4]).toContain('"DISABLE_AUTOUPDATER":"1"');
    // 全画面表示の幅の広い表を、右端で切らずに折り返させる（画面の写しでは横に送れない）。
    expect(newCall?.args[4]).toContain('"CLAUDE_CODE_HORIZONTAL_SCROLL":"0"');
    expect(newCall?.args[4]).toContain('"remoteControlAtStartup":false');
    expect(newCall?.cwd).toBe(dir);
    // フック付きで起動したことも記録する（確認カードを自動で出すスイッチが押せるか, review-cards 15.2）。
    expect(store.get("work")).toEqual({ name: "work", cwd: dir, createdAt: 42, claudeHooks: true, claudeLaunchId: expect.any(String) });
    // リポジトリの settings.json は汚さない（書き込まれない）。
    expect(fs.existsSync(path.join(dir, ".claude", "settings.json"))).toBe(false);
  });

  test("無効化の印でフックを外して起動した会話は claudeHooks: false を記録する", async () => {
    const dir = makeTempDir("launch-nohook");
    fs.writeFileSync(path.join(dir, ".tailii-nohook"), "");
    const store = new SessionMetadataStore(makeTempDir("launch-store-nohook"));
    const { runner, recorded } = mockRunner();
    const code = await launchCore({
      dir, session: "plain", baseDir: null, binaryPath: "/usr/local/bin/tailii", tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "sleep 300", path: "/usr/bin:/bin", store, now: () => 42, errorSink: () => {}, runner,
      claudeJsonPath: path.join(makeTempDir("launch-claudejson-nohook"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });
    expect(code).toBe(0);
    expect(recorded.find((c) => c.args[0] === "new")?.args[4]).not.toContain("hook --session");
    expect(store.get("plain")).toMatchObject({ name: "plain", claudeHooks: false });
  });

  test("dir 不在は非0で失敗し、tmux もメタ保存もしない", async () => {
    const store = new SessionMetadataStore(makeTempDir("launch-store2"));
    const { runner, recorded } = mockRunner();
    const errors: string[] = [];

    const code = await launchCore({
      dir: "/nope-not-exist",
      session: "bad",
      baseDir: null,
      binaryPath: "/bin/x",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "sleep 300",
      path: "/usr/bin:/bin",
      store,
      now: () => 0,
      errorSink: (m) => errors.push(m),
      runner,
    });

    expect(code).toBe(1);
    expect(recorded).toEqual([]);
    expect(store.get("bad")).toBeNull();
    expect(errors.some((m) => m.includes("存在しません"))).toBe(true);
  });

  test("生きた同名セッションが既に居れば tmux new をスキップして成功する", async () => {
    const dir = makeTempDir("launch-live");
    const store = new SessionMetadataStore(makeTempDir("launch-store3"));
    const { runner, recorded } = mockRunner((_exe, args) => {
      if (args[0] === "has-session") return { exitCode: 0, stdout: "" };
      if (args[0] === "list-panes") return { exitCode: 0, stdout: "0\n" }; // 生きた pane あり
      return { exitCode: 0, stdout: "" };
    });

    const code = await launchCore({
      dir,
      session: "live",
      baseDir: null,
      binaryPath: "/bin/x",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "sleep 300",
      path: "/usr/bin:/bin",
      store,
      now: () => 1,
      errorSink: () => {},
      runner,
      claudeJsonPath: path.join(makeTempDir("launch-claudejson2"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });

    expect(code).toBe(0);
    expect(recorded.some((c) => c.args[0] === "new")).toBe(false);
    expect(recorded.some((c) => c.args[0] === "kill-session")).toBe(false);
    expect(store.get("live")?.cwd).toBe(dir);
  });

  test("死んだ同名セッション（生きた pane なし）は kill してから作り直す", async () => {
    const dir = makeTempDir("launch-dead");
    const store = new SessionMetadataStore(makeTempDir("launch-store4"));
    let killed = false;
    const { runner, recorded } = mockRunner((_exe, args) => {
      if (args[0] === "has-session") return { exitCode: killed ? 1 : 0, stdout: "" };
      if (args[0] === "list-panes") return { exitCode: 0, stdout: "1\n" }; // dead pane のみ
      if (args[0] === "kill-session") {
        killed = true;
        return { exitCode: 0, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    });

    const code = await launchCore({
      dir,
      session: "zombie",
      baseDir: null,
      binaryPath: "/bin/x",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "sleep 300",
      path: "/usr/bin:/bin",
      store,
      now: () => 1,
      errorSink: () => {},
      runner,
      claudeJsonPath: path.join(makeTempDir("launch-claudejson3"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });

    expect(code).toBe(0);
    expect(recorded.some((c) => c.args[0] === "kill-session")).toBe(true);
    expect(recorded.some((c) => c.args[0] === "new")).toBe(true);
  });

  test("Claude が終了してシェルだけ残った同名セッションは kill して resume を起動し直す", async () => {
    const dir = makeTempDir("launch-shell-only");
    const store = new SessionMetadataStore(makeTempDir("launch-shell-only-store"));
    let killed = false;
    const { runner, recorded } = mockRunner((_exe, args) => {
      if (args[0] === "has-session") return { exitCode: killed ? 1 : 0, stdout: "" };
      if (args[0] === "list-panes") return { exitCode: 0, stdout: "0\n" };
      if (args[0] === "display-message" && args[4] === "#{pane_current_command}") {
        return { exitCode: 0, stdout: "zsh\n" };
      }
      if (args[0] === "kill-session") killed = true;
      return { exitCode: 0, stdout: args[0] === "display-message" ? "%21\n" : "" };
    });

    const code = await launchCore({
      dir,
      session: "shell-only",
      baseDir: null,
      binaryPath: "/bin/x",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "claude --resume conversation-1",
      path: "/usr/bin:/bin",
      store,
      now: () => 1,
      errorSink: () => {},
      runner,
      claudeJsonPath: path.join(makeTempDir("launch-shell-only-cj"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });

    expect(code).toBe(0);
    expect(recorded.some((c) => c.args[0] === "kill-session")).toBe(true);
    expect(recorded.some((c) => c.args[0] === "new")).toBe(true);
  });

  test("再開時に tmux の同名 pane が別会話で生きていれば再利用も終了もしない", async () => {
    const dir = makeTempDir("launch-resume-conflict");
    const store = new SessionMetadataStore(makeTempDir("launch-resume-conflict-store"));
    const meta = { name: "occupied", cwd: dir, createdAt: 1, agent: "codex" as const, providerSessionId: "current" };
    store.put(meta);
    const { runner, recorded } = mockRunner((_exe, args) => ({
      exitCode: 0, stdout: args[0] === "list-panes" ? "0\n" : "",
    }));
    expect(await launchCore({
      dir, session: meta.name, agent: "codex", resumeSessionId: "closed", providerSessionId: "closed",
      baseDir: null, binaryPath: "/bin/x", tmuxPath: "tmux", innerCommand: "codex resume closed",
      path: "/usr/bin:/bin", store, now: () => 2, errorSink: () => {}, runner,
    })).toBe(1);
    expect(store.get(meta.name)).toEqual(meta);
    expect(recorded.map(({ args }) => args[0])).not.toContain("kill-session");
    expect(recorded.map(({ args }) => args[0])).not.toContain("new");
  });
});

test("Claude は端末を再利用した場合や起動失敗時に bot の写しを更新しない", async () => {
  const dir = makeTempDir("launch-bot-snapshot");
  const tailiiBotStore = new TailiiBotStore(path.join(dir, "bots"));
  const store = new SessionMetadataStore(path.join(dir, "sessions"));
  const claudeProjectsDir = path.join(dir, "projects");
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const bot = tailiiBotStore.save({ name: "Bot", persona: "最初", execution: { method: "claude" } });
  const link = { botId: bot.id, provider: "claude" as const, scopes: [mainScope] };
  let live = false;
  let failed = false;
  const { runner, recorded } = mockRunner((_exe, args) => {
    if (args[0] === "has-session") return { exitCode: live ? 0 : 1, stdout: "" };
    if (args[0] === "list-panes") return { exitCode: 0, stdout: "0\n" };
    if (args[0] === "display-message" && args.includes("#{pane_current_command}")) return { exitCode: 0, stdout: "claude\n" };
    return { exitCode: args[0] === "new" && failed ? 1 : 0, stdout: "" };
  });
  const launcher = makeSessionLauncher({ store, tailiiBotStore, claudeProjectsDir, runner, agentClamp: [] });
  expect((await launcher(dir, "cs-bot", null, null, sessionId, null, { tailiiBot: link })).exitCode).toBe(0);
  const initialCommand = recorded.find(({ args }) => args[0] === "new")?.args[4];
  const initialPath = initialCommand?.match(/--append-system-prompt-file '([^']+)'/)?.[1];
  expect(initialPath).toBeDefined();
  const initialPrompt = fs.readFileSync(initialPath!, "utf8");
  expect(initialPrompt).toContain("最初");
  const initial = tailiiBotStore.currentVersion(bot.id);
  expect(tailiiBotStore.conversation(sessionId)?.snapshotVersion).toBe(initial);

  tailiiBotStore.save({ id: bot.id, persona: "更新版" });
  live = true;
  expect((await launcher(dir, "cs-bot", null, sessionId)).exitCode).toBe(0);
  expect(recorded.filter(({ args }) => args[0] === "new")).toHaveLength(1);
  expect(tailiiBotStore.conversation(sessionId)?.snapshotVersion).toBe(initial);
  live = false;
  failed = true;
  expect((await launcher(dir, "cs-bot", null, sessionId)).exitCode).toBe(1);
  expect(tailiiBotStore.conversation(sessionId)?.snapshotVersion).toBe(initial);
  expect(fs.readFileSync(initialPath!, "utf8")).toBe(initialPrompt);

  failed = false;
  expect((await launcher(dir, "cs-bot", null, sessionId)).exitCode).toBe(0);
  expect(tailiiBotStore.conversation(sessionId)?.snapshotVersion).toBe(tailiiBotStore.currentVersion(bot.id));
});

test("Codex の起動中に変わった性格は thread/start で渡した版に含めない", async () => {
  const dir = makeTempDir("launch-codex-bot-snapshot");
  const tailiiBotStore = new TailiiBotStore(path.join(dir, "bots"));
  const store = new SessionMetadataStore(path.join(dir, "sessions"));
  const bot = tailiiBotStore.save({ name: "Bot", persona: "以前の性格", execution: { method: "codex" } });
  const threadId = "new-codex-thread";
  const version = tailiiBotStore.currentVersion(bot.id);
  const { runner } = mockRunner();
  const launcher = makeSessionLauncher({
    agent: "codex", store, tailiiBotStore, runner, agentClamp: [],
    codexAppServer: {
      remoteEndpoint: "unix:///tmp/codex-test.sock",
      prepareThreadResume: async () => null,
      startThread: async ({ developerInstructions }) => {
        expect(developerInstructions).toContain("以前の性格");
        tailiiBotStore.save({ id: bot.id, persona: "新しい性格" });
        return threadId;
      },
    },
  });
  const request = { tailiiBot: { botId: bot.id, provider: "codex" as const, scopes: [mainScope] } };
  expect((await launcher(dir, "cs-bot", null, null, undefined, null, request)).exitCode).toBe(0);
  expect(tailiiBotStore.conversation(threadId)?.snapshotVersion).toBe(version);
  expect(tailiiBotStore.currentVersion(bot.id)).toBeGreaterThan(version);
});

describe("claudeHookLaunchSettings", () => {
  test("観測済みの版と現在の版を分け、現在の版でだけ Interrupt を登録する", () => {
    const dir = makeTempDir("hooks-interrupt");
    const settings = (claudeVersion: string | null, interruptClaudeVersion: string | null) =>
      JSON.parse(claudeHookLaunchSettings({ dir, binaryPath: "/usr/local/bin/tailii", session: "work",
        globalMarkerPath: path.join(dir, "no-such-marker"), claudeVersion, interruptClaudeVersion })!).hooks;
    expect(settings("2.1.335", "2.1.334")).not.toHaveProperty("Interrupt");
    expect(settings("2.1.335", null)).not.toHaveProperty("Interrupt");
    expect(settings("2.1.334", "2.1.335")).toHaveProperty("Interrupt", [
      { hooks: [{ type: "command", command: "/usr/local/bin/tailii hook --session work", timeout: 30 }] },
    ]);
    expect(settings("2.1.334", null)).toHaveProperty("StopFailure");
  });

  test("PreToolUse/PostToolUse を持つ JSON を返し、ファイルは書かない", () => {
    const dir = makeTempDir("hooks-json");
    const json = claudeHookLaunchSettings({
      dir,
      binaryPath: "/usr/local/bin/tailii",
      session: "work",
      globalMarkerPath: path.join(dir, "no-such-marker"),
      claudeVersion: "2.1.322",
    });
    expect(json).not.toBeNull();
    const settings = JSON.parse(json!) as { hooks: Record<string, unknown> };
    // 副作用なし: settings.json を書かない（リポジトリを汚さない）。
    expect(fs.existsSync(path.join(dir, ".claude", "settings.json"))).toBe(false);
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const list = settings.hooks[event] as { hooks: { command: string; timeout: number }[] }[];
      expect(list).toHaveLength(1);
      expect(list[0]?.hooks[0]?.command).toBe("/usr/local/bin/tailii hook --session work");
      expect(list[0]?.hooks[0]?.timeout).toBe(600);
    }
    // 処理中/処理完了のライフサイクル通知（reaper の処理中保護用）。matcher 無し・短 timeout。
    // SubagentStart / SubagentStop は会話一覧の「エージェント N」用（session-agent-count）。
    // StopFailure は API エラーでのターン終了（push v1 の turn_error / 使用量制限の見張り）。
    for (const event of ["UserPromptSubmit", "Stop", "StopFailure", "SubagentStart", "SubagentStop"]) {
      const list = settings.hooks[event] as {
        matcher?: string;
        hooks: { command: string; timeout: number }[];
      }[];
      expect(list).toHaveLength(1);
      expect(list[0]?.matcher).toBeUndefined();
      expect(list[0]?.hooks[0]?.command).toBe("/usr/local/bin/tailii hook --session work");
      expect(list[0]?.hooks[0]?.timeout).toBe(30);
    }
  });

  test("StopFailure は claude 2.1.319 以上のときだけ登録する（版不明・古い版では登録しない）", () => {
    const dir = makeTempDir("hooks-stopfailure");
    const hooksFor = (claudeVersion: string | null | undefined) => {
      const json = claudeHookLaunchSettings({
        dir, binaryPath: "/usr/local/bin/tailii", session: "work",
        globalMarkerPath: path.join(dir, "no-such-marker"),
        ...(claudeVersion !== undefined ? { claudeVersion } : {}),
      });
      return Object.keys((JSON.parse(json!) as { hooks: Record<string, unknown> }).hooks);
    };
    expect(hooksFor("2.1.319")).toContain("StopFailure");
    expect(hooksFor("2.2.0")).toContain("StopFailure");
    for (const version of ["2.1.318", "2.1.215", null, undefined, "unknown"]) {
      const hooks = hooksFor(version);
      expect(hooks).not.toContain("StopFailure");
      // ほかの hook は版に関係なく登録する。
      expect(hooks).toEqual(expect.arrayContaining(["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SubagentStart", "SubagentStop"]));
    }
  });

  test("PermissionRequest は 2.1.327 以上の会話だけに登録し、承認を担うフックに印を付ける", () => {
    const dir = makeTempDir("hooks-permission-request");
    const command = "/usr/local/bin/tailii hook --session work";
    const entry = (command: string, timeout = 600) => [{ matcher: "*", hooks: [{ type: "command", command, timeout }] }];
    for (const claudeVersion of ["2.1.326", "2.1.327", "2.2.0", null, undefined, "unknown"]) {
      const json = claudeHookLaunchSettings({
        dir, binaryPath: "/usr/local/bin/tailii", session: "work", globalMarkerPath: path.join(dir, "no-marker"),
        ...(claudeVersion !== undefined ? { claudeVersion } : {}),
      });
      const { hooks } = JSON.parse(json!);
      expect(hooks.PostToolUse).toEqual(entry(command));
      if (claudeVersion === "2.1.327" || claudeVersion === "2.2.0") {
        const marked = entry(`${command} --permission-request`);
        expect(hooks.PreToolUse).toEqual(marked);
        // プランの承認のフックは決着まで居残る（最大 24 時間）ので、PermissionRequest だけ外部の時間切れが長い。
        expect(hooks.PermissionRequest).toEqual(entry(`${command} --permission-request --plan-wait`, 24 * 60 * 60 + 600));
      } else {
        expect(hooks.PreToolUse).toEqual(entry(command));
        expect(hooks).not.toHaveProperty("PermissionRequest");
      }
    }
  });

  test(".tailii-nohook マーカーがある dir は null（フック無し）", () => {
    const dir = makeTempDir("hooks-nohook");
    fs.writeFileSync(path.join(dir, ".tailii-nohook"), "");
    const json = claudeHookLaunchSettings({
      dir,
      binaryPath: "/bin/pc",
      session: "s",
      globalMarkerPath: path.join(dir, "no-such-marker"),
    });
    expect(json).toBeNull();
  });

  test("グローバルマーカーがあれば null（全ディレクトリでフック無し）", () => {
    const dir = makeTempDir("hooks-global");
    const marker = path.join(dir, "nohook-marker");
    fs.writeFileSync(marker, "");
    const json = claudeHookLaunchSettings({ dir, binaryPath: "/bin/pc", session: "s", globalMarkerPath: marker });
    expect(json).toBeNull();
  });
});

describe("launchCore（codex モード）", () => {
  test("codex: 信頼を -c で事前付与し、claude 固有の settings.json/.claude.json を書かない", async () => {
    const dir = makeTempDir("launch-codex");
    const store = new SessionMetadataStore(makeTempDir("launch-codex-store"));
    const { runner, recorded } = mockRunner((_exe, args) => ({
      exitCode: args[0] === "has-session" ? 1 : 0,
      stdout: args[0] === "display-message" ? "%12\n" : "",
    }));
    const claudeJsonPath = path.join(makeTempDir("launch-codex-cj"), ".claude.json");
    const errors: string[] = [];

    const code = await launchCore({
      dir,
      session: "cdx",
      baseDir: null,
      binaryPath: "/usr/local/bin/tailii",
      tmuxPath: "/opt/homebrew/bin/tmux",
      innerCommand: "codex -a never -s workspace-write",
      path: "/usr/bin:/bin",
      store,
      now: () => 7,
      errorSink: (m) => errors.push(m),
      runner,
      agent: "codex",
      providerSessionId: "thread-direct",
      claudeJsonPath,
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
    });

    expect(code).toBe(0);
    const newCall = recorded.find((c) => c.args[0] === "new");
    // App Server 経路では hook を使わず、信頼オーバーライドだけを付与する。
    expect(newCall?.args[4]).toBe("codex -a never -s workspace-write");
    expect(newCall?.cwd).toBe(dir);
    // codex セッションは metadata に agent="codex" を記録する（per-session tail/resume 判別用）。
    expect(store.get("cdx")).toEqual({
      name: "cdx",
      cwd: dir,
      createdAt: 7,
      agent: "codex",
      providerSessionId: "thread-direct",
      tmuxPaneId: "%12",
    });
    // claude 固有のフック/事前信頼ファイルは書かれない。
    expect(fs.existsSync(path.join(dir, ".claude", "settings.json"))).toBe(false);
    expect(fs.existsSync(claudeJsonPath)).toBe(false);
    // Codex App Server の承認 request を使うため、Codex hook は新規作成しない。
    expect(fs.existsSync(path.join(dir, ".codex", "hooks.json"))).toBe(false);
  });

  test("makeSessionLauncher(agent=codex): resume なしの新規起動は既定コマンド", async () => {
    const dir = makeTempDir("launch-codex-def");
    const store = new SessionMetadataStore(makeTempDir("launch-codex-def-store"));
    const { runner, recorded } = mockRunner();
    const appServer = {
      remoteEndpoint: "unix://",
      prepareThreadResume: async () => null,
      startThread: async () => "thread-new",
    };
    const launcher = makeSessionLauncher({ store, agent: "codex", runner, codexAppServer: appServer, agentClamp: [] });

    // 新規threadをApp Serverで作ってから、tmux TUIは同じthreadへremote resumeする。
    const { exitCode, providerSessionId } = await launcher(dir, "cdx2", null, null);
    expect(exitCode).toBe(0);
    expect(providerSessionId).toBe("thread-new");
    const newCall = recorded.find((c) => c.args[0] === "new");
    // App Server共有threadへのremote resume + inline scrollback。Codex hook は付けない。
    // rollout ファイルの存在ではなく最初の turn 記録（task_started / turn_context）を待ってから
    // TUI を接続し、bootstrap 失敗（短時間の非 0 終了）は再試行する。
    expect(newCall?.args[4]).toContain(
      "-name '*thread-new*.jsonl' -exec grep -Eq -e '\"type\": ?\"task_started\"'" +
      " -e '\"type\": ?\"turn_context\"' {} \\; -print -quit 2>/dev/null | grep -q .; do sleep 0.2; done",
    );
    expect(newCall?.args[4]).toContain(
      "; n=0; while :; do s=$(date +%s); codex resume --remote unix:// --no-alt-screen -c check_for_update_on_startup=false thread-new; rc=$?;",
    );
    // 起動 15 秒未満の非 0 終了だけ再試行（20 回までは 2 秒、以後 15 秒間隔で継続）。
    expect(newCall?.args[4]).toContain(
      "if [ $rc -ne 0 ] && [ $(( $(date +%s) - s )) -lt 15 ]; then n=$((n+1));" +
      " if [ $n -le 20 ]; then sleep 2; else sleep 15; fi; continue; fi; exit $rc; done",
    );
    expect(newCall?.args[4]).not.toContain("exec codex resume");
    expect(store.get("cdx2")?.providerSessionId).toBe("thread-new");
  });

  test("同じ起動名は作成待ちや結果不明の間に再送せず、別の名前は同じ cwd でも独立する", async () => {
    const dir = makeTempDir("launch-codex-guard");
    const metadataDir = makeTempDir("launch-codex-guard-store");
    const store = new SessionMetadataStore(metadataDir);
    const { runner, recorded } = mockRunner();
    const original = Promise.withResolvers<string>();
    const dispatched = Promise.withResolvers<void>();
    let starts = 0;
    const appServer = {
      remoteEndpoint: "unix://",
      prepareThreadResume: async () => null,
      startThread: async () => {
        if (++starts !== 1) return "thread-independent";
        dispatched.resolve();
        return original.promise;
      },
    };
    const launcher = makeSessionLauncher({ store, agent: "codex", runner, codexAppServer: appServer, agentClamp: [] });
    // 同じストアを使う別の engine を再現する。
    const other = makeSessionLauncher({ store: new SessionMetadataStore(metadataDir), agent: "codex",
      runner, codexAppServer: appServer, agentClamp: [] });
    const pending = launcher(dir, "first", null, null);
    await dispatched.promise;
    expect(starts).toBe(1);
    await expect(other(dir, "first", null, null)).resolves.toMatchObject({ exitCode: 1, errorCode: "codex_start_uncertain" });
    await expect(other(dir, "other", null, null)).resolves.toMatchObject({ exitCode: 0, providerSessionId: "thread-independent" });
    original.resolve("thread-first");
    await expect(pending).resolves.toMatchObject({ exitCode: 0, providerSessionId: "thread-first" });
    expect(store.codexThreadStartReply("first", "first")?.threadId).toBe("thread-first");
    expect(store.codexThreadStartReply("first", "another-attempt")).toBeUndefined();
    await expect(other(dir, "first", null, null, null, null, { codexStartId: "another-attempt" }))
      .resolves.toMatchObject({ exitCode: 1, errorCode: "codex_start_uncertain" });
    expect(starts).toBe(2);
    expect(recorded.filter(({ args }) => args[0] === "new")).toHaveLength(2);
  });

  test("別の端末が同じ名前を使っていた場合、既存 pane を新規 Codex の会話として使わない", async () => {
    const dir = makeTempDir("launch-codex-unmanaged");
    const store = new SessionMetadataStore(makeTempDir("launch-codex-unmanaged-store"));
    let occupied = true;
    const { runner, recorded } = mockRunner((_exe, args) => ({ exitCode: args[0] === "has-session" && !occupied ? 1 : 0, stdout: "" }));
    let starts = 0;
    const launcher = makeSessionLauncher({ store, agent: "codex", runner, agentClamp: [], codexAppServer: {
      remoteEndpoint: "unix://", prepareThreadResume: async () => null,
      startThread: async () => { starts++; return "thread-correlation"; },
      hasBootstrapThread: (id) => id === "thread-correlation",
    } });
    await expect(launcher(dir, "occupied", null, null)).resolves.toMatchObject({ exitCode: 1, providerSessionId: "thread-correlation" });
    expect(store.get("occupied")).toBeNull();
    expect(recorded.some(({ args }) => args[0] === "new" || args[0] === "send-keys")).toBe(false);
    occupied = false;
    await expect(launcher(dir, "occupied", null, null, null, null, { codexModel: "different" }))
      .resolves.toMatchObject({ exitCode: 1, errorCode: "codex_start_uncertain" });
    await expect(launcher(dir, "occupied", null, null, null, null, { placement: { backend: "herdr", herdrSession: "work" },
      codexRecoverThreadId: "thread-correlation" })).resolves.toMatchObject({ exitCode: 1, errorCode: "codex_start_uncertain" });
    await expect(launcher(dir, "missing", null, null, null, null, { codexRecoverThreadId: "thread-correlation" }))
      .resolves.toMatchObject({ exitCode: 1, errorCode: "codex_start_uncertain" });
    await expect(launcher(dir, "occupied", null, null)).resolves.toMatchObject({ exitCode: 0, providerSessionId: "thread-correlation" });
    expect(store.get("occupied")?.providerSessionId).toBe("thread-correlation");
    expect(starts).toBe(1);
  });

  test("makeSessionLauncher(agent=codex): resume 指定は `codex resume <id>` で継続する（agent-tag）", async () => {
    const dir = makeTempDir("launch-codex-res");
    const store = new SessionMetadataStore(makeTempDir("launch-codex-res-store"));
    const { runner, recorded } = mockRunner();
    const prepared: string[][] = [];
    const appServer = {
      remoteEndpoint: "unix://",
      prepareThreadResume: async (id: string, cwd: string) => { prepared.push([id, cwd]); return null; },
      startThread: async () => { throw new Error("resumeでは呼ばない"); },
    };
    const launcher = makeSessionLauncher({ store, agent: "codex", runner, codexAppServer: appServer, agentClamp: [] });

    const { exitCode } = await launcher(dir, "cdx3", null, "abc-123");
    expect(exitCode).toBe(0);
    expect(prepared).toEqual([["abc-123", dir]]);
    const newCall = recorded.find((c) => c.args[0] === "new");
    // remote resume + 信頼オーバーライド。App Server 経路では hook は付けない。
    expect(newCall?.args[4]).toContain("-name '*abc-123*.jsonl'");
    expect(newCall?.args[4]).toContain(
      "; n=0; while :; do s=$(date +%s); codex resume --remote unix:// --no-alt-screen -c check_for_update_on_startup=false abc-123; rc=$?;",
    );
    expect(newCall?.args[4]).not.toContain("CLAUDE_CODE_RESUME_THRESHOLD_MINUTES");
    expect(newCall?.args[4]).not.toContain("CLAUDE_CODE_RESUME_TOKEN_THRESHOLD");
    expect(store.get("cdx3")?.providerSessionId).toBe("abc-123");
  });
});

describe("codexInnerCommand", () => {
  test("既定（未指定）は -a never -s workspace-write、モデルは付かない", () => {
    expect(codexInnerCommand({})).toBe("codex -a never -s workspace-write");
  });

  test("サンドボックスとモデルを指定するとフラグに反映する", () => {
    expect(codexInnerCommand({ model: "gpt-5.4", sandbox: "read-only" })).toBe(
      "codex -a never -s read-only -m gpt-5.4",
    );
    expect(codexInnerCommand({ sandbox: "danger-full-access" })).toBe(
      "codex -a never -s danger-full-access",
    );
  });

  test("不正な文字を含むモデル slug は無視する（コマンド注入防止）", () => {
    expect(codexInnerCommand({ model: "gpt; rm -rf /" })).toBe("codex -a never -s workspace-write");
    expect(codexInnerCommand({ model: "" })).toBe("codex -a never -s workspace-write");
  });
});

describe("claudeInnerCommand", () => {
  test("既定（未指定）は素の claude", () => {
    expect(claudeInnerCommand({})).toBe("claude");
    expect(claudeInnerCommand({ model: null, permissionMode: null })).toBe("claude");
  });

  test("モデルと permission mode を指定するとフラグに反映する", () => {
    expect(claudeInnerCommand({ model: "opus", permissionMode: "acceptEdits" })).toBe(
      "claude --model opus --permission-mode acceptEdits",
    );
    expect(claudeInnerCommand({ model: "claude-sonnet-5" })).toBe("claude --model claude-sonnet-5");
    expect(claudeInnerCommand({ permissionMode: "auto" })).toBe("claude --permission-mode auto");
    expect(claudeInnerCommand({ permissionMode: "plan" })).toBe("claude --permission-mode plan");
  });

  test("default モードも明示して渡す（既定がオートの環境で確認モードを固定する）", () => {
    // "default" も明示する（フラグ無しの既定は 2.1.27x でオートになり得る。確認モードの選択を固定）。
    expect(claudeInnerCommand({ permissionMode: "default" })).toBe("claude --permission-mode default");
  });

  test("不正なモデル slug / 未知モードは無視する（コマンド注入防止）", () => {
    expect(claudeInnerCommand({ model: "opus; rm -rf /" })).toBe("claude");
    expect(claudeInnerCommand({ permissionMode: "yolo; rm -rf /" })).toBe("claude");
    expect(claudeInnerCommand({ model: "", permissionMode: "" })).toBe("claude");
  });
});

describe("shellSingleQuote", () => {
  test("single-quote で包み、内部の ' を '\\'' へエスケープする", () => {
    expect(shellSingleQuote("hello")).toBe("'hello'");
    expect(shellSingleQuote("a b")).toBe("'a b'");
    expect(shellSingleQuote("Bob's")).toBe("'Bob'\\''s'");
    expect(shellSingleQuote("日本語のタイトル")).toBe("'日本語のタイトル'");
  });
});

describe("makeSessionLauncher: claude --session-id / --name の合成（lazy-session）", () => {
  // makeSessionLauncher → launchCore は preTrustFolder で ~/.claude.json を触る。テストの HOME は空の一時
  // ディレクトリ（vitest.config.ts）なので、ここで触るのはテスト用のファイル。以前は開発機の実物を控えて
  // 書き戻しており、テストの最中に Claude Code が書いた更新を古い内容で消しえた（2026-10-26 に HOME ごと
  // 隔離）。念のためスナップショット＆復元は残す（本テストスイートは直列実行）。
  async function withClaudeJsonRestored<T>(fn: () => Promise<T>): Promise<T> {
    const claudeJson = path.join(os.homedir(), ".claude.json");
    let backup: string | null = null;
    try {
      backup = fs.readFileSync(claudeJson, "utf8");
    } catch {
      backup = null;
    }
    try {
      return await fn();
    } finally {
      if (backup !== null) fs.writeFileSync(claudeJson, backup);
    }
  }

  const UUID = "11111111-2222-3333-4444-555555555555";

  test("新規(会話名あり)は --session-id と --name '<title>' を付ける", async () => {
    await withClaudeJsonRestored(async () => {
      const dir = makeTempDir("launcher-name");
      const store = new SessionMetadataStore(makeTempDir("launcher-name-store"));
      const { runner, recorded } = mockRunner();
      const launcher = makeSessionLauncher({ store, innerCommand: "claude", runner });
      await launcher(dir, "s-1", null, null, UUID, "Bob's chat");
      const inner = recorded.find((c) => c.args[0] === "new")?.args[4];
      // 末尾に承認フックの `--settings '<json>'` が続くため前方一致で検証する。
      expect(inner).toContain(`claude --session-id ${UUID} --name 'Bob'\\''s chat'`);
    });
  });

  test("新規(会話名なし)は --session-id のみ（--name は付けない）", async () => {
    await withClaudeJsonRestored(async () => {
      const dir = makeTempDir("launcher-noname");
      const store = new SessionMetadataStore(makeTempDir("launcher-noname-store"));
      const { runner, recorded } = mockRunner();
      const launcher = makeSessionLauncher({ store, innerCommand: "claude", runner });
      await launcher(dir, "s-2", null, null, UUID, null);
      const inner = recorded.find((c) => c.args[0] === "new")?.args[4];
      expect(inner).toContain(`claude --session-id ${UUID}`);
      expect(inner).not.toContain("--name");
    });
  });

  test("resume は --resume のみ（--session-id/--name は付けない）", async () => {
    await withClaudeJsonRestored(async () => {
      const dir = makeTempDir("launcher-resume");
      const store = new SessionMetadataStore(makeTempDir("launcher-resume-store"));
      const { runner, recorded } = mockRunner();
      const launcher = makeSessionLauncher({ store, innerCommand: "claude", runner, agentClamp: [] });
      // 固定を無効化した場合は従来のコマンド。resume 時は title を渡しても付与しない。
      await launcher(dir, "s-3", null, "resume-id", null, "無視される名前");
      const inner = recorded.find((c) => c.args[0] === "new")?.args[4];
      expect(inner).toMatch(
        /^TAILII_CONVERSATION='s-3' DISABLE_AUTOUPDATER=1 CLAUDE_CODE_RESUME_THRESHOLD_MINUTES=525600 CLAUDE_CODE_RESUME_TOKEN_THRESHOLD=1000000000 claude --resume resume-id/,
      );
      expect(inner).not.toContain("--name");
      expect(inner).not.toContain("--session-id");
      // resume でも実効会話 id を権威記録する（以後の reattach が厳密束縛できる）。
      expect(store.get("s-3")?.claudeSessionId).toBe("resume-id");
    });
  });

  test("resume: 削除済み worktree は repo ルートで起動し transcript を移設する（deleted-worktree-resume）", async () => {
    await withClaudeJsonRestored(async () => {
      const root = makeTempDir("launcher-rescue-root");
      const missing = path.join(root, ".claude", "worktrees", "20260728-000000");
      const projects = makeTempDir("launcher-rescue-projects");
      const srcDir = path.join(projects, "stale-worktree-slug");
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, "resume-id.jsonl"), '{"cwd":"/x"}\n');
      const store = new SessionMetadataStore(makeTempDir("launcher-rescue-store"));
      const { runner, recorded } = mockRunner();
      const launcher = makeSessionLauncher({
        store,
        innerCommand: "claude",
        runner,
        claudeProjectsDir: projects,
      });

      const res = await launcher(missing, "s-rescue", null, "resume-id", null, null);

      expect(res.exitCode).toBe(0);
      const newCall = recorded.find((c) => c.args[0] === "new");
      expect(newCall?.cwd).toBe(root);
      expect(newCall?.args[4]).toContain("claude --resume resume-id");
      // 権威記録も repo ルート（以後の tail 束縛・reattach が root slug を見る）。
      expect(store.get("s-rescue")?.cwd).toBe(root);
      expect(
        fs.existsSync(path.join(projects, claudeProjectSlug(root), "resume-id.jsonl")),
      ).toBe(true);
    });
  });

  test("codex は --name を付けない（session-id 制御を持たない）", async () => {
    await withClaudeJsonRestored(async () => {
      const dir = makeTempDir("launcher-codex-name");
      const store = new SessionMetadataStore(makeTempDir("launcher-codex-name-store"));
      const { runner, recorded } = mockRunner();
      const launcher = makeSessionLauncher({
        store,
        agent: "codex",
        runner,
        codexAppServer: {
          remoteEndpoint: "unix://",
          prepareThreadResume: async () => null,
          startThread: async () => "thread-name",
        },
      });
      await launcher(dir, "cdx", null, null, UUID, "会話名");
      const inner = recorded.find((c) => c.args[0] === "new")?.args[4];
      expect(inner).not.toContain("--name");
      expect(inner).not.toContain("--session-id");
      expect(inner).not.toContain("CLAUDE_CODE_RESUME_THRESHOLD_MINUTES");
      expect(inner).not.toContain("CLAUDE_CODE_RESUME_TOKEN_THRESHOLD");
    });
  });
});
