// vitest.config.ts — unit はワーカー別 HOME で並列実行し、stateful な統合テストは直列で実行する。
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defineConfig } from "vitest/config";

// テストの実行ごとに空の HOME を用意する（開発機の実物の `~/.tailii`・`~/.claude.json` に触れない）。以前は
// 既定のパスのままのテストが、稼働中の hub の中継へ実在しない会話の「処理中」・承認待ちを送り（hub の購読と
// iPhone へ届く）、`~/.tailii/chat-send.log` などへ書き、`~/.claude.json` を控えて書き戻し、hub の lock を
// 読んでいた（版が違うと ensureHubDaemon が稼働中の hub を止める）。2026-10-26 に実ログで確認。パスを個別に
// 差し替える方式は取りこぼすので、`os.homedir()` の基準そのものを替える。macOS の unix socket は 104 バイト
// までなので、短い名前にする（`<tmpdir>/tlh-XXXXXX/.tailii/run/engine-relay.sock`）。
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "tlh-"));
// 実物の tmux サーバ（`/tmp/tmux-<uid>/default`）を使わせない。テストが tmux を起こすと、そのサーバは
// テストの HOME を環境に持つ。そこへ稼働中の host が会話を作ると、claude が別の HOME で起動しうる。
const tmuxTmpDir = path.join(testHome, "t");
fs.mkdirSync(tmuxTmpDir);
// テストが `os.tmpdir()` の下に作る一時フォルダ（`makeTempDir` も、直接の `mkdtempSync` も）を、実行ごとの
// フォルダにまとめる。以前は開発機の一時フォルダへ直に作って消しておらず、全件 1 回で数千個ずつ溜まった
// （2026-12-09 に 185 万個。`ls` だけで 2 分超）。テストごとに片付けを書く方式は取りこぼすので、基準そのものを
// 替えて、走り終えたらフォルダごと消す。socket のパスを今より長くしないよう `/tmp` の直下に置く。
const testTmpDir = fs.mkdtempSync("/tmp/tlt-");
// 走り終えたら消す（test/globalSetupHome.ts。設定を読んだこのプロセスで動く）。
process.env.TAILII_TEST_HOME_DIR = testHome;
process.env.TAILII_TEST_TMP_DIR = testTmpDir;

const sharedEnv = {
  HOME: testHome,
  TMUX_TMPDIR: tmuxTmpDir,
  TMPDIR: testTmpDir,
  TAILII_TEST_HOME_DIR: testHome,
  TAILII_TEST_TMP_DIR: testTmpDir,
  // 隔離 HOME（`<元の一時フォルダ>/tlh-XXXXXX`）の置き場所を確かめるときの基準（test/setupIsolation.ts）。
  TAILII_TEST_HOST_TMPDIR: os.tmpdir(),
  // reaper が開発機の実物 `~/.claude/sessions`（稼働中の Claude の状態）を読まないよう隔離する。
  // 既定の CodexAppServerManager が開発機の実物 `~/.codex`（daemon・lock・使用の印）に触れず、
  // 版ずれの入れ替えで実物の daemon を止めないよう隔離する。
  TAILII_CLAUDE_SESSIONS_DIR: "/nonexistent/tailii-test/claude-sessions",
  TAILII_CODEX_APP_SERVER_HOME: "/nonexistent/tailii-test/codex-home",
  TAILII_CODEX_APP_SERVER_REPLACE: "off",
  // 一時 HOME の socket でも、切り離して起動した daemon はテスト終了後に残りうる。
  TAILII_CODEX_APP_SERVER_AUTO_START: "off",
};

const sharedProjectConfig = {
  testTimeout: 15_000,
  // HOME の隔離は子プロセス単位（forks）でしか効かない。threads 系では worker ごとの process.env は替わるが、
  // os.homedir() は実物を返す（独立検証 2026-10-26）。test/setupIsolation.ts が隔離を確かめる。
  pool: "forks" as const,
  setupFiles: ["./test/setupIsolation.ts"],
};

