import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { McpSkillCatalog } from "../src/chat/mcpSkillCatalog.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { decodeControlMessage } from "../src/protocol.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok, startEngine } from "./helpers.js";

function skillListing(
  isInitial: boolean,
  rows: string[],
  { localRows = [], extraRows = [], sessionId = "session" }: {
    localRows?: string[]; extraRows?: string[]; sessionId?: string;
  } = {},
): string {
  return JSON.stringify({
    type: "attachment",
    sessionId,
    isSidechain: false,
    timestamp: "2026-11-26T00:00:00.000Z",
    attachment: {
      type: "skill_listing",
      isInitial,
      skillCount: rows.length,
      names: rows.map((row) => row.split(": ")[0]!.slice(2)),
      content: ["Available skills include:", ...rows, ...extraRows].join("\n"),
      contentWithoutServedSkills: localRows.join("\n"),
    },
  });
}

test("MCP 一覧は names と差分を照合し、初回一覧を追加一覧で補う", () => {
  const catalog = new McpSkillCatalog("session");
  catalog.observe(skillListing(true, [
    "- plugin:local: Plugin skill",
    "- local: Local skill",
    "- server:sample: Summary \u001b \u202e\tcontains " + "😀".repeat(140),
    "- server:bad name: Invalid invocation",
  ], {
    localRows: ["- plugin:local: Local listing can have a different description", "- local: Local skill"],
    extraRows: ["- server:phantom: Missing from names"],
  }));
  catalog.observe(skillListing(true, ["- server:parent: Copied conversation"], { sessionId: "different-session" }));
  expect(catalog.commands()).toEqual([]);
  catalog.finishReplay();
  const sample = { name: "/server:sample", summary: "Summary contains " + "😀".repeat(103) };
  expect(catalog.commands()).toEqual([sample]);
  catalog.observe(skillListing(false, ["- server:second: Added later"]));
  expect(catalog.commands()).toEqual([sample, { name: "/server:second", summary: "Added later" }]);
  catalog.observe(skillListing(true, ["- another:only: New initial listing"]));
  expect(catalog.commands()).toEqual([{ name: "/another:only", summary: "New initial listing" }]);
});

test("MCP サーバーの有効・無効は成功したローカルコマンドの組から反映する", () => {
  const catalog = new McpSkillCatalog("session");
  catalog.observe(skillListing(true, ["- server:skill: Served skill", "- other:skill: Another server"]));
  catalog.finishReplay();
  const local = (content: string, ids: { uuid: string } | { parentUuid: string }) => JSON.stringify({
    type: "user", sessionId: "session", rowSource: "local", isSidechain: false, message: { role: "user", content }, ...ids,
  });
  const invocation = (action: string) => `<command-name>/mcp</command-name>
    <command-message>mcp</command-message>
    <command-args>${action} server</command-args>`;
  const result = (state: string) => `<local-command-stdout>Turned ${state} MCP server "server"</local-command-stdout>`;
  catalog.observe(local(invocation("disable"), { uuid: "disable" }));
  catalog.observe(local(result("off"), { parentUuid: "unrelated" }));
  expect(catalog.commands()).toHaveLength(2);
  catalog.observe(local(result("off"), { parentUuid: "disable" }));
  expect(catalog.commands()).toEqual([{ name: "/other:skill", summary: "Another server" }]);
  catalog.observe(local(invocation("enable"), { uuid: "enable" }));
  catalog.observe(local(result("on"), { parentUuid: "enable" }));
  expect(catalog.commands()).toHaveLength(2);
});

test("slash_list_request は同じ cwd の会話でも、開いている会話の MCP 一覧だけを返す", async () => {
  const homeDir = makeTempDir("slash-home");
  const cwd = fs.realpathSync(makeTempDir("slash-cwd"));
  const projectsRoot = makeTempDir("slash-projects");
  const transcriptDir = path.join(projectsRoot, claudeProjectSlug(cwd));
  fs.mkdirSync(transcriptDir);
  const metadataStore = makeTempStore();
  for (const name of ["first", "second"]) {
    const providerId = `provider-${name}`;
    metadataStore.put({ name, claudeSessionId: providerId, cwd, createdAt: 0 });
    fs.writeFileSync(path.join(transcriptDir, `${providerId}.jsonl`),
      skillListing(true, [`- server:${name}: MCP skill`], { sessionId: providerId }) + "\n");
  }
  const commandsDir = path.join(cwd, ".claude", "commands");
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(path.join(commandsDir, "local.md"), "---\ndescription: File command\n---\n");
  const runner = new MockTmuxRunner((args) => args[0] === "ls" ? ok("first\nsecond\n") : ok(""));
  const sessionManager = new TmuxSessionManager({ runner: runner.runner, store: metadataStore });
  const engine = startEngine({ sessionManager, metadataStore, homeDir, chatTailProjectsRoot: projectsRoot });
  const fileCommand = { name: "/local", summary: "File command" };

  async function slashList(session?: string) {
    engine.writeLine(JSON.stringify({ type: "slash_list_request", v: 1, id: "slash", cwd, session }));
    const result = decodeControlMessage(await engine.lines.nextOfType("slash_list_response"));
    if (result.type !== "slash_list_response") throw new Error("unexpected response");
    return result.commands;
  }

  async function open(name: string, newerThanMs?: number) {
    engine.writeLine(JSON.stringify({ type: "session_reattach", v: 1, id: "open", name, newerThanMs }));
    while (!(await engine.lines.next(5000)).includes("pc:history-done")) { /* wait for initial replay */ }
  }

  try {
    await engine.lines.nextOfType("channel_hello");
    expect(await slashList("first")).toEqual([fileCommand]);
    await open("first");
    expect(await slashList("first")).toEqual([fileCommand, { name: "/server:first", summary: "MCP skill" }]);
    expect(await slashList("second")).toEqual([fileCommand]);
    expect(await slashList()).toEqual([fileCommand]);

    const otherClient = {};
    const received: unknown[] = [];
    engine.hub.registerClient(otherClient, (line) => received.push(decodeHubServerLine(line)));
    engine.hub.handleClientMessage(otherClient, JSON.stringify({
      type: "conversation_mcp_skills_request", id: "without-subscription", session: "first",
    }));
    expect(received.pop()).toMatchObject({ type: "conversation_mcp_skills_response", payload: { commands: [] } });
    engine.hub.unregisterClient(otherClient);

    await open("second");
    expect(await slashList("first")).toEqual([fileCommand]);
    expect(await slashList("second")).toEqual([fileCommand, { name: "/server:second", summary: "MCP skill" }]);
    await open("first", Date.parse("2026-11-26T01:00:00.000Z"));
    expect(await slashList("first")).toEqual([fileCommand, { name: "/server:first", summary: "MCP skill" }]);
  } finally {
    await engine.teardown();
  }
});
