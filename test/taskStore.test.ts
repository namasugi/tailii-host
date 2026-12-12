import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTaskProject } from "../src/tasks/project.js";
import { archiveTasks, pruneExpiredTasks, TASK_RETENTION_MS } from "../src/tasks/retention.js";
import { countTaskSlots, selectNextTask } from "../src/tasks/scheduler.js";
import { defaultTaskDirectory, TaskStore } from "../src/tasks/store.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import { projectA, task } from "./taskFixtures.js";

let root: string;
let dir: string;
let store: TaskStore;
let logs: string[];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.homedir(), "task-test-"));
  dir = path.join(root, "tasks");
  logs = [];
  store = new TaskStore({ dir, log: (message) => logs.push(message) });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("タスクの台帳", () => {
  it("新しい Codex 工数を含む台帳と設定を読み直しても、その値と他のデータを保つ", async () => {
    const efforts = ["ultra", "persistent", "future-effort"];
    const executions = efforts.map((effort) => ({ method: "codex", permissionMode: "default", effort }) as const);
    const rows = [task("既存"), ...executions.map((execution, index) => task(`codex-${index}`, { execution }))];
    const settings = { ...defaultTaskSettings(), retryLimit: 4,
      presets: executions.map((execution, index) => ({ id: `preset-${index}`, name: execution.effort, execution })) };
    await store.writeTasks(rows);
    await store.writeSettings(settings);
    const reopened = new TaskStore({ dir });
    expect(await reopened.readTasks()).toEqual(rows);
    expect(await reopened.readSettings()).toEqual(settings);
    expect((await fs.readdir(dir)).sort()).toEqual(["settings.json", "tasks.json"]);
  });
  it("手動完了時の自動取り込み元と、取り込み元が無い印を再起動後にも保持する", async () => {
    const rows = [task("older", { status: "completed" }),
      task("worktree", { status: "completed", manualCompletionWorktree: "/work/approved" }),
      task("main", { status: "completed", manualCompletionWorktree: null })];
    await store.writeTasks(rows);
    expect(await new TaskStore({ dir }).readTasks()).toEqual(rows);
  });

  it("失敗から戻した確認待ちと保留を復元し、以前の確認待ちの印も読み込める", async () => {
    const entry = task("review", { status: "attention", attention: { code: "self_review", sinceMs: 10 }, worktreePath: "/work/old" });
    const rows = [{ ...entry, returnedToReview: true },
      { ...entry, id: "new", returnedToReviewWorktree: "/work/original", worktreePath: "/work/moved" },
      task("hold", { status: "deferred", reason: { code: "held" }, returnedToHold: true })];
    await store.writeTasks(rows);
    const restored = await new TaskStore({ dir }).readTasks();
    expect(restored[0]).toMatchObject({ returnedToReviewWorktree: "/work/old" });
    expect(restored[0]).not.toHaveProperty("returnedToReview");
    expect(restored[1]).toMatchObject({ returnedToReviewWorktree: "/work/original", worktreePath: "/work/moved" });
    expect(restored[2]).toMatchObject({ returnedToHold: true, reason: { code: "held" } });
  });

  it("空の台帳から始め、2 つのファイルを 0600、フォルダを 0700 で置き換える", async () => {
    expect(defaultTaskDirectory(root)).toBe(path.join(root, ".tailii", "tasks"));
    expect(await store.readSettings()).toEqual(defaultTaskSettings());
    expect(await store.readTasks()).toEqual([]);
    expect(await fs.readdir(root)).toEqual([]);

    const first = task("初版");
    await store.writeTasks([first]);
    const firstInode = (await fs.stat(path.join(dir, "tasks.json"))).ino;
    const replacement = task("更新", { putRequests: [{ origin: "command", requestId: "edit" }] });
    await store.writeTasks([replacement]);
    expect((await fs.stat(path.join(dir, "tasks.json"))).ino).not.toBe(firstInode);
    await store.writeSettings({ ...defaultTaskSettings(), retryLimit: 4, defaultWorktreeMode: "on" });
    expect(await store.readTasks()).toEqual([replacement]);
    expect(await new TaskStore({ dir }).readSettings()).toMatchObject({ retryLimit: 4, defaultWorktreeMode: "on" });
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    for (const name of ["tasks.json", "settings.json"]) expect((await fs.stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
    expect((await fs.readdir(dir)).sort()).toEqual(["settings.json", "tasks.json"]);
  });

  it("Codex タスクとプリセットの sandbox を保存し、旧タスクでは省略したままにする", async () => {
    const existing = task("既存", { execution: { method: "codex", permissionMode: "default" } });
    const execution = { method: "codex", permissionMode: "plan", codexSandbox: "read-only" } as const;
    const selected = task("選択済み", { execution, conversationCodexSandboxes: { "old-thread": "workspace-write" } });
    await store.writeTasks([existing, selected]);
    await store.writeSettings({ ...defaultTaskSettings(), presets: [{ id: "read", name: "読み取り専用", execution }] });
    const reopened = new TaskStore({ dir });
    expect(await reopened.readTasks()).toEqual([existing, selected]);
    expect((await reopened.readSettings()).presets).toEqual([{ id: "read", name: "読み取り専用", execution }]);
  });

  it("壊れた JSON と形の違う JSON をそれぞれ退避して記録する", async () => {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "tasks.json"), "{壊れたファイル");
    await fs.writeFile(path.join(dir, "settings.json"), '{"retryLimit":9}');
    expect(await store.readTasks()).toEqual([]);
    expect(await store.readSettings()).toEqual(defaultTaskSettings());
    const backups = await fs.readdir(dir);
    const taskBackup = backups.find((name) => name.startsWith("tasks.json.corrupt-"))!;
    const settingsBackup = backups.find((name) => name.startsWith("settings.json.corrupt-"))!;
    expect(await fs.readFile(path.join(dir, taskBackup), "utf8")).toBe("{壊れたファイル");
    expect(await fs.readFile(path.join(dir, settingsBackup), "utf8")).toBe('{"retryLimit":9}');
    expect(logs).toEqual([
      `タスク管理の保存ファイルを退避 tasks.json → ${taskBackup}`,
      `タスク管理の保存ファイルを退避 settings.json → ${settingsBackup}`,
    ]);
    expect(await store.readTasks()).toEqual([]);
    expect(logs).toHaveLength(2);
    await store.writeTasks([task("復旧")]);
    expect((await store.readTasks())[0]?.id).toBe("復旧");
  });

  it("古い台帳の欄を補い、設定を保存し直しても知らない欄を保持する", async () => {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "tasks.json"), JSON.stringify([
      { id: "old", cwd: projectA.path, project: projectA, status: "queued", createdAtMs: 2, prompt: "  最初の行\n残り", futureKey: true },
    ]));
    const override = { projectPath: projectA.path, limit: 2, futureKey: { another: true } };
    await fs.writeFile(path.join(dir, "settings.json"), JSON.stringify({
      globalLimit: 4, futureMode: "auto", projectOverrides: [override],
    }));
    const tasks = await store.readTasks();
    expect(tasks[0]).toMatchObject({
      id: "old", title: "最初の行", priority: "medium", order: 0, requestId: "old", createdBy: "app", retryCount: 0,
      createWorktree: false, confirmation: "none", dependsOn: [], attempt: 0, futureKey: true,
    });
    const settings = await store.readSettings();
    expect(settings).toMatchObject({ globalLimit: 4, retryLimit: 3, defaultWorktreeMode: "auto", futureMode: "auto" });
    await store.writeSettings({ ...settings, paused: true });
    expect(JSON.parse(await fs.readFile(path.join(dir, "settings.json"), "utf8"))).toMatchObject({
      globalLimit: 4, futureMode: "auto", paused: true, projectOverrides: [override],
    });
    expect(logs).toEqual([]);
  });

  it("停止用ファイルの置き外しを毎回読む", async () => {
    expect(await store.isPaused()).toBe(false);
    await fs.mkdir(dir);
    const paused = path.join(dir, "paused");
    await fs.writeFile(paused, "");
    expect(await store.isPaused()).toBe(true);
    await fs.unlink(paused);
    expect(await store.isPaused()).toBe(false);
  });

  it("別の hub が台帳を開いても送信直前の段階と送信 ID を読み戻せる", async () => {
    const sessionName = "s-tsk1234567890123456";
    const starting = task("作業", {
      status: "starting", attempt: 2, sessionName, sessionId: "会話-id", previousSessionIds: ["前の会話-id"],
      launch: { phase: "started", generation: 2, name: sessionName, sendId: "tsk-send",
        promptKind: "initial", requested: true, inputAtMs: 3, turnAttempt: 2, text: "指示" },
    });
    await store.writeTasks([starting]);
    const reopened = new TaskStore({ dir });
    expect(await reopened.readTasks()).toEqual([starting]);
  });

  it("通知の集計と直近のまとめを別の hub から読み戻せる", async () => {
    expect(await store.readNoticeState()).toBeNull();
    const state = {
      seen: [["task", "2:completed"]] as [string, string][],
      pending: [],
      usageAnnounced: true,
      lastSummary: { id: "summary", atMs: 3, completed: 1, failed: 0, cancelled: 0 },
    };
    await store.writeNoticeState(state);
    expect(await new TaskStore({ dir }).readNoticeState()).toEqual(state);
    expect((await fs.stat(path.join(dir, "notifications.json"))).mode & 0o777).toBe(0o600);
  });

  it("不正な行と重複だけを除き、原本をそのままコピーして残す", async () => {
    await fs.mkdir(dir);
    const original = JSON.stringify([task("最初"), { id: "後ろ" }, task("後ろ", { retryFromScratch: true }), task("最初")], null, 2);
    const file = path.join(dir, "tasks.json");
    await fs.writeFile(file, original);
    expect((await store.readTasks()).map(({ id, retryFromScratch }) => [id, retryFromScratch])).toEqual([["最初", undefined], ["後ろ", true]]);
    const backup = (await fs.readdir(dir)).find((name) => name.startsWith("tasks.json.corrupt-"))!;
    expect(await fs.readFile(path.join(dir, backup), "utf8")).toBe(original);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(logs[0]).toContain("配列内の位置: 2, 4");
  });

  it("台帳の読み取り I/O エラーを空の台帳と扱わない", async () => {
    await fs.mkdir(path.join(dir, "tasks.json"), { recursive: true });
    await expect(store.readTasks()).rejects.toMatchObject({ code: "EISDIR" });
    expect(logs).toEqual([]);
  });
});

