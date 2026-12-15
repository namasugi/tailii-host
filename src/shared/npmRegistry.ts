// npmRegistry.ts — npm registry から tarball を取って確かめる最小の道具
//
// npm を呼ばずに、registry のメタデータと tarball を直接取る。使うのは
// host の自己更新（commands/selfUpdate.ts）と、QUIC ゲートウェイの取得
// （services/quicGatewayPrebuilt.ts）。

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { execFileActive } from "./execActive.js";

/** npm registry のベース URL（`TAILII_NPM_REGISTRY` でミラー/テスト差し替え可）。 */
export function registryBase(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["TAILII_NPM_REGISTRY"];
  return override !== undefined && override !== "" ? override.replace(/\/$/, "") : "https://registry.npmjs.org";
}

export interface VersionMeta {
  version: string;
  dist: { tarball: string; integrity?: string; shasum?: string };
  engines?: { node?: string };
  dependencies?: Record<string, string>;
}

async function fetchJSON(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
  });
  if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`);
  return response.json();
}

function packageURL(name: string): string {
  return `${registryBase()}/${encodeURIComponent(name).replace("%2F", "/")}`;
}

export async function fetchVersionMeta(name: string, version: string): Promise<VersionMeta> {
  const raw = (await fetchJSON(`${packageURL(name)}/${version}`, 30_000)) as Partial<VersionMeta> | null;
  if (raw === null || typeof raw !== "object" || raw.dist?.tarball === undefined) {
    throw new Error(`${name}@${version} の registry メタデータが不正です`);
  }
  return raw as VersionMeta;
}

/** packument からバージョン一覧を取る（range 解決用・corgi 形式で軽量に）。 */
export async function fetchVersionList(name: string): Promise<string[]> {
  const raw = (await fetchJSON(packageURL(name), 30_000)) as { versions?: Record<string, unknown> } | null;
  if (raw === null || typeof raw !== "object" || raw.versions === undefined) {
    throw new Error(`${name} の packument が不正です`);
  }
  return Object.keys(raw.versions);
}

export async function downloadTarball(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function tarBinary(): string {
  return fs.existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar";
}

/** npm tarball（gzip, ルート package/）を destDir へ展開する。 */
export async function extractTarball(tgzPath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    execFileActive(tarBinary(), ["-xzf", tgzPath, "-C", destDir], { timeout: 120_000 }, (error) => {
      if (error) reject(new Error(`tar 展開失敗: ${String(error)}`));
      else resolve();
    });
  });
}

/** SRI sha512 を計算する（npm dist.integrity と同形式）。 */
export function sriSha512(data: Buffer): string {
  return "sha512-" + crypto.createHash("sha512").update(data).digest("base64");
}

/** SRI（sha512-…）または旧 shasum（sha1 hex）で tarball を検証する。 */
export function verifyTarball(
  data: Buffer,
  expected: { integrity?: string; shasum?: string },
): { ok: boolean; detail: string } {
  if (expected.integrity !== undefined) {
    const actual = sriSha512(data);
    if (expected.integrity.startsWith("sha512-")) {
      return actual === expected.integrity
        ? { ok: true, detail: "sha512" }
        : { ok: false, detail: `integrity 不一致 expected=${expected.integrity} actual=${actual}` };
    }
    // sha512 以外の SRI は検証不能として shasum へフォールバックする。
  }
  if (expected.shasum !== undefined) {
    const actual = crypto.createHash("sha1").update(data).digest("hex");
    return actual === expected.shasum
      ? { ok: true, detail: "sha1" }
      : { ok: false, detail: `shasum 不一致 expected=${expected.shasum} actual=${actual}` };
  }
  return { ok: false, detail: "registry に検証可能なハッシュがありません" };
}
