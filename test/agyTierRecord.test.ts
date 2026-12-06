import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgyTierRecorder, readObservedAgyTier } from "../src/shared/agyTierRecord.js";

describe("Antigravity のプラン記録", () => {
  let root: string;
  let file: string;
  const pro = { id: "g1-pro-tier", name: "Google AI Pro" };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-agy-tier-"));
    file = path.join(root, "host", "agy-tier.json");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("ID と名前だけを書き、同じプランなら保存済みのファイルを置き換えない", () => {
    const recorder = new AgyTierRecorder(file);
    const observed = { ...pro, upgradeUri: "https://example.com/upgrade" };
    expect(readObservedAgyTier(file)).toBeNull();
    recorder.observe(observed);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(pro));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readObservedAgyTier(file)).toEqual(pro);

    const timestamp = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(file, timestamp, timestamp);
    recorder.observe(observed);
    expect(fs.statSync(file).mtimeMs).toBe(timestamp.getTime());

    const ultra = { id: "g1-ultra-tier", name: "Google AI Ultra" };
    recorder.observe(ultra);
    expect(readObservedAgyTier(file)).toEqual(ultra);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agy-tier.json"]);
  });

  it.each(["{", "null", "[]", '{"id": 5, "name": "Pro"}', '{"id": "pro", "name": " "}'])(
    "破損した記録 %s は未観測扱いにし、新たに観測したら修復する",
    (invalid) => {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, invalid);
      expect(readObservedAgyTier(file)).toBeNull();
      new AgyTierRecorder(file).observe(pro);
      expect(readObservedAgyTier(file)).toEqual(pro);
    },
  );

  it("置き換えできなければ一時ファイルを片付け、呼び出し元に例外を返さない", () => {
    fs.mkdirSync(file, { recursive: true });
    expect(() => new AgyTierRecorder(file).observe(pro)).not.toThrow();
    expect(readObservedAgyTier(file)).toBeNull();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agy-tier.json"]);
  });
});
