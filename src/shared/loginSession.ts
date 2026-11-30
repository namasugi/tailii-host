import * as os from "node:os";
import { execFileActiveAsync } from "./execActive.js";

export type LoginSessionKind = "screen" | "other" | "unknown";


/** このプロセスが画面のログインに属しているかを調べる。 */
export async function loginSessionKind(options: {
  platform?: NodeJS.Platform;
  run?: (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;
} = {}): Promise<LoginSessionKind> {
  if ((options.platform ?? process.platform) !== "darwin") return "unknown";
  try {
    const { stdout } = await (options.run ?? execFileActiveAsync)("/bin/launchctl", ["managername"], { timeout: 1_000 });
    const manager = stdout.trim();
    // 取り残されたプロセスは名前の代わりに「Could not get manager name」を返す（SSH 側と取り違えない）。
    if (manager === "" || manager.includes("Could not get manager name")) return "unknown";
    return manager === "Aqua" ? "screen" : "other";
  } catch {
    return "unknown";
  }
}


/**
 * このプロセスがログインの名前空間を失っているか（デスクトップのログインが入り直されて取り残された）。
 * 取り残されたプロセスでは `launchctl managername` が「Could not get manager name」を返す（2026-11-13・11-30 の実測）。
 * 時間切れや別の失敗は false（取り残しと決めつけない）。
 */
export async function loginBootstrapLost(options: {
  platform?: NodeJS.Platform;
  run?: (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string; stderr?: string }>;
} = {}): Promise<boolean> {
  if ((options.platform ?? process.platform) !== "darwin") return false;
  let text: string;
  try {
    const result = await (options.run ?? execFileActiveAsync)("/bin/launchctl", ["managername"], { timeout: 2_000 });
    text = `${result.stdout}\n${result.stderr ?? ""}`;
  } catch (error) {
    const failed = error as { stdout?: unknown; stderr?: unknown; killed?: boolean };
    if (failed.killed === true) return false;
    text = `${String(failed.stdout ?? "")}\n${String(failed.stderr ?? "")}`;
  }
  return text.includes("Could not get manager name");
}

/** `ps -o etime` の `[[dd-]hh:]mm:ss` を秒にする。読めなければ null。 */
export function parseElapsed(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (match === null) return null;
  const [, days, hours, minutes, seconds] = match;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * いまのデスクトップのログインが始まった分の頭（Unix 秒）。`LC_ALL=C who` のコンソールの行から読む。
 * 分単位なので、その分の頭より前に起動したものだけを取り残しとみなす（誤差は見逃す側にだけ出る）。
 * `loginwindow` の起動時刻は使わない（ログアウトしてログイン画面が出た時刻で、次のログインまでの間に
 * 古いログインから起こされたものを見逃す）。ログインしていなければ null。
 */
export function parseConsoleLogin(whoStdout: string, user: string, nowSec: number): number | null {
  // `who` は TZ=UTC で読む（夏時間の戻りで同じ時刻が 2 回ある地方時を避ける）。
  const now = new Date(nowSec * 1000);
  let latest: number | null = null;
  for (const line of whoStdout.split("\n")) {
    const match = /^(\S+)\s+console\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(line);
    if (match === null || match[1] !== user) continue;
    const month = MONTHS.indexOf(match[2]!);
    if (month < 0) continue;
    const at = (year: number) => Date.UTC(year, month, Number(match[3]), Number(match[4]), Number(match[5])) / 1000;
    let startedAt = at(now.getUTCFullYear());
    if (startedAt > nowSec + 60) startedAt = at(now.getUTCFullYear() - 1);
    if (latest === null || startedAt > latest) latest = startedAt;
  }
  return latest;
}

/** いまのデスクトップのログインが始まった分の頭（Unix 秒）。ログインしていない・読めないときは null。 */
export async function readConsoleLoginStartedAtSec(nowSec = Math.floor(Date.now() / 1000)): Promise<number | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileActiveAsync("/usr/bin/who", [], { timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    return parseConsoleLogin(stdout, os.userInfo().username, nowSec);
  } catch {
    return null;
  }
}

/** プロセスの起動時刻（Unix 秒。`ps -o etime=`）。居ない・読めないときは null。 */
export async function readProcessStartedAtSec(pid: number, nowSec = Math.floor(Date.now() / 1000)): Promise<number | null> {
  try {
    const { stdout } = await execFileActiveAsync("/bin/ps", ["-o", "etime=", "-p", String(pid)], { timeout: 5_000 });
    const elapsed = parseElapsed(stdout);
    return elapsed === null ? null : nowSec - elapsed;
  } catch {
    return null;
  }
}
