// webUpdate.ts — Web クライアント（tailii-web）の自動更新
//
// 設計正本: docs/web-auto-update.md（モノレポルート）。
//
// `tailii web` は Web サーバーの親として動き続け、見張り役になる。
//   - 新しい版があるかを定期的に確かめ、ホストの版に合うものだけを入れる。
//   - 入れ替えは Web サーバーが止まっている間だけ行う（動いているサーバーの配信ファイルを差し替えない）。
//     自動更新がオンなら先に取っておき（ready）、Web サーバーは誰もつないでいないときに
//     `WEB_RESTART_EXIT_CODE` で終了して入れ替えを任せる。画面の「更新」も同じ終了コードで頼む。
//   - 新しい版がすぐ落ちたら前の版へ戻す。
//
// Web サーバーとのやり取りは 2 つのファイルと終了コードだけ（どちらの版が古くても壊れない形にする）。
//   - 状態（このモジュールが書く）: `web-update.json`
//   - 設定（Web サーバーと CLI が書く）: `web-settings.json`

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Web サーバーが「入れ替えて起動し直して」と頼むときの終了コード（凍結。EX_TEMPFAIL）。 */
export const WEB_RESTART_EXIT_CODE = 75;
/** 動いている間に新しい版を確かめる間隔。 */
export const WEB_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 設定の変更を拾う間隔。 */
export const WEB_SETTINGS_POLL_MS = 30_000;
/** 入れ替えた版がこの時間動き続けたら、入れ替えを確定する（前の版の控えを消す）。 */
export const WEB_UPDATE_PROBATION_MS = 15_000;

/** Web サーバーへ渡す環境変数（状態と設定のファイルの場所）。 */
export const WEB_UPDATE_STATUS_ENV = "TAILII_WEB_UPDATE_STATUS";
export const WEB_SETTINGS_ENV = "TAILII_WEB_SETTINGS";

export type WebUpdateState =
  /** 入っている版が最新。 */
  | "current"
  /** 新しい版がある（自動更新がオフ。画面の「更新」を待つ）。 */
  | "available"
  /** 新しい版を取り終えた（Web サーバーが止まれば入れ替える）。 */
  | "ready"
  /** 入れ替えている。 */
  | "updating"
  /** 取得か入れ替えに失敗した（同じ版は自動ではやり直さない）。 */
  | "failed"
  /** 新しい版はあるが、ホストが古くて入れられない。 */
  | "needsHost";

export interface WebUpdateStatus {
  v: 1;
  state: WebUpdateState;
  installedVersion: string | null;
  hostVersion: string | null;
  latestVersion?: string;
  /** `needsHost` のとき、新しい版が必要とするホストの版。 */
  requiredHost?: string;
  /** `failed` のときの理由。 */
  error?: string;
  /** 失敗した版（この版は自動ではやり直さない）。 */
  failedVersion?: string;
  /** 直前に入れ替えを終えた版（画面が「更新しました」を出すのに使う）。 */
  updatedFrom?: string;
  checkedAt?: number;
}

export interface WebSettings {
  v: 1;
  autoUpdate: boolean;
}

export const DEFAULT_WEB_SETTINGS: WebSettings = { v: 1, autoUpdate: true };

export function webUpdateStatusPath(stateDir: string): string {
  return path.join(stateDir, "web-update.json");
}

export function webSettingsPath(stateDir: string): string {
  return path.join(stateDir, "web-settings.json");
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 残っても次の書き込みには影響しない。 */ }
    throw error;
  }
}

/** 設定を読む。無い・壊れているときは既定（自動更新オン）。 */
export function readWebSettings(filePath: string): WebSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<WebSettings> | null;
    if (raw !== null && typeof raw === "object" && typeof raw.autoUpdate === "boolean") {
      return { v: 1, autoUpdate: raw.autoUpdate };
    }
  } catch {
    // 無い・壊れている。
  }
  return { ...DEFAULT_WEB_SETTINGS };
}

export function writeWebSettings(filePath: string, settings: WebSettings): void {
  writeJsonAtomic(filePath, settings);
}

export function readWebUpdateStatus(filePath: string): WebUpdateStatus | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<WebUpdateStatus> | null;
    if (raw !== null && typeof raw === "object" && typeof raw.state === "string") return raw as WebUpdateStatus;
  } catch {
    // 無い・壊れている。
  }
  return undefined;
}

export function writeWebUpdateStatus(filePath: string, status: WebUpdateStatus): void {
  writeJsonAtomic(filePath, status);
}

