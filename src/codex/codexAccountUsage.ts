// codexAccountUsage.ts
// tailii (TS host) — Codex アカウント全体のレート制限（account-usage）
//
// 会話（rollout）由来の codexUsage.ts と違い、**ログイン中アカウント全体**の使用率を
// App Server の `account/rateLimits/read` から直接読む。会話を1件も開いていなくても
// 取得できるため、会話一覧の「使用量」シートはこちらを使う。
//
// マップ（v2 camelCase 応答）:
//   - 各枠は **windowDurationMins で分類**する（24時間以下 → 5時間枠 / 超 → 週次枠）。
//     primary=5時間・secondary=週次の固定位置ではない — 実測（0.145, planType=prolite）で
//     primary が週次（10080分）・secondary=null のアカウントが存在する。duration が
//     読めないときだけ位置（primary→5時間 / secondary→週次）へフォールバックする。
//   - rateLimits.planType  → planType（"plus" / "prolite" 等の生値）
// `resetsAt` は Unix 秒で来るので ISO 8601 文字列へ変換する（codexUsage.ts の applyWindow と同じ規約）。
//
// 取得不能（App Server 起動不可・未ログイン・timeout）は throw せず null を返す
// （呼び出し側が codexError 文字列へ落とす）。

import type { CodexAppServerConnection, CodexAppServerManager } from "./codexAppServer.js";
import type { CodexAccountUsage, CodexCredits } from "../protocol/messages.js";
import { fetchCodexMonthlyCredits, type MonthlyCreditsOptions, type MonthlyCreditsResult } from "./codexMonthlyCredits.js";
import { maskEmail } from "../services/accountIdentity.js";

/** engine へ注入するフェッチャの型（テストは固定値/null を注入する）。 */
export type CodexAccountUsageProvider = () => Promise<CodexAccountUsage | null>;

/** App Server の 1 リクエストに与える既定 timeout（ms）。 */
export const CODEX_ACCOUNT_USAGE_TIMEOUT_MS = 5_000;
/** タスクの復元は記録の照合も含むため、時刻の照会は接続から短い期限で切る。 */
const CODEX_USAGE_LIMIT_RESET_TIMEOUT_MS = 1_500;

/**
 * 共有 App Server から現在のアカウントのレート制限を読む（ベストエフォート）。
 *
 * params は**送らない**: 0.145 の `account/rateLimits/read` は unit（引数なし）を要求し、
 * `{forceRefetch:false}` を渡すと "invalid type: map, expected unit" で拒否される
 * （forceRefetch は後発バージョンの追加）。App Server が停止中なら起動を試み、
 * それでも駄目なら null。
 */
export async function fetchCodexAccountUsage(
  manager: CodexAppServerManager | null,
  timeoutMs: number = CODEX_ACCOUNT_USAGE_TIMEOUT_MS,
  monthlyCredits: (options: MonthlyCreditsOptions) => Promise<MonthlyCreditsResult> = fetchCodexMonthlyCredits,
): Promise<CodexAccountUsage | null> {
  if (manager === null) return null;
  try {
    await manager.ensureRunning();
    const connection = await manager.connectIfRunning(timeoutMs);
    if (connection === null) return null;
    try {
      const [raw, accountRaw] = await Promise.all([
        requestAccountRateLimits(connection),
        connection.request("account/read", { refreshToken: false }).catch(() => null),
      ]);
      const usage = parseCodexAccountUsage(raw);
      const accountId = objectRecord(raw)?.["accountId"];
      const account = objectRecord(objectRecord(accountRaw)?.["account"]);
      const accountEmail = account?.["type"] === "chatgpt" && typeof account["email"] === "string"
        ? account["email"] : undefined;
      const displayAccount = maskEmail(accountEmail);
      let monthly: MonthlyCreditsResult;
      try {
        monthly = await monthlyCredits({
          codexHome: manager.codexHome,
          accountId: typeof accountId === "string" ? accountId : undefined,
          accountEmail,
          timeoutMs: Math.min(timeoutMs, 3_000),
        });
      } catch {
        monthly = { error: "unavailable" };
      }
      if ("value" in monthly) {
        return { ...usage, monthlyCredits: monthly.value, account: displayAccount };
      }
      return usage === null ? null : { ...usage, monthlyCreditsError: monthly.error, account: displayAccount };
    } finally {
      connection.close();
    }
  } catch {
    return null;
  }
}