// tmux / 実 socket / 子プロセス起動 / daemon / hub を伴い相互干渉し得るテストは直列 project に集める。
const INTEGRATION_TESTS = [
  "test/**/*.integration.test.ts",
  "test/agyPresenceLock.test.ts",
  "test/agyProcessPool.test.ts",
  "test/apiAgentIntegration.test.ts",
  "test/approvalDecisionResult.test.ts",
  "test/approvalMailbox.test.ts",
  "test/approvalPendingCleared.test.ts",
  "test/backgroundCommandStop.test.ts",
  "test/broker.test.ts",
  "test/brokerHookIntegration.test.ts",
  "test/claudeLiveStatus.test.ts",
  "test/cliProcess.test.ts",
  "test/codexAppServer.test.ts",
  "test/codexAppServerConnection.test.ts",
  "test/codexAppServerHandshake.test.ts",
  "test/codexAppServerReplace.test.ts",
  "test/codexAppServerSmoke.test.ts",
  "test/doctor.test.ts",
  "test/doctorHerdrServerLogin.test.ts",
  "test/engine.test.ts",
  "test/engineBackend.test.ts",
  "test/engineBackendUnavailable.test.ts",
  "test/engineLifecycle.test.ts",
  "test/enginePeerTakeover.test.ts",
  "test/enginePresencePreview.test.ts",
  "test/enginePush.test.ts",
  "test/engineRelaySendTimeLimit.test.ts",
  "test/engineSelfUpdate.test.ts",
  "test/engineServe.test.ts",
  "test/engineStartup.test.ts",
  "test/execActive.test.ts",
  "test/gatewaySpawn.test.ts",
  "test/gatewaySpawnCommand.test.ts",
  "test/gatewaySpawnGuards.test.ts",
  "test/herdrBackend.test.ts",
  "test/herdrServerSpawn.test.ts",
  "test/herdrSocket.test.ts",
  "test/hook.test.ts",
  "test/hookApprovalEvent.test.ts",
  "test/hookPush.test.ts",
  "test/hubDaemon.test.ts",
  "test/hubDaemonClient.test.ts",
  "test/hubDaemonClientProcess.test.ts",
  "test/hubDaemonCommand.test.ts",
  "test/hubProcessArgsAsync.test.ts",
  "test/hubStartup.test.ts",
  "test/launch.test.ts",
  "test/launchHerdrServerLogin.test.ts",
  "test/localServerProcesses.test.ts",
  "test/opsApprovalWire.test.ts",
  "test/opsChat.test.ts",
  "test/opsChatLocal.test.ts",
  "test/opsLedger.test.ts",
  "test/pairingServer.test.ts",
  "test/panePreviewPump.test.ts",
  "test/paneSubmitFrames.test.ts",
  "test/previewServer.test.ts",
  "test/push.test.ts",
  "test/quicGateway.test.ts",
  "test/reaper.test.ts",
  "test/serveService.test.ts",
  "test/sessionHub.test.ts",
  "test/sessionHubChatEvents.test.ts",
  "test/sessionHubPush.test.ts",
  "test/staleHerdrServer.test.ts",
  "test/standbyProcess.test.ts",
  "test/taskProcess.test.ts",
  "test/units.test.ts",
];

export default defineConfig({
  test: {
    globalSetup: ["./test/globalSetupHome.ts"],
    projects: [
      {
        test: {
          name: "unit",
          ...sharedProjectConfig,
          include: ["test/**/*.test.ts"],
          exclude: INTEGRATION_TESTS,
          fileParallelism: true,
          maxWorkers: "50%",
          sequence: { concurrent: false, groupOrder: 0 },
          env: {
            ...sharedEnv,
            TAILII_TEST_WORKER_HOME: "1",
          },
        },
      },
      {
        test: {
          name: "integration",
          ...sharedProjectConfig,
          include: INTEGRATION_TESTS,
          fileParallelism: false,
          maxWorkers: 1,
          sequence: { concurrent: false, groupOrder: 1 },
          env: {
            ...sharedEnv,
            TAILII_TEST_WORKER_HOME: "0",
          },
        },
      },
    ],
  },
});
