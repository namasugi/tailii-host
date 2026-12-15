// webUpdate.test.ts — Web クライアント（tailii-web）の自動更新
//
// 版の判断（純関数）と、見張り役（superviseWeb）の流れを確かめる。Web サーバーは偽の子プロセス、
// 時間は手で進めるタイマーに差し替える。npm と実物の registry には触れない。

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareWebVersions,
  decideWebUpdate,
  parseLatestWebManifest,
  readWebSettings,
  readWebUpdateStatus,
  superviseWeb,
  WEB_RESTART_EXIT_CODE,
  webSettingsPath,
  webUpdateStatusPath,
  writeWebSettings,
  type LatestWebManifest,
  type WebSupervisorConfig,
} from "../src/commands/webUpdate.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tailii-webupdate-"));
}

describe("版の比べ方", () => {
  it("数として比べる（辞書順ではない）", () => {
    expect(compareWebVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareWebVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareWebVersions("0.2.0", "0.3.0")).toBe(-1);
  });

  it("比べられない版は差が無い扱いにする", () => {
    expect(compareWebVersions(null, "1.0.0")).toBe(0);
    expect(compareWebVersions("latest", "1.0.0")).toBe(0);
  });
});

describe("registry の応答の読み取り", () => {
  it("版と、必要なホストの版を取り出す", () => {
    expect(parseLatestWebManifest(JSON.stringify({ name: "tailii-web", version: "0.3.0", tailii: { minHost: "0.27.0" } })))
      .toEqual({ version: "0.3.0", minHost: "0.27.0" });
  });

  it("必要なホストの版が無い・形が違うものは、指定なしとして読む", () => {
    expect(parseLatestWebManifest(JSON.stringify({ version: "0.3.0" }))).toEqual({ version: "0.3.0" });
    expect(parseLatestWebManifest(JSON.stringify({ version: "0.3.0", tailii: { minHost: "new" } }))).toEqual({ version: "0.3.0" });
    expect(parseLatestWebManifest(JSON.stringify({ version: "0.3.0", tailii: "x" }))).toEqual({ version: "0.3.0" });
  });

  it("読めない応答は null", () => {
    expect(parseLatestWebManifest("")).toBeNull();
    expect(parseLatestWebManifest("[]")).toBeNull();
    expect(parseLatestWebManifest(JSON.stringify({ version: "next" }))).toBeNull();
  });
});

describe("入れてよいかの判断", () => {
  const latest = (version: string, minHost?: string): LatestWebManifest => ({ version, ...(minHost ? { minHost } : {}) });

  it("入っている版が最新以上なら何もしない", () => {
    expect(decideWebUpdate({ installedVersion: "0.3.0", latest: latest("0.3.0"), hostVersion: "0.27.0" })).toEqual({ action: "none" });
    expect(decideWebUpdate({ installedVersion: "0.4.0", latest: latest("0.3.0"), hostVersion: "0.27.0" })).toEqual({ action: "none" });
  });

  it("新しい版がホストの版に合えば入れる", () => {
    expect(decideWebUpdate({ installedVersion: "0.2.0", latest: latest("0.3.0", "0.27.0"), hostVersion: "0.27.0" }))
      .toEqual({ action: "update", version: "0.3.0" });
    expect(decideWebUpdate({ installedVersion: "0.2.0", latest: latest("0.3.0"), hostVersion: null }))
      .toEqual({ action: "update", version: "0.3.0" });
  });

  it("ホストが古ければ入れず、必要な版を返す", () => {
    expect(decideWebUpdate({ installedVersion: "0.2.0", latest: latest("0.3.0", "0.28.0"), hostVersion: "0.27.0" }))
      .toEqual({ action: "needsHost", version: "0.3.0", requiredHost: "0.28.0" });
  });

  it("ホストの版が分からないときは、必要な版の指定がある版を入れない", () => {
    expect(decideWebUpdate({ installedVersion: "0.2.0", latest: latest("0.3.0", "0.28.0"), hostVersion: null }))
      .toEqual({ action: "needsHost", version: "0.3.0", requiredHost: "0.28.0" });
  });
});

