// agySessionSettingsStore.ts
// 会話ごとに、最後に選ばれたモードとモデルを覚える。
// agy はモードとモデルを会話に保存しない（`agy acp` のプロセスの中だけで持つ）。別のプロセスで
// `session/load` すると、どちらも既定へ戻る（1.5.25 で実測）。開き直したときに元へ戻すための記録。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureDirectory0700 } from "../shared/paths.js";

export interface AgySessionSettings {
  modeId?: string;
  modelId?: string;
  thoughtLevel?: string;
}

/** `remember` に渡す差分。`thoughtLevel: null` は記憶している工数を消す（モデル切替時など）。 */
export interface AgySessionSettingsPatch {
  modeId?: string;
  modelId?: string;
  thoughtLevel?: string | null;
}

export interface AgySessionSettingsStoreLike {
  /** 会話（agy の会話 id）に覚えている設定。無ければ null。開き直すたびに呼ばれる（使っている会話の印になる）。 */
  get(conversationId: string): AgySessionSettings | null;
  /** 渡した項目だけを書き換える。 */
  remember(conversationId: string, patch: AgySessionSettingsPatch): void;
}

export const DEFAULT_AGY_SESSION_SETTINGS_LIMIT = 300;

interface StoredEntry extends AgySessionSettings {
  updatedAt: number;
}

function defaultAgySessionSettingsPath(): string {
  return path.join(os.homedir(), ".tailii", "host", "agy-session-settings.json");
}

/**
 * hub だけが書く。読み込みは最初の 1 回で、以後はメモリの写しを正とする。
 * 上限を超えたら、長く触っていない（切り替えていない・開き直していない）会話から捨てる。
 */
export class AgySessionSettingsStore implements AgySessionSettingsStoreLike {
  private entries: Map<string, StoredEntry> | null = null;

  constructor(
    private readonly file: string = defaultAgySessionSettingsPath(),
    private readonly limit: number = DEFAULT_AGY_SESSION_SETTINGS_LIMIT,
    private readonly now: () => number = Date.now,
  ) {}

  get(conversationId: string): AgySessionSettings | null {
    const entries = this.load();
    const entry = entries.get(conversationId);
    if (entry === undefined) return null;
    // 開き直した会話を新しい側へ寄せる。寄せないと、設定を変えずに使い続けている会話が、
    // ほかの会話が増えるうちに上限で捨てられ、既定へ戻る。
    if ([...entries.keys()].at(-1) !== conversationId) {
      entries.delete(conversationId);
      entries.set(conversationId, { ...entry, updatedAt: this.now() });
      this.persist(entries);
    }
    return {
      ...(entry.modeId !== undefined ? { modeId: entry.modeId } : {}),
      ...(entry.modelId !== undefined ? { modelId: entry.modelId } : {}),
      ...(entry.thoughtLevel !== undefined ? { thoughtLevel: entry.thoughtLevel } : {}),
    };
  }

  remember(conversationId: string, patch: AgySessionSettingsPatch): void {
    if (!isNonEmptyString(conversationId)) return;
    const modeId = isNonEmptyString(patch.modeId) ? patch.modeId : undefined;
    const modelId = isNonEmptyString(patch.modelId) ? patch.modelId : undefined;
    const clearThoughtLevel = patch.thoughtLevel === null;
    const thoughtLevel = isNonEmptyString(patch.thoughtLevel) ? patch.thoughtLevel : undefined;
    if (modeId === undefined && modelId === undefined && thoughtLevel === undefined && !clearThoughtLevel) return;

    const entries = this.load();
    const previous = entries.get(conversationId);
    const nextModeId = modeId ?? previous?.modeId;
    const nextModelId = modelId ?? previous?.modelId;
    const nextThoughtLevel = clearThoughtLevel ? undefined : (thoughtLevel ?? previous?.thoughtLevel);
    if (nextModeId === undefined && nextModelId === undefined && nextThoughtLevel === undefined) {
      if (previous !== undefined) {
        entries.delete(conversationId);
        this.persist(entries);
      }
      return;
    }
    if (
      previous !== undefined &&
      previous.modeId === nextModeId &&
      previous.modelId === nextModelId &&
      previous.thoughtLevel === nextThoughtLevel
    ) return;

    // 入れ直して、新しく触った会話を後ろへ寄せる（古い順に捨てるため）。
    entries.delete(conversationId);
    entries.set(conversationId, {
      ...(nextModeId !== undefined ? { modeId: nextModeId } : {}),
      ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
      ...(nextThoughtLevel !== undefined ? { thoughtLevel: nextThoughtLevel } : {}),
      updatedAt: this.now(),
    });
    while (entries.size > this.limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    this.persist(entries);
  }

  private load(): Map<string, StoredEntry> {
    if (this.entries !== null) return this.entries;
    const entries = new Map<string, StoredEntry>();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
      const conversations = asRecord(asRecord(parsed)?.["conversations"]);
      if (conversations !== null) {
        const rows: Array<[string, StoredEntry]> = [];
        for (const [conversationId, raw] of Object.entries(conversations)) {
          const record = asRecord(raw);
          if (record === null) continue;
          const modeId = isNonEmptyString(record["modeId"]) ? record["modeId"] : undefined;
          const modelId = isNonEmptyString(record["modelId"]) ? record["modelId"] : undefined;
          const thoughtLevel = isNonEmptyString(record["thoughtLevel"]) ? record["thoughtLevel"] : undefined;
          if (modeId === undefined && modelId === undefined && thoughtLevel === undefined) continue;
          const updatedAt = typeof record["updatedAt"] === "number" && Number.isFinite(record["updatedAt"])
            ? record["updatedAt"]
            : 0;
          rows.push([conversationId, {
            ...(modeId !== undefined ? { modeId } : {}),
            ...(modelId !== undefined ? { modelId } : {}),
            ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
            updatedAt,
          }]);
        }
        rows.sort((lhs, rhs) => lhs[1].updatedAt - rhs[1].updatedAt);
        for (const [conversationId, entry] of rows) entries.set(conversationId, entry);
      }
    } catch {
      // 無い・壊れている記録は「何も覚えていない」として扱う。
    }
    this.entries = entries;
    return entries;
  }

  private persist(entries: Map<string, StoredEntry>): void {
    const tmp = `${this.file}.tmp-${randomUUID()}`;
    try {
      ensureDirectory0700(path.dirname(this.file));
      const body = JSON.stringify({ version: 1, conversations: Object.fromEntries(entries) });
      fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
    } catch {
      // 書けなくても会話は続ける（メモリの写しは残る）。
      try { fs.unlinkSync(tmp); } catch { /* 一時ファイルが無い場合もある。 */ }
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
