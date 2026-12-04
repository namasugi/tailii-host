// agyDoctor.ts
// Antigravity CLI（agy）の利用可否・版を検出する。
// 注意（docs/agy-backend.md 3.4 節）: ログインのトークンファイルの中身は絶対に読まない・抽出しない。
// バイナリ有無と `agy --version` の出力のみを短いタイムアウト付きで調べる。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DoctorCheck } from "../commands/doctor.js";
import { findCommand } from "../commands/doctor.js";
import { defaultInjectedPath } from "../commands/launch.js";
import { execFileActive } from "../shared/execActive.js";

export const DEFAULT_AGY_DOCTOR_TIMEOUT_MS = 2_000;

export interface AgyAvailability {
  available: boolean;
  executablePath: string | null;
  version?: string;
  detail: string;
}

export interface DetectAgyAvailabilityOptions {
  envPath?: string;
  homeDir?: string;
  /** true のとき `~/.gemini/antigravity-cli` 不在ならプロセスを起動せず即 false を返す（テスト隔離用）。 */
  requireDataDir?: boolean;
  timeoutMs?: number;
  findExecutable?: (envPath: string) => string | null;
  probeVersion?: (executablePath: string, envPath: string, timeoutMs: number) => Promise<string | null>;
}

/** `agy --version` 出力の 1 行目から版文字列を抽出する（例: `"agy 1.5.16"` → `"1.5.16"`）。 */
export function extractAgyVersion(rawOutput: string | null | undefined): string | undefined {
  if (typeof rawOutput !== "string") return undefined;
  const firstLine = rawOutput.split(/\r?\n/u)[0]?.trim() ?? "";
  if (firstLine.length === 0) return undefined;
  const semver = /\d+(?:\.\d+)+/u.exec(firstLine);
  if (semver !== null) return semver[0];
  return firstLine;
}

function defaultHomeDir(): string {
  const envHome = process.env["HOME"];
  return envHome !== undefined && envHome.length > 0 ? envHome : os.homedir();
}

/** agy の診断と使用量取得で、非対話シェルでも同じ実行環境を使う。 */
export function agyCliExecOptions(envPath: string, timeout: number) {
  return {
    cwd: defaultHomeDir(),
    timeout,
    maxBuffer: 64 * 1024,
    env: {
      ...process.env,
      PATH: [envPath, process.env["PATH"] ?? ""].filter(Boolean).join(":"),
    },
  };
}

function defaultProbeAgyVersion(
  executablePath: string,
  envPath: string,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFileActive(
      executablePath,
      ["--version"],
      agyCliExecOptions(envPath, timeoutMs),
      (error, stdout, stderr) => {
        if (error) {
          resolve(null);
          return;
        }
        const combined = String(stdout).trim() || String(stderr).trim();
        const firstLine = combined.split(/\r?\n/u)[0]?.trim() ?? "";
        resolve(firstLine.length > 0 ? firstLine : null);
      },
    );
  });
}

/**
 * Antigravity CLI（`agy`）の利用可否とバージョンを検出する（未導入・失敗でも throw しない）。
 * 3.4 節に従い、トークン・資格情報ファイルは一切読み取らない。
 */
export async function detectAgyAvailability(
  options: DetectAgyAvailabilityOptions = {},
): Promise<AgyAvailability> {
  const envPath = options.envPath ?? defaultInjectedPath();
  const homeDir = options.homeDir ?? defaultHomeDir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_DOCTOR_TIMEOUT_MS;

  if (
    options.requireDataDir === true &&
    options.findExecutable === undefined &&
    options.probeVersion === undefined
  ) {
    const dataDir = path.join(homeDir, ".gemini", "antigravity-cli");
    if (!fs.existsSync(dataDir)) {
      return {
        available: false,
        executablePath: null,
        detail: "未導入（Antigravity 会話を使う場合のみ必要）",
      };
    }
  }

  let executablePath: string | null = null;
  try {
    executablePath = options.findExecutable !== undefined
      ? options.findExecutable(envPath)
      : findCommand("agy", envPath);
  } catch {
    executablePath = null;
  }

  if (executablePath === null || executablePath.length === 0) {
    return {
      available: false,
      executablePath: null,
      detail: "未導入（Antigravity 会話を使う場合のみ必要）",
    };
  }

  let rawVersion: string | null = null;
  try {
    rawVersion = options.probeVersion !== undefined
      ? await options.probeVersion(executablePath, envPath, timeoutMs)
      : await defaultProbeAgyVersion(executablePath, envPath, timeoutMs);
  } catch {
    rawVersion = null;
  }

  const version = extractAgyVersion(rawVersion);
  return {
    available: true,
    executablePath,
    ...(version !== undefined ? { version } : {}),
    detail: version !== undefined
      ? `${version} · ${executablePath}`
      : `バージョン確認に失敗 · ${executablePath}`,
  };
}

/** `tailii doctor` 用の Antigravity CLI 検査行（任意項目）。 */
export function agyDoctorCheck(availability: AgyAvailability): DoctorCheck {
  return {
    id: "agy",
    label: "Antigravity CLI(agy・任意)",
    ok: availability.available,
    required: false,
    detail: availability.detail,
  };
}
