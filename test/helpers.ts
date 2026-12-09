// helpers.ts — engine テスト共通ハーネス
// Swift 版 EngineTests のヘルパ（pipe FD + readLineOfType + MockTmuxRunner）の TS 対応。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { PassThrough } from "node:stream";
import { runEngine, type RunEngineOptions } from "../src/engine/engine.js";
import { connectInProcessHub } from "../src/hub/hubClient.js";
import { startEngineRelaySocket } from "../src/hub/engineRelaySocket.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { injectQuestionAnswers } from "../src/hub/questionInjection.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import type { TmuxCommandResult, TmuxCommandRunner } from "../src/backend/tmux.js";
import { ChatTailController } from "../src/chat/chatTailController.js";
import { TranscriptTailer } from "../src/chat/transcriptTailer.js";
import { LineWriter } from "../src/shared/lineWriter.js";
import { decodeControlMessage, type ControlMessage } from "../src/protocol.js";

/** 出力行の非同期キュー（タイムアウト付き読み出し）。 */
export class LineQueue {
  private queue: string[] = [];
  private waiters: ((line: string) => void)[] = [];

  push(line: string): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(line);
    else this.queue.push(line);
  }

  async next(timeoutMs = 5000): Promise<string> {
    const queued = this.queue.shift();
    if (queued !== undefined) return queued;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onLine);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("LineQueue: timeout"));
      }, timeoutMs);
      const onLine = (line: string): void => {
        clearTimeout(timer);
        resolve(line);
      };
      this.waiters.push(onLine);
    });
  }

  /** 指定 type の行を読むまで読み進める（channel_hello 等の先行行を読み飛ばす）。 */
  async nextOfType(type: string, timeoutMs = 5000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`LineQueue: timeout waiting for type ${type}`);
      const line = await this.next(remaining);
      if (line.includes(`"type":"${type}"`)) return line;
    }
  }
}

/** 記録付きモック tmux ランナー（Swift 版 MockTmuxRunner と対）。 */
export class MockTmuxRunner {
  readonly recorded: string[][] = [];
  constructor(private readonly handler: (args: string[], input?: string) => TmuxCommandResult) {}

  get runner(): TmuxCommandRunner {
    return async (args, input) => {
      this.recorded.push(args);
      return this.handler(args, input);
    };
  }
}

export function ok(stdout: string): TmuxCommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

/** runner に指定 args が記録されるまでポーリングで待つ。 */
export async function waitForCommand(
  runner: MockTmuxRunner,
  args: string[],
  timeoutMs = 5000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const wanted = JSON.stringify(args);
  while (Date.now() < deadline) {
    if (runner.recorded.some((cmd) => JSON.stringify(cmd) === wanted)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

/**
 * 一時ディレクトリを作って返す（テスト専用、prefix 付き）。テストの実行中は `os.tmpdir()` が実行ごとのフォルダ（vitest.config.ts の
 * TMPDIR）を指し、走り終えたらフォルダごと消える（test/globalSetupHome.ts）ので、ここでは個別に消さない。
 */
export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

/** テスト用の一時メタデータストア。 */
export function makeTempStore(): SessionMetadataStore {
  return new SessionMetadataStore(makeTempDir("tailii-engine-tests"));
}

/** engine を in-memory ストリームで駆動するハーネス。 */
export interface EngineHarness {
  output: PassThrough;
  writeLine(line: string): void;
  lines: LineQueue;
  /** input を EOF にして engine の完了を待つ（Swift 版 teardown と対）。 */
  teardown(): Promise<void>;
  done: Promise<void>;
  /** engine が接続している Session Hub（注入した hub、または harness が組んだ hub）。 */
  hub: SessionHub;
}

export function startEngine(
  options: Omit<RunEngineOptions, "input" | "output"> & {
    planUsage?: RunEngineOptions["planUsage"];
    hub?: SessionHub;
    /** harness が hub を組むときの log（`audit …` 行の観測用）。注入 hub には適用しない。 */
    hubLog?: (message: string) => void;
    /** Session Hub の本物 tail factory を組むテスト用 projects root。 */
    chatTailProjectsRoot?: string;
  },
): EngineHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = new LineQueue();
  const rl = readline.createInterface({ input: output, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => lines.push(line));

  const { chatTailProjectsRoot, hub: injectedHub, hubLog, ...engineOptions } = options;
  const callbackWriter = (write: (message: ControlMessage) => void): LineWriter => {
    const stream = new PassThrough();
    const reader = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
    reader.on("line", (line) => write(decodeControlMessage(line)));
    return new LineWriter(stream);
  };
  const hub = injectedHub ?? new SessionHub({
    runner: async () => ok(""),
    heartbeatDir: options.heartbeatDir ?? makeTempDir("hub-heartbeat"),
    metadataStore: options.metadataStore ?? makeTempStore(),
    timeoutSeconds: 1800,
    ...(hubLog !== undefined ? { log: hubLog } : {}),
    questionInjector: (answers, session) => injectQuestionAnswers(answers, session, options.sessionManager),
    ...(options.codexTurnController !== undefined && options.codexTurnController !== null ? {
      codexAppServerFactory: () => ({ openThread: async () => { throw new Error("unused test app server"); } }),
      codexTurnControllerFactory: () => options.codexTurnController!,
    } : options.codexAppServer !== undefined && options.codexAppServer !== null ? {
      codexAppServerFactory: () => options.codexAppServer!,
    } : {}),
    ...(chatTailProjectsRoot !== undefined ? {
      tailFactory: (write: (message: ControlMessage) => void) => new ChatTailController({
        writer: callbackWriter(write),
        tailer: options.transcriptTailer ?? new TranscriptTailer({ tailIndefinitely: true, emitReplayDoneMarker: true }),
        projectsRoot: chatTailProjectsRoot,
        imageService: options.imageService ?? null,
      }),
    } : {}),
  });
  // 移管前の relay 直送テストも、受信者は engine ではなく同じ Hub にする。
  const relayServer = options.engineRelaySocketPath
    ? startEngineRelaySocket({
        socketPath: options.engineRelaySocketPath,
        onMessage: (message) => hub.handleRelayMessage(message),
      })
    : Promise.resolve(null);
  const done = runEngine({
    input,
    output,
    engineRelaySocketPath: options.engineRelaySocketPath ?? null,
    // テストの既定はプラン使用状況なし（ネットワーク非依存）。個別テストで上書き可能。
    planUsage: options.planUsage ?? (async () => null),
    ...engineOptions,
    hubLink: options.hubLink ?? connectInProcessHub(hub),
    // テストの既定はマシン名なし（hello を実行環境に依存させない）。個別テストで上書き可能。
    // spread の後ろに置き、undefined 渡しでも実環境解決（scutil）へ落ちないようにする。
    hostDisplayName: options.hostDisplayName ?? null,
    // テストの既定は agy 検出なし（hello を実行環境に依存させず、実 agy プロセスも起動しない）。個別テストで上書き可能。
    agyAvailability: "agyAvailability" in options ? options.agyAvailability : null,
  });
  // teardown 前に reject されても unhandled rejection にしない。
  done.catch(() => {});

  return {
    output,
    writeLine: (line) => input.write(line + "\n"),
    lines,
    done,
    hub,
    teardown: async () => {
      input.end();
      await done.catch(() => {});
      await (await relayServer)?.close();
      rl.close();
    },
  };
}
