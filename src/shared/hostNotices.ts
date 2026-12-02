import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureDirectory0700 } from "./paths.js";

const noticeKinds = ["idle_session_closed", "stalled_session_closed", "worktree_removed", "device_registered", "merge_failed", "merge_resolved"] as const;
export interface HostNotice {
  id: string;
  kind: (typeof noticeKinds)[number];
  subject: string;
  createdAt: number;
  body?: string;
  taskId?: string;
}

export const hostNoticeLimit = 50;
const filePattern = /^\d{13}-[0-9a-f-]{36}\.json$/;
const noticeDirectory = (home: string) => join(home, ".tailii", "host", "notices");

function noticeFiles(directory: string): string[] {
  return fs.readdirSync(directory).filter((name) => filePattern.test(name)).sort().reverse();
}

export function recordHostNotice(kind: HostNotice["kind"], subject: string, home = homedir(), task?: { taskId: string; body: string }): void {
  const directory = noticeDirectory(home);
  const text = Buffer.from(subject.slice(0, 2048), "utf8").toString("utf8");
  const row: HostNotice = { id: randomUUID(), kind, subject: text, createdAt: Date.now(),
    ...(task === undefined ? {} : { taskId: task.taskId, body: task.body.slice(0, 2048) }) };
  const target = join(directory, `${row.createdAt}-${row.id}.json`);
  const temporary = target + ".tmp";
  try {
    // setup・hub・複数の engine が同時に書けるよう、1 件ごとに別のファイルへ確定する。
    ensureDirectory0700(directory);
    fs.writeFileSync(temporary, JSON.stringify(row), { mode: 0o600 });
    fs.renameSync(temporary, target);
    for (const name of noticeFiles(directory).slice(hostNoticeLimit)) {
      fs.rmSync(join(directory, name), { force: true });
    }
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* 元の操作の結果を変えない。 */ }
    process.stderr.write(`[tailii-host] お知らせを保存できませんでした (${kind})\n`);
  }
}

export function readHostNotices(home: string): HostNotice[] {
  const directory = noticeDirectory(home);
  let files: string[];
  try { files = noticeFiles(directory); } catch { return []; }
  const entries: HostNotice[] = [];
  for (const name of files.slice(0, hostNoticeLimit)) {
    try {
      const row: unknown = JSON.parse(fs.readFileSync(join(directory, name), "utf8"));
      if (isHostNotice(row) && `${row.createdAt}-${row.id}.json` === name) {
        entries.push(row);
      }
    } catch { /* 片付けとすれ違ったファイルや壊れた 1 件は飛ばす。 */ }
  }
  return entries;
}

export function isHostNotice(value: unknown): value is HostNotice {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<HostNotice>;
  return typeof row.id === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id) &&
    row.kind !== undefined && noticeKinds.includes(row.kind) && typeof row.subject === "string" &&
    row.subject.length <= 2048 && Number.isSafeInteger(row.createdAt) &&
    (row.body === undefined || typeof row.body === "string" && row.body.length <= 2048) &&
    (row.taskId === undefined || typeof row.taskId === "string" && row.taskId.length <= 128);
}
