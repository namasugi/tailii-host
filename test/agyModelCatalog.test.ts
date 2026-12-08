import { describe, expect, test, vi } from "vitest";
import {
  AGY_DRAFT_MODELS_ERROR,
  AGY_DRAFT_MODELS_LOGIN_REQUIRED,
  AGY_DRAFT_MODELS_UNAVAILABLE,
  cachedAgyDraftModelsProvider,
  draftOptionsFromConfig,
  fetchAgyDraftModels,
  parseAgyModelsOutput,
  removeProbeConversation,
} from "../src/agy/agyModelCatalog.js";

const available = { available: true, executablePath: "/usr/local/bin/agy", detail: "" };
/** 本物の agy を起動しない（ACP で取れなかった扱い）。 */
const noProbe = async () => null;

const acpConfig = {
  model: {
    id: "model", currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
  },
  thoughtLevel: null,
  mode: {
    id: "mode", currentValue: "default",
    options: [
      { value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" }, { value: "plan", name: "Plan" },
    ],
  },
  currentModelId: "gemini-4-neon-high",
  availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
} as any;

describe("agy のモデル一覧（下書き用）", () => {
  test("`agy models` の行を id と表示名に分け、制御文字・重複・id らしくない行を捨てる", () => {
    const stdout = [
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "\u001b[2Kclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gpt-oss-120b-medium",
      "",
    ].join("\n");
    expect(parseAgyModelsOutput(stdout)).toEqual([
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
      { modelId: "gpt-oss-120b-medium", name: "gpt-oss-120b-medium" },
    ]);
  });

  test("CLI を `models` で呼び、失敗・未ログイン・未導入をそれぞれの文で返す", async () => {
    const exec = vi.fn(async () => ({ stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n", stderr: "" }));
    await expect(fetchAgyDraftModels(available, { exec: exec as any, envPath: "/bin", probe: noProbe })).resolves.toEqual({
      models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
    });
    expect(exec).toHaveBeenCalledWith("/usr/local/bin/agy", ["models"], expect.objectContaining({ killSignal: "SIGKILL" }));

    const login = vi.fn(async () => { throw Object.assign(new Error("exit 1"), { stdout: "", stderr: "Authentication required" }); });
    await expect(fetchAgyDraftModels(available, { exec: login as any, probe: noProbe })).resolves.toEqual({ error: AGY_DRAFT_MODELS_LOGIN_REQUIRED });

    const empty = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await expect(fetchAgyDraftModels(available, { exec: empty as any, probe: noProbe })).resolves.toEqual({ error: AGY_DRAFT_MODELS_ERROR });

    await expect(fetchAgyDraftModels({ available: false, executablePath: null, detail: "" })).resolves.toEqual({
      error: AGY_DRAFT_MODELS_UNAVAILABLE,
    });
  });

  test("ACP で取れたら、開いた会話と同じ規則でモデル・モード（auto を含む）と既定値を返し、`agy models` は呼ばない", async () => {
    const exec = vi.fn(async () => ({ stdout: "x\tX\n", stderr: "" }));
    await expect(fetchAgyDraftModels(available, { exec: exec as any, probe: async () => acpConfig })).resolves.toEqual({
      models: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
      currentModelId: "gemini-4-neon",
      modes: [
        { modeId: "default", name: "Default" }, { modeId: "accept-edits", name: "Accept edits" },
        { modeId: "auto", name: "Auto" }, { modeId: "plan", name: "Plan" },
      ],
      currentModeId: "default",
    });
    expect(exec).not.toHaveBeenCalled();

    // ACP で失敗したら `agy models` でモデルだけ返す。
    const fallback = vi.fn(async () => ({ stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n", stderr: "" }));
    await expect(fetchAgyDraftModels(available, {
      exec: fallback as any, probe: async () => { throw new Error("acp failed"); },
    })).resolves.toEqual({ models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }] });
  });

  test("一覧を取るために作った会話は、その id だけを消す（id らしくない値では何もしない）", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await removeProbeConversation("/usr/local/bin/agy", "5611ba04-e5b5-446c-a075-fbb1b88936b0", "/bin", exec as any);
    expect(exec).toHaveBeenCalledWith(
      "/usr/local/bin/agy",
      ["conversations", "clean", "--yes", "5611ba04-e5b5-446c-a075-fbb1b88936b0"],
      expect.objectContaining({ killSignal: "SIGKILL" }),
    );
    exec.mockClear();
    await removeProbeConversation("/usr/local/bin/agy", "--older-than", "/bin", exec as any);
    await removeProbeConversation("/usr/local/bin/agy", "a b", "/bin", exec as any);
    expect(exec).not.toHaveBeenCalled();
    // 消せなくても投げない。
    const failing = vi.fn(async () => { throw new Error("clean failed"); });
    await expect(removeProbeConversation("/usr/local/bin/agy", "abc-1", "/bin", failing as any)).resolves.toBeUndefined();
  });

  test("設定のモデルの選択肢が無いときは availableModels と currentModelId を使う", () => {
    expect(draftOptionsFromConfig({ ...acpConfig, model: null, mode: null })).toEqual({
      models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
      currentModelId: "gemini-4-neon-high",
    });
  });

  test("thought_level と availableModels からモデルごとの対応工数と既定工数を組む", () => {
    const configWithEffort = {
      model: {
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      thoughtLevel: {
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
      mode: null,
      currentModelId: "gemini-4-neon-high",
      availableModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
        { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
        { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
      hasConfigOptions: true,
    };
    expect(draftOptionsFromConfig(configWithEffort)).toEqual({
      models: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
        { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", supportedEfforts: ["low", "medium", "high"] },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
      currentModelId: "gemini-4-neon",
      currentEffort: "high",
    });
  });

  test("取れた一覧は期限まで使い回し、同時の要求は 1 回にまとめ、失敗は覚えない", async () => {
    let now = 0;
    const results = [
      { error: "failed" },
      { models: [{ modelId: "a", name: "A" }] },
      { models: [{ modelId: "b", name: "B" }] },
    ];
    const fetch = vi.fn(async () => results.shift()!);
    const provider = cachedAgyDraftModelsProvider(fetch, () => now, 1_000);

    await expect(provider()).resolves.toEqual({ error: "failed" });
    const [first, second] = await Promise.all([provider(), provider()]);
    expect(first).toEqual({ models: [{ modelId: "a", name: "A" }] });
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(2);

    now = 999;
    await expect(provider()).resolves.toEqual({ models: [{ modelId: "a", name: "A" }] });
    now = 1_000;
    await expect(provider()).resolves.toEqual({ models: [{ modelId: "b", name: "B" }] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
