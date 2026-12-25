// accountUsage.test.ts — アカウント使用量（account-usage）のハンドラ・パーサ

import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACCOUNT_USAGE_FAILURE_TTL_MS,
  ACCOUNT_USAGE_PARTIAL_WAIT_MS,
  AGY_ACCOUNT_USAGE_TTL_MS,
  CLAUDE_ACCOUNT_USAGE_ERROR,
  CLAUDE_ACCOUNT_USAGE_LOGIN_REQUIRED,
  CLAUDE_WINDOW_KEYS,
  CODEX_ACCOUNT_USAGE_ERROR,
  CODEX_WINDOW_KEYS,
  createAccountUsageHandlers,
  dropExpiredWindows,
  toClaudeAccountUsage,
} from "../src/engine/handlers/accountUsage.js";
import { AGY_ACCOUNT_USAGE_ERROR, type AgyAccountUsageProvider, type AgyAccountUsageResult } from "../src/agy/agyUsage.js";
import { findHerdr } from "../src/backend/herdr.js";
import { parseCodexAccountUsage, readCodexUsageLimitResetAt } from "../src/codex/codexAccountUsage.js";
import {
  collectAccountIdentities,
  emailFromClaudeAuthStatus,
  emailFromCodexAuthJson,
  emailFromIdToken,
  maskEmail,
  type AccountIdentities,
} from "../src/services/accountIdentity.js";
import {
  collectHostVersions,
  fetchHostVersions,
  parseCliVersion,
} from "../src/services/hostVersions.js";
import type { HandlerContext } from "../src/engine/context.js";
import { decodeControlMessage } from "../src/protocol.js";
import type {
  ApiUsageCredentials,
  ClaudeAccountUsage,
  CodexAccountUsage,
  ControlMessage,
  HostVersions,
} from "../src/protocol.js";
import type { PlanUsage, PlanUsageFailureResult } from "../src/services/planUsageFetcher.js";
import type { OpenAIApiUsageProvider, OpenAIApiUsageResult } from "../src/services/openaiApiUsage.js";
import { ApiAgentLedgerStore } from "../src/apiAgent/ledger.js";
import { fetchAndCacheCodexPlanUsage, taskAdmissionSampler } from "../src/tasks/admissionSources.js";
import { defaultTaskSettings } from "../src/tasks/types.js";
import { makeTempDir } from "./helpers.js";
import { task } from "./taskFixtures.js";

/**
 * テスト基準時刻。フィクスチャの resetsAt は**すべてこれより未来**にしてある
 * （リセット済み窓の破棄がテストの主題でない限り、窓が消えないようにする）。
 */
const NOW_MS = Date.parse("2026-07-31T12:00:00.000Z");

const PLAN: PlanUsage = {
  fiveHourUtilization: 42,
  fiveHourResetsAt: "2026-07-31T15:00:00.000Z",
  sevenDayUtilization: 61,
  sevenDayResetsAt: "2026-08-03T00:00:00.000Z",
  sevenDayFableUtilization: 12,
  sevenDayFableResetsAt: "2026-08-03T00:00:00.000Z",
  subscriptionType: "max",
  rateLimitTier: "default_claude_max_20x",
};

const HOST: HostVersions = {
  hostVersion: "0.2.0",
  claudeCliVersion: "2.1.220",
  codexCliVersion: "0.145.0",
};

/** host が既にマスク済みのアカウント（ワイヤーへ載るのはこの形だけ）。 */
const ACCOUNTS: AccountIdentities = { claude: "a***@example.com", codex: "b***@example.com" };

const CODEX: CodexAccountUsage = {
  planType: "plus",
  fiveHourPercent: 30,
  fiveHourResetsAt: "2026-07-31T16:00:00.000Z",
  weeklyPercent: 55,
  weeklyResetsAt: "2026-08-04T09:00:00.000Z",
};

/** account_usage_request を 1 回処理し、書き出された応答と各 provider の呼び出し回数を返す。 */
function makeHarness(options: {
  api?: OpenAIApiUsageProvider;
  claudeApi?: OpenAIApiUsageProvider;
  now: () => number;
  plan: () => Promise<PlanUsage | PlanUsageFailureResult | null>;
  codex: () => Promise<CodexAccountUsage | null>;
  agy?: AgyAccountUsageProvider;
  host?: () => Promise<HostVersions | null>;
  accounts?: () => Promise<AccountIdentities>;
  claudeTtlMs?: number;
  codexTtlMs?: number;
  failureTtlMs?: number;
  partialWaitMs?: number;
}): {
  request: (id: string, scope?: string, partial?: boolean, apiCredentials?: ApiUsageCredentials) => Promise<Extract<ControlMessage, { type: "account_usage_response" }>>;
  written: ControlMessage[];
  calls: { plan: number; codex: number; host: number };
} {
  const written: ControlMessage[] = [];
  const calls = { plan: 0, codex: 0, host: 0 };
  const host = options.host ?? (async (): Promise<HostVersions | null> => HOST);
  const accounts = options.accounts ?? (async (): Promise<AccountIdentities> => ACCOUNTS);
  const handlers = createAccountUsageHandlers({
    openaiApiUsage: options.api ?? (async () => null),
    claudeApiUsage: options.claudeApi ?? (async () => null),
    now: options.now,
    ...(options.partialWaitMs !== undefined && { partialWaitMs: options.partialWaitMs }),
    ...(options.claudeTtlMs !== undefined && { claudeTtlMs: options.claudeTtlMs }),
    ...(options.codexTtlMs !== undefined && { codexTtlMs: options.codexTtlMs }),
    ...(options.failureTtlMs !== undefined && { failureTtlMs: options.failureTtlMs }),
  });
  const ctx = {
    writer: { write: (message: ControlMessage) => { written.push(message); } },
    state: { negotiatedVersion: 1 },
    planUsage: async () => { calls.plan += 1; return options.plan(); },
    codexAccountUsage: async () => { calls.codex += 1; return options.codex(); },
    agyAccountUsage: options.agy,
    hostVersions: async () => { calls.host += 1; return host(); },
    accountIdentity: async () => accounts(),
    trackBackground: () => {},
  } as unknown as HandlerContext;

  return {
    written,
    calls,
    request: async (id: string, scope?: string, partial?: boolean, apiCredentials?: ApiUsageCredentials) => {
      const handler = handlers["account_usage_request"];
      if (handler === undefined) throw new Error("account_usage_request ハンドラが未登録");
      const message = decodeControlMessage(JSON.stringify({ type: "account_usage_request", v: 1, id, scope, partial, apiCredentials }));
      if (message.type !== "account_usage_request") throw new Error("account_usage_request のデコード失敗");
      await handler(message, ctx);
      const last = written.find((message) => message.type === "account_usage_response" && message.id === id);
      if (last === undefined || last.type !== "account_usage_response") {
        throw new Error("account_usage_response が書かれていない");
      }
      return last;
    },
  };
}

