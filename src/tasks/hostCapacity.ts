import { execFile } from "node:child_process";
import { readFile, readdir, statfs } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import { promisify } from "node:util";
import type { HostCapacity } from "./admission.js";

const exec = promisify(execFile);
const MIN_WORKTREE_BYTES = 2 * 1024 ** 3;

async function command(file: string, ...args: string[]): Promise<string> {
  return exec(file, args, { timeout: 2_000, maxBuffer: 32_768, env: { ...process.env, LC_ALL: "C" } })
    .then(({ stdout }) => stdout, () => "");
}

export function macSwapPercent(output: string): number | undefined {
  const values = [...output.matchAll(/(?:total|used)\s*=\s*([\d.]+)([KMGT])/g)].map((match) =>
    Number(match[1]) * 1024 ** ("KMGT".indexOf(match[2] ?? "") + 1));
  const [total, used] = values;
  return total !== undefined && used !== undefined ? total === 0 ? 0 : used / total * 100 : undefined;
}

async function macPressure(): Promise<Partial<HostCapacity>> {
  const [swap, memory, power, profiles] = await Promise.all([
    command("/usr/sbin/sysctl", "-n", "vm.swapusage"),
    command("/usr/bin/memory_pressure", "-Q"),
    command("/usr/bin/pmset", "-g", "batt"),
    command("/usr/bin/pmset", "-g", "custom"),
  ]);
  const battery = power.includes("'Battery Power'");
  const profile = profiles.split(/(?:\r?\n|^)(Battery Power|AC Power|UPS Power):/);
  const index = profile.indexOf(battery ? "Battery Power" : "AC Power");
  const memoryFree = memory.match(/System-wide memory free percentage:\s*(\d+)%/)?.[1];
  return {
    battery, lowPower: index >= 0 && /\blowpowermode\s+1\b/.test(profile[index + 1] ?? ""),
    swapUsed: macSwapPercent(swap), memoryFree: memoryFree === undefined ? undefined : Number(memoryFree),
  };
}

const read = (filename: string) => readFile(filename, "utf8").catch(() => "");

async function linuxPressure(): Promise<Partial<HostCapacity>> {
  const root = "/sys/class/power_supply";
  const [memory, supplies, profile] = await Promise.all([
    read("/proc/meminfo"), readdir(root).catch(() => []),
    read("/sys/firmware/acpi/platform_profile"),
  ]);
  const amount = (key: string) => Number(memory.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1]);
  const total = amount("MemTotal");
  const available = amount("MemAvailable");
  const swap = amount("SwapTotal");
  const swapFree = amount("SwapFree");
  const statuses = await Promise.all(supplies.map((supply) => read(`${root}/${supply}/status`)));
  return {
    battery: statuses.some((status) => status.trim() === "Discharging"),
    lowPower: ["low-power", "quiet"].includes(profile.trim()),
    memoryFree: total > 0 && Number.isFinite(available) ? available / total * 100 : undefined,
    swapUsed: swap > 0 && Number.isFinite(swapFree) ? (1 - swapFree / swap) * 100 : undefined,
  };
}

export async function measureHostCapacity(paths: readonly string[], hubSlow: boolean): Promise<HostCapacity> {
  const pressure = process.platform === "darwin" ? macPressure() : process.platform === "linux" ? linuxPressure() : {};
  const unique = [...new Set(paths)];
  const diskLow = new Set<string>();
  for (let offset = 0; offset < unique.length; offset += 8) {
    await Promise.all(unique.slice(offset, offset + 8).map(async (path) => {
      const disk = await statfs(path).catch(() => undefined);
      if (disk !== undefined && disk.bavail * disk.bsize < MIN_WORKTREE_BYTES) diskLow.add(path);
    }));
  }
  return { ...await pressure, cpu: loadavg()[0]! / availableParallelism(), hubSlow, diskLow };
}
