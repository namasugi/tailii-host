// setup.test.ts — setup サブコマンドの単体テスト
// Swift 版 PairingPayloadEmitTests（--emit-payload の byte 形状 fidelity）+ 鍵/authorized_keys ロジックの移植。
//
// 契約: --emit-payload の JSON は protocol/pairing-payload-v{1,2}.json と byte 一致
// （sortedKeys・prettyPrinted・`/`→`\/`）。実 ~/.tailii/~/.ssh には触れず一時 dir を注入。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  detectLanIP,
  emitPayloadJSON,
  encodePairingPayload,
  ensureKeypair,
  locateQuicGatewayBinary,
  registerAuthorizedKey,
  registerPairedDevice,
  runSetupCommand,
} from "../src/commands/setup.js";
import * as taskWakeService from "../src/services/taskWakeService.js";
import { readHostNotices } from "../src/shared/hostNotices.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tailii-${prefix}-`));
}

/** golden の REDACTED プレースホルダ鍵（実鍵を repo に持ち込まないための固定値）。 */
const REDACTED_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nREDACTED-POC-KEY-DO-NOT-USE\n-----END OPENSSH PRIVATE KEY-----\n";

describe("setup が QUIC ゲートウェイを探す", () => {
  it("既定の解決は PATH 上のものを先に拾わず、host と同じ版を取りに行く", async () => {
    const pathDir = tempDir("gwpath");
    fs.writeFileSync(path.join(pathDir, "tailii-quic-gw"), "#!/bin/sh\n", { mode: 0o755 });
    const fetched: string[] = [];
    const located = await locateQuicGatewayBinary({
      env: { PATH: pathDir },
      // cargo ビルドのある開発機でも結果が変わらないよう、探すパッケージルートを空のフォルダにする。
      resolveOptions: { packageRoot: tempDir("gwroot"), version: "1.2.3" },
      fetch: async (version) => (fetched.push(version), "/fetched/tailii-quic-gw"),
      prune: () => undefined,
      platform: "darwin",
      version: "1.2.3",
      out: () => undefined,
    });
    expect(fetched).toEqual(["1.2.3"]);
    expect(located).toBe("/fetched/tailii-quic-gw");
  });

  it("取れなければ、既定では PATH 上のものを使う", async () => {
    const pathDir = tempDir("gwpath");
    const onPath = path.join(pathDir, "tailii-quic-gw");
    fs.writeFileSync(onPath, "#!/bin/sh\n", { mode: 0o755 });
    const located = await locateQuicGatewayBinary({
      env: { PATH: pathDir },
      resolveOptions: { packageRoot: tempDir("gwroot"), version: "1.2.3" },
      fetch: async () => { throw new Error("offline"); },
      platform: "darwin",
      version: "1.2.3",
      out: () => undefined,
      err: () => undefined,
    });
    expect(located).toBe(onPath);
  });

  it("取得した後の掃除には、残す版として host の版を渡す", async () => {
    const pruned: string[][] = [];
    await locateQuicGatewayBinary({
      resolve: () => null,
      fetch: async () => "/fetched",
      prune: (keep) => pruned.push([...keep]),
      platform: "darwin",
      version: "1.2.3",
      out: () => undefined,
    });
    expect(pruned).toEqual([["1.2.3"]]);
  });

  it("手元にあれば取りに行かない", async () => {
    const fetched: string[] = [];
    const located = await locateQuicGatewayBinary({
      resolve: () => "/local/tailii-quic-gw",
      fetch: async (version) => (fetched.push(version), "/fetched"),
      platform: "darwin",
      version: "1.2.3",
    });
    expect(located).toBe("/local/tailii-quic-gw");
    expect(fetched).toEqual([]);
  });

  it("手元に無ければ host と同じ版を取ってきて、ほかの版を掃除する", async () => {
    const out: string[] = [];
    const pruned: string[][] = [];
    const located = await locateQuicGatewayBinary({
      resolve: () => null,
      fetch: async (version) => `/fetched/${version}/tailii-quic-gw`,
      prune: (keep) => pruned.push([...keep]),
      platform: "darwin",
      version: "1.2.3",
      out: (line) => out.push(line),
    });
    expect(located).toBe("/fetched/1.2.3/tailii-quic-gw");
    expect(pruned).toEqual([["1.2.3"]]);
    expect(out.join("")).toMatch(/@tailii\/quic-gw-darwin-(arm64|x64)@1\.2\.3 を取得します/);
  });

  it("取れなければ理由を出し、設置済みのものがあればそれを使うと知らせる", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const located = await locateQuicGatewayBinary({
      resolve: () => null,
      resolveOrInstalled: () => "/home/.tailii/bin/tailii-quic-gw",
      fetch: async () => { throw new Error("GET … → HTTP 404"); },
      platform: "darwin",
      version: "1.2.3",
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(located).toBe("/home/.tailii/bin/tailii-quic-gw");
    expect(err.join("")).toContain("QUIC ゲートウェイを取得できませんでした: GET … → HTTP 404");
    expect(out.at(-1)).toBe("QUIC ゲートウェイ: 手元のものを使います（/home/.tailii/bin/tailii-quic-gw）。\n");
  });

  it("取れず設置済みも無ければ null（SSH のみで続ける）", async () => {
    const located = await locateQuicGatewayBinary({
      resolve: () => null,
      resolveOrInstalled: () => null,
      fetch: async () => { throw new Error("offline"); },
      platform: "darwin",
      version: "1.2.3",
      out: () => undefined,
      err: () => undefined,
    });
    expect(located).toBeNull();
  });

  it("macOS 以外では取りに行かない", async () => {
    const fetched: string[] = [];
    const located = await locateQuicGatewayBinary({
      resolve: () => null,
      resolveOrInstalled: () => null,
      fetch: async (version) => (fetched.push(version), "/fetched"),
      platform: "linux",
      version: "1.2.3",
    });
    expect(located).toBeNull();
    expect(fetched).toEqual([]);
  });
});

describe("setup --task-wake", () => {
  it.each([["--task-wake", "--emit-payload"], ["--emit-payload", "--task-wake"]])(
    "排他的なオプション %s %s を引数の順序にかかわらず拒否する", async (...args) => {
      const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(await runSetupCommand(args)).toBe(64);
        expect(log).toHaveBeenCalledWith("使い方: tailii setup --task-wake\n");
      } finally { log.mockRestore(); }
    },
  );

  it("手動シムは保ち、起床対応が確認できた場合だけジョブを設置する", async () => {
    const home = tempDir("task-wake-shim");
    const shim = path.join(home, ".local/bin/tailii-host");
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    vi.stubEnv("HOME", home);
    const install = vi.spyOn(taskWakeService, "installTaskWakeService").mockResolvedValue("launchd");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const old = "#!/bin/sh\nexit 64\n";
      fs.writeFileSync(shim, old, { mode: 0o755 });
      expect(await runSetupCommand(["--task-wake"])).toBe(1);
      expect(install).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("hub-wake に対応していません"));
      expect(fs.readFileSync(shim, "utf8")).toBe(old);

      const compatible = '#!/bin/sh\n[ "$*" = "hub-wake --check" ] || exit 64\nprintf "tailii-hub-wake-v1\\n"\n';
      fs.writeFileSync(shim, compatible);
      expect(await runSetupCommand(["--task-wake"])).toBe(0);
      expect(install).toHaveBeenCalledOnce();
      expect(fs.readFileSync(shim, "utf8")).toBe(compatible);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      install.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// MARK: - encodePairingPayload（golden と byte 一致）

describe("encodePairingPayload", () => {
  it("v1 が golden pairing-payload-v1.json と byte 一致する", () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, "protocol", "pairing-payload-v1.json"), "utf8");
    const encoded = encodePairingPayload({
      host: "192.168.1.2",
      port: 22,
      user: "alice",
      key: REDACTED_KEY,
    });
    // golden はファイル末尾に改行あり。encode は本体のみを返すため "\n" を付けて比較する。
    expect(encoded + "\n").toBe(golden);
  });

  it("v2 が golden pairing-payload-v2.json と byte 一致する（`/`→`\\/` エスケープ込み）", () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, "protocol", "pairing-payload-v2.json"), "utf8");
    const encoded = encodePairingPayload({
      host: "192.168.1.2",
      port: 22,
      user: "alice",
      key: REDACTED_KEY,
      sessionName: "work",
      sessionCwd: "/Users/alice/proj",
    });
    expect(encoded + "\n").toBe(golden);
    // sessionCwd が sortedKeys 形式で `\/` エスケープされている。
    expect(encoded).toContain('"sessionCwd" : "\\/Users\\/alice\\/proj"');
  });

  it("v2 で session-cwd 未指定なら sessionCwd を JSON から省略する", () => {
    const encoded = encodePairingPayload({
      host: "h",
      port: 22,
      user: "u",
      key: "k",
      sessionName: "work",
    });
    const obj = JSON.parse(encoded);
    expect(obj.v).toBe(2);
    expect(obj.sessionName).toBe("work");
    expect(Object.keys(obj).sort()).toEqual(["host", "key", "port", "sessionName", "user", "v"]);
  });

  it("v3 が golden pairing-payload-v3.json と byte 一致する（quic 3点セット + `/`エスケープ）", () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, "protocol", "pairing-payload-v3.json"), "utf8");
    const encoded = encodePairingPayload({
      host: "192.168.1.2",
      port: 22,
      user: "alice",
      key: REDACTED_KEY,
      sessionName: "work",
      sessionCwd: "/Users/alice/proj",
      quic: {
        port: 46853,
        pin: "m5nX2gT9m0hZ8bK1fJc3vR7wQp4sU6yD0aE/LkNhOiA=",
        token: "dGFpbGlpLXF1aWMtdG9rZW4tcGxhY2Vob2xkZXItMDE=",
      },
    });
    expect(encoded + "\n").toBe(golden);
    // pin 内の `/` も `\/` にエスケープされる（Swift JSONEncoder パリティ）。
    expect(encoded).toContain('"quicPin" : "m5nX2gT9m0hZ8bK1fJc3vR7wQp4sU6yD0aE\\/LkNhOiA="');
  });

  it("v3 は session 無しでも成立する（quic だけで v=3）", () => {
    const encoded = encodePairingPayload({
      host: "h",
      port: 22,
      user: "u",
      key: "k",
      quic: { port: 46853, pin: "PIN", token: "TOKEN" },
    });
    const obj = JSON.parse(encoded);
    expect(obj.v).toBe(3);
    expect(obj.quicPort).toBe(46853);
    expect(obj.sessionName).toBeUndefined();
    expect(Object.keys(obj).sort()).toEqual([
      "host", "key", "port", "quicPin", "quicPort", "quicToken", "user", "v",
    ]);
  });

  it("v4（key なし）が golden pairing-payload-v4.json と byte 一致する", () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, "protocol", "pairing-payload-v4.json"), "utf8");
    const encoded = encodePairingPayload({
      host: "192.168.1.2",
      port: 22,
      user: "alice",
      sessionName: "work",
      sessionCwd: "/Users/alice/proj",
      quic: {
        port: 46853,
        pin: "m5nX2gT9m0hZ8bK1fJc3vR7wQp4sU6yD0aE/LkNhOiA=",
        token: "dGFpbGlpLXF1aWMtdG9rZW4tcGxhY2Vob2xkZXItMDE=",
      },
    });
    expect(encoded + "\n").toBe(golden);
    expect(encoded).not.toContain('"key"');
  });

  it("key 省略なら session/quic の有無に関わらず常に v4 で key を含まない", () => {
    const plain = JSON.parse(encodePairingPayload({ host: "h", port: 22, user: "u" }));
    expect(plain.v).toBe(4);
    expect(Object.keys(plain).sort()).toEqual(["host", "port", "user", "v"]);
    const withSession = JSON.parse(encodePairingPayload({ host: "h", port: 22, user: "u", sessionName: "s" }));
    expect(withSession.v).toBe(4);
    expect(withSession.sessionName).toBe("s");
    expect(withSession.key).toBeUndefined();
  });

  it("quic 未指定なら従来どおり v1/v2 のまま（後方互換）", () => {
    expect(JSON.parse(encodePairingPayload({ host: "h", port: 22, user: "u", key: "k" })).v).toBe(1);
    expect(
      JSON.parse(encodePairingPayload({ host: "h", port: 22, user: "u", key: "k", sessionName: "s" })).v,
    ).toBe(2);
  });

  it("秘密鍵内の `/` も `\\/` にエスケープする（Swift JSONEncoder パリティ）", () => {
    const encoded = encodePairingPayload({ host: "h", port: 22, user: "u", key: "a/b+c" });
    expect(encoded).toContain('"key" : "a\\/b+c"');
    // JSON として復号すると元に戻る。
    expect(JSON.parse(encoded).key).toBe("a/b+c");
  });
});

