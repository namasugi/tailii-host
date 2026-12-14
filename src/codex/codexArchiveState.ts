// Codex 0.176.0 の spawn edge・永続キューを、接続先のプロセスが開いている DB から確認する。
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileActiveAsync } from "../shared/execActive.js";
import { loadNodeSqlite, type NodeSqliteDatabase } from "../shared/nodeSqlite.js";

export interface ArchiveDatabases {
  state: string;
  queue: string;
}

export type SpawnEdges = Map<string, string>;

export async function resolveArchiveProcessGroup(pids: readonly number[]): Promise<ArchiveDatabases> {
  const candidates = await Promise.all(pids.map((pid) => resolveArchiveDatabases(pid).catch(() => null)));
  const valid = candidates.filter((candidate) => candidate !== null);
  if (valid.length !== 1) throw new Error("Codex archive operation server storage could not be identified");
  return valid[0]!;
}

export async function resolveArchiveDatabases(pid: number): Promise<ArchiveDatabases> {
  let files: { file: string; inode: bigint; device: bigint }[];
  if (process.platform === "linux") {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1];
    if (uid === undefined || Number(uid) !== process.geteuid?.()) throw new Error("Codex operation server user is unknown");
    const descriptors = `/proc/${pid}/fd`;
    files = fs.readdirSync(descriptors).flatMap((name) => {
      try {
        const descriptor = path.join(descriptors, name);
        const file = fs.readlinkSync(descriptor);
        if (!/(?:state_5|queue_1)\.sqlite$/.test(file)) return [];
        const stat = fs.statSync(descriptor, { bigint: true });
        return [{ file, inode: stat.ino, device: stat.dev }];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    });
  } else {
    const { stdout } = await execFileActiveAsync("lsof", ["-nP", "-p", String(pid), "-FufDni"], { timeout: 2_000, maxBuffer: 4 * 1024 * 1024 });
    const lines = stdout.split("\n");
    const uid = lines.find((line) => /^u\d+$/.test(line));
    if (uid === undefined || Number(uid.slice(1)) !== process.geteuid?.()) throw new Error("Codex operation server user is unknown");
    files = [];
    let inode: bigint | null = null;
    let device: bigint | null = null;
    for (const line of lines) {
      if (line.startsWith("f")) { inode = null; device = null; }
      if (/^i\d+$/.test(line)) inode = BigInt(line.slice(1));
      if (/^D0x[\da-f]+$/i.test(line)) device = BigInt(line.slice(1));
      if (line.startsWith("n/") && inode !== null && device !== null) files.push({ file: line.slice(1), inode, device });
    }
  }
  const database = (name: string): string => {
    const candidates = files.filter(({ file }) => path.basename(file) === name);
    const resolved = new Set<string>();
    for (const { file, inode, device } of candidates) {
      const canonical = fs.realpathSync(file);
      const stat = fs.statSync(canonical, { bigint: true });
      if (!stat.isFile() || stat.ino !== inode || stat.dev !== device) throw new Error("Codex operation database was replaced");
      resolved.add(canonical);
    }
    const [file] = resolved;
    if (resolved.size !== 1 || file === undefined) throw new Error("Codex operation database location is unknown");
    return file;
  };
  const state = database("state_5.sqlite");
  const queue = database("queue_1.sqlite");
  if (path.dirname(state) !== path.dirname(queue)) throw new Error("Codex state and queue storage differ");
  return { state, queue };
}

function withReadOnlyDatabase<T>(file: string, read: (db: NodeSqliteDatabase) => T): T {
  const Database = loadNodeSqlite();
  if (Database === null) throw new Error("Codex archive requires read-only SQLite access");
  const db = new Database(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    return read(db);
  } finally {
    db.close();
  }
}

function assertBackfillComplete(db: NodeSqliteDatabase): void {
  const [row] = db.prepare("SELECT status FROM backfill_state WHERE id = 1").all() as { status: string }[];
  if (row?.status !== "complete") throw new Error("Codex rollout index is rebuilding");
}

export function readSpawnEdges(storage: ArchiveDatabases): SpawnEdges {
  return withReadOnlyDatabase(storage.state, (db) => {
    assertBackfillComplete(db);
    const rows = db.prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges").all() as {
      parent_thread_id: unknown; child_thread_id: unknown;
    }[];
    const edges: SpawnEdges = new Map();
    for (const { parent_thread_id: parent, child_thread_id: child } of rows) {
      if (typeof parent !== "string" || typeof child !== "string" || !parent || !child || parent === child || edges.has(child)) {
        throw new Error("Codex spawn edge is invalid");
      }
      edges.set(child, parent);
    }
    return edges;
  });
}

export function readArchiveQueue(storage: ArchiveDatabases, ids: readonly string[]): string[] {
  return withReadOnlyDatabase(storage.queue, (db) => {
    if (ids.length === 0) db.prepare("SELECT thread_id FROM queued_items LIMIT 0").all();
    const pending = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const keys = batch.map(() => "?").join(",");
      const rows = db.prepare(`SELECT DISTINCT thread_id FROM queued_items WHERE thread_id IN (${keys})`)
        .all(...batch) as { thread_id: string }[];
      for (const { thread_id: id } of rows) pending.add(id);
    }
    return [...pending].sort();
  });
}

/**
 * 索引に記録された会話の作業フォルダ。履歴が保存先に無い行（発話の無いまま終わったスレッドなど）の
 * ワークツリー参照に使う。読めない・絶対パスでないときは例外。
 */
export function readArchiveIndexCwd(file: string, id: string): string {
  return withReadOnlyDatabase(file, (db) => {
    const [row] = db.prepare("SELECT cwd FROM threads WHERE id = ?").all(id) as { cwd: unknown }[];
    if (typeof row?.cwd !== "string" || !path.isAbsolute(row.cwd)) {
      throw new Error(`Codex rollout index cwd is unavailable: ${id}`);
    }
    return row.cwd;
  });
}

export function readArchiveIndex(file: string): { id: string; path: string; archived: boolean }[] {
  return withReadOnlyDatabase(file, (db) => {
    assertBackfillComplete(db);
    const rows = db.prepare("SELECT id, rollout_path, archived FROM threads").all() as {
      id: unknown; rollout_path: unknown; archived: unknown;
    }[];
    return rows.map((row) => {
      if (typeof row.id !== "string" || typeof row.rollout_path !== "string"
        || (row.archived !== 0 && row.archived !== 1)) {
        throw new Error("Codex rollout index row is invalid");
      }
      return { id: row.id, path: row.rollout_path, archived: row.archived === 1 };
    });
  });
}
