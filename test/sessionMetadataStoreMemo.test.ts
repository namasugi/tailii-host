// sessionMetadataStoreMemo.test.ts — SessionMetadataStore の読み取り控え（readMemo）。
// get / all は stat が変わらない限り読み直さず、外部の書き換え・削除・put は必ず反映する。

import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { makeTempDir } from "./helpers.js";

// ESM の名前空間は spyOn できないので、観察したい fs 関数だけ包む（中身は実物）。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = vi.fn(actual.readFileSync);
  const renameSync = vi.fn(actual.renameSync);
  const statSync = vi.fn(actual.statSync);
  const wrapped = { ...actual, readFileSync, renameSync, statSync };
  return { ...wrapped, default: wrapped };
});

const read = vi.mocked(fs.readFileSync);
const rename = vi.mocked(fs.renameSync);
const stat = vi.mocked(fs.statSync);
beforeEach(() => {
  read.mockClear();
  rename.mockClear();
  stat.mockClear();
});

function setup(prefix: string): { base: string; store: SessionMetadataStore } {
  const base = makeTempDir(prefix);
  return { base, store: new SessionMetadataStore(base) };
}

describe("SessionMetadataStore の読み取り控え", () => {
  test("get は控えに当たれば読み直さず、複製を返す", () => {
    const { base, store } = setup("memo-get");
    fs.writeFileSync(path.join(base, "a.json"), JSON.stringify({ name: "a", cwd: "/a", createdAt: 1 }));
    read.mockClear();
    const first = store.get("a");
    expect(first).toEqual({ name: "a", cwd: "/a", createdAt: 1 });
    expect(read).toHaveBeenCalledTimes(1);
    first!.cwd = "/mutated";
    expect(store.get("a")).toEqual({ name: "a", cwd: "/a", createdAt: 1 });
    expect(store.get("a")).not.toBe(store.get("a"));
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("外部からの書き換え（同じ大きさ・別 inode）と削除は次の get / all に必ず現れる", () => {
    const { base, store } = setup("memo-external");
    const file = path.join(base, "a.json");
    store.put({ name: "a", cwd: "/a", createdAt: 1 });
    expect(store.get("a")?.cwd).toBe("/a");
    // その場で同じ大きさへ書き換える（mtime / ctime が変わる）。
    fs.writeFileSync(file, JSON.stringify({ name: "a", cwd: "/b", createdAt: 1 }));
    expect(store.get("a")?.cwd).toBe("/b");
    expect(store.all()).toEqual([{ name: "a", cwd: "/b", createdAt: 1 }]);
    // 別の書き手の atomic rename（別 inode）。mtime を元へ戻しても inode / ctime で気付く。
    const before = fs.statSync(file);
    const tmp = `${file}.other.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ name: "a", cwd: "/c", createdAt: 1 }));
    fs.utimesSync(tmp, before.atime, before.mtime);
    fs.renameSync(tmp, file);
    expect(store.get("a")?.cwd).toBe("/c");
    expect(store.all().map((meta) => meta.cwd)).toEqual(["/c"]);
    // 壊れた内容は null（控えを返し続けない）。
    fs.writeFileSync(file, "{");
    expect(store.get("a")).toBeNull();
    expect(store.all()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ name: "a", cwd: "/d", createdAt: 1 }));
    expect(store.get("a")?.cwd).toBe("/d");
    fs.unlinkSync(file);
    expect(store.get("a")).toBeNull();
    expect(store.all()).toEqual([]);
  });

  test("put 直後の get / all はファイルを読み直さず、put した内容を返す", () => {
    const { base, store } = setup("memo-put");
    store.put({ name: "a", cwd: "/a", createdAt: 1, agent: "codex", tmuxPaneId: "%3" });
    store.put({ name: "b", cwd: "/b", createdAt: 2 });
    read.mockClear();
    expect(store.get("a")).toEqual({ name: "a", cwd: "/a", createdAt: 1, agent: "codex", tmuxPaneId: "%3" });
    expect(store.all().sort((x, y) => x.name.localeCompare(y.name)).map((meta) => meta.cwd)).toEqual(["/a", "/b"]);
    expect(read).not.toHaveBeenCalled();
    // 上書きの put は控えも差し替える。
    store.put({ name: "a", cwd: "/a2", createdAt: 1 });
    expect(store.get("a")).toEqual({ name: "a", cwd: "/a2", createdAt: 1 });
    expect(read).not.toHaveBeenCalled();
    // 控えは decode 後の形（読み直したときと同じ）。不正な tmuxPaneId は落ちる。
    store.put({ name: "c", cwd: "/c", createdAt: 3, tmuxPaneId: "bogus" });
    expect(store.get("c")).toEqual({ name: "c", cwd: "/c", createdAt: 3 });
    expect(new SessionMetadataStore(base).get("c")).toEqual(store.get("c"));
  });

  test("all は stat の変わったファイルだけ読み直す。別インスタンスの put / 削除も反映する", () => {
    const { base, store } = setup("memo-all");
    const other = new SessionMetadataStore(base);
    for (const name of ["a", "b", "c"]) other.put({ name, cwd: `/${name}`, createdAt: 0 });
    fs.writeFileSync(path.join(base, "broken.json"), "{");
    const sorted = (): string[] => store.all().map((meta) => meta.cwd).sort();
    expect(sorted()).toEqual(["/a", "/b", "/c"]);
    read.mockClear();
    expect(sorted()).toEqual(["/a", "/b", "/c"]);
    // 壊れたファイルは控えず毎回読む（allAsync と同じ扱い）。それ以外は読まない。
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    other.put({ name: "b", cwd: "/b2", createdAt: 0 });
    fs.unlinkSync(path.join(base, "c.json"));
    expect(sorted()).toEqual(["/a", "/b2"]);
    expect(read).toHaveBeenCalledTimes(2); // b（変更）と broken
    expect(store.get("c")).toBeNull();
  });

  test("discardApiAgentOpen は控えも消す", () => {
    const { store } = setup("memo-discard");
    store.put({ name: "api", cwd: "/a", createdAt: 0, executionRoute: "api", providerSessionId: "conv-1" });
    expect(store.get("api")?.executionRoute).toBe("api");
    store.discardApiAgentOpen("api", "conv-1");
    expect(store.get("api")).toBeNull();
    expect(store.all()).toEqual([]);
  });

  test("put の rename と stat の間に同 inode・同サイズの上書きがあれば控えない", () => {
    const { base, store } = setup("memo-put-race");
    const realRename = rename.getMockImplementation()!;
    const realStat = stat.getMockImplementation()!;
    rename.mockImplementationOnce((from, to) => {
      realRename(from, to);
      const overwritten = JSON.stringify({ name: "a", cwd: "/b", createdAt: 1 });
      const fd = fs.openSync(String(to), "w");
      fs.writeSync(fd, overwritten);
      fs.closeSync(fd);
      const st = realStat(String(to));
      fs.utimesSync(String(to), st.atime, new Date(st.mtimeMs + 1000));
    });
    store.put({ name: "a", cwd: "/a", createdAt: 1 });
    read.mockClear();
    expect(store.get("a")?.cwd).toBe("/b");
    expect(read).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(base, "a.json"))).toBe(true);
  });

  test("sameStat は dev が変わったら読み直す", () => {
    const { base, store } = setup("memo-dev");
    store.put({ name: "d", cwd: "/d", createdAt: 1 });
    const realStat = stat.getMockImplementation()!;
    const current = realStat(path.join(base, "d.json"));
    read.mockClear();
    stat.mockReturnValueOnce(
      Object.assign(Object.create(Object.getPrototypeOf(current)), current, { dev: current.dev + 1 }),
    );
    expect(store.get("d")?.cwd).toBe("/d");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