// MARK: - emitPayloadJSON（副作用なし）

describe("emitPayloadJSON", () => {
  it("既存の秘密鍵があれば読み込んで payload に載せる", () => {
    const base = tempDir("emit");
    fs.writeFileSync(path.join(base, "poc_id_ed25519"), REDACTED_KEY);
    const json = emitPayloadJSON({ base, username: "alice", lanIP: "192.168.1.2" });
    const obj = JSON.parse(json);
    expect(obj.v).toBe(1);
    expect(obj.key).toBe(REDACTED_KEY);
    expect(obj.host).toBe("192.168.1.2");
    expect(obj.user).toBe("alice");
    expect(obj.port).toBe(22);
  });

  it("鍵が無ければ擬似値で継続する（形状検査目的）", () => {
    const json = emitPayloadJSON({ base: tempDir("emit"), username: "u", lanIP: "1.2.3.4" });
    expect(JSON.parse(json).key).toBe("<no-private-key-emit-payload-mode>");
  });

  it("--session/--session-cwd 相当で v2 を発行する", () => {
    const base = tempDir("emit");
    fs.writeFileSync(path.join(base, "poc_id_ed25519"), REDACTED_KEY);
    const json = emitPayloadJSON({
      base,
      username: "alice",
      lanIP: "192.168.1.2",
      sessionName: "work",
      sessionCwd: "/Users/alice/proj",
    });
    const obj = JSON.parse(json);
    expect(obj.v).toBe(2);
    expect(obj.sessionName).toBe("work");
    expect(obj.sessionCwd).toBe("/Users/alice/proj");
  });
});

