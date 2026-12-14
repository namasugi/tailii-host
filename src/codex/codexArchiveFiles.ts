// Codex の保存場所を確認するための列挙。通常一覧の件数制限やディレクトリキャッシュを使わない。
import * as fs from "node:fs";
import * as path from "node:path";

export type CodexArchiveSide = "active" | "archived";
export type CodexArchivePresence = CodexArchiveSide | "missing" | "unknown";

export interface CodexArchiveFile {
  id: string;
  side: CodexArchiveSide;
  path: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export interface CodexArchiveInventory {
  files: CodexArchiveFile[];
  generation: string;
  /**
   * フォルダの構成と履歴の所在だけの指紋。`generation` と違い、履歴の大きさ・更新時刻を含めない
   * （処理中の会話は追記で絶えず変わる。追記は履歴の増減・移動ではない）。作成時刻も含めない
   * （取得できない環境では ctime で代用され、追記で変わる）。同じパスでの置き換えは、置き場所の
   * フォルダの更新時刻が変わるので分かる。
   */
  locations: string;
}

export function archiveInventory(home: string, id?: string): CodexArchiveInventory {
  const files: CodexArchiveFile[] = [];
  const directories: [string, number, number, number, number][] = [];
  for (const [side, folder] of [["active", "sessions"], ["archived", "archived_sessions"]] as const) {
    const walk = (directory: string, root: boolean): void => {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(directory);
      } catch (error) {
        if (root && (error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (!stat.isDirectory()) throw new Error("Codex rollout directory is unavailable");
      directories.push([directory, stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs]);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(file, false);
          continue;
        }
        if (entry.isSymbolicLink()) throw new Error("Codex rollout tree includes a symbolic link");
        if (!/^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name)) continue;
        const threadId = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+?)\.jsonl(?:\.zst)?$/.exec(entry.name)?.[1];
        if (threadId === undefined) throw new Error("Codex rollout filename has no thread ID");
        if (id !== undefined && id !== threadId) continue;
        const { dev, ino, birthtimeMs, mtimeMs, ctimeMs, size } = archiveFileStat(file);
        files.push({ id: threadId, side, path: file, dev, ino, birthtimeMs, mtimeMs, ctimeMs, size });
      }
    };
    walk(path.join(home, folder), true);
  }
  directories.sort((a, b) => a[0].localeCompare(b[0]));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    generation: JSON.stringify([directories, files]),
    locations: JSON.stringify([directories, files.map((file) => [file.path, file.dev, file.ino])]),
  };
}

export function archiveFileStat(file: string): fs.Stats {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error("Codex rollout is not a regular file");
  return stat;
}

export function sameArchiveFile(left: CodexArchiveFile, right: CodexArchiveFile): boolean {
  return left.path === right.path && left.dev === right.dev && left.ino === right.ino
    && left.birthtimeMs === right.birthtimeMs;
}

/** 圧縮でファイル名だけが変わった履歴も、同じ保存側の場所として扱う。 */
export function archivePathKey(file: string): string {
  if (!path.isAbsolute(file)) throw new Error("Codex rollout path is not absolute");
  const parent = fs.realpathSync(path.dirname(file));
  return path.join(parent, path.basename(file).replace(/\.jsonl\.zst$/, ".jsonl"));
}
