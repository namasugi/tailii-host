import { expect, it, vi } from "vitest";
import { loginBootstrapLost, loginSessionKind } from "../src/shared/loginSession.js";

it.each([
  [" Aqua\n", "screen"],
  ["Background\n", "other"],
  ["System", "other"],
  [" \t\n", "unknown"],
  ["Could not get manager name.\n", "unknown"],
] as const)("managername の出力 %j を %s と判定する", async (stdout, kind) => {
  const run = vi.fn().mockResolvedValue({ stdout });
  await expect(loginSessionKind({ platform: "darwin", run })).resolves.toBe(kind);
  expect(run).toHaveBeenCalledExactlyOnceWith("/bin/launchctl", ["managername"], { timeout: 1_000 });
});

it.each([new Error("実行失敗"), { killed: true, signal: "SIGTERM" }])("実行失敗・時間切れは unknown", async (error) => {
  const run = vi.fn().mockRejectedValue(error);
  await expect(loginSessionKind({ platform: "darwin", run })).resolves.toBe("unknown");
});

it("darwin 以外では launchctl を実行しない", async () => {
  const run = vi.fn();
  await expect(loginSessionKind({ platform: "linux", run })).resolves.toBe("unknown");
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ["標準出力", { stdout: "Could not get manager name.\n", stderr: "" }, true],
  ["名前", { stdout: "Aqua\n", stderr: "" }, false],
])("managername の %s から取り残しを判定する", async (_label, result, lost) => {
  const run = vi.fn().mockResolvedValue(result);
  await expect(loginBootstrapLost({ platform: "darwin", run })).resolves.toBe(lost);
});

it("managername が失敗して標準エラーに出しても取り残しと判定し、時間切れは取り残しとしない", async () => {
  const failed = Object.assign(new Error("exit 1"), { stdout: "", stderr: "Could not get manager name.\n" });
  await expect(loginBootstrapLost({ platform: "darwin", run: vi.fn().mockRejectedValue(failed) })).resolves.toBe(true);
  await expect(loginBootstrapLost({ platform: "darwin", run: vi.fn().mockRejectedValue({ killed: true }) })).resolves.toBe(false);
  await expect(loginBootstrapLost({ platform: "linux", run: vi.fn() })).resolves.toBe(false);
});
