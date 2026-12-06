// engine/handlers/accountUsage.ts
// アカウント使用量（account-usage）: Claude（OAuth 使用量 API）と Codex（App Server の
// account/rateLimits/read）、Antigravity（CLI の /usage）、ホスト診断と API 利用額を返す。
// 従来の一括取得に加え、最長 1.5 秒で返す部分応答と部分ごとの追取得に対応する。
// session 非依存（会話を 1 件も開いていない一覧画面から呼ばれるため）。
//
// 設計:
//   - agent ごとに独立。取得に失敗した agent は対応するエラーフィールドに理由文を載せる。
//   - error 封筒は使わない。全 agent の取得に失敗しても同じ応答形で返す。
//   - agent 別 TTL メモを持ち、シートの連打で外部 API を叩かない。TTL 内は前回値を返し、
//     `fetchedAt` は実際に取得した時刻のまま（最も古い方）を載せる — 表示が「いつの値か」で嘘をつかない。
//   - 成功だけでなく失敗もキャッシュする（TTL の目的が外部 API の保護なので、失敗連打も止める）。

import { createHash } from "node:crypto";
import {
  ACCOUNT_USAGE_SCOPES,
  type AccountUsageScope,
  type ApiUsageCredential,
  type ApiUsageCredentials,
  type ControlMessage,
  type ClaudeAccountUsage,
  type ClaudeExtraUsage,
  type ClaudeLimitReset,
  type CodexAccountUsage,
} from "../../protocol/messages.js";
import type { AccountIdentities } from "../../services/accountIdentity.js";
import { isPlanUsageFailure, type PlanUsageFailure } from "../../services/planUsageFetcher.js";
import type { HandlerContext, HandlerRegistry } from "../context.js";
import { createOpenAIApiUsageProvider, type OpenAIApiUsageProvider, type OpenAIApiUsageResult } from "../../services/openaiApiUsage.js";
import { createClaudeApiUsageProvider } from "../../services/claudeApiUsage.js";
import { AGY_ACCOUNT_USAGE_ERROR, dropExpiredAgyWindows, type AgyAccountUsageResult } from "../../agy/agyUsage.js";

/**
 * 部分応答を待つ上限（ms）。取得自体は期限後も続ける。
 * 実測（2026-12-06）: ホストの情報・API は約 0.3 秒、Claude は 0.3〜0.9 秒、Codex は約 1.3 秒、
 * Antigravity は 4 秒以上。Antigravity は待たない（下の `account_usage_request`）ので、ふつうは
 * Codex がそろう約 1.3 秒で返る。上限は、どれかが遅いときにほかを待たせすぎないための値。
 */
export const ACCOUNT_USAGE_PARTIAL_WAIT_MS = 1_500;

/** 未受領の保留結果を取得完了後も残す上限。追取得の RPC と同じ 12 秒。 */
const ACCOUNT_USAGE_FOLLOW_UP_TTL_MS = 12_000;

/** Claude 側 TTL（ms）。使用量 API は分解能が粗く、2 分で十分新しい。 */
export const CLAUDE_ACCOUNT_USAGE_TTL_MS = 120_000;

/** Codex 側 TTL（ms）。App Server 経由なので Claude より短くできる。 */
export const CODEX_ACCOUNT_USAGE_TTL_MS = 60_000;

/** Antigravity の公式 CLI を繰り返し起動しないための TTL（ms）。 */
export const AGY_ACCOUNT_USAGE_TTL_MS = 300_000;

/**
 * Claude が `login_required`（候補ゼロ / 全候補 401）で失敗したときだけ使う短い TTL（ms）。
 * `/login` し直しの直後にシートを更新して復旧を見せるため。通信断（unavailable）や Codex の
 * 失敗は従来 TTL のまま（オフライン中に 15s ごとに候補×5s timeout や App Server 起動試行を
 * 繰り返すと、アプリの RPC timeout 12s に対して応答が遅れる）。
 */
export const ACCOUNT_USAGE_FAILURE_TTL_MS = 15_000;

