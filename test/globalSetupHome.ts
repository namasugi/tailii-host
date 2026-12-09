// globalSetupHome.ts — vitest.config.ts が実行ごとに作るテスト用の HOME と一時フォルダを、走り終えたら消す。
// 途中で止めた実行（Ctrl-C・強制終了）は片付けが走らないので、始める前に 1 日以上前の残りも消す。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const STALE_MS = 24 * 60 * 60 * 1000;

/** `parent` の直下にある、`prefix` で始まる自分の古いフォルダを消す（ほかの実行が使っている最中のものは消さない）。 */
function removeStaleRuns(parent: string, prefix: string, keep: string | undefined): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  const uid = process.getuid?.();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const full = path.join(parent, entry.name);
    if (keep !== undefined && full === keep) continue;
    try {
      const stat = fs.lstatSync(full);
      if (uid !== undefined && stat.uid !== uid) continue;
      if (now - stat.mtimeMs < STALE_MS) continue;
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // 消せないものは次の実行に任せる。
    }
  }
}

/** `dir` が `parent` の直下にあり `prefix` で始まるときだけ消す（取り違えて別の場所を消さない）。 */
function removeRun(dir: string | undefined, parent: string, prefix: string): void {
  if (dir === undefined || !path.basename(dir).startsWith(prefix)) return;
  try {
    if (fs.realpathSync(path.dirname(dir)) !== fs.realpathSync(parent)) return;
  } catch {
    return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

export default function setup(): () => void {
  const home = process.env.TAILII_TEST_HOME_DIR;
  const tmp = process.env.TAILII_TEST_TMP_DIR;
  removeStaleRuns(os.tmpdir(), "tlh-", home);
  removeStaleRuns("/tmp", "tlt-", tmp);
  return () => {
    removeRun(home, os.tmpdir(), "tlh-");
    removeRun(tmp, "/tmp", "tlt-");
  };
}
