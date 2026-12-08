import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mainScope, TailiiBotStore } from "../src/tailiiBot/store.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return {
    ...original, openSync: vi.fn(original.openSync), readFileSync: vi.fn(original.readFileSync),
    statSync: vi.fn(original.statSync),
  };
});

const id = "test-bot";
let root: string;
let store: TailiiBotStore;

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "tailii-bot-store-"));
  store = new TailiiBotStore(root, Date.now, root);
  store.save({ id, name: "Before", persona: "Old persona", execution: { method: "claude" } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function addMemory() {
  return store.putItem(id, { scope: mainScope, kind: "memory", text: "Remember this", source: { kind: "user" } });
}

test("clean bot reads never have to acquire the writer lock", () => {
  const item = addMemory();
  const link = store.linkConversation({ botId: id, sessionId: "session", provider: "claude", scopes: [mainScope] });
  const image = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const upload = join(root, "avatar.gif");
  fs.writeFileSync(upload, image);
  const avatar = store.setAvatarFromUpload(id, upload).avatar!;
  // The current process is alive, so treating this as stale would be wrong.
  fs.writeFileSync(join(root, ".write-lock"), String(process.pid));
  vi.mocked(fs.openSync).mockClear();
  expect(store.list()).toMatchObject([{ id, name: "Before" }]);
  expect(store.get(id)?.persona).toBe("Old persona");
  expect(store.items(id)).toMatchObject([{ id: item.id }]);
  expect(store.scopes(id)).toEqual([mainScope]);
  expect(store.itemHistory(id, { itemId: item.id })).toHaveLength(1);
  expect(store.prompt(id, [], "chat")).toContain("Old persona");
  expect(store.weeklySnapshot(id, false).items).toHaveLength(1);
  expect(store.stale(link)).toContain("persona");
  expect(store.stale({ ...link, token: "invalid" })).toEqual([]);
  expect(store.getAvatar(id, avatar)).toEqual(image);
  expect(store.botSessionSummary(link.sessionId)).toEqual({ tailiiBotId: id, tailiiBotProjectPath: undefined });
  expect(vi.mocked(fs.openSync).mock.calls.some(([path]) => path === join(root, ".write-lock"))).toBe(false);
});

test("a pending journal is replayed before reporting summary and items, even if files are missing", () => {
  const item = addMemory();
  const directory = join(root, id);
  const file = join(directory, "bot.json");
  const journal = join(directory, ".transaction.json");
  const generation = join(directory, ".generation");
  const before = fs.readFileSync(generation, "utf8");
  const { scopes, suppressed, applied, failed, lastItemNo, version, rulesVersion, pinnedVersion, ...bot } =
    JSON.parse(fs.readFileSync(file, "utf8"));
  const history = fs.readFileSync(join(directory, "history.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  fs.writeFileSync(journal, JSON.stringify({
    bot: { ...bot, name: "After crash", persona: "Recovered persona" }, items: [item], proposals: [],
    scopes, suppressed, applied, failed, lastItemNo, version, rulesVersion, pinnedVersion, history,
  }));
  fs.rmSync(file);
  fs.rmSync(join(directory, "main"), { recursive: true });
  vi.mocked(fs.openSync).mockClear();
  expect(store.get(id)).toMatchObject({ name: "After crash", persona: "Recovered persona" });
  expect(fs.openSync).toHaveBeenCalledWith(join(root, ".write-lock"), "wx", 0o600);
  expect(fs.existsSync(journal)).toBe(false);
  expect(fs.readFileSync(generation, "utf8")).toMatch(/^[a-f0-9]{32}$/);
  expect(fs.readFileSync(generation, "utf8")).not.toBe(before);
  expect(fs.statSync(generation).mode & 0o777).toBe(0o600);
  expect(store.items(id)).toMatchObject([{ id: item.id }]);
  expect(fs.readFileSync(join(directory, "main", "rules.json"), "utf8")).toBe("[]\n");
});

test.each([false, true])("a concurrent commit retries with unchanged directory identity (legacy bot: %s)", (legacy) => {
  const directory = join(root, id);
  const file = join(directory, "bot.json");
  if (legacy) fs.rmSync(join(directory, ".generation"), { force: true });
  const stat = vi.mocked(fs.statSync).getMockImplementation()!;
  const directoryStat = fs.statSync(directory, { bigint: true });
  vi.mocked(fs.statSync).mockImplementation(((path, options) =>
    path === directory && options?.bigint ? directoryStat : stat(path, options)) as typeof fs.statSync);
  const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
  let committed = false;
  vi.mocked(fs.readFileSync).mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
    const result = read(...args);
    if (args[0] === file && !committed) {
      committed = true;
      new TailiiBotStore(root).save({ id, name: "After", persona: "New persona" });
    }
    return result;
  });
  try {
    expect(store.get(id)).toMatchObject({ name: "After", persona: "New persona" });
    expect(committed).toBe(true);
  } finally {
    vi.mocked(fs.readFileSync).mockImplementation(read);
    vi.mocked(fs.statSync).mockImplementation(stat);
  }
});

test("a child-only edit reads each existing file once and preserves unchanged files", () => {
  const item = addMemory();
  const directory = join(root, id);
  const kept = ["bot.json", "persona.md", "proposals.json", "main/rules.json"];
  const before = kept.map((path) => fs.statSync(join(directory, path)).ino);
  vi.mocked(fs.readFileSync).mockClear();
  store.putItem(id, { id: item.id, scope: mainScope, kind: "memory", text: "Updated memory", source: { kind: "user" } });
  for (const path of [...kept, "main/memory.json", "history.jsonl"]) {
    expect(vi.mocked(fs.readFileSync).mock.calls.filter(([file]) => file === join(directory, path))).toHaveLength(1);
  }
  expect(kept.map((path) => fs.statSync(join(directory, path)).ino)).toEqual(before);
  expect(store.items(id)).toMatchObject([{ id: item.id, text: "Updated memory" }]);
});

test("no-op saves do not create a transaction journal", () => {
  const generation = join(root, id, ".generation");
  const before = fs.readFileSync(generation, "utf8");
  vi.mocked(fs.openSync).mockClear();
  store.save({ id, name: "Before" });
  expect(vi.mocked(fs.openSync).mock.calls.map(([file]) => file)).toEqual([join(root, ".write-lock")]);
  expect(fs.readFileSync(generation, "utf8")).toBe(before);
});

test("invalid mutation IDs are rejected before reading a journal outside their bot directory", () => {
  const file = join(root, ".transaction.json");
  fs.writeFileSync(file, "{");
  expect(() => store.delete(".")).toThrow("invalid_bot_id");
  expect(fs.readFileSync(file, "utf8")).toBe("{");
});