describe("account_usage_request ハンドラ", () => {
  const agyValue = { groups: [{ id: "gemini", name: "Gemini Models", weeklyPercent: 25 }] };
  const fetchedAt = new Date(NOW_MS).toISOString();
  const envelope = { type: "account_usage_response", v: 1 };

  it("host の scope は診断だけを取り、単独で更新するたびに取り直す", async () => {
    const agy = vi.fn(async () => ({ value: agyValue }));
    const api = vi.fn(async () => null);
    const accounts = vi.fn(async () => ACCOUNTS);
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy, api, accounts });
    for (const id of ["first", "second"]) {
      expect(await harness.request(id, "host", true)).toStrictEqual({
        ...envelope, id, scope: "host", host: HOST, fetchedAt,
      });
    }
    expect(harness.calls).toEqual({ plan: 0, codex: 0, host: 2 });
    expect(agy).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
    expect(accounts).not.toHaveBeenCalled();
  });

  it("agy は Antigravity だけを取得し、成功した取得時刻を返す", async () => {
    const agy = vi.fn(async () => ({ value: agyValue }));
    const accounts = vi.fn(async () => ACCOUNTS);
    const api = vi.fn(async () => null);
    const claudeApi = vi.fn(async () => null);
    const harness = makeHarness({
      now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy, accounts, api, claudeApi,
    });
    expect(await harness.request("agy", "agy")).toStrictEqual({ ...envelope, id: "agy", scope: "agy", agy: agyValue, fetchedAt });
    expect(agy).toHaveBeenCalledOnce();
    expect(harness.calls).toEqual({ plan: 0, codex: 0, host: 0 });
    expect(accounts).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
    expect(claudeApi).not.toHaveBeenCalled();
  });

  it("agy は未導入・取得失敗時に取得時刻を返さない", async () => {
    const agy = vi.fn<AgyAccountUsageProvider>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("失敗"));
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy });
    expect(await harness.request("missing", "agy")).toStrictEqual({ ...envelope, id: "missing", scope: "agy" });
    expect(await harness.request("failed", "agy")).toStrictEqual({
      ...envelope, id: "failed", scope: "agy", agyError: AGY_ACCOUNT_USAGE_ERROR,
    });
  });

  it.each([undefined, "future"])("scope 未指定または未知値（%s）は従来の一括取得になり、Antigravity は取りに行かない", async (scope) => {
    // partial を付けない要求は Antigravity を知らない古いアプリ。公式 CLI を起動して応答を待たせない。
    const agy = vi.fn(async () => ({ value: agyValue }));
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy });
    const response = await harness.request("all", scope);
    expect(response).toMatchObject({
      ...envelope, id: "all", fetchedAt, host: HOST,
      claude: { fiveHourPercent: PLAN.fiveHourUtilization }, codex: CODEX,
    });
    expect(response).not.toHaveProperty("agy");
    expect(response).not.toHaveProperty("agyError");
    expect(response).not.toHaveProperty("pending");
    expect(agy).not.toHaveBeenCalled();
  });

  it("部分応答は Antigravity を待たず、ほかの部分がそろった時点で返す", async () => {
    vi.useFakeTimers();
    try {
      let finishAgy: (value: AgyAccountUsageResult) => void = () => {};
      const agy = vi.fn(() => new Promise<AgyAccountUsageResult>((resolve) => { finishAgy = resolve; }));
      const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy });
      const partial = harness.request("partial", undefined, true);
      // 待ち時間（タイマー）を進めなくても、Antigravity 以外がそろえば応答が出る。
      await vi.advanceTimersByTimeAsync(0);
      const response = await partial;
      expect(response).toMatchObject({
        ...envelope, id: "partial", host: HOST, codex: CODEX, pending: ["agy"],
        claude: { fiveHourPercent: PLAN.fiveHourUtilization },
      });
      expect(response).not.toHaveProperty("agy");
      expect(agy).toHaveBeenCalledOnce();

      // 後からの要求は、最初に始めた取得の結果を受け取る（二重に取りに行かない）。
      const followUp = harness.request("agy", "agy");
      finishAgy({ value: agyValue });
      expect(await followUp).toMatchObject({ id: "agy", scope: "agy", agy: agyValue });
      expect(agy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("すべて完了したら部分応答を待たず、利用不可の agy と停止中の API を保留にしない", async () => {
    const api = vi.fn(async () => null);
    const disabled: ApiUsageCredentials = { openai: { mode: "disabled" }, claude: { mode: "disabled" } };
    const harness = makeHarness({
      now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, api, claudeApi: api,
      partialWaitMs: 60_000,
    });
    const response = await harness.request("fast", undefined, true, disabled);
    expect(response).toMatchObject({ claude: { fiveHourPercent: 42 }, codex: CODEX, host: HOST, fetchedAt });
    expect(response).not.toHaveProperty("pending");
    expect(response).not.toHaveProperty("scope");
    expect(response).not.toHaveProperty("agy");
    expect(api).not.toHaveBeenCalled();
  });

  it("期限には完了済みの部分だけを書き、期限直後に終わった診断とアカウントを追取得で共有する", async () => {
    vi.useFakeTimers();
    try {
      let finishHost: (value: HostVersions | null) => void = () => {};
      let finishAccounts: (value: AccountIdentities) => void = () => {};
      let finishAgy: (value: AgyAccountUsageResult) => void = () => {};
      const host = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finishHost = resolve; }))
        .mockResolvedValue(HOST);
      const accounts = vi.fn(() => new Promise<AccountIdentities>((resolve) => { finishAccounts = resolve; }));
      const agy = vi.fn(() => new Promise<AgyAccountUsageResult>((resolve) => { finishAgy = resolve; }));
      const apiValue = { month: "2026-07", cost: "0.3", currency: "USD", fetchedAt };
      const harness = makeHarness({
        now: () => NOW_MS, plan: async () => PLAN, codex: async () => null, host, accounts, agy,
        api: async () => ({ value: apiValue }),
      });
      const partial = harness.request("partial", undefined, true);
      await vi.advanceTimersByTimeAsync(ACCOUNT_USAGE_PARTIAL_WAIT_MS - 1);
      expect(harness.written).toHaveLength(0);
      expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 1 });
      expect(accounts).toHaveBeenCalledOnce();
      expect(agy).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(await partial).toStrictEqual({
        ...envelope, id: "partial", openaiApi: apiValue, fetchedAt, pending: ["claude", "codex", "agy", "host"],
      });

      finishHost(HOST);
      finishAccounts(ACCOUNTS);
      finishAgy({ error: AGY_ACCOUNT_USAGE_ERROR });
      await vi.advanceTimersByTimeAsync(0);
      const [diagnosis, duplicate, claude, codex, antigravity] = await Promise.all([
        harness.request("diagnosis", "host"), harness.request("duplicate", "host"),
        harness.request("plan", "claude"), harness.request("codex", "codex"), harness.request("antigravity", "agy"),
      ]);
      expect(diagnosis).toStrictEqual({ ...envelope, id: "diagnosis", scope: "host", host: HOST, fetchedAt });
      expect(duplicate).toStrictEqual({ ...diagnosis, id: "duplicate" });
      expect(claude).toMatchObject({ scope: "claude", claude: { account: ACCOUNTS.claude }, fetchedAt });
      expect(codex).toStrictEqual({ ...envelope, id: "codex", scope: "codex", codexError: CODEX_ACCOUNT_USAGE_ERROR });
      expect(antigravity).toStrictEqual({
        ...envelope, id: "antigravity", scope: "agy", agyError: AGY_ACCOUNT_USAGE_ERROR,
      });
      expect(accounts).toHaveBeenCalledOnce();
      expect(host).toHaveBeenCalledOnce();
      expect(agy).toHaveBeenCalledOnce();
      expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 1 });

      // 次の全体更新は診断を取り直す。同じ更新の追取得用に保持した診断を再表示しない。
      const refreshed = harness.request("refresh", undefined, true);
      await vi.advanceTimersByTimeAsync(ACCOUNT_USAGE_PARTIAL_WAIT_MS);
      expect(await refreshed).toMatchObject({ host: HOST });
      expect(host).toHaveBeenCalledTimes(2);
      finishAccounts({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("scope が指定された要求を同時に受けても、対象の取得と共通のアカウント照会は一度だけ", async () => {
    let finishAccounts: (value: AccountIdentities) => void = () => {};
    const accounts = vi.fn(() => new Promise<AccountIdentities>((resolve) => { finishAccounts = resolve; }));
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, accounts });
    const first = harness.request("claude-one", "claude", true);
    const second = harness.request("claude-two", "claude");
    const codex = harness.request("codex", "codex");
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.written).toHaveLength(0);
    expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 0 });
    expect(accounts).toHaveBeenCalledOnce();
    finishAccounts(ACCOUNTS);
    const resolved = await first;
    expect(resolved).toMatchObject({ scope: "claude", claude: { account: ACCOUNTS.claude }, fetchedAt });
    expect(resolved).not.toHaveProperty("codex");
    expect(resolved).not.toHaveProperty("pending");
    expect(await second).toStrictEqual({ ...resolved, id: "claude-two" });
    expect(await codex).toStrictEqual({
      ...envelope, id: "codex", scope: "codex", codex: { ...CODEX, account: ACCOUNTS.codex }, fetchedAt,
    });
  });

  it("API の pending は取得元全体を保留し、認証元が異なる追取得に結果を渡さない", async () => {
    vi.useFakeTimers();
    try {
      let finish: (value: OpenAIApiUsageResult) => void = () => {};
      const older = { month: "2026-07", cost: "1", currency: "USD", fetchedAt: new Date(NOW_MS - 1000).toISOString() };
      const newer = { ...older, cost: "2", fetchedAt };
      const api = vi.fn<OpenAIApiUsageProvider>()
        .mockImplementation(({ apiKey } = { mode: "automatic" }) => apiKey === "test-only-a"
          ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ value: newer }));
      const claudeApi = vi.fn<OpenAIApiUsageProvider>().mockResolvedValue({ error: "unavailable" });
      const first: ApiUsageCredentials = { openai: { mode: "custom", apiKey: "test-only-a" } };
      const second: ApiUsageCredentials = { openai: { mode: "custom", apiKey: "test-only-b" } };
      const harness = makeHarness({
        now: () => NOW_MS, plan: async () => null, codex: async () => null, host: async () => null,
        api, claudeApi, partialWaitMs: 10,
      });
      const firstPartial = harness.request("partial", undefined, true, first);
      // 片方の API が先に終わっても、同じ scope の並行要求はその結果を共有する。
      await vi.advanceTimersByTimeAsync(5);
      const same = harness.request("same", "api", true, first);
      await vi.advanceTimersByTimeAsync(5);
      expect(await firstPartial).toStrictEqual({
        ...envelope, id: "partial", pending: ["api"],
        claudeError: CLAUDE_ACCOUNT_USAGE_ERROR, codexError: CODEX_ACCOUNT_USAGE_ERROR,
      });
      expect(api).toHaveBeenCalledOnce();
      expect(claudeApi).toHaveBeenCalledOnce();

      finish({ value: older });
      expect(await same).toStrictEqual({
        ...envelope, id: "same", scope: "api", openaiApi: older, claudeApiError: "unavailable", fetchedAt: older.fetchedAt,
      });
      expect(await harness.request("other", "api", false, second)).toStrictEqual({
        ...envelope, id: "other", scope: "api", openaiApi: newer, claudeApiError: "unavailable", fetchedAt,
      });
      expect(api).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(harness.written)).not.toContain("test-only");
    } finally {
      vi.useRealTimers();
    }
  });

  it("legacy は全部が終わるまで待ち、失敗だけなら取得時刻を省く", async () => {
    vi.useFakeTimers();
    try {
      let finish: (value: HostVersions | null) => void = () => {};
      const host = () => new Promise<HostVersions | null>((resolve) => { finish = resolve; });
      const agy = vi.fn(async (): Promise<AgyAccountUsageResult> => ({ error: AGY_ACCOUNT_USAGE_ERROR }));
      const harness = makeHarness({
        now: () => NOW_MS, plan: async () => null, codex: async () => null, host, agy,
        partialWaitMs: 1,
      });
      const legacy = harness.request("legacy", undefined, false);
      // 部分応答の待ち時間を過ぎても、遅い部分（ここではホストの診断）が終わるまで返さない。
      await vi.advanceTimersByTimeAsync(100);
      expect(harness.written).toHaveLength(0);
      finish(null);
      expect(await legacy).toStrictEqual({
        ...envelope, id: "legacy",
        claudeError: CLAUDE_ACCOUNT_USAGE_ERROR, codexError: CODEX_ACCOUNT_USAGE_ERROR,
      });
      expect(agy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Antigravity が未導入のときは使用量と理由文を省略する", async () => {
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX, agy: async () => null });
    const response = await harness.request("agy-unavailable");
    expect(response).not.toHaveProperty("agy");
    expect(response).not.toHaveProperty("agyError");
  });

  it("Antigravity の成功値を共有し、応答時にもう一度期限切れの枠を除く", async () => {
    let time = Date.parse("2026-12-05T01:00:00Z");
    const firstFetch = time;
    const resetsAt = new Date(time + 1_000).toISOString();
    const result: AgyAccountUsageResult = { value: { plan: "Google AI Pro", planId: "g1-pro-tier", groups: [
      { id: "gemini", name: "Gemini Models", fiveHourPercent: 25, fiveHourResetsAt: resetsAt },
      { id: "third_party", name: "Claude and GPT models", weeklyPercent: 0 },
    ] } };
    let complete: (value: AgyAccountUsageResult) => void = () => {};
    const agy = vi.fn()
      .mockImplementationOnce(() => new Promise<AgyAccountUsageResult>((resolve) => { complete = resolve; }))
      .mockResolvedValue(result);
    const harness = makeHarness({
      now: () => time, plan: async () => null, codex: async () => null, agy,
      claudeTtlMs: 0, codexTtlMs: 0,
    });
    const first = harness.request("agy-first", "agy");
    const second = harness.request("agy-second", undefined, true);
    await Promise.resolve();
    expect(agy).toHaveBeenCalledTimes(1);
    const host = await harness.request("host-while-agy-in-flight", "host");
    expect(host).not.toHaveProperty("agy");
    expect(host).not.toHaveProperty("agyError");
    expect(agy).toHaveBeenCalledTimes(1);
    // 部分応答は Antigravity を待たずに返り、まだ取れていないことを pending で知らせる。
    const partial = await second;
    expect(partial).not.toHaveProperty("agy");
    expect(partial.pending).toEqual(["agy"]);
    // 後からの要求は、同じ取得の結果を受け取る（取得元は 1 回のまま）。
    const followUp = harness.request("agy-follow-up", "agy");
    complete(result);
    expect((await first).agy).toEqual(result.value);
    expect((await followUp).agy).toEqual(result.value);
    expect(agy).toHaveBeenCalledTimes(1);

    time += 1_000;
    expect(await harness.request("agy-expired", "agy")).toMatchObject({
      fetchedAt: new Date(firstFetch).toISOString(),
      agy: {
        plan: "Google AI Pro",
        planId: "g1-pro-tier",
        groups: [{ id: "third_party", name: "Claude and GPT models", weeklyPercent: 0 }],
      },
    });
    expect(result.value.groups).toHaveLength(2);
    expect(agy).toHaveBeenCalledTimes(1);

    time = firstFetch + AGY_ACCOUNT_USAGE_TTL_MS;
    await harness.request("agy-refresh", "agy");
    expect(agy).toHaveBeenCalledTimes(2);
  });

  it("時間切れで戻った時点から 15 秒間は Antigravity を取り直さない", async () => {
    let time = Date.parse("2026-12-05T01:00:00Z");
    const agy = vi.fn(async () => {
      time += 15_000;
      return { error: AGY_ACCOUNT_USAGE_ERROR };
    });
    const harness = makeHarness({ now: () => time, plan: async () => null, codex: async () => null, agy });
    expect(await harness.request("agy-error", "agy")).toMatchObject({ agyError: AGY_ACCOUNT_USAGE_ERROR });
    time += ACCOUNT_USAGE_FAILURE_TTL_MS - 1;
    await harness.request("agy-error-cached", "agy");
    expect(agy).toHaveBeenCalledTimes(1);
    time += 1;
    await harness.request("agy-error-retry", "agy");
    expect(agy).toHaveBeenCalledTimes(2);
  });

  it("API 利用額は Codex 未起動でも返し、失敗時も使用枠を残す", async () => {
    const value = { month: "2026-11", cost: "12.34", currency: "USD", fetchedAt: "2026-11-09T00:00:00Z" };
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => null,
      api: async () => ({ value }) });
    expect(await harness.request("api")).toMatchObject({ openaiApi: value, codexError: CODEX_ACCOUNT_USAGE_ERROR });
    const failed = makeHarness({ now: () => NOW_MS, plan: async () => PLAN, codex: async () => CODEX,
      api: async () => { throw new Error("private"); } });
    const result = await failed.request("failed-api");
    expect(result).toMatchObject({ openaiApiError: "unavailable", codex: CODEX });
    expect(result).not.toHaveProperty("openaiApi");
  });

  it("月替わりは TTL 内でも月間額を取り直す", async () => {
    let clock = Date.parse("2026-10-31T23:59:59Z");
    const harness = makeHarness({
      now: () => clock, plan: async () => null,
      codex: async () => ({ monthlyCredits: {
        month: new Date(clock).toISOString().slice(0, 7), credits: "1", fetchedAt: new Date(clock).toISOString(),
      } }),
    });
    await harness.request("before");
    clock += 1000;
    expect((await harness.request("after")).codex?.monthlyCredits?.month).toBe("2026-11");
    expect(harness.calls.codex).toBe(2);
  });

  it("月間額だけの失敗は使用枠を残し、短い TTL で再試行できる", async () => {
    let clock = NOW_MS;
    const harness = makeHarness({ now: () => clock, plan: async () => null,
      codex: async () => ({ fiveHourPercent: 25, monthlyCreditsError: "unavailable" }) });
    expect((await harness.request("first")).codex?.fiveHourPercent).toBe(25);
    clock += 15_001;
    await harness.request("retry");
    expect(harness.calls.codex).toBe(2);
  });

  it("月間消費のアカウントを別取得のログイン情報で上書きしない", async () => {
    for (const account of ["c***@example.com", undefined]) {
      const harness = makeHarness({ now: () => NOW_MS, plan: async () => null,
        codex: async () => ({ account, monthlyCredits: { month: "2026-07", credits: "1", fetchedAt: new Date(NOW_MS).toISOString() } }),
      });
      expect((await harness.request("same-owner")).codex?.account).toBe(account);
    }
  });

  it("月間取得に失敗しても、別のログイン情報で残高のアカウントを埋めない", async () => {
    const harness = makeHarness({ now: () => NOW_MS, plan: async () => null,
      codex: async () => ({ credits: { balance: "12" }, monthlyCreditsError: "account_mismatch" }) });
    expect((await harness.request("unknown-owner")).codex?.account).toBeUndefined();
  });

  it("両方取得できたら claude/codex を載せ error を出さない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => CODEX,
    });
    const response = await harness.request("au-1");
    expect(response.id).toBe("au-1");
    expect(response.claude).toEqual<ClaudeAccountUsage>({
      fiveHourPercent: 42,
      fiveHourResetsAt: "2026-07-31T15:00:00.000Z",
      sevenDayPercent: 61,
      sevenDayResetsAt: "2026-08-03T00:00:00.000Z",
      premiumPercent: 12,
      premiumResetsAt: "2026-08-03T00:00:00.000Z",
      plan: "max",
      rateLimitTier: "default_claude_max_20x",
      account: "a***@example.com",
    });
    expect(response.codex).toEqual({ ...CODEX, account: "b***@example.com" });
    expect(response.claudeError).toBeUndefined();
    expect(response.codexError).toBeUndefined();
    expect(response.host).toEqual(HOST);
    expect(response.fetchedAt).toBe(new Date(NOW_MS).toISOString());
  });

  it("host を取得できなければ host を省略する（使用量表示は巻き込まない）", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => CODEX,
      host: async () => null,
    });
    const response = await harness.request("au-5");
    expect(response.host).toBeUndefined();
    expect(response.claude?.fiveHourPercent).toBe(42);
  });

  it("host provider の例外も応答を壊さない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => CODEX,
      host: async () => { throw new Error("boom"); },
    });
    const response = await harness.request("au-6");
    expect(response.host).toBeUndefined();
    expect(response.codex).toEqual({ ...CODEX, account: "b***@example.com" });
  });

  it("アカウントが取れなければ account を省略する（使用量は出す）", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => CODEX,
      accounts: async () => ({}),
    });
    const response = await harness.request("au-7");
    expect(response.claude?.account).toBeUndefined();
    expect(response.codex?.account).toBeUndefined();
    expect(response.claude?.fiveHourPercent).toBe(42);
  });

  it("使用量と同じ token 由来の account を auth status の値で上書きしない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => ({ ...PLAN, account: "s***@same-token.example" }),
      codex: async () => CODEX,
      accounts: async () => ({ claude: "o***@other-source.example" }),
    });
    const response = await harness.request("au-same-token");
    expect(response.claude?.account).toBe("s***@same-token.example");
  });

  it("同じ token の profile が読めない時は別認証源の account を誤表示しない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => ({ ...PLAN, account: null }),
      codex: async () => CODEX,
      accounts: async () => ({ claude: "o***@other-source.example" }),
    });
    const response = await harness.request("au-profile-unavailable");
    expect(response.claude?.account).toBeUndefined();
    expect(response.claude?.fiveHourPercent).toBe(42);
  });

  it("アカウント provider の例外も応答を壊さない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => CODEX,
      accounts: async () => { throw new Error("boom"); },
    });
    const response = await harness.request("au-8");
    expect(response.claude?.account).toBeUndefined();
    expect(response.claude?.fiveHourPercent).toBe(42);
  });

  it("リセット済みの窓だけを落とし、生きている窓と plan / account は残す", async () => {
    // 5時間枠だけが過ぎた時刻（7日枠・上位モデル枠はまだ先）。
    const afterFiveHour = Date.parse("2026-07-31T15:00:00.001Z");
    const harness = makeHarness({
      now: () => afterFiveHour,
      plan: async () => PLAN,
      codex: async () => CODEX,
    });
    const response = await harness.request("au-9");
    // 使用率とリセット時刻はペアで消える。
    expect(response.claude?.fiveHourPercent).toBeUndefined();
    expect(response.claude?.fiveHourResetsAt).toBeUndefined();
    expect(response.claude?.sevenDayPercent).toBe(61);
    expect(response.claude?.premiumPercent).toBe(12);
    expect(response.claude?.plan).toBe("max");
    expect(response.claude?.account).toBe("a***@example.com");
    // Codex 側の 5時間枠は 16:00 リセットなのでまだ生きている。
    expect(response.codex?.fiveHourPercent).toBe(30);
  });

  it("全窓がリセット済みでも plan / account は残す（カードは出て枠行が無いだけ）", async () => {
    const farFuture = Date.parse("2027-01-01T00:00:00.000Z");
    const harness = makeHarness({
      now: () => farFuture,
      plan: async () => PLAN,
      codex: async () => CODEX,
    });
    const response = await harness.request("au-10");
    expect(response.claude).toEqual({
      plan: "max",
      rateLimitTier: "default_claude_max_20x",
      account: "a***@example.com",
    });
    expect(response.codex).toEqual({ planType: "plus", account: "b***@example.com" });
    expect(response.claudeError).toBeUndefined();
    expect(response.codexError).toBeUndefined();
  });

  it("窓の破棄は TTL キャッシュ本体を汚さない（次回も同じ判定ができる）", async () => {
    // TTL（10分）の内側で 5時間枠のリセットを跨げるよう、期限を 1 分後に置いた plan を使う。
    const soon: PlanUsage = {
      ...PLAN,
      fiveHourResetsAt: new Date(NOW_MS + 60_000).toISOString(),
    };
    let nowMs = NOW_MS;
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => soon,
      codex: async () => CODEX,
      claudeTtlMs: 600_000,
      codexTtlMs: 600_000,
    });
    // 1 回目はまだ未来なので窓が残る。
    expect((await harness.request("au-1")).claude?.fiveHourPercent).toBe(42);
    // TTL 内のまま期限だけ跨ぐ → 再取得は起きず、窓だけ落ちる。
    nowMs = NOW_MS + 61_000;
    expect((await harness.request("au-2")).claude?.fiveHourPercent).toBeUndefined();
    expect(harness.calls.plan).toBe(1);
    // 巻き戻せばまた出る = キャッシュ本体は削られていない。
    nowMs = NOW_MS;
    expect((await harness.request("au-3")).claude?.fiveHourPercent).toBe(42);
    expect(harness.calls.plan).toBe(1);
  });

  it("片側だけ失敗しても、もう片側は載る（error 封筒にしない）", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => PLAN,
      codex: async () => null,
    });
    const response = await harness.request("au-2");
    expect(response.claude?.fiveHourPercent).toBe(42);
    expect(response.codex).toBeUndefined();
    expect(response.codexError).toBe(CODEX_ACCOUNT_USAGE_ERROR);
    expect(response.claudeError).toBeUndefined();
  });

  it("両側失敗でも応答は返し、両方の error 文字列を載せる", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => null,
      codex: async () => null,
    });
    const response = await harness.request("au-3");
    expect(response.claude).toBeUndefined();
    expect(response.codex).toBeUndefined();
    expect(response.claudeError).toBe(CLAUDE_ACCOUNT_USAGE_ERROR);
    expect(response.codexError).toBe(CODEX_ACCOUNT_USAGE_ERROR);
  });

  it("Claude の失敗分類 login_required は「/login し直し」の理由文を載せる", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => ({ failure: "login_required" }),
      codex: async () => CODEX,
    });
    const response = await harness.request("au-lr");
    expect(response.claude).toBeUndefined();
    expect(response.claudeError).toBe(CLAUDE_ACCOUNT_USAGE_LOGIN_REQUIRED);
    expect(response.codex).toEqual(expect.objectContaining({ planType: "plus" }));
  });

  it("Claude の失敗分類 unavailable は従来の理由文（オフライン含み）のまま", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => ({ failure: "unavailable" }),
      codex: async () => null,
    });
    const response = await harness.request("au-un");
    expect(response.claudeError).toBe(CLAUDE_ACCOUNT_USAGE_ERROR);
  });

  it("unavailable（通信断）と Codex の失敗は短い failureTtl の対象外（オフライン中の再試行連打をしない）", async () => {
    let nowMs = NOW_MS;
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => ({ failure: "unavailable" }),
      codex: async () => null,
      claudeTtlMs: 120_000,
      codexTtlMs: 60_000,
      failureTtlMs: 15_000,
    });
    await harness.request("u1");
    nowMs += 30_000;
    await harness.request("u2");
    expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 2 });
  });

  it("失敗エントリは短い failureTtlMs で切れ、成功後は通常 TTL に戻る（/login 直後の更新で復旧する）", async () => {
    let nowMs = NOW_MS;
    const results: Array<PlanUsage | PlanUsageFailureResult> = [{ failure: "login_required" }, PLAN];
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => results.shift() ?? PLAN,
      codex: async () => null,
      claudeTtlMs: 120_000,
      codexTtlMs: 60_000,
      failureTtlMs: 15_000,
    });
    const first = await harness.request("f1");
    expect(first.claudeError).toBe(CLAUDE_ACCOUNT_USAGE_LOGIN_REQUIRED);
    nowMs += 10_000;
    await harness.request("f2");
    expect(harness.calls.plan).toBe(1); // 失敗 TTL 内は再取得しない
    nowMs += 6_000;
    const third = await harness.request("f3");
    expect(harness.calls.plan).toBe(2); // 15s 経過で再取得 → 成功
    expect(third.claude).toBeDefined();
    expect(third.claudeError).toBeUndefined();
    nowMs += 60_000;
    await harness.request("f4");
    expect(harness.calls.plan).toBe(2); // 成功は 120s TTL のまま
  });

  it("provider の例外は error 応答へ落とし、throw しない", async () => {
    const harness = makeHarness({
      now: () => NOW_MS,
      plan: async () => { throw new Error("boom"); },
      codex: async () => { throw new Error("boom"); },
    });
    const response = await harness.request("au-4");
    expect(response.claudeError).toBe(CLAUDE_ACCOUNT_USAGE_ERROR);
    expect(response.codexError).toBe(CODEX_ACCOUNT_USAGE_ERROR);
  });

  it("TTL 内は再取得せず前回値を返し、fetchedAt は取得時刻のまま", async () => {
    let nowMs = NOW_MS;
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => PLAN,
      codex: async () => CODEX,
      claudeTtlMs: 120_000,
      codexTtlMs: 60_000,
    });
    const first = await harness.request("au-1");
    expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 1 });

    // 30 秒後: どちらも TTL 内 → 再取得なし・fetchedAt も初回のまま。
    nowMs += 30_000;
    const second = await harness.request("au-2");
    expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 2 });
    expect(second.fetchedAt).toBe(first.fetchedAt);

    // 通算 90 秒後: codex だけ TTL 超過 → codex のみ再取得。
    nowMs += 60_000;
    const third = await harness.request("au-3");
    expect(harness.calls).toEqual({ plan: 1, codex: 2, host: 3 });
    // fetchedAt は載せた値のうち最も古い取得時刻（= claude の初回取得）。
    expect(third.fetchedAt).toBe(first.fetchedAt);

    // 通算 150 秒後: claude も TTL 超過 → 両方再取得し fetchedAt が進む。
    nowMs += 60_000;
    const fourth = await harness.request("au-4");
    expect(harness.calls).toEqual({ plan: 2, codex: 3, host: 4 });
    expect(fourth.fetchedAt).toBe(new Date(nowMs).toISOString());
  });

  it("Codex リセットの有効期限を跨いだら通常 TTL 内でも残り回数を取り直す", async () => {
    let nowMs = NOW_MS;
    const expiresAt = NOW_MS + 10_000;
    const iso = new Date(expiresAt).toISOString();
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => PLAN,
      codex: async () => nowMs < expiresAt
        ? { rateLimitResetCreditsAvailable: 3, rateLimitResetCreditExpiries: [iso, null] }
        : { rateLimitResetCreditsAvailable: 1, rateLimitResetCreditExpiries: [null] },
      codexTtlMs: 60_000,
    });

    expect((await harness.request("before")).codex?.rateLimitResetCreditExpiries).toEqual([iso, null]);
    nowMs = expiresAt - 1;
    expect((await harness.request("still-before")).codex?.rateLimitResetCreditsAvailable).toBe(3);
    expect(harness.calls.codex).toBe(1);
    nowMs = expiresAt;
    const refreshed = await harness.request("expiry");
    expect(refreshed.codex?.rateLimitResetCreditsAvailable).toBe(1);
    expect(refreshed.codex?.rateLimitResetCreditExpiries).toEqual([null]);
    await harness.request("cache-refreshed");
    expect(harness.calls.codex).toBe(2);
  });

  it("失敗も TTL でキャッシュする（連打で外部 API を叩かない）", async () => {
    let nowMs = NOW_MS;
    const harness = makeHarness({
      now: () => nowMs,
      plan: async () => null,
      codex: async () => null,
      claudeTtlMs: 120_000,
      codexTtlMs: 60_000,
    });
    await harness.request("au-1");
    nowMs += 1_000;
    await harness.request("au-2");
    expect(harness.calls).toEqual({ plan: 1, codex: 1, host: 2 });
  });
});

