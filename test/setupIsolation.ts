// setupIsolation.ts — 各テストファイルの前に走る（vitest.config.ts の setupFiles）。
// テストを開発機の実物（稼働中の tmux / herdr / hub・`~/.tailii`・`~/.claude.json`）から切り離す。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// 実物の tmux / herdr を指す環境変数を外す（tmux の中で走らせると `$TMUX` が開発者のサーバを指す。herdr の中なら
// HERDR_* が実物の herdr を指す）。テストが起こす子プロセスにも引き継がせない。
// 登録済みの実 API キーをテストや子プロセスへ引き継がない（Costs API の実照会も防ぐ）。
for (const key of ["OPENAI_ADMIN_KEY", "OPENAI_ADMIN_API_KEY", "OPENAI_API_KEY", "OPENAI_ORG_ID",
  "ANTHROPIC_ADMIN_KEY", "ANTHROPIC_ADMIN_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[key];
for (const key of Object.keys(process.env)) {
  if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("HERDR_")) delete process.env[key];
}
// API の環境補完が開発者の別ディレクトリのシェル設定を読まないよう、シェルも隔離する。
for (const key of ["ZDOTDIR", "ENV", "BASH_ENV"]) delete process.env[key];
process.env.SHELL = "/bin/sh";

// 並列 unit project の各 worker は `<testHome>/w<poolId>` に HOME / TMUX_TMPDIR を分離する。
// globalSetupHome.ts は親の TAILII_TEST_HOME_DIR ごと片付ける。
const rootHome = process.env.TAILII_TEST_HOME_DIR;
const isWorkerHome = process.env.TAILII_TEST_WORKER_HOME === "1";
if (isWorkerHome && rootHome !== undefined) {
  const poolId = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? String(process.pid);
  const workerHome = path.join(rootHome, `w${poolId}`);
  const workerTmux = path.join(workerHome, "t");
  fs.mkdirSync(workerTmux, { recursive: true });
  process.env.HOME = workerHome;
  process.env.TMUX_TMPDIR = workerTmux;
}

// HOME の隔離が効いているかを確かめる（効いていなければ、実物の hub の中継・lock・ログへ書きにいく）。
// vitest の pool が threads 系だと、worker の process.env.HOME は替わっても os.homedir() は実物を返す。
const home = os.homedir();
const isolated =
  home === process.env.HOME &&
  (isWorkerHome
    ? rootHome !== undefined &&
      path.basename(rootHome).startsWith("tlh-") &&
      path.dirname(home) === rootHome &&
      path.basename(home).startsWith("w")
    : path.basename(home).startsWith("tlh-"));
if (!isolated) {
  throw new Error(
    `テストの HOME が隔離されていません（os.homedir()=${home}）。vitest.config.ts の pool: "forks" を外さないでください`,
  );
}

// 一時フォルダも実行ごとのフォルダにまとまっているかを確かめる（外れていると、開発機の一時フォルダへ溜まる）。
const runTmp = process.env.TAILII_TEST_TMP_DIR;
if (runTmp === undefined || os.tmpdir() !== runTmp || !path.basename(runTmp).startsWith("tlt-")) {
  throw new Error(
    `テストの一時フォルダが実行ごとのフォルダになっていません（os.tmpdir()=${os.tmpdir()}）。vitest.config.ts の TMPDIR を確かめてください`,
  );
}

// 前のテストファイルが作った `~/.tailii/tailii-bots` 等が後続ファイルの実行順序依存を起こさないよう、
// 各テストファイル開始前に隔離 HOME 直下を空にする（`TMUX_TMPDIR` 用の `t` と並列 worker 用 `w*` は残す）。
const isolatedRoot = isWorkerHome ? path.dirname(home) : home;
// 隔離 HOME は元の一時フォルダの直下にある（`os.tmpdir()` は上で実行ごとのフォルダへ替えてある）。
const hostTmp = process.env.TAILII_TEST_HOST_TMPDIR;
if (hostTmp !== undefined && fs.realpathSync(path.dirname(isolatedRoot)) === fs.realpathSync(hostTmp)) {
  for (const entry of fs.readdirSync(home)) {
    if (entry === "t" || (!isWorkerHome && /^w\d+$/.test(entry))) continue;
    fs.rmSync(path.join(home, entry), { recursive: true, force: true });
  }
}
