import { afterEach, beforeEach, expect, it } from "vitest";
import { writeSessionBackendKind, type SessionBackendKind } from "../src/backend/sessionBackend.js";
import { TerminalBackends } from "../src/terminal/terminalBackends.js";
import type { TerminalTarget } from "../src/terminal/terminalHost.js";
import { makeTempStore } from "./helpers.js";

let store: ReturnType<typeof makeTempStore>;
let calls: string[];
let shells: Record<SessionBackendKind, string[]>;
let broken: Set<SessionBackendKind>;
let running: Set<SessionBackendKind>;
let logged: string[];

const target = (id: string, kind: TerminalTarget["kind"]) => ({ id, kind }) as TerminalTarget;
const backend = (kind: SessionBackendKind) => ({
  targets: ({ session }: { session: string | undefined }) => {
    calls.push(`${kind} targets ${session ?? "-"}`);
    if (broken.has(kind)) return Promise.reject(new Error("壊れている"));
    return Promise.resolve([
      ...(session === undefined ? [] : [target(`${kind}:${session}`, "conversation")]), ...shells[kind].map((id) => target(id, "shell")),
    ]);
  },
  createShell: (cwd: string) => { calls.push(`${kind} createShell ${cwd}`); return Promise.resolve(target("new", "shell")); },
  restoreConversationSize: (session: string) => { calls.push(`${kind} restore ${session}`); return Promise.resolve(); },
});
const backends = () => new TerminalBackends({
  store, hosts: { herdr: backend("herdr"), tmux: backend("tmux") }, running: (kind) => running.has(kind), log: (message) => logged.push(message),
});
const ids = async (session?: string) => (await backends().targets({ cwd: "/w", session })).map(({ id }) => id);

beforeEach(() => {
  store = makeTempStore();
  store.put({ name: "on-herdr", cwd: "/w", createdAt: 1, backend: "herdr" });
  store.put({ name: "on-tmux", cwd: "/w", createdAt: 1 });
  store.put({ name: "api", cwd: "/w", createdAt: 1, executionRoute: "api" });
  store.put({ name: "agy", cwd: "/w", createdAt: 1, agent: "agy" });
  calls = [];
  logged = [];
  shells = { herdr: ["h1"], tmux: ["t1"] };
  broken = new Set();
  running = new Set(["herdr", "tmux"]);
});
afterEach(() => writeSessionBackendKind("tmux"));

it("会話は会話の収容先で開き、シェルは両方から探す", async () => {
  expect(await ids("on-herdr")).toEqual(["herdr:on-herdr", "h1", "t1"]);
  expect(await ids("on-tmux")).toEqual(["tmux:on-tmux", "h1", "t1"]);
  // 端末の無い会話では、シェルだけ。
  expect(await ids("api")).toEqual(["h1", "t1"]);
  expect(await ids("agy")).toEqual(["h1", "t1"]);
  expect(await ids()).toEqual(["h1", "t1"]);
});

it("選んでいない収容先は、動いているときだけ聞き、失敗しても開ける", async () => {
  running.delete("herdr");
  expect(await ids("on-tmux")).toEqual(["tmux:on-tmux", "t1"]);
  expect(calls).toEqual(["tmux targets on-tmux"]);
  running.add("herdr");
  broken.add("herdr");
  expect(await ids("on-tmux")).toEqual(["tmux:on-tmux", "t1"]);
  expect(logged).toEqual([expect.stringContaining("herdr")]);
  // 会話のある側の失敗は、そのまま伝える。
  await expect(ids("on-herdr")).rejects.toThrow("壊れている");
  // 選んでいる側の失敗を伝えるのは、ほかに会話の端末が無いときだけ。
  writeSessionBackendKind("herdr");
  expect(await ids("on-tmux")).toEqual(["tmux:on-tmux", "t1"]);
  await expect(ids()).rejects.toThrow("壊れている");
  await expect(ids("api")).rejects.toThrow("壊れている");
});

it("戻る先のシェルが見つからなくても、探せなかった収容先があるうちは、無いことにしない", async () => {
  const back = async (tab: string) => (await backends().targets({ cwd: "/w", session: "on-tmux", tab })).map(({ id }) => id);
  broken.add("herdr");
  await expect(back("h1")).rejects.toThrow("壊れている");
  expect(await back("t1")).toEqual(["tmux:on-tmux", "t1"]);
  broken.clear();
  expect(await back("other")).toEqual(["tmux:on-tmux", "h1", "t1"]);
});

it("新しいシェルは、いま選んでいる収容先に作る", async () => {
  await backends().createShell("/w");
  writeSessionBackendKind("herdr");
  await backends().createShell("/w");
  expect(calls).toEqual(["tmux createShell /w", "herdr createShell /w"]);
});

it("大きさは、会話の収容先に戻させる", async () => {
  for (const session of ["on-herdr", "on-tmux", "api", "agy"]) await backends().restoreConversationSize(session);
  expect(calls).toEqual(["herdr restore on-herdr", "tmux restore on-tmux"]);
});