describe("設定の保存", () => {
  it("無い・壊れているときは自動更新オン", () => {
    const file = webSettingsPath(tempDir());
    expect(readWebSettings(file)).toEqual({ v: 1, autoUpdate: true });
    fs.writeFileSync(file, "{");
    expect(readWebSettings(file)).toEqual({ v: 1, autoUpdate: true });
  });

  it("書いた値を読める。ファイルは本人だけが読める", () => {
    const file = webSettingsPath(tempDir());
    writeWebSettings(file, { v: 1, autoUpdate: false });
    expect(readWebSettings(file)).toEqual({ v: 1, autoUpdate: false });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

// MARK: - 見張り役

class FakeChild extends EventEmitter {
  killed = false;
  exitCode: number | null = null;
  readonly signalsReceived: string[] = [];
  constructor(readonly entryPath: string) { super(); }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalsReceived.push(String(signal));
    return true;
  }
  exit(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

interface Timer { at: number; callback: () => void; cancelled: boolean }

/** 見張り役を、偽の子プロセスと手で進める時間で動かす。 */
function harness(options: {
  installedVersion?: string | null;
  hostVersion?: string | null;
  latest?: () => LatestWebManifest | null;
  stage?: (version: string) => Promise<string>;
  autoUpdate?: boolean;
} = {}) {
  const dir = tempDir();
  const statusPath = webUpdateStatusPath(dir);
  const settingsPath = webSettingsPath(dir);
  if (options.autoUpdate !== undefined) writeWebSettings(settingsPath, { v: 1, autoUpdate: options.autoUpdate });
  let clock = 1_000_000;
  const timers: Timer[] = [];
  const children: FakeChild[] = [];
  const log: string[] = [];
  const events: string[] = [];
  const handlers = new Map<string, () => void>();
  let latest = options.latest ?? (() => null);
  const config: WebSupervisorConfig = {
    entryPath: "/web/0/run.js",
    installedVersion: options.installedVersion === undefined ? "0.2.0" : options.installedVersion,
    hostVersion: options.hostVersion === undefined ? "0.27.0" : options.hostVersion,
    statusPath,
    settingsPath,
    launch: (entryPath) => {
      const child = new FakeChild(entryPath);
      children.push(child);
      events.push(`launch ${entryPath}`);
      return child as unknown as ChildProcess;
    },
    fetchLatest: async () => latest(),
    stage: options.stage ?? (async (version) => (events.push(`stage ${version}`), `/staging/${version}`)),
    swap: (staging) => {
      events.push(`swap ${staging}`);
      return {
        entryPath: `${staging}/run.js`,
        commit: () => void events.push(`commit ${staging}`),
        rollback: () => (events.push(`rollback ${staging}`), "/web/0/run.js"),
      };
    },
    discardStaging: (staging) => void events.push(`discard ${staging}`),
    log: (line) => void log.push(line),
  };
  const done = superviseWeb(config, {
    setTimeout: (callback, ms) => {
      const timer = { at: clock + ms, callback, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => { (handle as Timer).cancelled = true; },
    now: () => clock,
    checkIntervalMs: 60_000,
    settingsPollMs: 1_000,
    probationMs: 15_000,
    signals: {
      on: (signal: string, handler: () => void) => (handlers.set(signal, handler), process),
      off: (signal: string) => (handlers.delete(signal), process),
    } as unknown as Pick<NodeJS.Process, "on" | "off">,
  });
  /** 非同期の続きを流す。 */
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    done, children, events, log, handlers, settle, settingsPath,
    status: () => readWebUpdateStatus(statusPath),
    setLatest: (next: () => LatestWebManifest | null) => { latest = next; },
    /** 時間を進め、期限の来たタイマーを順に動かす。 */
    advance: async (ms: number): Promise<void> => {
      const until = clock + ms;
      for (;;) {
        const due = timers.filter((timer) => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.cancelled = true;
        clock = due.at;
        due.callback();
        await settle();
      }
      clock = until;
      await settle();
    },
  };
}

describe("見張り役", () => {
  it("Web サーバーのふつうの終了コードはそのまま返し、シグナルの受け口を外す", async () => {
    const h = harness();
    await h.settle();
    h.children[0]!.exit(3);
    await expect(h.done).resolves.toBe(3);
    expect(h.handlers.size).toBe(0);
    expect(h.events).toEqual(["launch /web/0/run.js"]);
  });

  it("起動した Web サーバーへ、状態と設定のファイルの場所ではなく中身を先に用意する（最初は current）", async () => {
    const h = harness();
    await h.settle();
    expect(h.status()).toMatchObject({ v: 1, state: "current", installedVersion: "0.2.0", hostVersion: "0.27.0" });
    h.children[0]!.exit(0);
    await h.done;
  });

  it("自動更新がオンなら新しい版を先に取っておき、Web サーバーが入れ替えを頼んだら入れ替えて起動し直す", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0", minHost: "0.27.0" }) });
    await h.settle();
    expect(h.events).toEqual(["launch /web/0/run.js", "stage 0.3.0"]);
    expect(h.status()).toMatchObject({ state: "ready", latestVersion: "0.3.0", installedVersion: "0.2.0" });

    // 動いている間は入れ替えない。
    await h.advance(5_000);
    expect(h.events).not.toContain("swap /staging/0.3.0");

    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    expect(h.events.slice(2)).toEqual(["swap /staging/0.3.0", "launch /staging/0.3.0/run.js"]);
    expect(h.status()).toMatchObject({ state: "current", installedVersion: "0.3.0", updatedFrom: "0.2.0" });
    expect(h.log).toContain("Web クライアントを 0.3.0 に更新しました。");

    // しばらく動いたら、前の版の控えを消して確定する。
    await h.advance(15_000);
    expect(h.events).toContain("commit /staging/0.3.0");

    h.children[1]!.exit(0);
    await expect(h.done).resolves.toBe(0);
  });

  it("自動更新がオフなら取らずに知らせるだけ。画面から頼まれたら、そのとき取って入れ替える", async () => {
    const h = harness({ autoUpdate: false, latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    expect(h.events).toEqual(["launch /web/0/run.js"]);
    expect(h.status()).toMatchObject({ state: "available", latestVersion: "0.3.0" });

    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    expect(h.events.slice(1)).toEqual(["stage 0.3.0", "swap /staging/0.3.0", "launch /staging/0.3.0/run.js"]);
    expect(h.status()).toMatchObject({ state: "current", installedVersion: "0.3.0" });
    h.children[1]!.exit(0);
    await h.done;
  });

  it("ホストが古くて入れられない版は取らず、必要なホストの版を知らせる。頼まれても入れ替えない", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0", minHost: "0.28.0" }) });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "needsHost", latestVersion: "0.3.0", requiredHost: "0.28.0", hostVersion: "0.27.0" });

    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    expect(h.events).toEqual(["launch /web/0/run.js", "launch /web/0/run.js"]);
    expect(h.status()).toMatchObject({ state: "needsHost", installedVersion: "0.2.0" });
    h.children[1]!.exit(0);
    await h.done;
  });

  it("取得に失敗した版は自動ではやり直さない。画面から頼まれたらやり直す", async () => {
    let attempts = 0;
    const h = harness({
      latest: () => ({ version: "0.3.0" }),
      stage: async (version) => {
        attempts += 1;
        if (attempts === 1) throw new Error("npm による Web パッケージのインストールに失敗しました（終了コード 1）。");
        return `/staging/${version}`;
      },
    });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "failed", latestVersion: "0.3.0", failedVersion: "0.3.0", error: expect.stringContaining("失敗しました") });

    // 次の定期確認では同じ版を取り直さない。
    await h.advance(61_000);
    expect(attempts).toBe(1);
    expect(h.status()).toMatchObject({ state: "failed" });

    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    expect(attempts).toBe(2);
    expect(h.status()).toMatchObject({ state: "current", installedVersion: "0.3.0" });
    h.children[1]!.exit(0);
    await h.done;
  });

  it("入れ替えた版がすぐ落ちたら前の版へ戻して起動し直し、その版は自動ではやり直さない", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    expect(h.children[1]!.entryPath).toBe("/staging/0.3.0/run.js");

    await h.advance(2_000);
    h.children[1]!.exit(1);
    await h.settle();
    expect(h.events).toContain("rollback /staging/0.3.0");
    expect(h.events).not.toContain("commit /staging/0.3.0");
    expect(h.children[2]!.entryPath).toBe("/web/0/run.js");
    expect(h.status()).toMatchObject({ state: "failed", installedVersion: "0.2.0", failedVersion: "0.3.0" });

    await h.advance(61_000);
    expect(h.events.filter((event) => event === "stage 0.3.0")).toHaveLength(1);
    h.children[2]!.exit(0);
    await h.done;
  });

  it("確定した後に落ちたときは戻さず、終了コードを返す", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    await h.advance(20_000);
    h.children[1]!.exit(1);
    await expect(h.done).resolves.toBe(1);
    expect(h.events).not.toContain("rollback /staging/0.3.0");
  });

  it("動いている間も定期的に確かめ、あとから出た版を取る", async () => {
    const h = harness({ latest: () => ({ version: "0.2.0" }) });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "current" });

    h.setLatest(() => ({ version: "0.3.0" }));
    await h.advance(30_000);
    expect(h.events).not.toContain("stage 0.3.0");
    await h.advance(31_000);
    expect(h.events).toContain("stage 0.3.0");
    expect(h.status()).toMatchObject({ state: "ready", latestVersion: "0.3.0" });
    h.children[0]!.exit(0);
    await h.done;
    // 終わるときに、取っておいたものを捨てる。
    expect(h.events).toContain("discard /staging/0.3.0");
  });

  it("設定で自動更新をオンにしたら、次の確認を待たずに取りに行く", async () => {
    const h = harness({ autoUpdate: false, latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "available" });

    writeWebSettings(h.settingsPath, { v: 1, autoUpdate: true });
    await h.advance(1_000);
    expect(h.events).toContain("stage 0.3.0");
    expect(h.status()).toMatchObject({ state: "ready" });
    h.children[0]!.exit(0);
    await h.done;
  });

  it("取った後で自動更新をオフにしたら「あります」に戻す。取ったものは残し、頼まれたらそれで入れ替える", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "ready" });

    writeWebSettings(h.settingsPath, { v: 1, autoUpdate: false });
    await h.advance(1_000);
    expect(h.status()).toMatchObject({ state: "available", latestVersion: "0.3.0" });
    expect(h.events).not.toContain("discard /staging/0.3.0");

    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    // 取り直さない。
    expect(h.events.filter((event) => event === "stage 0.3.0")).toHaveLength(1);
    expect(h.events).toContain("swap /staging/0.3.0");
    h.children[1]!.exit(0);
    await h.done;
  });

  it("registry を確かめられないときは何も変えない", async () => {
    const h = harness({ latest: () => null });
    await h.settle();
    expect(h.status()).toMatchObject({ state: "current" });
    expect(h.events).toEqual(["launch /web/0/run.js"]);
    h.children[0]!.exit(0);
    await h.done;
  });

  it("入れ替えている途中で止める合図が来たら、起動し直さずに終わる", async () => {
    let finishStage: (dir: string) => void = () => undefined;
    const h = harness({
      autoUpdate: false,
      latest: () => ({ version: "0.3.0" }),
      stage: (version) => new Promise((resolve) => { finishStage = () => resolve(`/staging/${version}`); }),
    });
    await h.settle();
    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await h.settle();
    // 取っている最中（Web サーバーはいない）に止める合図が来る。
    h.handlers.get("SIGTERM")!();
    finishStage("");
    await expect(h.done).resolves.toBe(0);
    expect(h.children).toHaveLength(1);
    expect(h.events).toContain("commit /staging/0.3.0");
  });

  it("止めるシグナルは Web サーバーへ渡し、入れ替えを頼む終了コードでも起動し直さない", async () => {
    const h = harness({ latest: () => ({ version: "0.3.0" }) });
    await h.settle();
    h.handlers.get("SIGTERM")!();
    expect(h.children[0]!.signalsReceived).toEqual(["SIGTERM"]);
    h.children[0]!.exit(WEB_RESTART_EXIT_CODE);
    await expect(h.done).resolves.toBe(WEB_RESTART_EXIT_CODE);
    expect(h.children).toHaveLength(1);
    expect(h.events).not.toContain("swap /staging/0.3.0");
  });
});
