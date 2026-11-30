import { afterEach, describe, expect, it, vi } from "vitest";
import { runTaskCommand } from "../src/commands/taskCommand.js";

afterEach(() => vi.restoreAllMocks());

describe("廃止した旧タスクコマンド", () => {
  it("何も実行せず、ops task への移り先を案内して終了コード 2 を返す", async () => {
    let stderr = "";
    let stdout = "";
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string, done?: () => void) => { stderr += chunk; done?.(); return true; }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string, done?: () => void) => { stdout += chunk; done?.(); return true; }) as never);
    expect(await runTaskCommand(["add", "--cwd", "/work"])).toBe(2);
    expect(stderr).toContain("ops task create");
    expect(stdout).toBe("");
    expect(await runTaskCommand(["list", "--json"])).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: "task_command_removed" });
  });
});