/** Claude 側の取得失敗時に返す理由文（iOS はこれをそのままカードへ出す）。 */
export const CLAUDE_ACCOUNT_USAGE_ERROR =
  "Claude の使用量を取得できませんでした（OAuth トークン無効またはオフライン）。";

/**
 * Claude のログインが切れている（候補ゼロ・全候補 401）ときの理由文。
 * 「トークン無効またはオフライン」の二択を利用者に押し付けず、復旧手順（会話で /login）まで示す。
 */
export const CLAUDE_ACCOUNT_USAGE_LOGIN_REQUIRED =
  "Claude のログインが切れています。会話で /login を実行してログインし直してください。";

/** 使用量 API が 429（問い合わせ過多）を返したときの理由文。 */
export const CLAUDE_ACCOUNT_USAGE_RATE_LIMITED =
  "Claude の使用量の問い合わせが多すぎるため、一時的に取得できません。しばらくしてから更新してください。";

/** Codex 側の取得失敗時に返す理由文。 */
export const CODEX_ACCOUNT_USAGE_ERROR =
  "Codex の使用量を取得できませんでした（Codex App Server に接続できません）。";

export interface AccountUsageHandlerOptions {
  openaiApiUsage?: OpenAIApiUsageProvider;
  claudeApiUsage?: OpenAIApiUsageProvider;
  /** 現在時刻（ms）。テストは固定値/進行を注入して TTL を決定化する。 */
  now?: () => number;
  claudeTtlMs?: number;
  codexTtlMs?: number;
  /** 失敗エントリの TTL（既定 ACCOUNT_USAGE_FAILURE_TTL_MS）。 */
  failureTtlMs?: number;
  partialWaitMs?: number;
}

/** 1 agent 分の TTL メモ（成功なら value、失敗なら value=null と分類 failure）。 */
interface CacheEntry<T> {
  atMs: number;
  value: T | null;
  /** 失敗の分類（分かるときだけ。null は理由不明 / 成功）。 */
  failure: PlanUsageFailure | null;
  /** 値の実際の取得時刻（前回値を返したときは atMs より古い）。fetchedAt はこちらを使う。 */
  dataAtMs?: number;
  /** 前回値・429 は取得ガードが API を叩かないので、短い TTL で見直して復旧を早く見せる。 */
  shortTtl?: boolean;
}

/** キャッシュが TTL 内か（`login_required` の失敗エントリだけ短い failureTtlMs で判定する）。 */
function cacheFresh<T>(
  entry: CacheEntry<T> | null,
  nowMs: number,
  successTtlMs: number,
  failureTtlMs: number,
): entry is CacheEntry<T> {
  if (entry === null) return false;
  const ttl = entry.shortTtl === true || (entry.value === null && entry.failure === "login_required")
    ? failureTtlMs : successTtlMs;
  return nowMs - entry.atMs < ttl;
}

/** Claude 側の失敗理由文（分類に応じて出し分け）。 */
export function claudeAccountUsageErrorText(failure: PlanUsageFailure | null): string {
  if (failure === "rate_limited") return CLAUDE_ACCOUNT_USAGE_RATE_LIMITED;
  return failure === "login_required"
    ? CLAUDE_ACCOUNT_USAGE_LOGIN_REQUIRED
    : CLAUDE_ACCOUNT_USAGE_ERROR;
}

/**
 * Claude usage が同じ OAuth token で account 解決を試みた印。
 * non-enumerable Symbol は JSON に出ず、dropExpiredWindows が加工後のコピーへ明示継承する。
 */
const CLAUDE_ACCOUNT_FROM_USAGE_TOKEN = Symbol("claudeAccountFromUsageToken");

type AccountUsageFields = Omit<Extract<ControlMessage, { type: "account_usage_response" }>,
  "type" | "v" | "id" | "scope" | "pending" | "fetchedAt">;

interface UsagePart {
  fields: (nowMs: number) => AccountUsageFields;
  fetchedAtMs?: number;
}

/** 実行中の取得だけを共有する。完了後の保存は用途ごとの既存 TTL に任せる。 */
function shareWhileRunning<T>() {
  const running = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const existing = running.get(key);
    if (existing !== undefined) return existing;
    const promise = Promise.resolve().then(load).finally(() => running.delete(key));
    running.set(key, promise);
    return promise;
  };
}

