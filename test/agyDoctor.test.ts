// agyDoctor.test.ts — H3: agy CLI 検出・tailii doctor 項目のテスト（実プロセス非起動）

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  agyDoctorCheck,
  detectAgyAvailability,
  extractAgyVersion,
} from "../src/agy/agyDoctor.js";
import { collectDoctorChecks } from "../src/commands/doctor.js";
import { makeTempDir } from "./helpers.js";

afterEach(() => vi.unstubAllEnvs());

describe("H3: agyDetector / doctor", () => {
  test("extractAgyVersion は agy --version 出力からセマンティックバージョンを抽出する", () => {
    expect(extractAgyVersion("agy 1.5.16\n")).toBe("1.5.16");
    expect(extractAgyVersion("1.5.16")).toBe("1.5.16");
    expect(extractAgyVersion("Antigravity CLI v2.0.1-beta.3 (darwin)")).toBe("2.0.1");
    expect(extractAgyVersion("dev-build")).toBe("dev-build");
    expect(extractAgyVersion("")).toBeUndefined();
    expect(extractAgyVersion(null)).toBeUndefined();
    expect(extractAgyVersion(undefined)).toBeUndefined();
  });

  test("requireDataDir=true で ~/.gemini/antigravity-cli 不在なら実バイナリ探索や起動をせず false を返す", async () => {
    const emptyHome = makeTempDir("agy-doctor-empty-home");
    const result = await detectAgyAvailability({
      homeDir: emptyHome,
      envPath: "/usr/local/bin:/usr/bin",
      requireDataDir: true,
    });
    expect(result).toEqual({
      available: false,
      executablePath: null,
      detail: "未導入（Antigravity 会話を使う場合のみ必要）",
    });
  });

  test("探す場所を渡さなければ、会話を始めるときと同じく、ホスト自身の PATH も探す", async () => {
    vi.stubEnv("PATH", "/opt/tools/bin:/usr/bin");
    let searched = "";
    await detectAgyAvailability({
      homeDir: makeTempDir("agy-doctor-path"),
      findExecutable: (envPath) => {
        searched = envPath;
        return null;
      },
    });
    expect(searched.split(":")).toContain("/opt/tools/bin");
  });

  test("実行ファイルが見つからない場合は available=false を返す", async () => {
    const emptyHome = makeTempDir("agy-doctor-nobin");
    const result = await detectAgyAvailability({
      homeDir: emptyHome,
      envPath: "/empty/bin",
      findExecutable: () => null,
    });
    expect(result.available).toBe(false);
    expect(result.executablePath).toBeNull();
    expect(result.version).toBeUndefined();
  });

  test("実行ファイルがあり版が取れる場合は available=true と version を返す", async () => {
    const home = makeTempDir("agy-doctor-ok");
    const probeVersion = vi.fn(async () => "agy 1.5.16");
    const result = await detectAgyAvailability({
      homeDir: home,
      envPath: "/custom/bin",
      findExecutable: () => "/custom/bin/agy",
      probeVersion,
    });
    expect(probeVersion).toHaveBeenCalledWith("/custom/bin/agy", "/custom/bin", 2_000);
    expect(result).toEqual({
      available: true,
      executablePath: "/custom/bin/agy",
      version: "1.5.16",
      detail: "1.5.16 · /custom/bin/agy",
    });
  });

  test("agy --version が失敗しても実行ファイルがあれば available=true（version 省略）とする", async () => {
    const result = await detectAgyAvailability({
      findExecutable: () => "/custom/bin/agy",
      probeVersion: async () => null,
    });
    expect(result).toEqual({
      available: true,
      executablePath: "/custom/bin/agy",
      detail: "バージョン確認に失敗 · /custom/bin/agy",
    });
  });

  test("agyDoctorCheck は optional（required: false）で状態を整形する", () => {
    const missing = agyDoctorCheck({
      available: false,
      executablePath: null,
      detail: "未導入（Antigravity 会話を使う場合のみ必要）",
    });
    expect(missing).toEqual({
      id: "agy",
      label: "Antigravity CLI(agy・任意)",
      ok: false,
      required: false,
      detail: "未導入（Antigravity 会話を使う場合のみ必要）",
    });

    const okCheck = agyDoctorCheck({
      available: true,
      executablePath: "/custom/bin/agy",
      version: "1.5.16",
      detail: "1.5.16 · /custom/bin/agy",
    });
    expect(okCheck).toEqual({
      id: "agy",
      label: "Antigravity CLI(agy・任意)",
      ok: true,
      required: false,
      detail: "1.5.16 · /custom/bin/agy",
    });
  });

  test("collectDoctorChecks は agy 項目を required: false で含める（プローブ注入で実プロセス非起動）", async () => {
    const binDir = makeTempDir("agy-doctor-collect-bin");
    const checks = await collectDoctorChecks(binDir, {
      agyAvailability: async () => ({
        available: false,
        executablePath: null,
        detail: "未導入（Antigravity 会話を使う場合のみ必要）",
      }),
    });
    const agyCheck = checks.find((c) => c.id === "agy");
    expect(agyCheck).toBeDefined();
    expect(agyCheck?.required).toBe(false);
    expect(agyCheck?.ok).toBe(false);
    // トークン関連ファイルを読みに行くディレクトリを勝手に作らないことも確認
    expect(fs.existsSync(path.join(binDir, ".gemini"))).toBe(false);
  });
});
