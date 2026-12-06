// 新しい会話（下書き）で選べる agy のモデル一覧を、会話を作らずに `agy models` で取る。
// ACP の一覧（`session/new` の `models`）は会話を作った後でしか取れないため（docs/agy-backend.md 4.4 節）。

import type { AgyModelInfo } from "../protocol/messages.js";
import { defaultInjectedPath } from "../commands/launch.js";
import { execFileActiveAsync } from "../shared/execActive.js";
import { agyCliExecOptions, type AgyAvailability } from "./agyDoctor.js";

export const AGY_DRAFT_MODELS_ERROR = "Antigravity のモデル一覧を取得できませんでした。";
export const AGY_DRAFT_MODELS_LOGIN_REQUIRED =
  "Antigravity にログインしていません。ホストの端末で agy を起動してログインしてください。";
export const AGY_DRAFT_MODELS_UNAVAILABLE = "このホストでは Antigravity を使えません。";

const AGY_MODELS_TIMEOUT_MS = 15_000;
/** 一覧は agy の更新でしか変わらないので、取れたものは 10 分使い回す。 */
const AGY_MODELS_CACHE_MS = 10 * 60 * 1000;

export type AgyDraftModelsResult = { models: AgyModelInfo[] } | { error: string };
export type AgyDraftModelsProvider = () => Promise<AgyDraftModelsResult>;

interface FetchAgyDraftModelsOptions {
  envPath?: string;
  exec?: typeof execFileActiveAsync;
}

export async function fetchAgyDraftModels(
  availability: AgyAvailability | null,
  options: FetchAgyDraftModelsOptions = {},
): Promise<AgyDraftModelsResult> {
  if (availability === null || !availability.available || !availability.executablePath) {
    return { error: AGY_DRAFT_MODELS_UNAVAILABLE };
  }
  const envPath = options.envPath ?? defaultInjectedPath();
  const exec = options.exec ?? execFileActiveAsync;
  let stdout: unknown;
  let stderr: unknown;
  let failed = false;
  try {
    ({ stdout, stderr } = await exec(
      availability.executablePath,
      ["models"],
      {
        ...agyCliExecOptions(envPath, AGY_MODELS_TIMEOUT_MS),
        hardLimitMs: AGY_MODELS_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    ));
  } catch (error) {
    failed = true;
    const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : undefined;
    stdout = record?.["stdout"];
    stderr = record?.["stderr"];
  }
  if ([stdout, stderr].some((output) => typeof output === "string" && /Authentication required/iu.test(output))) {
    return { error: AGY_DRAFT_MODELS_LOGIN_REQUIRED };
  }
  if (!failed && typeof stdout === "string") {
    const models = parseAgyModelsOutput(stdout);
    if (models.length > 0) return { models };
  }
  return { error: AGY_DRAFT_MODELS_ERROR };
}

/**
 * `agy models` の標準出力（1 行 = `<モデルの id>\t<表示名>`）を読む。
 * 進み具合の表示（「Fetching available models...」）は標準エラーに出るが、念のため id らしくない行は捨てる。
 */
export function parseAgyModelsOutput(stdout: string): AgyModelInfo[] {
  const models: AgyModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    // 端末の制御文字（色・カーソル移動）を落とす。
    const line = rawLine.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "").trim();
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    const modelId = (tab >= 0 ? line.slice(0, tab) : line).trim();
    const name = (tab >= 0 ? line.slice(tab + 1) : "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(modelId) || seen.has(modelId)) continue;
    seen.add(modelId);
    models.push({ modelId, name: name.length > 0 ? name : modelId });
  }
  return models;
}

/** 取れた一覧だけを一定時間使い回し、同時の要求は 1 回の実行にまとめる。失敗は覚えない。 */
export function cachedAgyDraftModelsProvider(
  fetch: AgyDraftModelsProvider,
  now: () => number = Date.now,
  ttlMs: number = AGY_MODELS_CACHE_MS,
): AgyDraftModelsProvider {
  let cached: { models: AgyModelInfo[]; at: number } | null = null;
  let inFlight: Promise<AgyDraftModelsResult> | null = null;
  return async () => {
    if (cached !== null && now() - cached.at < ttlMs) return { models: cached.models };
    if (inFlight !== null) return inFlight;
    inFlight = fetch().then((result) => {
      if ("models" in result) cached = { models: result.models, at: now() };
      return result;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

const sharedProviders = new Map<string, AgyDraftModelsProvider>();

/** engine の接続をまたいで、同じ agy の一覧を使い回す。 */
export function sharedAgyDraftModels(availability: AgyAvailability): Promise<AgyDraftModelsResult> {
  const key = availability.executablePath ?? "";
  let provider = sharedProviders.get(key);
  if (provider === undefined) {
    provider = cachedAgyDraftModelsProvider(() => fetchAgyDraftModels(availability));
    sharedProviders.set(key, provider);
  }
  return provider();
}
