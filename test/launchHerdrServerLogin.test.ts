import { expect, it, vi } from "vitest";
import { ensureHerdrServerStarted } from "../src/commands/launch.js";

it("darwin 以外ではログインの判定を省いて自分で起こす", async () => {
  const loginKind = vi.fn();
  const ensureHub = vi.fn();
  const requestSpawn = vi.fn();
  const spawnLocal = vi.fn();
  await ensureHerdrServerStarted({ herdrSession: "default", platform: "linux", loginKind, ensureHub, requestSpawn, spawnLocal });
  expect(loginKind).not.toHaveBeenCalled();
  expect(ensureHub).not.toHaveBeenCalled();
  expect(requestSpawn).not.toHaveBeenCalled();
  expect(spawnLocal).toHaveBeenCalledTimes(1);
});

it("画面のログインでは自分で起こす", async () => {
  const loginKind = vi.fn().mockResolvedValue("screen");
  const ensureHub = vi.fn();
  const requestSpawn = vi.fn();
  const spawnLocal = vi.fn();
  await ensureHerdrServerStarted({ herdrSession: "work", platform: "darwin", loginKind, ensureHub, requestSpawn, spawnLocal });
  expect(loginKind).toHaveBeenCalledTimes(1);
  expect(ensureHub).not.toHaveBeenCalled();
  expect(requestSpawn).not.toHaveBeenCalled();
  expect(spawnLocal).toHaveBeenCalledTimes(1);
});

it("画面ログインからの直接起動も、応答と ASID が確認できた子 PID を記録する", async () => {
  const ready = Promise.withResolvers<boolean>();
  const record = vi.fn().mockResolvedValue(undefined);
  await ensureHerdrServerStarted({
    herdrSession: "work", platform: "darwin", loginKind: async () => "screen",
    spawnLocal: () => 41,
    guiWitness: { current: async () => 17, ready: () => ready.promise, record },
  });
  expect(record).not.toHaveBeenCalled();
  ready.resolve(true);
  await vi.waitFor(() => expect(record).toHaveBeenCalledExactlyOnceWith("work", 41, 17));
});

it("直接起動の前後で ASID が変わった場合は記録しない", async () => {
  const checked = Promise.withResolvers<void>();
  const current = vi.fn().mockResolvedValueOnce(17).mockImplementationOnce(async () => {
    checked.resolve();
    return 18;
  });
  const record = vi.fn();
  await ensureHerdrServerStarted({
    herdrSession: "work", platform: "darwin", loginKind: async () => "screen",
    spawnLocal: () => 41,
    guiWitness: { current, ready: async () => true, record },
  });
  await checked.promise;
  expect(record).not.toHaveBeenCalled();
});

it("GUI 証跡を読む途中で画面ログインを失ったら hub に同じ名前の起動を頼む", async () => {
  const loginKind = vi.fn().mockResolvedValueOnce("screen").mockResolvedValue("unknown");
  const ensureHub = vi.fn();
  const requestSpawn = vi.fn().mockResolvedValue("started");
  const spawnLocal = vi.fn();
  const record = vi.fn();
  await ensureHerdrServerStarted({
    herdrSession: "work", platform: "darwin", loginKind, ensureHub, requestSpawn, spawnLocal,
    guiWitness: { current: async () => null, ready: async () => false, record },
  });
  expect(ensureHub).toHaveBeenCalledTimes(1);
  expect(requestSpawn).toHaveBeenCalledExactlyOnceWith("work");
  expect(spawnLocal).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
});

it.each([true, false])("hub が使えずログインの判定が不明な場合は、取り残しの証拠を確かめる（%s）", async (lost) => {
  const loginKind = vi.fn().mockResolvedValue("unknown");
  const ensureHub = vi.fn();
  const requestSpawn = vi.fn().mockResolvedValue("unavailable");
  const spawnLocal = vi.fn();
  const bootstrapLost = vi.fn().mockResolvedValue(lost);
  await ensureHerdrServerStarted({
    herdrSession: "work", platform: "darwin", loginKind, ensureHub, requestSpawn, spawnLocal,
    bootstrapLost,
  });
  expect(requestSpawn).toHaveBeenCalledExactlyOnceWith("work");
  expect(bootstrapLost).toHaveBeenCalledTimes(1);
  expect(spawnLocal).toHaveBeenCalledTimes(lost ? 0 : 1);
});

it.each([
  ["tailii", "other", "started"],
  ["default", "other", "started"],
  ["work", "unknown", "started"],
  ["work", "other", "refused"],
  ["work", "unknown", "unavailable"],
] as const)("画面側と確認できないときは hub へ収容先を渡す（%s、%s、%s）", async (herdrSession, kind, result) => {
  const calls: string[] = [];
  await ensureHerdrServerStarted({
    herdrSession,
    platform: "darwin",
    loginKind: async () => { calls.push("ログイン判定"); return kind; },
    bootstrapLost: async () => false,
    ensureHub: async () => {
      await Promise.resolve();
      calls.push("hub の起動保証が完了");
    },
    requestSpawn: async (session) => { calls.push(`起動依頼 ${session}`); return result; },
    spawnLocal: () => { calls.push("自分で起動"); },
  });
  expect(calls).toEqual([
    "ログイン判定", "hub の起動保証が完了", `起動依頼 ${herdrSession}`,
    ...(result === "started" ? [] : ["自分で起動"]),
  ]);
});
