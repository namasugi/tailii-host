import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  AGY_ACCOUNT_USAGE_ERROR,
  AGY_ACCOUNT_USAGE_LOGIN_REQUIRED,
  fetchAgyAccountUsage,
  parseAgyAccountUsage,
} from "../src/agy/agyUsage.js";

const fixture = readFileSync(new URL("./fixtures/agy/v1.5.23/usage.json", import.meta.url), "utf8");
const now = () => Date.parse("2026-12-05T01:00:00Z");
const available = { available: true, executablePath: "/fixture/bin/agy", detail: "" };

describe("Antigravity のアカウント使用量", () => {
  it("公式 CLI の JSON からモデルグループの順序と表示名を保って使用率を返す", async () => {
    const exec = vi.fn(async () => ({ stdout: fixture, stderr: "" }));
    const readTier = vi.fn(() => ({ id: "g1-pro-tier", name: "Google AI Pro" }));
    const result = await fetchAgyAccountUsage(available, { exec, now, readTier, envPath: "/fixture/bin" });
    expect(readTier).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      available.executablePath,
      ["-p", "/usage", "--output-format", "json"],
      expect.objectContaining({
        timeout: 15_000,
        hardLimitMs: 15_000,
        env: expect.objectContaining({ PATH: expect.stringMatching(/^\/fixture\/bin(?::|$)/u) }),
      }),
    );
    expect(result).toEqual({ value: { plan: "Google AI Pro", planId: "g1-pro-tier", groups: [
      {
        id: "gemini",
        name: "Gemini Models",
        models: "Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
        fiveHourPercent: 0,
        fiveHourResetsAt: "2026-12-05T01:45:40Z",
        weeklyPercent: 26,
        weeklyResetsAt: "2026-12-09T10:11:06Z",
      },
      {
        id: "third_party",
        name: "Claude and GPT models",
        models: "Claude Opus 5.5, Claude Sonnet 5.5",
        fiveHourPercent: 0,
        weeklyPercent: 0,
      },
    ] } });
  });

  it.each([
    ["記録がない", () => null],
    ["読み込みが失敗する", () => { throw new Error("read failed"); }],
  ])("プランの%s場合は使用量だけ返す", async (_reason, readTier) => {
    const exec = vi.fn(async () => ({ stdout: fixture, stderr: "" }));
    expect(await fetchAgyAccountUsage(available, { exec, now, readTier })).toEqual({
      value: parseAgyAccountUsage(JSON.parse(fixture), now()),
    });
  });

  it("使えないと判定された場合は使用量用のプロセスを起動しない", async () => {
    const exec = vi.fn();
    expect(await fetchAgyAccountUsage({ ...available, available: false }, { exec })).toBeNull();
    expect(await fetchAgyAccountUsage(null, { exec })).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(["stdout", "stderr"])("%s のログイン要求を専用エラーにする", async (stream) => {
    const exec = vi.fn(async () => {
      throw { [stream]: "Authentication required", code: 1 };
    });
    const readTier = vi.fn();
    expect(await fetchAgyAccountUsage(available, { exec, readTier })).toEqual({ error: AGY_ACCOUNT_USAGE_LOGIN_REQUIRED });
    expect(readTier).not.toHaveBeenCalled();
  });

  it.each([
    ["非 JSON", async () => ({ stdout: "invalid JSON", stderr: "" })],
    ["失敗ステータス", async () => ({ stdout: fixture.replace('"SUCCESS"', '"FAILURE"'), stderr: "" })],
    ["非ゼロ終了", async () => { throw { stdout: fixture, code: 1 }; }],
    ["時間切れ", async () => { throw { stdout: fixture, killed: true, signal: "SIGTERM" }; }],
  ])("%s は汎用エラーにする", async (_label, exec) => {
    const readTier = vi.fn();
    expect(await fetchAgyAccountUsage(available, { exec, readTier })).toEqual({ error: AGY_ACCOUNT_USAGE_ERROR });
    expect(readTier).not.toHaveBeenCalled();
  });

  it("認識する時間枠だけを残し、リセット済みの枠と空グループを除く", () => {
    const parsed = parseAgyAccountUsage({
      status: "SUCCESS",
      command: { data: { groups: [
        { name: "Expired", buckets: [
          { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-05T01:00:00Z" },
        ] },
        { name: " New Model ", description: "Group description", buckets: [
          { id: "future-5h", window: "5h", remaining_fraction: 3, reset_time: "invalid" },
          { id: "future-weekly", window: "weekly", remaining_fraction: -0.1 },
          { id: "future-daily", window: "daily", remaining_fraction: 0.5 },
        ] },
      ] } },
    }, now());
    expect(parsed).toEqual({ groups: [{ id: "other", name: " New Model ", fiveHourPercent: 0, weeklyPercent: 100 }] });
  });
});
