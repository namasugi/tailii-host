// 新しい会話（下書き）で選べる agy のモデル・モードの一覧を、会話を作らずに取る。
//
// まず ACP で `session/new` だけを行い（発言しない）、開いた会話と同じ規則でモデル・モードの一覧と既定値を
// 返す（docs/agy-backend.md 4.4 節）。`session/new` は発言しなくても空の会話を agy の保存先に残すので、
// 終えたらその id だけを `agy conversations clean --yes <id>` で消す。取れなければ `agy models` で
// モデルの一覧だけを返す。

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import type { AgyModeInfo, AgyModelInfo } from "../protocol/messages.js";
import { defaultInjectedPath } from "../commands/launch.js";
import { execFileActiveAsync } from "../shared/execActive.js";
import { AcpClient } from "./acpClient.js";
import { agyCliExecOptions, type AgyAvailability } from "./agyDoctor.js";
import { deriveAgyModelSupportedEfforts, normalizeSessionResponse, type AgyConfigState } from "./agyEvents.js";

export const AGY_DRAFT_MODELS_ERROR = "Antigravity のモデル一覧を取得できませんでした。";
export const AGY_DRAFT_MODELS_LOGIN_REQUIRED =
  "Antigravity にログインしていません。ホストの端末で agy を起動してログインしてください。";
export const AGY_DRAFT_MODELS_UNAVAILABLE = "このホストでは Antigravity を使えません。";

const AGY_MODELS_TIMEOUT_MS = 15_000;
/** 一覧は agy の更新でしか変わらないので、取れたものは 10 分使い回す。 */
const AGY_MODELS_CACHE_MS = 10 * 60 * 1000;

export interface AgyDraftOptions {
  models: AgyModelInfo[];
  /** 新しい会話の既定のモデル（Antigravity の設定のモデル）。 */
  currentModelId?: string;
  /** 新しい会話の既定の工数（Antigravity の設定の thought_level）。 */
  currentEffort?: string;
  modes?: AgyModeInfo[];
  /** 新しい会話の既定のモード。 */
  currentModeId?: string;
}
export type AgyDraftModelsResult = AgyDraftOptions | { error: string };
export type AgyDraftModelsProvider = () => Promise<AgyDraftModelsResult>;
/** ACP で `session/new` だけを行い、正規化した設定を返す。取れなければ null。 */
export type AgyDraftConfigProbe = (availability: AgyAvailability, envPath: string) => Promise<AgyConfigState | null>;

interface FetchAgyDraftModelsOptions {
  envPath?: string;
  exec?: typeof execFileActiveAsync;
  probe?: AgyDraftConfigProbe;
}

export async function fetchAgyDraftModels(
  availability: AgyAvailability | null,
  options: FetchAgyDraftModelsOptions = {},
): Promise<AgyDraftModelsResult> {
  if (availability === null || !availability.available || !availability.executablePath) {
    return { error: AGY_DRAFT_MODELS_UNAVAILABLE };
  }
  const envPath = options.envPath ?? defaultInjectedPath();
  try {
    const config = await (options.probe ?? probeAgyDraftConfig)(availability, envPath);
    if (config !== null) {
      const draft = draftOptionsFromConfig(config);
      if (draft.models.length > 0) return draft;
    }
  } catch {
    // `agy models` へ切り替える。
  }
  return fetchAgyModelsCommand(availability.executablePath, envPath, options.exec ?? execFileActiveAsync);
}