/** 比較用の指紋だけを残し、認証情報は保持する追取得の表にも応答にも載せない。 */
function credentialFingerprint(credential: ApiUsageCredential | undefined): string {
  return createHash("sha256").update(JSON.stringify([
    credential?.mode ?? "automatic", credential?.apiKey, credential?.path,
    credential?.environmentVariable, credential?.workspaceId,
  ])).digest("hex");
}

/**
 * account_usage ハンドラを作る。TTL メモを閉包に持つため、テストは独自インスタンスを
 * 生成して互いに干渉させない（ENGINE_HANDLERS 側は engine プロセス全体で 1 つを共有する）。
 */
export function createAccountUsageHandlers(
  options: AccountUsageHandlerOptions = {},
): HandlerRegistry {
  const now = options.now ?? (() => Date.now());
  const openaiApiUsage = options.openaiApiUsage ?? createOpenAIApiUsageProvider({ now: () => new Date(now()) });
  const claudeApiUsage = options.claudeApiUsage ?? createClaudeApiUsageProvider({ now: () => new Date(now()) });
  const claudeTtlMs = options.claudeTtlMs ?? CLAUDE_ACCOUNT_USAGE_TTL_MS;
  const codexTtlMs = options.codexTtlMs ?? CODEX_ACCOUNT_USAGE_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? ACCOUNT_USAGE_FAILURE_TTL_MS;
  const partialWaitMs = options.partialWaitMs ?? ACCOUNT_USAGE_PARTIAL_WAIT_MS;

  let claudeCache: CacheEntry<ClaudeAccountUsage> | null = null;
  let codexCache: CacheEntry<CodexAccountUsage> | null = null;
  type AgyCacheEntry = { atMs: number; result: NonNullable<AgyAccountUsageResult> };
  let agyCache: AgyCacheEntry | null = null;
  const sharePart = shareWhileRunning<UsagePart>();
  const shareAccounts = shareWhileRunning<AccountIdentities>();
  const shareApi = shareWhileRunning<OpenAIApiUsageResult>();
  type FollowUp = { task: Promise<UsagePart>; apiFingerprint?: string; completedAtMs?: number };
  // 接続内の最新更新だけを保持する。応答直後に取得が終わっても、同じ更新の追取得で結果を共有できる。
  const followUps = new WeakMap<HandlerContext["state"], Map<AccountUsageScope, FollowUp>>();

  async function loadAgy(provider: NonNullable<HandlerContext["agyAccountUsage"]>): Promise<AgyCacheEntry | null> {
    const atMs = now();
    if (agyCache !== null) {
      const ttl = "error" in agyCache.result ? failureTtlMs : AGY_ACCOUNT_USAGE_TTL_MS;
      if (atMs - agyCache.atMs < ttl) return agyCache;
    }
    let result: AgyAccountUsageResult;
    try {
      result = await provider();
    } catch {
      result = { error: AGY_ACCOUNT_USAGE_ERROR };
    }
    agyCache = result === null ? null : { atMs: now(), result };
    return agyCache;
  }

  async function loadClaude(ctx: HandlerContext): Promise<CacheEntry<ClaudeAccountUsage>> {
    const at = now();
    if (cacheFresh(claudeCache, at, claudeTtlMs, failureTtlMs)) return claudeCache;
    let value: ClaudeAccountUsage | null = null;
    let failure: PlanUsageFailure | null = null;
    let dataAtMs: number | undefined;
    let shortTtl = false;
    try {
      const result = await ctx.planUsage();
      if (isPlanUsageFailure(result)) {
        failure = result.failure;
        shortTtl = result.failure === "rate_limited";
      } else {
        value = toClaudeAccountUsage(result);
        // ガードが前回値を返したとき（間引き・429・通信断）も、fetchedAt は実際の取得時刻にする。
        if (result !== null && result.fetchedAtMs !== undefined) dataAtMs = result.fetchedAtMs;
        if (result !== null && value !== null && result.stale !== undefined && result.fetchedAtMs !== undefined) {
          value = {
            ...value,
            stale: {
              reason: result.stale.reason,
              fetchedAt: new Date(result.fetchedAtMs).toISOString(),
              ...(result.stale.retryAtMs !== undefined
                ? { retryAt: new Date(result.stale.retryAtMs).toISOString() } : {}),
            },
          };
          // 429 中はガードが API を叩かないので、短い TTL で見直して解除後すぐ戻す。
          // 通信断は従来どおりの TTL（オフライン中に候補×timeout を繰り返さない）。
          shortTtl = result.stale.reason === "rate_limited";
        }
      }
    } catch {
      value = null;
    }
    claudeCache = {
      atMs: at, value, failure,
      ...(dataAtMs !== undefined ? { dataAtMs } : {}),
      ...(shortTtl ? { shortTtl } : {}),
    };
    return claudeCache;
  }

  async function loadCodex(ctx: HandlerContext): Promise<CacheEntry<CodexAccountUsage>> {
    const at = now();
    const ttl = codexCache?.value?.monthlyCreditsError === undefined
      ? codexTtlMs : Math.min(codexTtlMs, failureTtlMs);
    if (cacheFresh(codexCache, at, ttl, failureTtlMs)
      && new Date(codexCache.atMs).toISOString().slice(0, 7) === new Date(at).toISOString().slice(0, 7)) {
      // 取得後に既知の期限を跨いだら、残り回数ごと取り直す。詳細が一部なら回数を再計算できない。
      const cachedAt = codexCache.atMs;
      const crossedExpiry = codexCache.value?.rateLimitResetCreditExpiries?.some((expiry) => {
        if (expiry === null) return false;
        const expiresAt = Date.parse(expiry);
        return cachedAt < expiresAt && expiresAt <= at;
      });
      if (!crossedExpiry) return codexCache;
    }
    let value: CodexAccountUsage | null = null;
    try {
      value = await ctx.codexAccountUsage();
    } catch {
      value = null;
    }
    codexCache = { atMs: at, value, failure: null };
    return codexCache;
  }

  /** 診断は更新ごとに取り直し、同時実行・部分応答の追取得だけで結果を共有する。 */
  async function loadHost(ctx: HandlerContext): Promise<UsagePart> {
    try {
      const host = await ctx.hostVersions();
      if (host !== null) return { fields: () => ({ host }), fetchedAtMs: now() };
    } catch {
      // 診断が読めなくても、ほかの使用量は表示する。
    }
    return { fields: () => ({}) };
  }

  /** ログイン中アカウント（マスク済み）。Claude と Codex で同じ照会を共有する。 */
  function loadAccounts(ctx: HandlerContext): Promise<AccountIdentities> {
    return shareAccounts("", async () => {
      try {
        return await ctx.accountIdentity();
      } catch {
        return {};
      }
    });
  }

  function loadApi(
    provider: OpenAIApiUsageProvider,
    name: "openai" | "claude",
    credential: ApiUsageCredential | undefined,
  ): Promise<OpenAIApiUsageResult> {
    if (credential?.mode === "disabled") return Promise.resolve(null);
    return shareApi(name + credentialFingerprint(credential), async () => {
      try {
        return await provider(credential);
      } catch {
        return { error: "unavailable" };
      }
    });
  }

  async function loadPart(
    scope: AccountUsageScope,
    ctx: HandlerContext,
    credentials: ApiUsageCredentials | undefined,
  ): Promise<UsagePart> {
    switch (scope) {
      case "claude": {
        const [entry, accounts] = await Promise.all([
          loadClaude(ctx), loadAccounts(ctx),
        ]);
        const value = entry.value;
        if (value === null) return { fields: () => ({ claudeError: claudeAccountUsageErrorText(entry.failure) }) };
        return {
          fields: (at) => ({ claude: dropExpiredWindows(withAccount(value, accounts.claude), at, CLAUDE_WINDOW_KEYS) }),
          fetchedAtMs: entry.dataAtMs ?? entry.atMs,
        };
      }
      case "codex": {
        const [entry, accounts] = await Promise.all([
          loadCodex(ctx), loadAccounts(ctx),
        ]);
        const value = entry.value;
        if (value === null) return { fields: () => ({ codexError: CODEX_ACCOUNT_USAGE_ERROR }) };
        return {
          fields: (at) => ({ codex: dropExpiredWindows(withAccount(value, accounts.codex), at, CODEX_WINDOW_KEYS) }),
          fetchedAtMs: entry.atMs,
        };
      }
      case "agy": {
        const provider = ctx.agyAccountUsage;
        if (provider === undefined) return { fields: () => ({}) };
        const entry = await loadAgy(provider);
        if (entry === null) return { fields: () => ({}) };
        if ("error" in entry.result) {
          const { error } = entry.result;
          return { fields: () => ({ agyError: error }) };
        }
        const { value } = entry.result;
        return {
          fields: (at) => ({ agy: dropExpiredAgyWindows(value, at) }),
          fetchedAtMs: entry.atMs,
        };
      }
      case "host":
        return loadHost(ctx);
      case "api": {
        const [openai, claude] = await Promise.all([
          loadApi(openaiApiUsage, "openai", credentials?.openai),
          loadApi(claudeApiUsage, "claude", credentials?.claude),
        ]);
        const valueTimes = [openai, claude].flatMap((result) =>
          result !== null && "value" in result ? [Date.parse(result.value.fetchedAt)] : []).filter(Number.isFinite);
        return {
          fields: () => ({
            ...(openai === null ? {} : ("value" in openai ? { openaiApi: openai.value } : { openaiApiError: openai.error })),
            ...(claude === null ? {} : ("value" in claude ? { claudeApi: claude.value } : { claudeApiError: claude.error })),
          }),
          ...(valueTimes.length > 0 ? { fetchedAtMs: Math.min(...valueTimes) } : {}),
        };
      }
    }
  }

  return {
    api_usage_options_request: (message, ctx) => {
      ctx.writer.write({ type: "api_usage_options_response", v: ctx.state.negotiatedVersion, id: message.id, supported: true });
    },
    account_usage_request: async (message, ctx) => {
      const { writer, state } = ctx;
      const { scope, partial, apiCredentials } = message;
      const apiEnabled = apiCredentials?.openai?.mode !== "disabled" || apiCredentials?.claude?.mode !== "disabled";
      const apiFingerprint = credentialFingerprint(apiCredentials?.openai) + credentialFingerprint(apiCredentials?.claude);
      const response = { type: "account_usage_response", v: state.negotiatedVersion, id: message.id } as const;
      const startPart = (part: AccountUsageScope): Promise<UsagePart> => {
        const load = () => loadPart(part, ctx, apiCredentials);
        if (part === "agy" && ctx.agyAccountUsage === undefined) return load();
        return sharePart(part === "api" ? part + apiFingerprint : part, load);
      };
      const parts: UsagePart[] = [];
      let pending: AccountUsageScope[] = [];
      if (scope !== undefined) {
        const saved = followUps.get(state);
        const previous = saved?.get(scope);
        if (previous !== undefined
          && (previous.completedAtMs === undefined || now() - previous.completedAtMs < ACCOUNT_USAGE_FOLLOW_UP_TTL_MS)
          && (scope !== "api" || previous.apiFingerprint === apiFingerprint)) {
          parts.push(await previous.task);
          if (saved?.get(scope) === previous) saved.delete(scope);
        } else {
          saved?.delete(scope);
          parts.push(await startPart(scope));
        }
      } else {
        const saved = new Map<AccountUsageScope, FollowUp>();
        followUps.set(state, saved);
        const running = new Map<AccountUsageScope, FollowUp>();
        for (const part of ACCOUNT_USAGE_SCOPES) {
          // partial を付けない要求は Antigravity を知らない古いアプリなので、取りに行かない
          // （公式 CLI の起動に数秒かかり、表示できない値のために応答全体を待たせてしまう）。
          if (part === "agy" && (ctx.agyAccountUsage === undefined || partial !== true)) continue;
          if (part === "api" && !apiEnabled) continue;
          const followUp: FollowUp = {
            task: startPart(part).then((result) => {
              followUp.completedAtMs = now();
              parts.push(result);
              running.delete(part);
              return result;
            }),
            ...(part === "api" ? { apiFingerprint } : {}),
          };
          running.set(part, followUp);
        }
        const all = Promise.all(Array.from(running.values(), ({ task }) => task));
        if (partial === true) {
          // Antigravity は公式 CLI の起動に数秒かかり、待ち時間には間に合わない。最初の応答はほかの部分が
          // そろった時点で返し、Antigravity はそのときまでに終わっていた場合（使い回しの値など）だけ載せる。
          const withoutAgy = Promise.all(Array.from(running, ([part, { task }]) => part === "agy" ? undefined : task));
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([withoutAgy, new Promise<void>((resolve) => { timer = setTimeout(resolve, partialWaitMs); })]);
          } finally {
            clearTimeout(timer);
          }
          pending = [...running.keys()];
          for (const [part, task] of running) saved.set(part, task);
          if (pending.length > 0) ctx.trackBackground(all);
        } else {
          await all;
        }
      }

      // TTL メモの値は共有物。期限切れの枠は応答時刻で判定し、元の値は変更しない。
      const nowMs = now();
      const fields = Object.assign({}, ...parts.map((part) => part.fields(nowMs)));
      const valueTimes = parts.flatMap(({ fetchedAtMs }) => fetchedAtMs === undefined ? [] : [fetchedAtMs]);
      try {
        writer.write({
          ...response,
          ...fields,
          ...(scope === undefined ? {} : { scope }),
          ...(pending.length === 0 ? {} : { pending }),
          ...(valueTimes.length === 0 ? {} : { fetchedAt: new Date(Math.min(...valueTimes)).toISOString() }),
        });
      } catch {
        // 書込失敗（チャネル断）は握り潰す。
      }
    },
  };
}

