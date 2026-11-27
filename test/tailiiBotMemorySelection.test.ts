import { describe, expect, it } from "vitest";
import { autoMemory, closureMemory, codePointLength } from "../src/tailiiBot/memorySelection.js";
import { sameScope } from "../src/tailiiBot/store.js";
import type { TailiiBotItem, TailiiBotScope } from "../src/tailiiBot/types.js";

const main = { kind: "main" } as const;
const first = { kind: "task", id: "first" } as const;
const second = { kind: "task", id: "second" } as const;
const mission = { kind: "projectMission", id: "mission" } as const;
const projectA = { kind: "project", id: "/a" } as const;
const projectB = { kind: "project", id: "/b" } as const;

function group(scope: TailiiBotScope, items: Array<Partial<TailiiBotItem> & { id: string }>) {
  return {
    scope, heading: `### ${scope.id ?? scope.kind}`, items: items.map((item): TailiiBotItem => ({
      scope, kind: "memory", source: { kind: "user" }, createdAt: 0, text: "😀", ...item,
    })),
  };
}

describe("自分で起きる仕事で使う記憶", () => {
  it("タスクごとに等分し、残りを次のタスクと共通の段へ回す", () => {
    const result = autoMemory([
      group(main, [
        { id: "common", title: "更新", text: "😀".repeat(2300) },
        { id: "overflow", text: "余" },
      ]),
      group(mission, [{ id: "shared", title: "エクスポート", text: "😀".repeat(300) }]),
      group(first, [
        { id: "first-related", title: "入力", text: "😀".repeat(600), createdAt: 1 },
        { id: "first-overflow", title: "エクスポート 更新", text: "😀".repeat(901) },
      ]),
      group(second, [{ id: "second-related", title: "エクスポート", text: "😀".repeat(1800) }]),
    ], [{ scopes: [first, mission], text: "入力" }, { scopes: [second, mission], text: "エクスポートと更新" }],
    ({ id }) => id, sameScope);

    expect(result.lines).toEqual([
      "### first", "first-related", "### mission", "shared", "### second", "second-related", "### main", "common",
    ]);
    expect(result.recalled).toEqual(["first-related", "shared", "second-related", "common"]);
  });

  it("共通の段だけなら 5,000 字使い、関連度の後に利用者と新しさで選ぶ", () => {
    const result = autoMemory([group(main, [
      { id: "other-script", title: "ひらがなを", source: { kind: "bot" }, text: "😀" },
      { id: "bot", source: { kind: "bot" }, createdAt: 9 },
      { id: "older", createdAt: 2 },
      { id: "newer", createdAt: 3 },
      { id: "latin", title: "EXPORT", source: { kind: "bot" }, text: "😀".repeat(800) },
      { id: "han-katakana", title: "公開手順 エクスポート", source: { kind: "bot" }, text: "😀".repeat(4197) },
    ])], [{ scopes: [main], text: "Ｅｘｐｏｒｔで公開手順とエクスポートとひらがなを見直す" }], ({ id }) => id, sameScope);
    expect(result.lines).toEqual(["### main", "han-katakana", "latin", "newer", "older", "bot"]);
    expect(result.recalled).toEqual(["han-katakana", "latin"]);
  });

  it("閉じる見直しでは索引と関連本文を別々に、行き先の数で等分する", () => {
    const fullIndex = Array.from({ length: 70 }, (_, index) => ({
      id: `other-${index}`, title: "索引".repeat(20), text: "照合しない本文", createdAt: 10,
    }));
    const result = closureMemory([
      group(projectA, [
        ...fullIndex,
        { id: "pinned", title: "常用資料", pinned: true },
        { id: "both", title: "配布方法", text: "😀".repeat(500) + "ビルド" },
        { id: "only-a", title: "ＣＩと配布方法", text: "😀".repeat(1997) },
        { id: "over-budget", title: "配布方法", text: "溢" },
      ]),
      group(projectB, [
        { id: "elsewhere", title: "ビルド", text: "別の場所だけの手順" },
        { id: "only-b", title: "配布方法", text: "😀".repeat(2501) },
      ]),
    ], [{ text: "配布方法" }, { title: "ビルド", text: "CI", projectPath: "/a" }],
    ({ id, title }) => `${id} ${title}`, ({ text }) => text, new Map());

    const closingIndex = result.lines.slice(0, result.lines.indexOf("#### 関連する記憶の本文"));
    expect(codePointLength(closingIndex.join("\n"))).toBeLessThanOrEqual(2500);
    expect(closingIndex).toContain("pinned 常用資料");
    expect(closingIndex.at(-1)).toMatch(/^ほかに \d+ 件$/);
    expect(result.lines.slice(result.lines.indexOf("### /b"))).toEqual([
      "### /b", "#### 記憶の索引", "elsewhere ビルド", "only-b 配布方法",
    ]);
    expect(result.recalled).toEqual(["both", "only-a"]);
    expect(codePointLength(result.lines[result.lines.indexOf("#### 関連する記憶の本文") + 1]!) +
      codePointLength(result.lines[result.lines.indexOf("#### 関連する記憶の本文") + 2]!)).toBe(2500);
  });
});