describe("toClaudeAccountUsage", () => {
  it("PlanUsage の null 枠は省略する", () => {
    expect(
      toClaudeAccountUsage({
        fiveHourUtilization: 7,
        fiveHourResetsAt: null,
        sevenDayUtilization: null,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
      }),
    ).toEqual({ fiveHourPercent: 7 });
  });

  it("credentials 由来のプラン情報を plan / rateLimitTier へ写す（欠落は省略）", () => {
    expect(
      toClaudeAccountUsage({
        fiveHourUtilization: 7,
        fiveHourResetsAt: null,
        sevenDayUtilization: null,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
      }),
    ).toEqual({
      fiveHourPercent: 7,
      plan: "max",
      rateLimitTier: "default_claude_max_20x",
    });
    expect(
      toClaudeAccountUsage({
        fiveHourUtilization: 7,
        fiveHourResetsAt: null,
        sevenDayUtilization: null,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
        subscriptionType: null,
        rateLimitTier: null,
      }),
    ).toEqual({ fiveHourPercent: 7 });
  });

  it("同じ OAuth token 由来のマスク済み account を wire へ写す", () => {
    expect(
      toClaudeAccountUsage({
        fiveHourUtilization: 7,
        fiveHourResetsAt: null,
        sevenDayUtilization: null,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
        account: "a***@example.com",
      }),
    ).toEqual({ fiveHourPercent: 7, account: "a***@example.com" });
  });

  it("null / 全枠 null は null（= claudeError へ落ちる）", () => {
    expect(toClaudeAccountUsage(null)).toBeNull();
    expect(
      toClaudeAccountUsage({
        fiveHourUtilization: null,
        fiveHourResetsAt: "2026-07-31T15:00:00.000Z",
        sevenDayUtilization: null,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
      }),
    ).toBeNull();
  });
});