/** Claude 側の「使用率 / リセット時刻」の対応表（枠ごとにペアで落とすため）。 */
export const CLAUDE_WINDOW_KEYS = [
  ["fiveHourPercent", "fiveHourResetsAt"],
  ["sevenDayPercent", "sevenDayResetsAt"],
  ["premiumPercent", "premiumResetsAt"],
] as const;

/** Codex 側の「使用率 / リセット時刻」の対応表。 */
export const CODEX_WINDOW_KEYS = [
  ["fiveHourPercent", "fiveHourResetsAt"],
  ["weeklyPercent", "weeklyResetsAt"],
] as const;

/** マスク済みアカウントを載せたコピーを返す（undefined なら素通し, 純ロジック）。 */
export function withAccount<T extends ClaudeAccountUsage | CodexAccountUsage>(
  usage: T,
  account: string | undefined,
): T {
  // Claude usage が「実際に成功した同じ token」の profile から account を持つ場合は、
  // 別認証源になり得る `claude auth status` のフォールバック値で上書きしない。
  const sameTokenResolved = (
    usage as ClaudeAccountUsage & { [CLAUDE_ACCOUNT_FROM_USAGE_TOKEN]?: true }
  )[CLAUDE_ACCOUNT_FROM_USAGE_TOKEN] === true;
  // Codex は月間取得の失敗時も同じ App Server の account/read に表示元を固定する。
  const codexAccountResolved = ("monthlyCredits" in usage && usage.monthlyCredits !== undefined)
    || ("monthlyCreditsError" in usage && usage.monthlyCreditsError !== undefined);
  return account === undefined || usage.account !== undefined || sameTokenResolved || codexAccountResolved
    ? usage
    : { ...usage, account };
}

