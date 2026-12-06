import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureDirectory0700 } from "./paths.js";

export interface AgyTierRecord {
  id: string;
  name: string;
}

function defaultAgyTierRecordPath(): string {
  return path.join(os.homedir(), ".tailii", "host", "agy-tier.json");
}

/** 会話を開いたときに観測した最新のプラン。未観測・破損・読み込み失敗は null。 */
export function readObservedAgyTier(file: string = defaultAgyTierRecordPath()): AgyTierRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AgyTierRecord> | null;
    const id = parsed?.id;
    const name = parsed?.name;
    return isNonEmptyString(id) && isNonEmptyString(name) ? { id, name } : null;
  } catch {
    return null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** hub が ACP の会話応答で観測した id と表示名だけを保存する。 */
export class AgyTierRecorder {
  constructor(private readonly file: string = defaultAgyTierRecordPath()) {}

  observe({ id, name }: AgyTierRecord): void {
    if (!isNonEmptyString(id) || !isNonEmptyString(name)) return;
    const current = readObservedAgyTier(this.file);
    if (current?.id === id && current.name === name) return;

    const tmp = `${this.file}.tmp-${randomUUID()}`;
    try {
      ensureDirectory0700(path.dirname(this.file));
      fs.writeFileSync(tmp, JSON.stringify({ id, name }), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
    } catch {
      // 記録に失敗しても会話は続ける。
      try { fs.unlinkSync(tmp); } catch { /* 一時ファイルが無い場合もある。 */ }
    }
  }
}