describe("readCodexUsageLimitResetAt", () => {
  const reset = (epoch: number): string => new Date(epoch * 1000).toISOString();
  it.each([
    { primary: { usedPercent: 100, resetsAt: 120 }, secondary: { usedPercent: 99.9, resetsAt: 200 }, expected: reset(120) },
    { primary: { usedPercent: 100, resetsAt: 120 }, secondary: { usedPercent: 100, resetsAt: 200 }, expected: reset(200) },
    { primary: { usedPercent: 100, resetsAt: 120 }, secondary: { usedPercent: 100 }, expected: undefined },
    { primary: { usedPercent: 99.9, resetsAt: 120 }, expected: undefined },
    { primary: { usedPercent: 100, resetsAt: 90 }, expected: undefined },
  ])("上限に達した枠のうち最後に戻る時刻を読む %#", async ({ primary, secondary, expected }) => {
    const request = vi.fn(async () => ({ rateLimits: { primary, secondary } }));
    const close = vi.fn();
    const manager = {
      connectIfRunning: async () => ({
        request,
        close,
        initialize: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => () => {},
        respond: () => {},
        respondError: () => {},
      }),
    };
    expect(await readCodexUsageLimitResetAt(manager, () => 100_000)).toBe(expected);
    expect(request).toHaveBeenCalledExactlyOnceWith("account/rateLimits/read", undefined, expect.any(Number));
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("parseCodexAccountUsage", () => {
  it("取得中に認証ファイルが変わった使用量を、別アカウントの値として保存しない", async () => {
    const home = makeTempDir("task-codex-usage");
    const auth = join(home, "auth.json");
    const cache = join(home, "tailii-account-usage.json");
    const usage = { fiveHourPercent: 98 };
    writeFileSync(auth, "fixture-before");
    const fetch = vi.fn(async () => {
      writeFileSync(auth, "different-fixture-auth");
      return usage;
    });
    expect(await fetchAndCacheCodexPlanUsage(home, fetch)).toEqual(usage);
    expect(fetch).toHaveBeenCalledOnce();
    expect(existsSync(cache)).toBe(false);
    expect(await fetchAndCacheCodexPlanUsage(home, async () => usage)).toEqual(usage);
    expect(existsSync(cache)).toBe(true);
  });

  it("ホストの測定間隔内でも次の開始判断に最新の保存済み使用量を使う", async () => {
    const home = makeTempDir("task-codex-usage-refresh");
    writeFileSync(join(home, "auth.json"), "fixture-auth");
    vi.stubEnv("TAILII_CODEX_APP_SERVER_HOME", home);
    try {
      const sample = taskAdmissionSampler(new ApiAgentLedgerStore(join(home, "ledger")), () => false, () => {});
      const tasks = [task("codex", { execution: { method: "codex", permissionMode: "default" } })];
      const settings = { ...defaultTaskSettings(), minPlanRemainingPercent: 10 };
      await fetchAndCacheCodexPlanUsage(home, async () => ({ fiveHourPercent: 20 }));
      expect((await sample(tasks, settings, Date.now())).plans?.codex?.[0]?.remaining).toBe(80);
      await fetchAndCacheCodexPlanUsage(home, async () => ({ fiveHourPercent: 98 }));
      expect((await sample(tasks, settings, Date.now())).plans?.codex?.[0]?.remaining).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("異常なリセット時刻でも枠と残高を失わず、巨大な使用率を wire へ流さない", () => {
    expect(parseCodexAccountUsage({ rateLimits: {
      primary: { usedPercent: Number.MAX_VALUE, resetsAt: Number.MAX_VALUE },
      credits: { balance: "12.5" },
    } })).toEqual({ fiveHourPercent: 100, credits: { balance: "12.5" } });
    expect(parseCodexAccountUsage({ primary: { usedPercent: -Number.MAX_VALUE } }))
      .toEqual({ fiveHourPercent: 0 });
  });
  it("追加クレジットの小数残高とリセット残り回数を保つ（詳細行の長さは使わない）", () => {
    expect(parseCodexAccountUsage({
      rateLimits: {
        planType: "plus",
        credits: { hasCredits: true, unlimited: false, balance: "9007199254740993.125" },
      },
      rateLimitResetCredits: { availableCount: 2, credits: [] },
    })).toEqual({
      planType: "plus",
      credits: { hasCredits: true, unlimited: false, balance: "9007199254740993.125" },
      rateLimitResetCreditsAvailable: 2,
    });
  });

  it("残高 0 と残り 0 回を欠落と区別し、使用枠がなくても返す", () => {
    expect(parseCodexAccountUsage({
      rateLimits: { credits: { hasCredits: false, unlimited: false, balance: "0" } },
      rateLimitResetCredits: { availableCount: 0, credits: [{ status: "available", expiresAt: null }] },
    })).toEqual({
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      rateLimitResetCreditsAvailable: 0,
    });
    expect(parseCodexAccountUsage({ rateLimits: { primary: { usedPercent: 10 } } }))
      .toEqual({ fiveHourPercent: 10 });
  });

  it("使えるリセットの有効期限を時刻順に並べ、明示的な期限なしも保持する", () => {
    expect(parseCodexAccountUsage({
      rateLimitResetCredits: {
        availableCount: 5,
        credits: [
          { status: "available", expiresAt: 1_784_246_400 },
          { status: "redeeming", expiresAt: 1_781_654_400 },
          { status: "available", expiresAt: null },
          { status: "redeemed", expiresAt: 1_781_654_400 },
          { status: "unknown", expiresAt: 1_781_654_400 },
          { status: "available", expiresAt: 1_781_654_400 },
          { status: "available", expiresAt: 1_781_654_400 },
          { status: "available", expiresAt: Number.MAX_SAFE_INTEGER },
          { status: "available", expiresAt: "1781654400" },
          { status: "available" },
          null,
        ],
      },
    })).toEqual({
      rateLimitResetCreditsAvailable: 5,
      rateLimitResetCreditExpiries: [
        "2026-06-17T00:00:00.000Z",
        "2026-06-17T00:00:00.000Z",
        "2026-07-17T00:00:00.000Z",
        null,
      ],
    });
    expect(parseCodexAccountUsage({ rateLimitResetCredits: { availableCount: 2, credits: null } }))
      .toEqual({ rateLimitResetCreditsAvailable: 2 });
  });

  it("リセットの詳細が残り回数を上回る場合は回数だけを返す", () => {
    expect(parseCodexAccountUsage({
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          { status: "available", expiresAt: 1_784_246_400 },
          { status: "available", expiresAt: null },
        ],
      },
    })).toEqual({ rateLimitResetCreditsAvailable: 1 });
  });

  it("無制限・残高不明と、新形式の Codex バケットも読める", () => {
    expect(parseCodexAccountUsage({
      rateLimits: null,
      rateLimitsByLimitId: { codex: { credits: { unlimited: true, balance: null } } },
    })).toEqual({ credits: { unlimited: true } });
    expect(parseCodexAccountUsage({ credits: { has_credits: true } }))
      .toEqual({ credits: { hasCredits: true } });
  });

  it("壊れた残高や回数から 0 を捏造せず、読めた使用枠は残す", () => {
    for (const balance of ["NaN", "Infinity", "$20", "1e3", "", "1\n2", "1".repeat(65), 20]) {
      expect(parseCodexAccountUsage({
        primary: { usedPercent: 10 }, credits: { balance },
        rateLimitResetCredits: { availableCount: -1, credits: [{ id: "unused" }] },
      })).toEqual({ fiveHourPercent: 10 });
    }
    for (const availableCount of [null, "2", 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseCodexAccountUsage({ rateLimitResetCredits: { availableCount } })).toBeNull();
    }
  });

  it("v2 camelCase 応答を 5時間枠 / 週次枠へ写す（resetsAt は Unix 秒 → ISO）", () => {
    expect(
      parseCodexAccountUsage({
        rateLimits: {
          planType: "plus",
          primary: { usedPercent: 29.6, windowMinutes: 300, resetsAt: 1_785_000_000 },
          secondary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_785_400_000 },
        },
      }),
    ).toEqual({
      planType: "plus",
      fiveHourPercent: 30,
      fiveHourResetsAt: new Date(1_785_000_000_000).toISOString(),
      weeklyPercent: 55,
      weeklyResetsAt: new Date(1_785_400_000_000).toISOString(),
    });
  });

  it("snake_case / rateLimits 包み無しも読む", () => {
    expect(
      parseCodexAccountUsage({
        primary: { used_percent: 10, resets_at: 1_785_000_000 },
      }),
    ).toEqual({
      fiveHourPercent: 10,
      fiveHourResetsAt: new Date(1_785_000_000_000).toISOString(),
    });
  });

  it("枠は位置ではなく windowDurationMins で分類する（prolite 実測: primary が週次のみ）", () => {
    // 0.145 実機応答: primary=10080分（週次）・secondary=null のアカウントが存在する。
    expect(
      parseCodexAccountUsage({
        rateLimits: {
          planType: "prolite",
          primary: { usedPercent: 1, windowDurationMins: 10_080, resetsAt: 1_785_905_955 },
          secondary: null,
        },
      }),
    ).toEqual({
      planType: "prolite",
      weeklyPercent: 1,
      weeklyResetsAt: new Date(1_785_905_955_000).toISOString(),
    });
  });

  it("枠が 1 つも読めなければ null（planType だけでは使用量を語れない）", () => {
    expect(parseCodexAccountUsage(null)).toBeNull();
    expect(parseCodexAccountUsage({ rateLimits: { planType: "pro" } })).toBeNull();
  });
});

describe("dropExpiredWindows", () => {
  const nowMs = Date.parse("2026-07-31T12:00:00.000Z");

  it("resetsAt が過去の窓は percent とペアで落とす", () => {
    expect(
      dropExpiredWindows(
        {
          fiveHourPercent: 42,
          fiveHourResetsAt: "2026-07-31T11:59:59.000Z",
          sevenDayPercent: 61,
          sevenDayResetsAt: "2026-08-03T00:00:00.000Z",
        },
        nowMs,
        CLAUDE_WINDOW_KEYS,
      ),
    ).toEqual({ sevenDayPercent: 61, sevenDayResetsAt: "2026-08-03T00:00:00.000Z" });
  });

  it("resetsAt がちょうど now なら落とす（境界は「もうリセット済み」側）", () => {
    expect(
      dropExpiredWindows(
        { weeklyPercent: 55, weeklyResetsAt: "2026-07-31T12:00:00.000Z" },
        nowMs,
        CODEX_WINDOW_KEYS,
      ),
    ).toEqual({});
  });

  it("resetsAt が無い/読めない窓は落とさない（判定不能は表示継続）", () => {
    expect(
      dropExpiredWindows({ fiveHourPercent: 42 }, nowMs, CLAUDE_WINDOW_KEYS),
    ).toEqual({ fiveHourPercent: 42 });
    expect(
      dropExpiredWindows(
        { fiveHourPercent: 42, fiveHourResetsAt: "そのうち" },
        nowMs,
        CLAUDE_WINDOW_KEYS,
      ),
    ).toEqual({ fiveHourPercent: 42, fiveHourResetsAt: "そのうち" });
  });

  it("元のオブジェクトは書き換えない（TTL キャッシュ共有物を守る）", () => {
    const original: ClaudeAccountUsage = {
      fiveHourPercent: 42,
      fiveHourResetsAt: "2026-07-31T11:00:00.000Z",
    };
    dropExpiredWindows(original, nowMs, CLAUDE_WINDOW_KEYS);
    expect(original.fiveHourPercent).toBe(42);
  });
});

describe("maskEmail", () => {
  it("local part の先頭1文字だけを残す", () => {
    expect(maskEmail("alice@example.com")).toBe("a***@example.com");
    expect(maskEmail("  bob@sub.example.co.jp  ")).toBe("b***@sub.example.co.jp");
    // 1 文字 local でも情報が増えない形にする。
    expect(maskEmail("a@example.com")).toBe("a***@example.com");
  });

  it("不正形は undefined（マスクできない値をそのまま出さない）", () => {
    expect(maskEmail("invalid")).toBeUndefined();
    expect(maskEmail("@example.com")).toBeUndefined();
    expect(maskEmail("alice@")).toBeUndefined();
    expect(maskEmail("a@b@c.com")).toBeUndefined();
    expect(maskEmail("alice@exa mple.com")).toBeUndefined();
    expect(maskEmail("")).toBeUndefined();
    expect(maskEmail(null)).toBeUndefined();
    expect(maskEmail(undefined)).toBeUndefined();
  });
});

describe("アカウント ID の取得（生 email はワイヤーへ出さない）", () => {
  /** 署名しない偽 id_token（payload だけが意味を持つ）。 */
  function fakeIdToken(claims: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    return `eyJhbGciOiJSUzI1NiJ9.${payload}.not-a-real-signature`;
  }

  it("emailFromIdToken は claims の email を読む（署名は検証しない）", () => {
    expect(emailFromIdToken(fakeIdToken({ email: "alice@example.com", sub: "u1" })))
      .toBe("alice@example.com");
    expect(emailFromIdToken(fakeIdToken({ sub: "u1" }))).toBeUndefined();
    expect(emailFromIdToken("not.a.jwt.at.all")).toBeUndefined();
    expect(emailFromIdToken("onlyonepart")).toBeUndefined();
    expect(emailFromIdToken(42)).toBeUndefined();
  });

  it("emailFromCodexAuthJson は tokens.id_token を辿る", () => {
    const auth = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: fakeIdToken({ email: "alice@example.com" }), access_token: "secret" },
    });
    expect(emailFromCodexAuthJson(auth)).toBe("alice@example.com");
    expect(emailFromCodexAuthJson('{"tokens":{}}')).toBeUndefined();
    expect(emailFromCodexAuthJson("{}")).toBeUndefined();
    expect(emailFromCodexAuthJson("not json")).toBeUndefined();
    expect(emailFromCodexAuthJson(null)).toBeUndefined();
  });

  it("emailFromClaudeAuthStatus は camelCase 応答を読み、未ログインは undefined", () => {
    // 2.1.220 実測の出力形。
    const status = JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      email: "alice@example.com",
      subscriptionType: "max",
    });
    expect(emailFromClaudeAuthStatus(status)).toBe("alice@example.com");
    expect(emailFromClaudeAuthStatus('{"loggedIn":false}')).toBeUndefined();
    expect(emailFromClaudeAuthStatus("not json")).toBeUndefined();
    expect(emailFromClaudeAuthStatus(null)).toBeUndefined();
  });

  it("collectAccountIdentities はマスク済みだけを返す（生 email を返さない）", async () => {
    const identities = await collectAccountIdentities({
      exec: async () => JSON.stringify({ loggedIn: true, email: "alice@example.com" }),
      readCodexAuth: () =>
        JSON.stringify({ tokens: { id_token: fakeIdToken({ email: "bob@example.org" }) } }),
    });
    expect(identities).toEqual({ claude: "a***@example.com", codex: "b***@example.org" });
    expect(JSON.stringify(identities)).not.toContain("alice@");
    expect(JSON.stringify(identities)).not.toContain("bob@");
  });

  it("取れなかった側は省略し、両方駄目なら空オブジェクト", async () => {
    expect(
      await collectAccountIdentities({
        exec: async () => null,
        readCodexAuth: () => JSON.stringify({ tokens: { id_token: fakeIdToken({ email: "b@e.org" }) } }),
      }),
    ).toEqual({ codex: "b***@e.org" });
    expect(
      await collectAccountIdentities({ exec: async () => null, readCodexAuth: () => null }),
    ).toEqual({});
  });

  it("exec / ファイル読みの例外を握り潰す", async () => {
    expect(
      await collectAccountIdentities({
        exec: async () => { throw new Error("boom"); },
        readCodexAuth: () => { throw new Error("boom"); },
      }),
    ).toEqual({});
  });

  it("claude auth status は --json で 1 回だけ呼ぶ", async () => {
    const calls: string[][] = [];
    await collectAccountIdentities({
      exec: async (command, args) => {
        calls.push([command, ...args]);
        return null;
      },
      readCodexAuth: () => null,
    });
    expect(calls).toEqual([["claude", "auth", "status", "--json"]]);
  });
});