describe("タスクの掃除", () => {
  it("30 日以上前に終わったものだけ古い順に掃除し、後続の判断を保存する", async () => {
    const nowMs = TASK_RETENTION_MS + 10;
    const old = [
      task("完了", { status: "completed", endedAtMs: 10 }),
      task("確認済み", { status: "acknowledged", endedAtMs: 7 }),
      task("失敗", { status: "failed", endedAtMs: 8 }),
      task("中止", { status: "cancelled", endedAtMs: 9 }),
    ];
    const later = [
      task("直近", { status: "completed", endedAtMs: 11 }),
      task("自己確認待ち", { status: "attention", attention: { code: "self_review", sinceMs: 6 }, endedAtMs: 6 }),
      task("進める", { dependsOn: ["完了", "確認済み"] }),
      task("止める", { dependsOn: ["失敗"] }),
    ];
    const result = pruneExpiredTasks([...old, ...later], nowMs);
    expect(result.removedIds).toEqual(["確認済み", "失敗", "中止", "完了"]);
    expect(result.tasks.map((entry) => entry.id)).toEqual(later.map((entry) => entry.id));
    await store.writeTasks(result.tasks);
    const restored = await store.readTasks();
    const settings = defaultTaskSettings();
    const decision = selectNextTask({
      tasks: restored, nowMs, settings,
      usage: { tasks: countTaskSlots(restored, settings, nowMs), manual: { total: 0, byProject: new Map() } },
      switches: { pauseFile: false, hostReplacing: false },
    });
    expect(decision.next?.id).toBe("進める");
    expect(decision.reasons.get("止める")).toEqual({ code: "dependency_failed", values: { taskId: "失敗", title: "失敗" } });
    expect(archiveTasks(result.tasks, new Set(["自己確認待ち"]))).toEqual(result.tasks);
  });
});

