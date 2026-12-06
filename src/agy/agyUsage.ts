// 利用者がアカウント使用量を開いたとき、公式 CLI の /usage を実行する。

import type { AgyAccountUsage, AgyUsageGroup } from "../protocol/messages.js";
import { defaultInjectedPath } from "../commands/launch.js";
import { readObservedAgyTier, type AgyTierRecord } from "../shared/agyTierRecord.js";
import { execFileActiveAsync } from "../shared/execActive.js";
import { agyCliExecOptions, type AgyAvailability } from "./agyDoctor.js";

export const AGY_ACCOUNT_USAGE_ERROR = "Antigravity の使用量を取得できませんでした。";
export const AGY_ACCOUNT_USAGE_LOGIN_REQUIRED =
  "Antigravity にログインしていません。ホストの端末で agy を起動してログインしてください。";

const AGY_USAGE_TIMEOUT_MS = 15_000;
const MODELS_PREFIX = "Models within this group: ";

/** null は CLI が利用できないため表示を省略する場合。 */
export type AgyAccountUsageResult = { value: AgyAccountUsage } | { error: string } | null;
export type AgyAccountUsageProvider = () => Promise<AgyAccountUsageResult>;

interface FetchAgyAccountUsageOptions {
  envPath?: string;
  exec?: typeof execFileActiveAsync;
  now?: () => number;
  readTier?: () => AgyTierRecord | null;
}

export async function fetchAgyAccountUsage(
  availability: AgyAvailability | null,
  options: FetchAgyAccountUsageOptions = {},
): Promise<AgyAccountUsageResult> {
  if (availability === null || !availability.available || !availability.executablePath) return null;
  const envPath = options.envPath ?? defaultInjectedPath();
  const exec = options.exec ?? execFileActiveAsync;
  let usageFailed = false;
  let stdout: unknown;
  let stderr: unknown;
  try {
    ({ stdout, stderr } = await exec(
      availability.executablePath,
      ["-p", "/usage", "--output-format", "json"],
      {
        ...agyCliExecOptions(envPath, AGY_USAGE_TIMEOUT_MS),
        hardLimitMs: AGY_USAGE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    ));
  } catch (error) {
    usageFailed = true;
    stdout = asRecord(error)?.["stdout"];
    stderr = asRecord(error)?.["stderr"];
  }
  if ([stdout, stderr].some((output) => typeof output === "string" && /Authentication required/iu.test(output))) {
    return { error: AGY_ACCOUNT_USAGE_LOGIN_REQUIRED };
  }
  if (!usageFailed && typeof stdout === "string") {
    let value: AgyAccountUsage | null = null;
    try {
      value = parseAgyAccountUsage(JSON.parse(stdout), (options.now ?? Date.now)());
    } catch {
      // CLI の出力そのものはエラー文に含めない。
    }
    if (value !== null) {
      try {
        const tier = (options.readTier ?? readObservedAgyTier)();
        return { value: tier === null ? value : { ...value, plan: tier.name, planId: tier.id } };
      } catch {
        return { value };
      }
    }
  }
  return { error: AGY_ACCOUNT_USAGE_ERROR };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** `command.data.groups` を、表示に使うグループと枠だけに変換する。 */
export function parseAgyAccountUsage(raw: unknown, nowMs: number): AgyAccountUsage | null {
  const response = asRecord(raw);
  if (response?.["status"] !== "SUCCESS") return null;
  const command = asRecord(response["command"]);
  const groups = asRecord(command?.["data"])?.["groups"];
  if (!Array.isArray(groups)) return null;

  const usage: AgyAccountUsage = { groups: [] };
  for (const item of groups) {
    const group = asRecord(item);
    const name = group?.["name"];
    const buckets = group?.["buckets"];
    if (typeof name !== "string" || !Array.isArray(buckets)) continue;
    const description = group?.["description"];
    const models = typeof description === "string" && description.startsWith(MODELS_PREFIX)
      ? description.slice(MODELS_PREFIX.length).trim()
      : "";
    const result: AgyUsageGroup = { id: "other", name, ...(models ? { models } : {}) };
    for (const entry of buckets) {
      const bucket = asRecord(entry);
      const window = bucket?.["window"];
      const fraction = bucket?.["remaining_fraction"];
      if ((window !== "5h" && window !== "weekly") || typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const id = bucket?.["id"];
      if (result.id === "other" && typeof id === "string") {
        if (id.startsWith("gemini-")) result.id = "gemini";
        if (id.startsWith("3p-")) result.id = "third_party";
      }
      const percent = Math.round(100 * Math.min(1, Math.max(0, 1 - fraction)));
      const reset = bucket?.["reset_time"];
      const resetMs = typeof reset === "string" ? Date.parse(reset) : NaN;
      const resetsAt = typeof reset === "string" && Number.isFinite(resetMs) && resetMs !== 0 ? reset : undefined;
      if (window === "5h") {
        result.fiveHourPercent = percent;
        delete result.fiveHourResetsAt;
        if (resetsAt !== undefined) result.fiveHourResetsAt = resetsAt;
      } else {
        result.weeklyPercent = percent;
        delete result.weeklyResetsAt;
        if (resetsAt !== undefined) result.weeklyResetsAt = resetsAt;
      }
    }
    usage.groups.push(result);
  }
  return dropExpiredAgyWindows(usage, nowMs);
}

/** 取得後にリセットを跨ぐことがあるため、キャッシュを返す直前にも適用する。 */
export function dropExpiredAgyWindows(usage: AgyAccountUsage, nowMs: number): AgyAccountUsage {
  const groups = usage.groups.flatMap((group) => {
    const result = { ...group };
    if (result.fiveHourResetsAt !== undefined && Date.parse(result.fiveHourResetsAt) <= nowMs) {
      delete result.fiveHourPercent;
      delete result.fiveHourResetsAt;
    }
    if (result.weeklyResetsAt !== undefined && Date.parse(result.weeklyResetsAt) <= nowMs) {
      delete result.weeklyPercent;
      delete result.weeklyResetsAt;
    }
    return result.fiveHourPercent === undefined && result.weeklyPercent === undefined ? [] : [result];
  });
  return { ...usage, groups };
}