describe("parseCliVersion", () => {
  it("各 CLI の飾りを落としてバージョンだけを返す（2026-07 実測フォーマット）", () => {
    expect(parseCliVersion("2.1.220 (Claude Code)\n")).toBe("2.1.220");
    expect(parseCliVersion("codex-cli 0.145.0\n")).toBe("0.145.0");
    expect(parseCliVersion("1.2.3-beta.1")).toBe("1.2.3-beta.1");
  });

  it("数字列が見つからなければ 1 行目をそのまま返し、空/null は undefined", () => {
    expect(parseCliVersion("unversioned build")).toBe("unversioned build");
    expect(parseCliVersion("")).toBeUndefined();
    expect(parseCliVersion("   \n")).toBeUndefined();
    expect(parseCliVersion(null)).toBeUndefined();
  });
});

describe("collectHostVersions", () => {
  /** `--version` 呼び出しを決定化する偽 exec。 */
  function fakeExec(map: Record<string, string | null>) {
    const seen: string[] = [];
    return {
      seen,
      exec: async (command: string): Promise<string | null> => {
        seen.push(command);
        return map[command] ?? null;
      },
    };
  }

  it("3 種すべて取れたら 3 フィールドを載せる", async () => {
    const { exec, seen } = fakeExec({
      claude: "2.1.220 (Claude Code)\n",
      codex: "codex-cli 0.145.0\n",
    });
    expect(await collectHostVersions({ exec, packageVersion: () => "0.2.0" })).toEqual({
      hostVersion: "0.2.0",
      claudeCliVersion: "2.1.220",
      codexCliVersion: "0.145.0",
    });
    expect(seen.sort()).toEqual(["claude", "codex"]);
  });

  it("取れなかった行は省略する（『取得失敗』を表示しない）", async () => {
    const { exec } = fakeExec({ codex: "codex-cli 0.145.0" });
    expect(await collectHostVersions({ exec, packageVersion: () => null })).toEqual({
      codexCliVersion: "0.145.0",
    });
  });

  it("1 つも取れなければ null（host オブジェクト自体を載せない）", async () => {
    const { exec } = fakeExec({});
    expect(await collectHostVersions({ exec, packageVersion: () => null })).toBeNull();
  });

  it("packageVersion の例外・exec の例外は握り潰す", async () => {
    expect(
      await collectHostVersions({
        exec: async () => { throw new Error("boom"); },
        packageVersion: () => { throw new Error("boom"); },
      }),
    ).toBeNull();
  });
});

