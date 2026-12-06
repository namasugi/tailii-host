import { describe, expect, test, vi } from "vitest";
import {
  AGY_DRAFT_MODELS_ERROR,
  AGY_DRAFT_MODELS_LOGIN_REQUIRED,
  AGY_DRAFT_MODELS_UNAVAILABLE,
  cachedAgyDraftModelsProvider,
  fetchAgyDraftModels,
  parseAgyModelsOutput,
} from "../src/agy/agyModelCatalog.js";

const available = { available: true, executablePath: "/usr/local/bin/agy", detail: "" };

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
    await expect(fetchAgyDraftModels(available, { exec: exec as any, envPath: "/bin" })).resolves.toEqual({
      models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
    });
    expect(exec).toHaveBeenCalledWith("/usr/local/bin/agy", ["models"], expect.objectContaining({ killSignal: "SIGKILL" }));

    const login = vi.fn(async () => { throw Object.assign(new Error("exit 1"), { stdout: "", stderr: "Authentication required" }); });
    await expect(fetchAgyDraftModels(available, { exec: login as any })).resolves.toEqual({ error: AGY_DRAFT_MODELS_LOGIN_REQUIRED });

    const empty = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await expect(fetchAgyDraftModels(available, { exec: empty as any })).resolves.toEqual({ error: AGY_DRAFT_MODELS_ERROR });

    await expect(fetchAgyDraftModels({ available: false, executablePath: null, detail: "" })).resolves.toEqual({
      error: AGY_DRAFT_MODELS_UNAVAILABLE,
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