/**
 * リセット済み（`resetsAt <= now`）の枠を落とす（純ロジック, TESTABLE）。
 *
 * リセット後の % は「次の枠の実績」ではなく**前の枠の残骸**で、そのまま出すと嘘になる。
 * 使用率とリセット時刻はペアで落とす（片方だけ残すと表示が壊れる）。
 * `resetsAt` が無い/読めない枠は落とさない — 判定不能なだけで、古いとは限らない。
 * 枠が全部落ちても `plan` / `account` は残す（カードは出て、枠行が無いだけになる）。
 */
export function dropExpiredWindows<T extends ClaudeAccountUsage | CodexAccountUsage>(
  usage: T,
  nowMs: number,
  windows: readonly (readonly [string, string])[],
): T {
  const sameTokenResolved = (
    usage as ClaudeAccountUsage & { [CLAUDE_ACCOUNT_FROM_USAGE_TOKEN]?: true }
  )[CLAUDE_ACCOUNT_FROM_USAGE_TOKEN] === true;
  const result: Record<string, unknown> = { ...usage };
  for (const [percentKey, resetsKey] of windows) {
    const iso = result[resetsKey];
    if (typeof iso !== "string") continue;
    const resetsAtMs = Date.parse(iso);
    if (!Number.isFinite(resetsAtMs) || resetsAtMs > nowMs) continue;
    delete result[percentKey];
    delete result[resetsKey];
  }
  if (sameTokenResolved) {
    Object.defineProperty(result, CLAUDE_ACCOUNT_FROM_USAGE_TOKEN, { value: true });
  }
  return result as T;
}