function requestAccountRateLimits(connection: CodexAppServerConnection, timeoutMs?: number): Promise<unknown> {
  return timeoutMs === undefined ? connection.request("account/rateLimits/read", undefined)
    : connection.request("account/rateLimits/read", undefined, timeoutMs);
}

/** 通知用。稼働中の App Server で、上限に達した使用枠の回復時刻だけを読む。 */
export async function readCodexUsageLimitResetAt(
  manager: Pick<CodexAppServerManager, "connectIfRunning">,
  now: () => number = Date.now,
): Promise<string | undefined> {
  const deadline = Date.now() + CODEX_USAGE_LIMIT_RESET_TIMEOUT_MS;
  try {
    const connection = await manager.connectIfRunning(CODEX_USAGE_LIMIT_RESET_TIMEOUT_MS, deadline);
    if (connection === null) return undefined;
    try {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return undefined;
      const limits = codexRateLimits(await requestAccountRateLimits(connection, remainingMs));
      if (limits === null) return undefined;
      const exhausted = [limits["primary"], limits["secondary"]].map(parseWindow)
        .filter((window) => (window.usedPercent ?? 0) >= 100);
      const observedAt = now();
      let latestResetAtMs = observedAt;
      for (const { resetsAt } of exhausted) {
        const atMs = resetsAt === undefined ? NaN : Date.parse(resetsAt);
        if (!(atMs > observedAt)) return undefined;
        latestResetAtMs = Math.max(latestResetAtMs, atMs);
      }
      return latestResetAtMs > observedAt ? new Date(latestResetAtMs).toISOString() : undefined;
    } finally {
      connection.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * `account/rateLimits/read` 応答を `CodexAccountUsage` へ落とす（純ロジック, TESTABLE）。
 *
 * 形式は寛容に読む: `rateLimits` 包みでも素の `{primary,secondary}` でも、キーが
 * camelCase（v2）でも snake_case（旧 rollout 互換）でも拾う。
 * クレジットだけ読める場合も返す。未知の残高を 0 にせず、数値文字列の精度を保つ。
 */
export function parseCodexAccountUsage(raw: unknown): CodexAccountUsage | null {
  const root = objectRecord(raw);
  const limits = codexRateLimits(root);
  if (root === null || limits === null) return null;

  const result: CodexAccountUsage = {};
  const planType = firstString(limits["planType"], limits["plan_type"], root["planType"], root["plan_type"]);
  if (planType !== undefined) result.planType = planType;
  const credits = parseCredits(limits["credits"]);
  if (credits !== undefined) result.credits = credits;
  const resetCredits = objectRecord(root["rateLimitResetCredits"]);
  const resetCount = resetCredits?.["availableCount"];
  // 詳細行は件数が省略・制限されるため、その長さから残り回数を推定しない。
  if (typeof resetCount === "number" && Number.isSafeInteger(resetCount) && resetCount >= 0) {
    result.rateLimitResetCreditsAvailable = resetCount;
    if (resetCount > 0) {
      const expiries = parseResetCreditExpiries(resetCredits?.["credits"]);
      // 詳細が残り回数を上回る場合、どの行が有効か判断できない。
      if (expiries.length > 0 && expiries.length <= resetCount) {
        result.rateLimitResetCreditExpiries = expiries;
      }
    }
  }

  // 枠は duration で分類する（位置は保証されない — ファイル冒頭コメント参照）。
  // 同じ枠へ 2 つ写ろうとしたら先勝ち（primary が主バケット）。
  for (const [raw, positional] of [
    [limits["primary"], "fiveHour"],
    [limits["secondary"], "weekly"],
  ] as const) {
    const window = parseWindow(raw);
    if (window.usedPercent === undefined) continue;
    const percent = Math.min(100, Math.max(0, Math.round(window.usedPercent)));
    const bucket =
      window.durationMins !== undefined
        ? window.durationMins <= FIVE_HOUR_MAX_DURATION_MINS
          ? "fiveHour"
          : "weekly"
        : positional;
    if (bucket === "fiveHour" && result.fiveHourPercent === undefined) {
      result.fiveHourPercent = percent;
      if (window.resetsAt !== undefined) result.fiveHourResetsAt = window.resetsAt;
    } else if (bucket === "weekly" && result.weeklyPercent === undefined) {
      result.weeklyPercent = percent;
      if (window.resetsAt !== undefined) result.weeklyResetsAt = window.resetsAt;
    }
  }

  // プラン名だけでは成功にしない。使用枠が欠けても、読めた残高・リセット回数は残す。
  if (result.fiveHourPercent === undefined && result.weeklyPercent === undefined
    && result.credits === undefined && result.rateLimitResetCreditsAvailable === undefined) return null;
  return result;
}

function codexRateLimits(raw: unknown): Record<string, unknown> | null {
  const root = objectRecord(raw);
  if (root === null) return null;
  const buckets = objectRecord(root["rateLimitsByLimitId"]);
  return objectRecord(root["rateLimits"]) ?? objectRecord(root["rate_limits"])
    ?? objectRecord(buckets?.["codex"]) ?? root;
}

function parseCredits(raw: unknown): CodexCredits | undefined {
  const credits = objectRecord(raw);
  if (credits === null) return undefined;
  const result: CodexCredits = {};
  const hasCredits = credits["hasCredits"] ?? credits["has_credits"];
  if (typeof hasCredits === "boolean") result.hasCredits = hasCredits;
  if (typeof credits["unlimited"] === "boolean") result.unlimited = credits["unlimited"];
  const balance = typeof credits["balance"] === "string" ? credits["balance"].trim() : undefined;
  if (balance !== undefined && balance.length <= 64 && /^-?[0-9]+(?:\.[0-9]+)?$/.test(balance)) {
    result.balance = balance;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseResetCreditExpiries(raw: unknown): (string | null)[] {
  if (!Array.isArray(raw)) return [];
  const dated: Date[] = [];
  const undated: null[] = [];
  for (const item of raw) {
    const credit = objectRecord(item);
    if (credit?.["status"] !== "available") continue;
    const expiresAt = credit["expiresAt"];
    if (expiresAt === null) {
      undated.push(null);
    } else if (typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > 0) {
      const expiry = new Date(expiresAt * 1_000);
      if (Number.isFinite(expiry.getTime())) dated.push(expiry);
    }
  }
  return [...dated.sort((a, b) => a.getTime() - b.getTime()).map((date) => date.toISOString()), ...undated];
}

/** 「5時間枠」とみなす window 長の上限（分）。それ超（週次=10080 等）は週次枠。 */
const FIVE_HOUR_MAX_DURATION_MINS = 1_440;

/** 1 枠から使用率・リセット時刻（ISO）・window 長（分）を取り出す。 */
function parseWindow(raw: unknown): { usedPercent?: number; resetsAt?: string; durationMins?: number } {
  const window = objectRecord(raw);
  if (window === null) return {};
  const used = firstNumber(window["usedPercent"], window["used_percent"]);
  const resets = firstNumber(window["resetsAt"], window["resets_at"]);
  const duration = firstNumber(
    window["windowDurationMins"],
    window["windowMinutes"],
    window["window_duration_mins"],
    window["window_minutes"],
  );
  const resetDate = resets === undefined ? undefined : new Date(Math.floor(resets) * 1_000);
  const validReset = resetDate !== undefined && Number.isFinite(resetDate.getTime());
  return {
    ...(used !== undefined ? { usedPercent: used } : {}),
    // resets_at は Unix 秒。ワイヤーは ISO 文字列で運ぶ。
    ...(validReset ? { resetsAt: resetDate.toISOString() } : {}),
    ...(duration !== undefined ? { durationMins: duration } : {}),
  };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}
