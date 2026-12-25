import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { herdrSessionSocketPath } from "../src/backend/herdrSocket.js";
import { writeSessionBackendKind } from "../src/backend/sessionBackend.js";
import { listHerdrTerminalShells } from "../src/terminal/herdrTerminalHost.js";
import { listTerminalShells } from "../src/terminal/terminalShells.js";
import { makeTempStore } from "./helpers.js";

let installed = true;
vi.mock("../src/backend/herdr.js", async (original) => ({ ...await original<object>(), herdrInstalled: () => installed }));
vi.mock("../src/terminal/herdrTerminalHost.js", () => ({ listHerdrTerminalShells: vi.fn(() => Promise.resolve([])) }));
vi.mock("../src/terminal/tmuxTerminalHost.js", () => ({ listTmuxTerminalShells: vi.fn(() => Promise.resolve([])) }));

const made: string[] = [];
/** サーバーが動いている herdr セッションを装う。 */
function run(session: string): void {
  const socket = herdrSessionSocketPath(session)!;
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, "");
  made.push(socket);
}
const asked = () => vi.mocked(listHerdrTerminalShells).mock.calls.at(-1)![0];

afterEach(() => {
  for (const socket of made.splice(0)) fs.rmSync(socket);
  writeSessionBackendKind("tmux");
});

it("収容先の設定を替えた後も、herdr に残したシェルを数える", async () => {
  const store = makeTempStore();
  store.put({ name: "web-1", cwd: "/", createdAt: 1, backend: "herdr", herdrSession: "work" });
  run("default");
  for (const kind of ["herdr", "tmux"] as const) {
    writeSessionBackendKind(kind);
    await listTerminalShells(store);
    // 動いていないセッションには聞かない。
    expect(asked()).toEqual(["default"]);
  }
  run("work");
  await listTerminalShells(store);
  expect(asked()).toEqual(["default", "work"]);
  // herdr を使っていなければ、残った socket のせいで片付けが止まらないようにする。
  installed = false;
  await listTerminalShells(makeTempStore());
  expect(asked()).toEqual([]);
});