/**
 * `PlanUsage`（OAuth 使用量 API）を wire の `ClaudeAccountUsage` へ写す（純ロジック, TESTABLE）。
 * 全枠が null（= 何も読めなかった）なら null を返し、呼び出し側で claudeError へ落とす。
 */
export function toClaudeAccountUsage(
  plan: {
    fiveHourUtilization: number | null;
    fiveHourResetsAt: string | null;
    sevenDayUtilization: number | null;
    sevenDayResetsAt: string | null;
    sevenDayFableUtilization: number | null;
    sevenDayFableResetsAt: string | null;
    /** credentials 由来の契約種別（無くても使用量は表示できるので optional）。 */
    subscriptionType?: string | null;
    rateLimitTier?: string | null;
    /** 使用量取得に成功した同じ OAuth token のマスク済みアカウント。 */
    account?: string | null;
    extraUsage?: ClaudeExtraUsage;
    limitResets?: ClaudeLimitReset[];
  } | null,
): ClaudeAccountUsage | null {
  if (plan === null) return null;
  const usage: ClaudeAccountUsage = {
    ...(plan.fiveHourUtilization !== null && { fiveHourPercent: plan.fiveHourUtilization }),
    ...(plan.fiveHourResetsAt !== null && { fiveHourResetsAt: plan.fiveHourResetsAt }),
    ...(plan.sevenDayUtilization !== null && { sevenDayPercent: plan.sevenDayUtilization }),
    ...(plan.sevenDayResetsAt !== null && { sevenDayResetsAt: plan.sevenDayResetsAt }),
    // premium = 上位モデルの週次枠（PlanUsage の sevenDayFable*）。
    ...(plan.sevenDayFableUtilization !== null && { premiumPercent: plan.sevenDayFableUtilization }),
    ...(plan.sevenDayFableResetsAt !== null && { premiumResetsAt: plan.sevenDayFableResetsAt }),
    ...(plan.extraUsage !== undefined ? { extraUsage: plan.extraUsage } : {}),
    // プランバッジ用の生値（credentials 由来。アクセストークンは決して載せない）。
    ...(plan.subscriptionType ? { plan: plan.subscriptionType } : {}),
    ...(plan.rateLimitTier ? { rateLimitTier: plan.rateLimitTier } : {}),
    ...(plan.account ? { account: plan.account } : {}),
    ...(plan.limitResets !== undefined ? { limitResets: plan.limitResets } : {}),
  };
  // undefined は旧provider/fixture（auth status fallback可）、null は同tokenで解決不能
  // （別認証源のアカウントを誤表示しないため fallback 不可）。
  if (plan.account !== undefined) {
    Object.defineProperty(usage, CLAUDE_ACCOUNT_FROM_USAGE_TOKEN, { value: true });
  }
  if (
    usage.fiveHourPercent === undefined &&
    usage.sevenDayPercent === undefined &&
    usage.premiumPercent === undefined && usage.extraUsage === undefined
  ) {
    return null;
  }
  return usage;
}