describe("fetchHostVersions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refresh ごとに CLI バージョンを取り直す", async () => {
    let codexCliVersion = "0.145.0";
    const options = {
      versions: async (): Promise<HostVersions> => ({ codexCliVersion }),
      diagnostics: async () => [],
    };

    await expect(fetchHostVersions(options)).resolves.toEqual({ codexCliVersion: "0.145.0" });
    codexCliVersion = "0.146.0";
    await expect(fetchHostVersions(options)).resolves.toEqual({ codexCliVersion: "0.146.0" });
  });

  it("診断は、会話を始めるときと同じく、ホスト自身の PATH にだけあるコマンドも見つける", async () => {
    const dir = makeTempDir("diagnostics-path");
    writeFileSync(join(dir, "herdr"), "#!/bin/sh\necho herdr 99.0.0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    const versions = await fetchHostVersions({ versions: async () => null, diagnosticsTimeoutMs: 30_000 });
    expect(versions?.diagnostics?.find(({ id }) => id === "herdr")?.detail).toContain(findHerdr());
  }, 40_000);

  it("診断が応答しなくても上限時間で切り離し、バージョン行を返す", async () => {
    vi.useFakeTimers();
    try {
      const result = fetchHostVersions({
        versions: async () => ({ hostVersion: "0.2.0" }),
        diagnostics: () => new Promise(() => { /* 意図的に未解決 */ }),
        diagnosticsTimeoutMs: 50,
      });
      await vi.advanceTimersByTimeAsync(50);
      await expect(result).resolves.toEqual({ hostVersion: "0.2.0" });
    } finally {
      vi.useRealTimers();
    }
  });
});
