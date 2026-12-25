import { beforeEach, expect, it, vi } from "vitest";
import { ttyIdle } from "../src/terminal/ttyProcesses.js";

/** 端末にいるもの。`ps` に頼んだ欄だけが、桁をそろえて返る。 */
let listed: { ucomm: string; args: string }[];
vi.mock("../src/shared/execActive.js", () => ({
  execFileActiveAsync: (_command: string, args: string[]) => {
    const columns = args.filter((_, at) => args[at - 1] === "-o").map((column) => column.replace("=", "") as "ucomm" | "args");
    const rows = args[args.indexOf("-t") + 1] === "ttys012" ? listed : [];
    return Promise.resolve({ stdout: rows.map((row) => `${columns.map((name) => row[name].padEnd(16)).join(" ")}\n`).join(""), stderr: "" });
  },
}));

const shell = { ucomm: "zsh", args: "-zsh" };
const idle = () => ttyIdle("/dev/ttys012");
beforeEach(() => { listed = [shell]; });

it("待っているシェルだけなら空いていて、ほかに何か動いていれば使用中", async () => {
  expect(await idle()).toBe(true);
  for (const args of ["sleep 300", "node server.js", "git fetch", "git log --grep fsmonitor--daemon"]) {
    listed = [shell, { ucomm: args.split(" ")[0]!, args }];
    expect([args, await idle()]).toEqual([args, false]);
  }
  // 読めなければ、使用中とみなす。
  listed = [];
  expect(await idle()).toBe(false);
  expect(await ttyIdle("??")).toBe(false);
});

it("シェルや git が自分で裏に残すものは、数えない", async () => {
  listed = [
    shell,
    { ucomm: "gitstatusd-darwi", args: "/Users/x/.cache/gitstatus/gitstatusd-darwin-arm64 -G v1.5.4 -s -1" },
    { ucomm: "git", args: "/Library/Developer/CommandLineTools/usr/libexec/git-core/git fsmonitor--daemon run --detach --ipc-threads=8" },
    { ucomm: "git", args: "git credential-cache--daemon /Users/x/.cache/git/credential/socket" },
  ];
  expect(await idle()).toBe(true);
  listed.push({ ucomm: "git", args: "git fetch --all" });
  expect(await idle()).toBe(false);
});
