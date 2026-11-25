import { constants } from "node:fs";
import { open, lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasActiveTaskWork, needsTaskSessionRecovery } from "../tasks/scheduler.js";
import { decodeStoredSchedules, decodeStoredTasks, defaultTaskDirectory } from "../tasks/store.js";
import { delegateHubToGateway } from "./gatewaySpawn.js";
import { defaultHubLockPath, pidAlive, readHubLock } from "./hubDaemonClient.js";
import { classifyHubProcessAsync } from "./hubProcessAsync.js";

export const TASK_WAKE_CHECK_RESULT = "tailii-hub-wake-v1";

async function readWakeFile(dir: string, name: string): Promise<unknown> {
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (file === null) return undefined;
  try {
    if (!(await file.stat()).isFile()) return undefined;
    return JSON.parse(await file.readFile("utf8")) as unknown;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

/** 排他を持たない起床プローブは、保存ファイルを修復・変更しない。 */
export async function hasScheduledWakeWork(dir: string = defaultTaskDirectory()): Promise<boolean> {
  const [pauseFile, settings] = await Promise.all([
    lstat(join(dir, "paused")).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT"),
    readWakeFile(dir, "settings.json"),
  ]);
  const paused = pauseFile || (settings as { paused?: unknown } | undefined | null)?.paused === true;
  if (typeof (settings as { dailySummaryMinute?: unknown } | null | undefined)?.dailySummaryMinute === "number") {
    const notices = await readWakeFile(dir, "notifications.json") as { dailyPending?: unknown } | null | undefined;
    if (Array.isArray(notices?.dailyPending) && notices.dailyPending.length > 0) return true;
  }
  if (!paused) {
    const schedules = await readWakeFile(dir, "schedules.json");
    const enabled = (value: unknown) => Array.isArray(value) && decodeStoredSchedules(value, [])
      .some((schedule) => schedule.enabled && Number.isFinite(schedule.nextAtMs));
    if (enabled(schedules)) return true;
    const botRoot = join(dirname(dir), "tailii-bots");
    const bots = await readdir(botRoot, { withFileTypes: true }).catch(() => []);
    for (const bot of bots) {
      if (!bot.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(bot.name)) continue;
      const home = join(botRoot, bot.name);
      if (enabled(await readWakeFile(home, "schedules.json"))) return true;
    }
  }
  const tasks = await readWakeFile(dir, "tasks.json");
  // 全体停止中も、開始済みの会話は hub で復元する。
  const needsWake = paused ? needsTaskSessionRecovery : hasActiveTaskWork;
  return Array.isArray(tasks) && decodeStoredTasks(tasks, []).some((task) =>
    ((task.notBeforeMs !== undefined || task.scheduleId !== undefined || task.reviewKind !== undefined ||
      task.execution.method === "api_single") && needsWake(task)) || task.attention?.code === "manager_review" ||
    (task.reviewKind === "manager" && task.endedAtMs !== undefined && !task.reviewApplied));
}

export async function runTaskWakeCommand(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--check") {
    process.stdout.write(TASK_WAKE_CHECK_RESULT + "\n");
    return 0;
  }
  const viaGateway = args.length === 1 && args[0] === "--via-gateway";
  if (args.length > 0 && !viaGateway) return 64;
  const lockPath = defaultHubLockPath();
  const lock = readHubLock(lockPath);
  if (lock !== null && Number.isSafeInteger(lock.pid) && lock.pid > 0 && pidAlive(lock.pid) &&
      await classifyHubProcessAsync(lock.pid) === "hub" && readHubLock(lockPath)?.pid === lock.pid) return 0;
  if (!(await hasScheduledWakeWork())) return 0;
  if (viaGateway) return await delegateHubToGateway() ? 0 : 1;
  // launchd / systemd がこのプロセスを監督する。hub の排他と終了条件をそのまま通す。
  const { runHubCommand } = await import("./hubDaemon.js");
  return runHubCommand([]);
}