/** 開いた会話と同じ規則（`AgyTurnController.listModels` / `listModes` / `currentModelId` / `currentEffort` / `currentModeId`）で一覧を組む。 */
export function draftOptionsFromConfig(config: AgyConfigState): AgyDraftOptions {
  const models: AgyModelInfo[] = config.model && config.model.options.length > 0
    ? config.model.options.map((opt) => {
        const supportedEfforts = deriveAgyModelSupportedEfforts(config, opt.value);
        return {
          modelId: opt.value,
          name: opt.name,
          ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
        };
      })
    : config.availableModels.map((m) => ({ modelId: m.modelId, name: m.name }));
  const currentModelId = nonEmpty(config.model?.currentValue) ?? nonEmpty(config.currentModelId);
  const currentEffort = nonEmpty(config.thoughtLevel?.currentValue);
  const modes: AgyModeInfo[] = (config.mode?.options ?? []).map((opt) => ({ modeId: opt.value, name: opt.name }));
  const currentModeId = nonEmpty(config.mode?.currentValue);
  return {
    models,
    ...(currentModelId !== undefined ? { currentModelId } : {}),
    ...(currentEffort !== undefined ? { currentEffort } : {}),
    ...(modes.length > 0 ? { modes } : {}),
    ...(currentModeId !== undefined ? { currentModeId } : {}),
  };
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * `agy acp` を起動し、`initialize` と `session/new` だけを行って終える。作られた空の会話は、
 * プロセスを終えた後にその id だけを消す（消せなくても一覧は返す）。
 */
export async function probeAgyDraftConfig(
  availability: AgyAvailability,
  envPath: string,
  spawn: typeof nodeSpawn = nodeSpawn,
  exec: typeof execFileActiveAsync = execFileActiveAsync,
): Promise<AgyConfigState | null> {
  if (!availability.executablePath) return null;
  const home = os.homedir();
  const execOptions = agyCliExecOptions(envPath, AGY_MODELS_TIMEOUT_MS);
  let child: ChildProcess | null = null;
  let client: AcpClient | null = null;
  const hardLimit = setTimeout(() => child?.kill("SIGKILL"), AGY_MODELS_TIMEOUT_MS);
  let createdSessionId: string | null = null;
  try {
    child = spawn(availability.executablePath, ["acp"], { cwd: home, env: execOptions.env, stdio: ["pipe", "pipe", "ignore"] });
    if (!child.stdout || !child.stdin) return null;
    child.on("error", () => client?.close(new Error("agy acp failed to start")));
    child.on("exit", () => client?.close(new Error("agy acp exited")));
    client = new AcpClient({ input: child.stdout, output: child.stdin, defaultTimeoutMs: AGY_MODELS_TIMEOUT_MS });
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tailii", version: "draft-options" },
    });
    const result = await client.request("session/new", { cwd: home, mcpServers: [] });
    const metadata = normalizeSessionResponse(result);
    if (metadata.sessionId.length > 0) createdSessionId = metadata.sessionId;
    return metadata.config;
  } finally {
    clearTimeout(hardLimit);
    client?.close();
    if (child !== null) await stopChild(child);
    if (createdSessionId !== null) await removeProbeConversation(availability.executablePath, createdSessionId, envPath, exec);
  }
}

/** 会話を消す前に、ACP のプロセスが終わるのを待つ（開いたままだと消せないことがある）。 */
function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

/** 一覧を取るために作った空の会話を、その id だけ消す。失敗しても一覧の取得は失敗にしない。 */
export async function removeProbeConversation(
  executablePath: string,
  sessionId: string,
  envPath: string,
  exec: typeof execFileActiveAsync = execFileActiveAsync,
): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/u.test(sessionId)) return;
  try {
    await exec(executablePath, ["conversations", "clean", "--yes", sessionId], {
      ...agyCliExecOptions(envPath, AGY_MODELS_TIMEOUT_MS),
      hardLimitMs: AGY_MODELS_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch {
    // 空の会話が 1 つ残るだけ。
  }
}

async function fetchAgyModelsCommand(
  executablePath: string,
  envPath: string,
  exec: typeof execFileActiveAsync,
): Promise<AgyDraftModelsResult> {
  let stdout: unknown;
  let stderr: unknown;
  let failed = false;
  try {
    ({ stdout, stderr } = await exec(
      executablePath,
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
  let cached: { options: AgyDraftOptions; at: number } | null = null;
  let inFlight: Promise<AgyDraftModelsResult> | null = null;
  return async () => {
    if (cached !== null && now() - cached.at < ttlMs) return cached.options;
    if (inFlight !== null) return inFlight;
    inFlight = fetch().then((result) => {
      if ("models" in result) cached = { options: result, at: now() };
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