// MARK: - registerAuthorizedKey

describe("registerAuthorizedKey", () => {
  const PUB = "ssh-ed25519 AAAAC3Nza...key TailiiPoC";

  it("空の authorized_keys に追加する（0600）", () => {
    const sshDir = tempDir("ssh");
    expect(registerAuthorizedKey(sshDir, PUB)).toBe("added");
    const authKeys = path.join(sshDir, "authorized_keys");
    expect(fs.readFileSync(authKeys, "utf8")).toBe(PUB + "\n");
    expect(fs.statSync(authKeys).mode & 0o777).toBe(0o600);
  });

  it("既に登録済みなら二重登録しない（冪等）", () => {
    const sshDir = tempDir("ssh");
    registerAuthorizedKey(sshDir, PUB);
    expect(registerAuthorizedKey(sshDir, PUB)).toBe("already-present");
    expect(fs.readFileSync(path.join(sshDir, "authorized_keys"), "utf8")).toBe(PUB + "\n");
  });

  it("既存内容の末尾に改行が無くても壊さず追記する", () => {
    const sshDir = tempDir("ssh");
    const authKeys = path.join(sshDir, "authorized_keys");
    fs.writeFileSync(authKeys, "ssh-rsa EXISTING other@host"); // 末尾改行なし
    expect(registerAuthorizedKey(sshDir, PUB)).toBe("added");
    expect(fs.readFileSync(authKeys, "utf8")).toBe("ssh-rsa EXISTING other@host\n" + PUB + "\n");
  });
});