describe("タスクのプロジェクト", () => {
  it("リポジトリのサブフォルダと linked worktree を本体へ寄せ、git 外のフォルダはそのまま扱う", async () => {
    const repo = path.join(root, "main");
    const worktree = path.join(root, "linked");
    const ordinary = path.join(root, "ordinary");
    const inside = path.join(repo, "child");
    await fs.mkdir(ordinary);
    await fs.mkdir(inside, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
    const worktreeGitDir = path.join(repo, ".git", "worktrees", "linked");
    const worktreePointer = path.join(worktree, ".git");
    await fs.mkdir(worktreeGitDir, { recursive: true });
    await fs.mkdir(worktree);
    // コミットのない本体と linked worktree でも、Git が返す本体ルートを使えることを確かめる。
    await fs.writeFile(worktreePointer, `gitdir: ${worktreeGitDir}\n`);
    await fs.writeFile(path.join(worktreeGitDir, "commondir"), "../..\n");
    await fs.writeFile(path.join(worktreeGitDir, "gitdir"), `${worktreePointer}\n`);
    await fs.writeFile(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/linked\n");
    const main = await fs.realpath(repo);
    expect(await resolveTaskProject(inside)).toEqual({ kind: "git", path: main });
    expect(await resolveTaskProject(worktree)).toEqual({ kind: "git", path: main });
    expect(await resolveTaskProject(ordinary)).toEqual({ kind: "directory", path: await fs.realpath(ordinary) });
  });
});
