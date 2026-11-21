import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { delegateHubToGateway } from "../src/hub/gatewaySpawn.js";
import { runHubCommand } from "../src/hub/hubDaemon.js";
import { hasScheduledWakeWork, runTaskWakeCommand } from "../src/hub/taskWake.js";
import { installTaskWakeService } from "../src/services/taskWakeService.js";
import { task } from "./taskFixtures.js";

vi.mock("../src/hub/gatewaySpawn.js", () => ({ delegateHubToGateway: vi.fn(async () => false) }));
vi.mock("../src/hub/hubDaemon.js", () => ({ runHubCommand: vi.fn(async () => 0) }));

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "tailii-wake & %-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const schedule = {
  id: "daily", title: "確認", prompt: "確認する", cwd: "/work/a", project: { kind: "git", path: "/work/a" },
  priority: "medium", execution: { method: "claude", permissionMode: "default" }, createWorktree: false,
  consecutiveFailures: 0, enabled: true, nextAtMs: 1, missed: "run_once",
  rule: { frequency: "daily", hour: 9, minute: 30 },
};

it("時刻を過ぎた予定でも起こし、完了・停止後や不正な行だけなら起こさない", async () => {
  const schedules = join(home, "schedules.json");
  const tasks = join(home, "tasks.json");
  expect(await hasScheduledWakeWork(home)).toBe(false);
  await writeFile(schedules, JSON.stringify([schedule]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
  await writeFile(schedules, JSON.stringify([{ ...schedule, enabled: false, nextAtMs: undefined }, { enabled: true, nextAtMs: 1 }]));
  await writeFile(tasks, JSON.stringify([task("past", { notBeforeMs: 1 })]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
  await writeFile(tasks, JSON.stringify([task("past", { notBeforeMs: 1, status: "completed" }), task("no-time")]));
  expect(await hasScheduledWakeWork(home)).toBe(false);
});

it("繰り返し停止後も既存の回と時刻指定タスクの再開に必要な状態を拾う", async () => {
  const tasks = join(home, "tasks.json");
  const scheduled = { scheduleId: schedule.id, scheduleOccurrenceMs: schedule.nextAtMs };
  await writeFile(tasks, JSON.stringify([task("occurrence", { ...scheduled, status: "running" })]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
  await writeFile(tasks, JSON.stringify([task("retry", {
    ...scheduled, status: "deferred", reason: { code: "usage_limit" },
  })]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
  await writeFile(tasks, JSON.stringify([task("budget", {
    ...scheduled, status: "deferred", reason: { code: "budget_reached" },
  }), task("normal", { status: "running" })]));
  expect(await hasScheduledWakeWork(home)).toBe(false);
});

it("全体停止を尊重し、破損したファイルをプローブで変更しない", async () => {
  const tasks = join(home, "tasks.json");
  await writeFile(tasks, "{");
  expect(await hasScheduledWakeWork(home)).toBe(false);
  expect(await readFile(tasks, "utf8")).toBe("{");
  await writeFile(join(home, "schedules.json"), JSON.stringify([schedule]));
  await writeFile(join(home, "settings.json"), '{"paused":true}');
  expect(await hasScheduledWakeWork(home)).toBe(false);
  await writeFile(join(home, "settings.json"), "{}");
  await writeFile(join(home, "paused"), "");
  expect(await hasScheduledWakeWork(home)).toBe(false);
});

it("全体停止中も開始済みの予定タスクの会話を復元する", async () => {
  const ledger = join(home, "tasks.json");
  const scheduled = { scheduleId: schedule.id, scheduleOccurrenceMs: schedule.nextAtMs };
  await writeFile(join(home, "schedules.json"), JSON.stringify([schedule]));
  await writeFile(join(home, "settings.json"), '{"paused":true}');
  await writeFile(ledger, JSON.stringify([task("queued", scheduled)]));
  expect(await hasScheduledWakeWork(home)).toBe(false);
  await writeFile(ledger, JSON.stringify([task("running", { ...scheduled, status: "running" })]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
  await writeFile(join(home, "settings.json"), "{}");
  await writeFile(join(home, "paused"), "");
  await writeFile(ledger, JSON.stringify([task("usage", {
    ...scheduled, status: "deferred", reason: { code: "usage_limit" },
  })]));
  expect(await hasScheduledWakeWork(home)).toBe(true);
});

it("自動起動は予定があるときだけ既存経路を呼び、gateway からのプローブは委譲だけを試す", async () => {
  vi.stubEnv("HOME", home);
  try {
    expect(await runTaskWakeCommand([])).toBe(0);
    expect(runHubCommand).not.toHaveBeenCalled();
    const tasks = join(home, ".tailii/tasks");
    await mkdir(tasks, { recursive: true });
    await writeFile(join(tasks, "schedules.json"), JSON.stringify([schedule]));
    expect(await runTaskWakeCommand(["--via-gateway"])).toBe(1);
    expect(delegateHubToGateway).toHaveBeenCalledOnce();
    expect(runHubCommand).not.toHaveBeenCalled();
    expect(await runTaskWakeCommand([])).toBe(0);
    expect(runHubCommand).toHaveBeenCalledExactlyOnceWith([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("旧 QUIC gateway が登録済みでも、起床ジョブを併設して再設定時は維持する", async () => {
  let wakeLoaded = false;
  const wakeTarget = "gui/501/com.tailii.task-wake";
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    if (args[0] === "print") {
      if (args[1] === "gui/501/com.tailii.quic-gw" || (args[1] === wakeTarget && wakeLoaded)) return "loaded";
      throw new Error("not loaded");
    }
    if (args[0] === "bootstrap") { wakeLoaded = true; return ""; }
    if (args[0] === "kickstart" && args[1] === wakeTarget) return "";
    throw new Error("予期しない操作");
  });
  expect(await installTaskWakeService({ platform: "darwin", uid: 501, home, run })).toBe("launchd");
  expect(run).toHaveBeenCalledTimes(3);
  run.mockClear();
  expect(await installTaskWakeService({ platform: "darwin", uid: 501, home, run })).toBe("launchd");
  expect(run).toHaveBeenCalledExactlyOnceWith("/bin/launchctl", ["print", wakeTarget]);
});

it("macOS に非常駐の LaunchAgent を設置する", async () => {
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    if (args[0] === "print") throw new Error("not loaded");
    return "";
  });
  expect(await installTaskWakeService({ platform: "darwin", uid: 501, home, run })).toBe("launchd");
  const path = join(home, "Library/LaunchAgents/com.tailii.task-wake.plist");
  const plist = await readFile(path, "utf8");
  expect(plist).toContain(home.replaceAll("&", "&amp;") + "/.local/bin/tailii-host");
  expect(plist).toContain("<key>StartInterval</key>");
  expect(plist).not.toContain("<key>KeepAlive</key>");
  expect(run).toHaveBeenCalledWith("/bin/launchctl", ["bootstrap", "gui/501", path]);
  expect(run).toHaveBeenCalledWith("/bin/launchctl", ["kickstart", "gui/501/com.tailii.task-wake"]);
});

it("Linux の user timer を有効化し、linger の変更が認められなければ状態を区別する", async () => {
  const run = vi.fn(async (command: string, args: readonly string[]) => {
    if (command === "loginctl" && args.includes("enable-linger")) throw new Error("permission denied");
    return command === "loginctl" ? "no\n" : "";
  });
  const configHome = join(home, "config");
  expect(await installTaskWakeService({ platform: "linux", uid: 1001, home, configHome, run })).toBe("systemd-login-only");
  const service = await readFile(join(configHome, "systemd/user/tailii-task-wake.service"), "utf8");
  const timer = await readFile(join(configHome, "systemd/user/tailii-task-wake.timer"), "utf8");
  expect(service).toContain(`ExecStart=:"${home.replaceAll("%", "%%")}/.local/bin/tailii-host" hub-wake`);
  expect(timer).toContain("OnCalendar=*-*-* *:*:00\n");
  expect(run.mock.calls).toEqual([
    ["systemctl", ["--user", "daemon-reload"]],
    ["systemctl", ["--user", "enable", "--now", "tailii-task-wake.timer"]],
    ["loginctl", ["show-user", "1001", "--property=Linger", "--value"]],
    ["loginctl", ["--no-ask-password", "enable-linger", "1001"]],
  ]);
});
