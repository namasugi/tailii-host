import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { createClaudeAutoCompactResolver } from "../src/chat/claudeAutoCompactWindow.js";
import { makeTempDir } from "./helpers.js";

function fixture(env: NodeJS.ProcessEnv = {}) {
  const home = makeTempDir("auto-compact");
  const configDir = path.join(home, ".claude");
  const cwd = path.join(home, "project");
  const managedDir = path.join(home, "managed");
  const resolver = createClaudeAutoCompactResolver({ env, configDir, managedDir });
  const write = (file: string, values: unknown): void => {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(values));
  };
  return {
    resolve: (model = "claude-opus-4-8", version: string | null = "2.1.334", api = false) => resolver({ model, version, cwd, api }),
    write,
  };
}

test.each([
  ["claude-fable-5-2", 400_000],
  ["claude-mythos-5", 400_000],
  ["claude-opus-4-7", 400_000],
  ["us.anthropic.claude-opus-4-8-v1:0", 400_000],
  ["claude-opus-4-8@20261120", 400_000],
  ["claude-sonnet-5", 400_000],
  ["claude-haiku-5-5", 400_000],
  ["claude-sonnet-4-6", 200_000],
  ["claude-sonnet-4-6[1m]", 1_000_000],
  ["unknown-model", 0],
])("resolves the automatic window for %s", (model, expected) => {
  const { resolve } = fixture();
  expect(resolve(model)).toBe(expected);
});

test("uses the session version and a first-party model cache when available", () => {
  const { resolve, write } = fixture();
  write(".claude.json", { autoCompactWindowsCache: { "claude-opus-4-8": 1_000_000 } });
  expect(resolve("claude-opus-4-8-20261120")).toBe(1_000_000);
  expect(resolve("claude-opus-4-8", "2.1.333")).toBe(1_000_000);
  expect(resolve("claude-opus-4-8", null)).toBe(0);
});

test("resolves per-model, top-level auto, and managed drop-ins by settings scope", () => {
  const { resolve, write } = fixture();
  write(".claude/settings.json", { autoCompactWindow: 130_000 });
  write("project/.claude/settings.json", { autoCompactWindow: 140_000 });
  write("project/.claude/settings.local.json", {
    autoCompactWindow: 150_000,
    modelSettings: { "claude-opus-4-8": { autoCompactWindow: 550_000 } },
  });
  expect(resolve("claude-opus-4-8-20261120[1m]")).toBe(550_000);
  expect(resolve("claude-sonnet-4-6")).toBe(150_000);
  write("managed/managed-settings.json", { autoCompactWindow: "auto" });
  expect(resolve()).toBe(400_000);
  write("managed/managed-settings.d/10-team.json", { autoCompactWindow: 800_000 });
  expect(resolve()).toBe(800_000);
  expect(resolve("claude-sonnet-4-6")).toBe(200_000);
  write("managed/managed-settings.d/20-security.json", { autoCompactEnabled: false });
  expect(resolve()).toBe(0);
});

test("honors environment formats, settings env and a sanitized SDK environment", () => {
  const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200", DISABLE_AUTO_COMPACT: "1" };
  const { resolve, write } = fixture(env);
  expect(resolve()).toBe(0);
  expect(resolve("claude-opus-4-8", "2.1.334", true)).toBe(400_000);
  write(".claude/settings.json", { env: { DISABLE_AUTO_COMPACT: "" } });
  expect(resolve()).toBe(100_000);
  write(".claude/settings.json", { env: { DISABLE_AUTO_COMPACT: "", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1M" } });
  expect(resolve()).toBe(1_000_000);
  expect(resolve("claude-sonnet-4-6")).toBe(200_000);
  write(".claude/settings.json", { env: { DISABLE_AUTO_COMPACT: "", CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" } });
  expect(resolve("claude-opus-4-8", "2.1.334", true)).toBe(200_000);
});
