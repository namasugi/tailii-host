// nodeSqlite.ts
// `node:sqlite` の読み込み口（読み込みそのものは hub の単一起動と同じ 1 か所で行う）。
// 無い Node（20・22.12 以前）や、起動設定で無効にされているときは null を返す。

import { loadSqlite } from "../hub/hubStartup.js";

export interface NodeSqliteStatement {
  all(...params: unknown[]): unknown[];
}

export interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

export type NodeSqliteDatabaseConstructor = new (
  file: string,
  options?: Record<string, unknown>,
) => NodeSqliteDatabase;

export function loadNodeSqlite(): NodeSqliteDatabaseConstructor | null {
  return loadSqlite() as NodeSqliteDatabaseConstructor | null;
}
