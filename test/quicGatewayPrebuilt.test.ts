// quicGatewayPrebuilt.test.ts — QUIC ゲートウェイの配布物を registry から取ってくる処理
//
// 実物の registry には触れない。手元の HTTP サーバーを registry の代わりにして、
// 取得・検証・配置・掃除と、解決順に入ることを確かめる。

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  quicGatewayInstalledBinaryPath,
  resolveLocalQuicGatewayBinary,
  resolveQuicGatewayBinary,
  resolveQuicGatewayBinaryOrInstalled,
} from "../src/services/quicGateway.js";
import {
  fetchQuicGatewayPrebuilt,
  pruneQuicGatewayPrebuilts,
  quicGatewayPrebuiltPackage,
  quicGatewayPrebuiltPath,
  quicGatewayPrebuiltRoot,
} from "../src/services/quicGatewayPrebuilt.js";
import { sriSha512 } from "../src/shared/npmRegistry.js";

const VERSION = "9.9.1";
const BINARY = "#!/bin/sh\necho fake-gateway\n";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tailii-${prefix}-`));
}

/** npm の tarball と同じ形（ルートが package/）の .tgz を作る。 */
function packTarball(prepare: (packageDir: string) => void): Buffer {
  const dir = tempDir("gwpack");
  const packageDir = path.join(dir, "package");
  fs.mkdirSync(packageDir);
  prepare(packageDir);
  const tgz = path.join(dir, "package.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", dir, "package"]);
  return fs.readFileSync(tgz);
}

function gatewayTarball(): Buffer {
  return packTarball((packageDir) => {
    fs.mkdirSync(path.join(packageDir, "bin"));
    fs.writeFileSync(path.join(packageDir, "bin", "tailii-quic-gw"), BINARY, { mode: 0o644 });
  });
}

interface FakeRegistry {
  requests: string[];
  close: () => Promise<void>;
}

/** `arch` 向けのパッケージの `VERSION` だけを返す registry。 */
async function startRegistry(arch: string, tarball: Buffer, integrity: string): Promise<FakeRegistry> {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const url = decodeURIComponent(request.url ?? "");
    requests.push(url);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (url === `/@tailii/quic-gw-darwin-${arch}/${VERSION}`) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ version: VERSION, dist: { tarball: `${base}/gateway.tgz`, integrity } }));
    } else if (url === "/gateway.tgz") {
      response.end(tarball);
    } else {
      response.statusCode = 404;
      response.end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env["TAILII_NPM_REGISTRY"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return {
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("QUIC ゲートウェイの配布物の取得", () => {
  let registry: FakeRegistry | undefined;
  let previousRegistry: string | undefined;

  beforeEach(() => {
    previousRegistry = process.env["TAILII_NPM_REGISTRY"];
    fs.rmSync(quicGatewayPrebuiltRoot(), { recursive: true, force: true });
  });

  afterEach(async () => {
    await registry?.close();
    registry = undefined;
    if (previousRegistry === undefined) delete process.env["TAILII_NPM_REGISTRY"];
    else process.env["TAILII_NPM_REGISTRY"] = previousRegistry;
    fs.rmSync(quicGatewayPrebuiltRoot(), { recursive: true, force: true });
  });

  it("CPU に合うパッケージを選ぶ", () => {
    expect(quicGatewayPrebuiltPackage("arm64")).toBe("@tailii/quic-gw-darwin-arm64");
    expect(quicGatewayPrebuiltPackage("x64")).toBe("@tailii/quic-gw-darwin-x64");
  });

  it("取ってきて検証し、実行できる形で版ごとの場所へ置く。2 回目は通信しない", async () => {
    const tarball = gatewayTarball();
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    const placed = await fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" });

    expect(placed).toBe(
      path.join(os.homedir(), ".tailii", "quic-gw-prebuilt", `${VERSION}-darwin-arm64`, "tailii-quic-gw"),
    );
    expect(fs.readFileSync(placed, "utf8")).toBe(BINARY);
    expect(fs.statSync(placed).mode & 0o111).toBe(0o111);
    // 作業フォルダを残さない。
    expect(fs.readdirSync(quicGatewayPrebuiltRoot())).toEqual([`${VERSION}-darwin-arm64`]);

    const requestsAfterFirst = registry.requests.length;
    expect(await fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" })).toBe(placed);
    expect(registry.requests.length).toBe(requestsAfterFirst);
  });

  it("x64 のホストは x64 のパッケージを取る", async () => {
    const tarball = gatewayTarball();
    registry = await startRegistry("x64", tarball, sriSha512(tarball));

    const placed = await fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "x64" });

    expect(registry.requests[0]).toBe(`/@tailii/quic-gw-darwin-x64/${VERSION}`);
    // 置き場所も CPU ごと。arm64 向けの場所には置かない。
    expect(placed).toBe(quicGatewayPrebuiltPath(VERSION, "x64"));
    expect(fs.existsSync(quicGatewayPrebuiltPath(VERSION, "arm64"))).toBe(false);
  });

  it("registry の integrity と合わない tarball は置かない", async () => {
    const tarball = gatewayTarball();
    registry = await startRegistry("arm64", tarball, sriSha512(Buffer.from("別の中身")));

    await expect(fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" })).rejects.toThrow(/検証失敗/);

    expect(fs.existsSync(quicGatewayPrebuiltPath(VERSION, "arm64"))).toBe(false);
  });

  it("bin/tailii-quic-gw が無い tarball は置かず、作業フォルダも残さない", async () => {
    const tarball = packTarball((packageDir) => fs.writeFileSync(path.join(packageDir, "README.md"), "x"));
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    await expect(fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" })).rejects.toThrow(/bin\/tailii-quic-gw/);

    expect(fs.readdirSync(quicGatewayPrebuiltRoot())).toEqual([]);
  });

  it("バイナリの場所がリンクになっている tarball は受け取らない", async () => {
    const outside = path.join(tempDir("gwoutside"), "payload");
    fs.writeFileSync(outside, BINARY, { mode: 0o755 });
    const tarball = packTarball((packageDir) => {
      fs.mkdirSync(path.join(packageDir, "bin"));
      fs.symlinkSync(outside, path.join(packageDir, "bin", "tailii-quic-gw"));
    });
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    await expect(fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" })).rejects.toThrow(/bin\/tailii-quic-gw/);

    expect(fs.existsSync(quicGatewayPrebuiltPath(VERSION, "arm64"))).toBe(false);
  });

  it("途中のフォルダがリンクになっている tarball は受け取らず、リンク先のファイルにも触れない", async () => {
    // package/bin が展開先の外のフォルダを指す。そこには本物のファイルがある（設置済みのバイナリに当たる）。
    const outsideDir = tempDir("gwoutside");
    const outside = path.join(outsideDir, "tailii-quic-gw");
    fs.writeFileSync(outside, BINARY, { mode: 0o600 });
    const tarball = packTarball((packageDir) => fs.symlinkSync(outsideDir, path.join(packageDir, "bin")));
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    await expect(fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" })).rejects.toThrow(/bin\/tailii-quic-gw/);

    expect(fs.existsSync(quicGatewayPrebuiltPath(VERSION, "arm64"))).toBe(false);
    // 外のファイルは移されず、権限も変わらない。
    expect(fs.statSync(outside).mode & 0o777).toBe(0o600);
  });

  it("registry に無い版は失敗する", async () => {
    const tarball = gatewayTarball();
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    await expect(fetchQuicGatewayPrebuilt("9.9.2", { platform: "darwin", arch: "arm64" })).rejects.toThrow(/HTTP 404/);
  });

  it("macOS 以外では通信せずに断る", async () => {
    const tarball = gatewayTarball();
    registry = await startRegistry("arm64", tarball, sriSha512(tarball));

    await expect(fetchQuicGatewayPrebuilt(VERSION, { platform: "linux", arch: "arm64" })).rejects.toThrow(/macOS/);

    expect(registry.requests).toEqual([]);
  });

  it("npm の版の形でないものは、置き場所の外を指さないよう断る", async () => {
    await expect(fetchQuicGatewayPrebuilt("../../bin", { platform: "darwin" })).rejects.toThrow(/版が不正/);
    expect(() => quicGatewayPrebuiltPath("1.2.3/../../x")).toThrow(/版が不正/);
    expect(() => quicGatewayPrebuiltPath("")).toThrow(/版が不正/);
    // プレリリースの版は受ける（区切り文字を含まないので 1 つのフォルダ名になる）。
    expect(quicGatewayPrebuiltPath("1.2.3-beta.1", "arm64")).toBe(
      path.join(quicGatewayPrebuiltRoot(), "1.2.3-beta.1-darwin-arm64", "tailii-quic-gw"),
    );
  });

  describe("掃除", () => {
    function place(dirName: string, ageHours: number): string {
      const dir = path.join(quicGatewayPrebuiltRoot(), dirName);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "tailii-quic-gw"), BINARY);
      const when = new Date(Date.now() - ageHours * 60 * 60 * 1000);
      fs.utimesSync(dir, when, when);
      return dir;
    }

    it("残す版以外の古いものを消す。新しいものは、ほかのプロセスが取得中かもしれないので消さない", () => {
      place(`${VERSION}-darwin-arm64`, 48);
      place("9.9.0-darwin-arm64", 2);
      place("9.9.2-darwin-arm64", 0);
      place(`${VERSION}-darwin-x64`, 2);
      place(".fetch-old", 2);
      place(".fetch-active", 0);

      pruneQuicGatewayPrebuilts([VERSION], "arm64");

      expect(fs.readdirSync(quicGatewayPrebuiltRoot()).sort()).toEqual(
        [".fetch-active", "9.9.2-darwin-arm64", `${VERSION}-darwin-arm64`].sort(),
      );
    });

    it("取得済みのものを使うと決めた版は、古くても直後の掃除で消えない", async () => {
      const dir = place(`${VERSION}-darwin-arm64`, 48);

      // 取得済みなので通信しない（registry は立てていない）。
      const placed = await fetchQuicGatewayPrebuilt(VERSION, { platform: "darwin", arch: "arm64" });
      // 同時に走る別のプロセスが、自分の版だけを残して掃除する。
      pruneQuicGatewayPrebuilts(["9.9.9"], "arm64");

      expect(placed).toBe(path.join(dir, "tailii-quic-gw"));
      expect(fs.existsSync(placed)).toBe(true);
    });

    it("置き場所がまだ無くても何もしない", () => {
      expect(() => pruneQuicGatewayPrebuilts([VERSION])).not.toThrow();
    });
  });

  describe("解決順", () => {
    // cargo ビルドのある開発機でも結果が変わらないよう、探すパッケージルートを空のフォルダにする。
    const noCargo = (version: string | null) => ({ packageRoot: tempDir("gwroot"), version });

    function placePrebuilt(version: string, arch?: string): string {
      const placed = quicGatewayPrebuiltPath(version, arch);
      fs.mkdirSync(path.dirname(placed), { recursive: true });
      fs.writeFileSync(placed, BINARY, { mode: 0o755 });
      return placed;
    }

    function pathWithGateway(): { dir: string; binary: string } {
      const dir = tempDir("gwpath");
      const binary = path.join(dir, "tailii-quic-gw");
      fs.writeFileSync(binary, BINARY, { mode: 0o755 });
      return { dir, binary };
    }

    it("host と同じ版の取得済みの配布物は、PATH より先に解決される", () => {
      const placed = placePrebuilt(VERSION);
      expect(resolveQuicGatewayBinary({ PATH: pathWithGateway().dir }, noCargo(VERSION))).toBe(placed);
    });

    it("ほかの版の配布物は使わない", () => {
      placePrebuilt("9.9.0");
      expect(resolveQuicGatewayBinary({ PATH: "" }, noCargo(VERSION))).toBeNull();
    });

    it("ほかの CPU 向けの配布物は使わない", () => {
      placePrebuilt(VERSION, os.arch() === "arm64" ? "x64" : "arm64");
      expect(resolveQuicGatewayBinary({ PATH: "" }, noCargo(VERSION))).toBeNull();
    });

    it("cargo ビルドは取得済みの配布物より先（開発機）", () => {
      placePrebuilt(VERSION);
      const root = tempDir("gwroot");
      const built = path.join(root, "quic-gw", "target", "release", "tailii-quic-gw");
      fs.mkdirSync(path.dirname(built), { recursive: true });
      fs.writeFileSync(built, BINARY, { mode: 0o755 });
      expect(resolveQuicGatewayBinary({ PATH: "" }, { packageRoot: root, version: VERSION })).toBe(built);
    });

    it("PATH を除いた解決は PATH 上のものを返さない（setup が古いものを先に拾わない）", () => {
      const onPath = pathWithGateway();
      expect(resolveLocalQuicGatewayBinary({ PATH: onPath.dir }, noCargo(VERSION))).toBeNull();
      expect(resolveQuicGatewayBinary({ PATH: onPath.dir }, noCargo(VERSION))).toBe(onPath.binary);
    });

    it("どこにも無くても、launchd 用に設置済みのものがあればそれを返す", () => {
      const installed = quicGatewayInstalledBinaryPath();
      expect(resolveQuicGatewayBinaryOrInstalled({ PATH: "" }, noCargo(VERSION))).toBeNull();
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, BINARY, { mode: 0o755 });
      try {
        expect(resolveQuicGatewayBinaryOrInstalled({ PATH: "" }, noCargo(VERSION))).toBe(installed);
        // 取得済みの配布物があれば、設置の元としてそちらを返す。
        const placed = placePrebuilt(VERSION);
        expect(resolveQuicGatewayBinaryOrInstalled({ PATH: "" }, noCargo(VERSION))).toBe(placed);
      } finally {
        fs.rmSync(installed, { force: true });
      }
    });
  });
});
