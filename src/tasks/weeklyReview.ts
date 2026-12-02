import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { hostCommands } from "../commands/hostCommands.js";
import { codePointLength, memoryTitle } from "../tailiiBot/memorySelection.js";
import { botItemFields, hasVolatileTitle, sameScope, scrubText, shortItemId, type TailiiBotStore, type TidyProposalInput } from "../tailiiBot/store.js";
import type { TailiiBotFileRef, TailiiBotItem, TailiiBotScope } from "../tailiiBot/types.js";

const limit = 20_000;
const dayMs = 86_400_000;
const documentLimit = 128_000;
type Snapshot = ReturnType<TailiiBotStore["weeklySnapshot"]>;
type Failed = Snapshot["failed"][number];
type Check = Omit<TidyProposalInput, "text">;
type Candidate = { check?: Check; ids: string[]; evidence?: string; merge?: true; promotion?: true };

const reviewed = (item: TailiiBotItem) => item.reviewedAt ?? -1;
const changed = (item: TailiiBotItem) => (item.updated?.at ?? item.createdAt) > reviewed(item);
const indexedRow = (item: TailiiBotItem) => ({ id: shortItemId(item) ?? item.id, title: memoryTitle(item) });
const inOrder = (a: TailiiBotItem, b: TailiiBotItem) =>
  Number(changed(b)) - Number(changed(a)) ||
  Number(changed(b) && !!b.source.sessionId) - Number(changed(a) && !!a.source.sessionId) ||
  reviewed(a) - reviewed(b) || a.createdAt - b.createdAt;

export function weeklyIndex(snapshot: Snapshot) {
  const itemsByScope = new Map<string, TailiiBotItem[]>();
  for (const item of snapshot.items) {
    const key = item.scope.id ?? "";
    const items = itemsByScope.get(key);
    if (items) items.push(item);
    else itemsByScope.set(key, [item]);
  }
  const groups = [...itemsByScope.values()].map((items) => {
    const scope = items[0]!.scope;
    return { scope, items, at: snapshot.indexedAt(scope) ?? items.reduce((min, item) => Math.min(min, reviewed(item)), Infinity) };
  }).sort((a, b) => a.at - b.at || Number(b.scope.kind === "main") - Number(a.scope.kind === "main"));
  const index: { scope: TailiiBotScope; entries: ReturnType<typeof indexedRow>[] }[] = [];
  const items: Snapshot["items"] = [];
  let remaining = limit - 2;
  for (const group of groups) {
    let rows = group.items;
    let entry = { scope: group.scope, entries: rows.map(indexedRow) };
    const separator = Number(index.length > 0);
    let size = codePointLength(JSON.stringify(entry));
    if (size + separator > remaining && size <= limit - 2) break;
    if (size > limit - 2) {
      // この段だけで上限を超える場合も、古い項目から順番に見直す。
      rows = [];
      entry = { scope: group.scope, entries: [] };
      size = codePointLength(JSON.stringify(entry));
      for (const item of group.items.slice().sort(inOrder)) {
        const row = indexedRow(item);
        const added = codePointLength(JSON.stringify(row)) + Number(rows.length > 0);
        if (size + added + separator > remaining) break;
        rows.push(item);
        entry.entries.push(row);
        size += added;
      }
    }
    if (!rows.length || size + separator > remaining) break;
    index.push(entry);
    items.push(...rows);
    remaining -= size + separator;
  }
  return { index, items };
}