// MARK: - 版の比べ方と判断（純関数）

function versionTriple(version: string | null | undefined): [number, number, number] | null {
  if (typeof version !== "string") return null;
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version.trim());
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** a が b より新しければ正。プレリリースの印は見ない。比べられないときは 0。 */
export function compareWebVersions(a: string | null | undefined, b: string | null | undefined): number {
  const left = versionTriple(a);
  const right = versionTriple(b);
  if (left === null || right === null) return 0;
  for (let i = 0; i < 3; i++) {
    if (left[i]! !== right[i]!) return left[i]! > right[i]! ? 1 : -1;
  }
  return 0;
}

export interface LatestWebManifest {
  version: string;
  /** この版が必要とするホストの版（package.json の `tailii.minHost`）。無ければどのホストでも動く。 */
  minHost?: string;
}

/** `npm view <pkg>@latest --json` の出力から、版と必要なホストの版を取り出す。 */
export function parseLatestWebManifest(stdout: string): LatestWebManifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const manifest = raw as { version?: unknown; tailii?: unknown };
  if (typeof manifest.version !== "string" || versionTriple(manifest.version) === null) return null;
  const tailii = manifest.tailii;
  const minHost = tailii !== null && typeof tailii === "object" ? (tailii as { minHost?: unknown }).minHost : undefined;
  return {
    version: manifest.version,
    ...(typeof minHost === "string" && versionTriple(minHost) !== null ? { minHost } : {}),
  };
}

export type WebUpdateDecision =
  | { action: "none" }
  /** ホストが古くて入れられない。 */
  | { action: "needsHost"; version: string; requiredHost: string }
  /** 入れてよい新しい版がある。 */
  | { action: "update"; version: string };

/** 最新の版を入れてよいかを決める。ホストの版が分からないときは、必要な版の指定がある版を入れない。 */
export function decideWebUpdate(input: {
  installedVersion: string | null;
  latest: LatestWebManifest;
  hostVersion: string | null;
}): WebUpdateDecision {
  if (input.installedVersion !== null && compareWebVersions(input.latest.version, input.installedVersion) <= 0) {
    return { action: "none" };
  }
  const { minHost } = input.latest;
  if (minHost !== undefined && (versionTriple(input.hostVersion) === null || compareWebVersions(input.hostVersion, minHost) < 0)) {
    return { action: "needsHost", version: input.latest.version, requiredHost: minHost };
  }
  return { action: "update", version: input.latest.version };
}

// MARK: - 見張り役

/** 入れ替えの途中経過。`commit` で前の版の控えを消し、`rollback` で前の版へ戻す。 */
export interface WebPackageSwap {
  entryPath: string;
  commit: () => void;
  rollback: () => string | null;
}

export interface WebSupervisorConfig {
  /** 最初に起動する Web サーバーの起動ファイルと、その版。 */
  entryPath: string;
  installedVersion: string | null;
  hostVersion: string | null;
  statusPath: string;
  settingsPath: string;
  /** Web サーバーを起動する。 */
  launch: (entryPath: string) => ChildProcess;
  /** registry の最新の版を調べる。調べられないときは null。 */
  fetchLatest: () => Promise<LatestWebManifest | null>;
  /** 指定した版を、入れ替え用の場所へ取ってくる。 */
  stage: (version: string) => Promise<string>;
  /** 取ってきた版を導入先へ入れ替える。Web サーバーが止まっている間だけ呼ぶ。 */
  swap: (staging: string) => WebPackageSwap;
  /** 取ってきたものを捨てる。 */
  discardStaging: (staging: string) => void;
  log: (line: string) => void;
}

export interface WebSupervisorDeps {
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
  checkIntervalMs?: number;
  settingsPollMs?: number;
  probationMs?: number;
  /** 親へのシグナルを受ける口（テスト用。省略時は process）。 */
  signals?: Pick<NodeJS.Process, "on" | "off">;
}

interface PendingSwap {
  swap: WebPackageSwap;
  previousVersion: string | null;
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? (signal && os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1);
}

/**
 * Web サーバーを起動して見張る。Web サーバーが `WEB_RESTART_EXIT_CODE` で終わったら、新しい版へ入れ替えて
 * 起動し直す。ほかの終了コードはそのまま返す。
 */
