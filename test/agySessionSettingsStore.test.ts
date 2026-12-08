// agySessionSettingsStore.test.ts — agy の会話ごとのモード・モデルの記録

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgySessionSettingsStore } from "../src/agy/agySessionSettingsStore.js";

describe("agy の会話ごとのモード・モデルの記録", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-agy-settings-"));
    file = path.join(root, "host", "agy-session-settings.json");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("渡した項目だけを書き換え、別の hub（作り直した記録）からも読める", () => {
    const store = new AgySessionSettingsStore(file);
    expect(store.get("conv-a")).toBeNull();

    store.remember("conv-a", { modeId: "auto" });
    store.remember("conv-a", { modelId: "gemini-4-carbon" });
    store.remember("conv-a", { thoughtLevel: "xhigh" });
    store.remember("conv-b", { modeId: "plan" });
    expect(store.get("conv-a")).toEqual({ modeId: "auto", modelId: "gemini-4-carbon", thoughtLevel: "xhigh" });

    // モードだけを変えても、モデル・工数は残る。
    store.remember("conv-a", { modeId: "default" });
    expect(store.get("conv-a")).toEqual({ modeId: "default", modelId: "gemini-4-carbon", thoughtLevel: "xhigh" });

    const reopened = new AgySessionSettingsStore(file);
    expect(reopened.get("conv-a")).toEqual({ modeId: "default", modelId: "gemini-4-carbon", thoughtLevel: "xhigh" });
    expect(reopened.get("conv-b")).toEqual({ modeId: "plan" });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agy-session-settings.json"]);
  });

  it("同じ値は書き直さず、空の値は覚えない", () => {
    const store = new AgySessionSettingsStore(file);
    store.remember("conv-a", { modeId: "auto" });
    const timestamp = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(file, timestamp, timestamp);

    store.remember("conv-a", { modeId: "auto" });
    store.remember("conv-a", { modeId: "" });
    store.remember("conv-a", {});
    store.remember("", { modeId: "plan" });
    expect(fs.statSync(file).mtimeMs).toBe(timestamp.getTime());
    expect(store.get("conv-a")).toEqual({ modeId: "auto" });
  });

  it("上限を超えたら、長く触っていない会話から捨てる", () => {
    let now = 1_000;
    const store = new AgySessionSettingsStore(file, 2, () => now++);
    store.remember("conv-1", { modeId: "auto" });
    store.remember("conv-2", { modeId: "plan" });
    // conv-1 を触り直すと、いちばん古いのは conv-2 になる。
    store.remember("conv-1", { modelId: "gemini-4-neon" });
    store.remember("conv-3", { modeId: "accept-edits" });

    expect(store.get("conv-2")).toBeNull();
    expect(store.get("conv-1")).toEqual({ modeId: "auto", modelId: "gemini-4-neon" });
    expect(store.get("conv-3")).toEqual({ modeId: "accept-edits" });

    // 読み直しても、触った順が保たれる。
    const reopened = new AgySessionSettingsStore(file, 2, () => now++);
    reopened.remember("conv-4", { modeId: "auto" });
    expect(reopened.get("conv-1")).toBeNull();
    expect(reopened.get("conv-3")).toEqual({ modeId: "accept-edits" });
  });

  it("開き直した会話（読み出した会話）は新しい側へ寄せ、設定を変えずに使い続けていても捨てない", () => {
    let now = 1_000;
    const store = new AgySessionSettingsStore(file, 2, () => now++);
    store.remember("conv-daily", { modeId: "auto" });
    store.remember("conv-2", { modeId: "plan" });
    // 毎日開き直しているが、モードは変えていない。
    expect(store.get("conv-daily")).toEqual({ modeId: "auto" });
    store.remember("conv-3", { modeId: "plan" });
    expect(store.get("conv-2")).toBeNull();
    expect(store.get("conv-daily")).toEqual({ modeId: "auto" });

    // 寄せた順は、hub を入れ替えても保たれる。
    const reopened = new AgySessionSettingsStore(file, 2, () => now++);
    reopened.remember("conv-4", { modeId: "plan" });
    expect(reopened.get("conv-3")).toBeNull();
    expect(reopened.get("conv-daily")).toEqual({ modeId: "auto" });
  });

  it.each(["{", "null", "[]", '{"conversations": 5}', '{"conversations": {"conv-a": {"modeId": 7}}}'])(
    "壊れた記録 %s は何も覚えていない扱いにし、次の記録で直す",
    (invalid) => {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, invalid);
      const store = new AgySessionSettingsStore(file);
      expect(store.get("conv-a")).toBeNull();
      store.remember("conv-a", { modeId: "auto" });
      expect(new AgySessionSettingsStore(file).get("conv-a")).toEqual({ modeId: "auto" });
    },
  );

  it("thoughtLevel に null を渡すと工数の記録だけを消し、空になった会話はエントリごと削除する", () => {
    const store = new AgySessionSettingsStore(file);
    store.remember("conv-a", { modelId: "gemini-4-neon", thoughtLevel: "xhigh" });
    store.remember("conv-b", { thoughtLevel: "low" });
    expect(store.get("conv-a")).toEqual({ modelId: "gemini-4-neon", thoughtLevel: "xhigh" });

    // modelId を Orchestrator に変えつつ thoughtLevel を消去する。
    store.remember("conv-a", { modelId: "gemini-pro-orchestrator-neon", thoughtLevel: null });
    expect(store.get("conv-a")).toEqual({ modelId: "gemini-pro-orchestrator-neon" });

    // thoughtLevel しか無かった conv-b を消去すると null になる。
    store.remember("conv-b", { thoughtLevel: null });
    expect(store.get("conv-b")).toBeNull();

    // 再読み込みしても消去が保たれる。
    const reopened = new AgySessionSettingsStore(file);
    expect(reopened.get("conv-a")).toEqual({ modelId: "gemini-pro-orchestrator-neon" });
    expect(reopened.get("conv-b")).toBeNull();
  });

  it("書けなくても例外を返さず、動いている間は覚えている", () => {
    fs.mkdirSync(file, { recursive: true });
    const store = new AgySessionSettingsStore(file);
    expect(() => store.remember("conv-a", { modeId: "auto" })).not.toThrow();
    expect(store.get("conv-a")).toEqual({ modeId: "auto" });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agy-session-settings.json"]);
  });
});
