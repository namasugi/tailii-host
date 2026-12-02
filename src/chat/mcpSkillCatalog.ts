import type { SlashCommandInfo } from "../protocol.js";

const MAX_RECORD_CHARS = 512 * 1024;
const MAX_SKILLS = 200;
const MAX_SUMMARY_CHARS = 120;
const SKILL_NAME = /^[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/;
const LISTING_ROW = /^- ([A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}): (.*)$/u;
const MCP_COMMAND = /^<command-name>\/mcp<\/command-name>\s*<command-message>mcp<\/command-message>\s*<command-args>(enable|disable) ([A-Za-z0-9_-]{1,128})<\/command-args>$/u;
const MCP_RESULT = /^<local-command-stdout>Turned (on|off) MCP server "([A-Za-z0-9_-]{1,128})"<\/local-command-stdout>$/u;

/** Claude Code の会話ログで観測できた MCP スキル名だけを、共有 tail の寿命内で保持する。 */
export class McpSkillCatalog {
  private readonly observed = new Map<string, SlashCommandInfo>();
  private readonly disabled = new Set<string>();
  private pendingToggle: { id: string; server: string; enable: boolean } | null = null;
  private replayComplete = false;

  constructor(private readonly sessionId: string) {}

  finishReplay(): void {
    this.replayComplete = true;
  }

  commands(): SlashCommandInfo[] {
    if (!this.replayComplete) return [];
    return [...this.observed.values()].filter(({ name }) => !this.disabled.has(serverName(name)));
  }

  observe(line: string): void {
    if (line.length > MAX_RECORD_CHARS ||
      (!line.includes('"skill_listing"') && !line.includes("<command-name>/mcp</command-name>") &&
        !line.includes("<local-command-stdout>Turned "))) return;
    let record: TranscriptRecord | null;
    try {
      record = JSON.parse(line) as TranscriptRecord | null;
    } catch {
      return;
    }
    if (record === null || record.sessionId !== this.sessionId || record.isSidechain === true) return;
    if (record.type === "attachment") {
      const listing = parseListing(record.attachment);
      if (listing === null) return;
      if (listing.initial) this.observed.clear();
      for (const command of listing.commands) {
        this.disabled.delete(serverName(command.name));
        if (this.observed.size < MAX_SKILLS || this.observed.has(command.name)) this.observed.set(command.name, command);
      }
    }
    if (record.type === "user" && record.rowSource === "local") this.observeLocalCommand(record);
  }

  private observeLocalCommand(record: TranscriptRecord): void {
    const content = record.message?.content;
    if (typeof content !== "string") return;
    const command = MCP_COMMAND.exec(content.trim());
    if (command !== null && typeof record.uuid === "string") {
      this.pendingToggle = { id: record.uuid, server: command[2]!, enable: command[1] === "enable" };
      return;
    }
    const result = MCP_RESULT.exec(content.trim());
    const pending = this.pendingToggle;
    if (result === null || pending === null || pending.id !== record.parentUuid) return;
    this.pendingToggle = null;
    if (result[2] !== pending.server || (result[1] === "on") !== pending.enable) return;
    if (pending.enable) this.disabled.delete(pending.server);
    else if (this.disabled.size < MAX_SKILLS) this.disabled.add(pending.server);
  }
}

function serverName(commandName: string): string {
  return commandName.slice(1, commandName.indexOf(":"));
}

interface TranscriptRecord {
  type?: unknown;
  sessionId?: unknown;
  attachment?: unknown;
  isSidechain?: unknown;
  rowSource?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
  message?: { content?: unknown };
}

function parseListing(attachment: unknown): { initial: boolean; commands: SlashCommandInfo[] } | null {
  if (typeof attachment !== "object" || attachment === null) return null;
  const { type, isInitial, names, content, contentWithoutServedSkills } = attachment as Record<string, unknown>;
  if (type !== "skill_listing" || typeof isInitial !== "boolean" || !Array.isArray(names) ||
    typeof content !== "string" || typeof contentWithoutServedSkills !== "string") return null;

  // MCP の名前は names にあり、MCP を除いた本文には同名の正規の箇条書きが存在しない。
  const namespaced = new Set(names.filter((name): name is string => typeof name === "string" && SKILL_NAME.test(name)));
  for (const line of contentWithoutServedSkills.split("\n")) {
    const row = LISTING_ROW.exec(line);
    if (row !== null) namespaced.delete(row[1]!);
  }
  const commands: SlashCommandInfo[] = [];
  for (const line of content.split("\n")) {
    const row = LISTING_ROW.exec(line);
    if (row === null || !namespaced.delete(row[1]!)) continue;
    const summary = row[2]!.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();
    commands.push({ name: `/${row[1]}`, summary: [...summary].slice(0, MAX_SUMMARY_CHARS).join("") });
    if (commands.length === MAX_SKILLS) break;
  }
  return { initial: isInitial, commands };
}
