// quicGatewayPrebuilt.ts — QUIC ゲートウェイの配布物を npm registry から取ってくる
//
// ゲートウェイ（`@tailii/quic-gw-darwin-{arm64,x64}`）は tailii-host の依存に入れない。
// 使うのはアプリとつなぐホストだけなので、`tailii setup` と自己更新が、必要になった
// ときに host と同じ版のものを取りに行く。Web クライアントだけのホストは取らない。
//
// 置き場所は `~/.tailii/quic-gw-prebuilt/<版>-darwin-<arch>/tailii-quic-gw`。launchd が起動する
// 実体はここから `~/.tailii/bin` へ写したもの（services/quicGateway.ts）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { downloadTarball, extractTarball, fetchVersionMeta, verifyTarball } from "../shared/npmRegistry.js";

const BINARY_NAME = "tailii-quic-gw";

/** 取ってきた配布物の置き場所（この下だけを所有・掃除する）。 */
export function quicGatewayPrebuiltRoot(): string {
  return path.join(os.homedir(), ".tailii", "quic-gw-prebuilt");
}

/** npm の版の形（x.y.z と x.y.z-pre）。区切り文字を含まないので、置き場所の外は指せない。 */
function isPackageVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version);
}

function normalizedArch(arch: string = os.arch()): "arm64" | "x64" {
  return arch === "arm64" ? "arm64" : "x64";
}

/** 版と CPU ごとのフォルダ名。ホームを別の CPU の Mac へ移しても、合わないものを使わない。 */
function prebuiltDirName(version: string, arch?: string): string {
  if (!isPackageVersion(version)) throw new Error(`QUIC ゲートウェイの版が不正です: ${version}`);
  return `${version}-darwin-${normalizedArch(arch)}`;
}

/** 指定した版の配布物のパス。まだ取っていなくてもパスは返す。 */
export function quicGatewayPrebuiltPath(version: string, arch?: string): string {
  return path.join(quicGatewayPrebuiltRoot(), prebuiltDirName(version, arch), BINARY_NAME);
}

/** この CPU 向けの配布パッケージ名。 */
export function quicGatewayPrebuiltPackage(arch?: string): string {
  return `@tailii/quic-gw-darwin-${normalizedArch(arch)}`;
}

export interface FetchQuicGatewayOptions {
  /** テスト用。省略時は実行中の OS と CPU。 */
  platform?: NodeJS.Platform;
  arch?: string;
}

/**
 * 指定した版のゲートウェイを取ってきて、置いたパスを返す。取得済みなら通信しない。
 * 配布は macOS だけ。registry の integrity と合わなければ置かない。
 */
export async function fetchQuicGatewayPrebuilt(
  version: string,
  options: FetchQuicGatewayOptions = {},
): Promise<string> {
  if ((options.platform ?? process.platform) !== "darwin") {
    throw new Error("QUIC ゲートウェイの配布物は macOS 向けだけです");
  }
  const dest = quicGatewayPrebuiltPath(version, options.arch);
  if (isRegularFile(dest)) {
    // これから使うものを、同時に走る別プロセスの掃除が「古い」と見て消さないようにする。
    touch(path.dirname(dest));
    return dest;
  }

  const name = quicGatewayPrebuiltPackage(options.arch);
  const meta = await fetchVersionMeta(name, version);
  const tarball = await downloadTarball(meta.dist.tarball);
  const verification = verifyTarball(tarball, { integrity: meta.dist.integrity, shasum: meta.dist.shasum });
  if (!verification.ok) throw new Error(`${name}@${version} の検証失敗: ${verification.detail}`);

  const root = quicGatewayPrebuiltRoot();
  fs.mkdirSync(root, { recursive: true });
  const staging = fs.mkdtempSync(path.join(root, ".fetch-"));
  try {
    const tgzPath = path.join(staging, "package.tgz");
    fs.writeFileSync(tgzPath, tarball);
    await extractTarball(tgzPath, staging);
    const extracted = path.join(staging, "package", "bin", BINARY_NAME);
    // リンクや特殊ファイルは受け取らない。途中のフォルダがリンクのものも受け取らない
    //（展開先の外にある設置済みのバイナリなどを、取ってきたものとして扱わない）。
    if (!isRegularFile(extracted) || !isUnlinkedPath(staging, extracted)) {
      throw new Error(`${name}@${version} に bin/${BINARY_NAME} がありません`);
    }
    fs.chmodSync(extracted, 0o755);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(extracted, dest);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return dest;
}

/** これより新しいものは、ほかのプロセスが取得中・取得直後かもしれないので消さない。 */
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * `keepVersions` の版（この CPU 向け）以外の、古い配布物と作業フォルダを消す。
 * 片付けなので、失敗しても呼び出し側の処理は止めない。
 */
export function pruneQuicGatewayPrebuilts(keepVersions: readonly string[], arch?: string): void {
  try {
    const root = quicGatewayPrebuiltRoot();
    const keep = new Set(keepVersions.filter(isPackageVersion).map((version) => prebuiltDirName(version, arch)));
    for (const entry of fs.readdirSync(root)) {
      if (keep.has(entry)) continue;
      const target = path.join(root, entry);
      if (Date.now() - fs.lstatSync(target).mtimeMs <= PRUNE_MIN_AGE_MS) continue;
      fs.rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // 置き場所がまだ無い・途中で消えた。次の機会にまた片付ける。
  }
}

function touch(target: string): void {
  try {
    const now = new Date();
    fs.utimesSync(target, now, now);
  } catch {
    // 掃除から守るための印。付けられなくても取得済みのものは使える。
  }
}

function isRegularFile(target: string): boolean {
  try {
    return fs.lstatSync(target).isFile();
  } catch {
    return false;
  }
}

/** `target` までの道のりにリンクが無く、実体が `base` の中の同じ場所にあるか。 */
function isUnlinkedPath(base: string, target: string): boolean {
  try {
    return fs.realpathSync(target) === path.join(fs.realpathSync(base), path.relative(base, target));
  } catch {
    return false;
  }
}