function comparisonText(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

type Compared = { value: string; characters: Map<string, number>; length: number };
function compareText(text: string): Compared {
  const value = comparisonText(text);
  const characters = new Map<string, number>();
  let length = 0;
  for (const character of value) {
    characters.set(character, (characters.get(character) ?? 0) + 1);
    length++;
  }
  return { value, characters, length };
}
function similar(a: Compared, b: Compared) {
  if (!a.length || !b.length) return false;
  if (a.value === b.value) return true;
  const threshold = Math.max(a.length, b.length) * 0.8;
  if (Math.min(a.length, b.length) < threshold) return false;
  let overlap = 0;
  for (const [character, count] of a.characters) overlap += Math.min(count, b.characters.get(character) ?? 0);
  return overlap >= threshold;
}

async function guideLines(projectPath: string) {
  const documents = await Promise.all(["CLAUDE.md", "AGENTS.md"].map(async (path) => {
    try {
      const file = await open(join(projectPath, path), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (!(await file.stat()).isFile()) return [];
        const buffer = Buffer.alloc(documentLimit);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        let contents = buffer.toString("utf8", 0, bytesRead);
        if (bytesRead === buffer.length) contents = contents.slice(0, Math.max(0, contents.lastIndexOf("\n")));
        return contents.split(/\r?\n/).flatMap((line, offset) => {
          const evidence = line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+|#+\s+)/, "");
          if (!evidence || codePointLength(evidence) > 450) return [];
          const fileRef: TailiiBotFileRef = { projectPath, path, line: offset + 1 };
          return [{ fileRef, evidence: scrubText(evidence), comparison: compareText(evidence) }];
        });
      } finally { await file.close(); }
    } catch { return []; }
  }));
  return documents.flat();
}

const taskPlacement = /(?:すること|しないこと|しなければならない|してはいけない|しない|せよ|してください)[。！!]?\s*$/u;
const postponed = /保留|未定|確認待ち|未実装|予定/u;

function pastDates(text: string, written: number, now: number): string[] {
  const base = new Date(written);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const results = new Set<string>();
  function add(year: number, month: number, date: number) {
    const day = new Date(year, month - 1, date);
    if (year !== day.getFullYear() || month !== day.getMonth() + 1 || date !== day.getDate() || day >= today) return;
    results.add([year, String(month).padStart(2, "0"), String(date).padStart(2, "0")].join("-"));
  }
  for (const match of text.normalize("NFKC").matchAll(/(?<!\d)(?:(\d{4})[年/.-])?(\d{1,2})[月/-](\d{1,2})(?:日)?(?!\d)/gu)) {
    add(match[1] === undefined ? base.getFullYear() : Number(match[1]), Number(match[2]), Number(match[3]));
  }
  for (const match of text.matchAll(/明後日|明日|来週|再来週/gu)) {
    const day = new Date(written);
    const days = match[0] === "明後日" ? 2 : match[0] === "明日" ? 1
      : (match[0] === "来週" ? 7 : 14) - ((day.getDay() + 6) % 7);
    day.setDate(day.getDate() + days);
    add(day.getFullYear(), day.getMonth() + 1, day.getDate());
  }
  return [...results];
}

async function unusedPath(text: string, projectPath: string | undefined, fileExists: (path: string) => Promise<boolean | undefined>) {
  for (const [path] of text.matchAll(/(?<![\w:/])(?:\.{1,2}\/|\/|[\w.@-]+\/)(?:[\w.@~-]+\/)*[\w@~-][\w.@~-]*/gu)) {
    if (!/[a-zA-Z_-]/.test(path) || (!path.startsWith("/") && !projectPath)) continue;
    const target = path.startsWith("/") ? path : join(projectPath!, path);
    if (await fileExists(target) === false) return path;
  }
}

export async function weeklyChecks(snapshot: Snapshot, items: Snapshot["items"], persona: string, projectPaths: string[], now: number,
  completed: (item: TailiiBotItem) => boolean, manual = false) {
  const confirmed: TidyProposalInput[] = [];
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const check = (identity: Check, ids: string[], evidence?: string) => {
    const key = JSON.stringify(identity);
    if (seen.has(key) || snapshot.dismissed(identity)) return;
    seen.add(key);
    candidates.push({ check: identity, ids, evidence });
  };
  if (/^\s*(?:[-*+]\s+|\d+[.)、]\s*)\S/mu.test(persona) || /すること|しない/u.test(persona)) {
    check({ kind: "placement", persona: true }, [], "性格に手順や箇条書きの形があります。");
  }
  const documents = new Map(await Promise.all(projectPaths.map(async (path) => [path, await guideLines(path)] as const)));
  const namedProjects = projectPaths.map((path) => {
    const name = basename(path);
    if (name.length < 2) return { path };
    const escaped = name.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
    return { path, name: new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_.-])`, "iu") };
  });
  const existingFiles = new Map<string, Promise<boolean | undefined>>();
  const fileExists = (path: string) => {
    const previous = existingFiles.get(path);
    if (previous) return previous;
    const current = stat(path).then(() => true, (error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" || error.code === "ENOTDIR" ? false : undefined);
    existingFiles.set(path, current);
    return current;
  };
  const comparable = items.map((item) => ({ item, comparison: compareText(item.text) }));
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const [i, { item, comparison }] of comparable.entries()) {
    const { id, text, scope } = item;
    const single = (kind: Check["kind"], evidence?: string) => check({ kind, itemId: id }, [id], evidence);
    const projectPath = scope.kind === "project" ? scope.id : undefined;
    if (item.kind === "memory" && (taskPlacement.test(text) || (scope.kind === "main" &&
      namedProjects.some(({ path, name }) => text.includes(path) || name?.test(text))))) single("placement");
    if (hasVolatileTitle(text)) single("volatile");
    for (const expiryDate of pastDates(text, item.updated?.action === "update" ? item.updated.at : item.createdAt, now)) {
      check({ kind: "expired", itemId: id, expiryDate }, [id]);
    }
    const expiry = { kind: "expired", itemId: id } as const;
    if (postponed.test(text) && completed(item) && !snapshot.dismissed(expiry)) {
      confirmed.push({ ...expiry, text: "保留中や予定の記述がありますが、出どころのタスクかミッションは終了しています。" });
    }
    const path = await unusedPath(text, projectPath, fileExists);
    const command = [...text.matchAll(/\btailii-host\s+([a-z][a-z0-9-]*)\b/gu)]
      .map((match) => match[1]!).find((name) => name !== "standby" && !Object.hasOwn(hostCommands, name));
    if (path) single("unused", `見つからないパス: ${path}`);
    if (command) single("unused", `現在の CLI にないサブコマンド: ${command}`);
    if (item.kind === "memory" && !item.pinned && now - snapshot.observedSince >= 90 * dayMs &&
      now - Math.max(item.recall?.at ?? 0, item.createdAt) >= 90 * dayMs) single("unused", "90 日以上本文が引かれていません。");
    for (const peerId of item.derivedFrom ?? []) {
      const peer = byId.get(peerId);
      if (peer) check({ kind: "mismatch", itemId: id, peerId }, [id, peerId]);
      else if (snapshot.originals.has(peerId)) check({ kind: "mismatch", itemId: id, peerId }, [id], snapshot.originals.get(peerId));
    }
    for (let j = i + 1; j < comparable.length; j++) {
      const { item: peer, comparison: other } = comparable[j]!;
      if (!similar(comparison, other)) continue;
      const ids = [id, peer.id];
      const same = sameScope(scope, peer.scope);
      if (!manual && item.kind === "memory" && peer.kind === "memory" && same && !item.pinned && !peer.pinned) {
        candidates.push({ ids, merge: true });
      } else {
        const promotion = scope.kind === "project" && peer.scope.kind === "project" && !same &&
          item.kind === "memory" && peer.kind === "memory";
        check({ kind: "duplicate", itemId: id, peerId: peer.id }, ids);
        if (!manual && promotion) candidates.push({ ids, promotion });
      }
      if (comparison.value !== other.value && peer.kind === item.kind) {
        check({ kind: "mismatch", itemId: id, peerId: peer.id }, ids);
      }
    }
    const guides = projectPath === undefined ? documents.values() : [documents.get(projectPath) ?? []];
    for (const guide of guides) {
      for (const { comparison: other, fileRef, evidence } of guide) {
        if (similar(comparison, other)) check({ kind: "duplicate", itemId: id, fileRef }, [id], evidence);
      }
    }
  }
  return { confirmed, candidates };
}

export function weeklyBodies(items: Snapshot["items"], failed: Failed[], candidates: Candidate[]) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const selected = new Map<string, TailiiBotItem>();
  const body = { items: [] as ReturnType<typeof botItemFields>[], failed: [] as Failed[],
    candidates: [] as (Candidate & { id: string })[] };
  let remaining = limit - codePointLength(JSON.stringify(body));
  const sentFailed: Failed[] = [];
  for (const entry of failed) {
    const group = { ...entry, items: [] as Failed["items"] };
    let size = codePointLength(JSON.stringify(group)) + Number(body.failed.length > 0);
    const sent: TailiiBotItem[] = [];
    for (const original of entry.items) {
      const item = botItemFields(original);
      const added = codePointLength(JSON.stringify(item)) + Number(group.items.length > 0);
      if (size + added > remaining) break;
      size += added;
      group.items.push(item);
      sent.push(original);
    }
    if (!sent.length) continue;
    remaining -= size;
    body.failed.push(group);
    sentFailed.push({ ...entry, items: sent });
  }
  const add = (ids: string[], candidate?: Candidate) => {
    const additions = ids.filter((id) => !selected.has(id)).map((id) => byId.get(id)!);
    const rows = additions.map(botItemFields);
    const candidateRow = candidate && { ...candidate, id: `c${body.candidates.length + 1}` };
    const size = rows.reduce((sum, item, index) => sum + codePointLength(JSON.stringify(item)) + Number(index + body.items.length > 0), 0) +
      (candidateRow ? codePointLength(JSON.stringify(candidateRow)) + Number(body.candidates.length > 0) : 0);
    if (size > remaining) return false;
    remaining -= size;
    body.items.push(...rows);
    for (const item of additions) selected.set(item.id, item);
    if (candidateRow) body.candidates.push(candidateRow);
    return true;
  };
  const oldest = ({ ids }: Candidate) => ids.reduce((age, id) => Math.min(age, reviewed(byId.get(id)!)), Infinity);
  const deferred = new Set<string>();
  for (const candidate of candidates.sort((a, b) => oldest(a) - oldest(b))) {
    if (!add(candidate.ids, candidate)) for (const id of candidate.ids) deferred.add(id);
  }
  for (const { id } of items.slice().sort(inOrder)) {
    if (!deferred.has(id)) add([id]);
  }
  return { body, sent: [...selected.values()], sentFailed };
}