export async function superviseWeb(config: WebSupervisorConfig, deps: WebSupervisorDeps = {}): Promise<number> {
  const setTimer = deps.setTimeout ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  });
  const clearTimer = deps.clearTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  const now = deps.now ?? Date.now;
  const checkIntervalMs = deps.checkIntervalMs ?? WEB_UPDATE_CHECK_INTERVAL_MS;
  const settingsPollMs = deps.settingsPollMs ?? WEB_SETTINGS_POLL_MS;
  const probationMs = deps.probationMs ?? WEB_UPDATE_PROBATION_MS;
  const signals = deps.signals ?? process;

  let entryPath = config.entryPath;
  let installedVersion = config.installedVersion;
  let staged: { version: string; dir: string } | undefined;
  let failedVersion: string | undefined;
  let lastAutoUpdate = readWebSettings(config.settingsPath).autoUpdate;
  let lastCheckAt = 0;
  let checking: Promise<void> | undefined;
  let stopping = false;
  let child: ChildProcess | undefined;
  let status: WebUpdateStatus = {
    v: 1, state: "current", installedVersion, hostVersion: config.hostVersion,
  };

  function publish(next: Omit<WebUpdateStatus, "v" | "installedVersion" | "hostVersion">): void {
    status = { v: 1, installedVersion, hostVersion: config.hostVersion, ...next };
    try {
      writeWebUpdateStatus(config.statusPath, status);
    } catch (error) {
      config.log(`Web クライアントの更新の状態を書き込めませんでした。${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function dropStaged(): void {
    if (staged === undefined) return;
    config.discardStaging(staged.dir);
    staged = undefined;
  }

  /** 新しい版を確かめ、自動更新がオンなら取っておく。 */
  async function check(): Promise<void> {
    lastCheckAt = now();
    const latest = await config.fetchLatest().catch(() => null);
    if (latest === null || stopping) return;
    const decision = decideWebUpdate({ installedVersion, latest, hostVersion: config.hostVersion });
    if (decision.action === "none") {
      dropStaged();
      if (status.state !== "current") publish({ state: "current", checkedAt: lastCheckAt });
      return;
    }
    if (decision.action === "needsHost") {
      dropStaged();
      publish({ state: "needsHost", latestVersion: decision.version, requiredHost: decision.requiredHost, checkedAt: lastCheckAt });
      return;
    }
    const autoUpdate = readWebSettings(config.settingsPath).autoUpdate;
    if (staged?.version === decision.version) {
      // 取ってあるものは捨てない。自動更新をオフにした後は「あります」に戻し、画面の「更新」を待つ。
      publish({ state: autoUpdate ? "ready" : "available", latestVersion: decision.version, checkedAt: lastCheckAt });
      return;
    }
    if (failedVersion === decision.version) {
      // 同じ版は自動ではやり直さない。画面の「再試行」を待つ。
      if (status.state !== "failed") {
        publish({ state: "failed", latestVersion: decision.version, failedVersion, checkedAt: lastCheckAt });
      }
      return;
    }
    if (!autoUpdate) {
      dropStaged();
      publish({ state: "available", latestVersion: decision.version, checkedAt: lastCheckAt });
      return;
    }
    dropStaged();
    try {
      const dir = await config.stage(decision.version);
      if (stopping) {
        config.discardStaging(dir);
        return;
      }
      staged = { version: decision.version, dir };
      publish({ state: "ready", latestVersion: decision.version, checkedAt: lastCheckAt });
    } catch (error) {
      failedVersion = decision.version;
      publish({
        state: "failed", latestVersion: decision.version, failedVersion, checkedAt: lastCheckAt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function runCheck(): Promise<void> {
    checking ??= check().finally(() => { checking = undefined; });
    return checking;
  }

  /** Web サーバーが止まっている間に、新しい版へ入れ替える。入れ替えたら、控えと前の版を返す。 */
  async function applyUpdate(): Promise<PendingSwap | undefined> {
    await checking?.catch(() => undefined);
    const previousVersion = installedVersion;
    publish({ state: "updating", ...(staged ? { latestVersion: staged.version } : {}) });
    try {
      if (staged === undefined) {
        // 画面の「更新」「再試行」から頼まれた。ここで取ってくる。
        const latest = await config.fetchLatest();
        if (latest === null) throw new Error("新しい版を確かめられませんでした。");
        const decision = decideWebUpdate({ installedVersion, latest, hostVersion: config.hostVersion });
        if (decision.action === "none") {
          publish({ state: "current", checkedAt: now() });
          return undefined;
        }
        if (decision.action === "needsHost") {
          publish({ state: "needsHost", latestVersion: decision.version, requiredHost: decision.requiredHost, checkedAt: now() });
          return undefined;
        }
        staged = { version: decision.version, dir: await config.stage(decision.version) };
      }
      const target = staged;
      const swap = config.swap(target.dir);
      staged = undefined;
      installedVersion = target.version;
      failedVersion = undefined;
      entryPath = swap.entryPath;
      config.log(`Web クライアントを ${target.version} に更新しました。`);
      publish({ state: "current", checkedAt: now(), ...(previousVersion !== null ? { updatedFrom: previousVersion } : {}) });
      return { swap, previousVersion };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const version = staged?.version ?? status.latestVersion;
      dropStaged();
      if (version !== undefined) failedVersion = version;
      config.log(`Web クライアントを更新できませんでした。${message}`);
      publish({
        state: "failed", error: message, checkedAt: now(),
        ...(version !== undefined ? { latestVersion: version, failedVersion: version } : {}),
      });
      return undefined;
    }
  }

  const forward = (signal: NodeJS.Signals) => (): void => {
    stopping = true;
    if (child === undefined || child.killed || child.exitCode !== null) return;
    try { child.kill(signal); } catch { /* 子が終了するタイミングと重なっても終了通知を待つ。 */ }
  };
  const onInterrupt = forward("SIGINT");
  const onTerminate = forward("SIGTERM");
  signals.on("SIGINT", onInterrupt);
  signals.on("SIGTERM", onTerminate);

  let pollTimer: unknown;
  const poll = (): void => {
    pollTimer = setTimer(() => {
      if (stopping) return;
      const autoUpdate = readWebSettings(config.settingsPath).autoUpdate;
      const toggled = autoUpdate !== lastAutoUpdate;
      lastAutoUpdate = autoUpdate;
      if (toggled || now() - lastCheckAt >= checkIntervalMs) void runCheck();
      poll();
    }, settingsPollMs);
  };

  publish({ state: "current" });
  poll();

  try {
    let pendingSwap: PendingSwap | undefined;
    for (;;) {
      const launchedAt = now();
      const running = config.launch(entryPath);
      child = running;
      // 起動を registry の応答で待たせない。最初の確認は起動してから始める。
      if (lastCheckAt === 0) void runCheck();
      let probation: unknown;
      if (pendingSwap !== undefined) {
        const pending = pendingSwap;
        probation = setTimer(() => {
          if (pendingSwap === pending) {
            pending.swap.commit();
            pendingSwap = undefined;
          }
        }, probationMs);
      }
      const exit = await new Promise<{ code: number; failed?: string }>((resolve) => {
        running.once("error", (error) => resolve({ code: 1, failed: error.message }));
        running.once("exit", (code, signal) => resolve({ code: exitCodeOf(code, signal) }));
      });
      if (probation !== undefined) clearTimer(probation);
      child = undefined;
      if (exit.failed !== undefined) config.log(`Web パッケージの起動に失敗しました。${exit.failed}`);

      if (stopping) return exit.code;

      if (pendingSwap !== undefined && exit.code !== 0 && exit.code !== WEB_RESTART_EXIT_CODE
        && now() - launchedAt < probationMs) {
        // 入れ替えた版がすぐ異常終了した。前の版へ戻して起動し直す。
        const failed = installedVersion;
        const restored = pendingSwap.swap.rollback();
        const previousVersion = pendingSwap.previousVersion;
        pendingSwap = undefined;
        if (restored === null) return exit.code;
        entryPath = restored;
        installedVersion = previousVersion;
        if (failed !== null) failedVersion = failed;
        config.log(`新しい Web クライアント（${failed ?? "?"}）が起動しなかったため、前の版へ戻しました。`);
        publish({
          state: "failed", checkedAt: now(), error: "新しい版が起動しませんでした。",
          ...(failed !== null ? { latestVersion: failed, failedVersion: failed } : {}),
        });
        continue;
      }
      if (exit.code !== WEB_RESTART_EXIT_CODE) {
        pendingSwap?.swap.commit();
        return exit.code;
      }

      // ここまで動いた版は確定する（確定前に入れ替えを頼まれた場合も、動いていたので前の版の控えは要らない）。
      pendingSwap?.swap.commit();
      pendingSwap = await applyUpdate();
      if (stopping) {
        // 入れ替えの途中で止める合図が来た。入れ替えは済ませたので確定し、起動し直さずに終わる。
        pendingSwap?.swap.commit();
        return 0;
      }
    }
  } finally {
    stopping = true;
    if (pollTimer !== undefined) clearTimer(pollTimer);
    signals.off("SIGINT", onInterrupt);
    signals.off("SIGTERM", onTerminate);
    dropStaged();
  }
}