it("新しい端末鍵の登録だけを、鍵の指紋で記録する", () => {
  const home = tempDir("paired-device");
  const keyBlob = "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const key = `ssh-ed25519 ${keyBlob} Tailii`;
  expect(registerPairedDevice(home, key)).toBe("added");
  expect(registerPairedDevice(home, key)).toBe("already-present");
  const entries = readHostNotices(home);
  expect(entries).toMatchObject([{ kind: "device_registered", subject: expect.stringMatching(/^SHA256:[\w+/]{43}$/) }]);
  expect(entries[0]?.subject).not.toContain(keyBlob);
});

// MARK: - ensureKeypair（keygen 注入）

describe("ensureKeypair", () => {
  /** ssh-keygen を回避するダミー keygen（keyPath と keyPath.pub にダミー鍵を書く）。 */
  function fakeKeygen(keyPath: string): void {
    fs.writeFileSync(keyPath, REDACTED_KEY);
    fs.writeFileSync(`${keyPath}.pub`, "ssh-ed25519 AAAAFAKE TailiiPoC\n");
  }

  it("鍵が無ければ生成し、PEM と公開鍵行を返す", () => {
    const base = tempDir("keys");
    const result = ensureKeypair(base, fakeKeygen);
    expect(result.status).toBe("generated");
    expect(result.privateKeyPem).toBe(REDACTED_KEY);
    expect(result.publicKeyLine).toBe("ssh-ed25519 AAAAFAKE TailiiPoC"); // trim 済み
    expect(fs.existsSync(path.join(base, "poc_id_ed25519"))).toBe(true);
  });

  it("鍵が既存なら再利用して keygen を呼ばない", () => {
    const base = tempDir("keys");
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, "poc_id_ed25519"), REDACTED_KEY);
    fs.writeFileSync(path.join(base, "poc_id_ed25519.pub"), "ssh-ed25519 REUSED TailiiPoC\n");
    let called = false;
    const result = ensureKeypair(base, () => {
      called = true;
    });
    expect(called).toBe(false);
    expect(result.status).toBe("reused");
    expect(result.publicKeyLine).toBe("ssh-ed25519 REUSED TailiiPoC");
  });
});

// MARK: - detectLanIP

describe("detectLanIP", () => {
  it("en0 の非内部 IPv4 を優先する", () => {
    const ip = detectLanIP({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as os.NetworkInterfaceInfo],
      en0: [{ address: "192.168.1.20", family: "IPv4", internal: false } as os.NetworkInterfaceInfo],
      en1: [{ address: "10.0.0.5", family: "IPv4", internal: false } as os.NetworkInterfaceInfo],
    });
    expect(ip).toBe("192.168.1.20");
  });

  it("en0/en1 が無ければ最初の非内部 IPv4 を返す", () => {
    const ip = detectLanIP({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as os.NetworkInterfaceInfo],
      utun3: [{ address: "172.16.4.9", family: "IPv4", internal: false } as os.NetworkInterfaceInfo],
    });
    expect(ip).toBe("172.16.4.9");
  });

  it("非内部 IPv4 が無ければ空文字", () => {
    expect(
      detectLanIP({
        lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as os.NetworkInterfaceInfo],
      }),
    ).toBe("");
  });
});
