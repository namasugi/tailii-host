// connectorDownloads.test.ts — Claude のコネクタから保存したファイルを、開けるカードにする（connector-downloads）
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolActivity } from "../src/protocol.js";
import { TranscriptTailer } from "../src/chat/transcriptTailer.js";

const SAVED = ".claude/projects/-Users-alice-app.1a2b3c/connector-downloads/0f3b1c52-9d6e-4a41-8f0a-3f4c1a2b5d77";
const REPORT = `/Users/alice/${SAVED}/Q3 報告書.pdf`;
const SHEET = `/Users/alice/${SAVED}/download-1a2b3c4d.csv`;

const call = { type: "assistant", uuid: "a1", message: { role: "assistant",
  content: [{ type: "tool_use", id: "toolu_1", name: "mcp__claude_ai_Drive__download", input: { id: "f1" } }] } };
const result = (extra: object = {}) => ({ type: "user", uuid: "u1", message: { role: "user",
  content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "2 files offered" }] }, ...extra });
const notice = (content: string, connectorFileLines: unknown, extra: object = {}) =>
  ({ type: "system", subtype: "informational", level: "notice", uuid: "s1", toolUseID: "toolu_1", content, connectorFileLines, ...extra });

async function cards(...records: object[]): Promise<ToolActivity[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-connector-files-"));
  try {
    const file = path.join(dir, "s.jsonl");
    fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const found: ToolActivity[] = [];
    for await (const message of new TranscriptTailer({ pollIntervalMs: 10 }).streamTranscript(file)) {
      if (message.type === "tool_activity" && message.activity.name === "ConnectorFiles") found.push(message.activity);
    }
    return found;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("connector-downloads: コネクタから保存したファイル", () => {
  it("場所を知らせる行を、ファイルのカードにする", async () => {
    expect(await cards(call, result(), notice("Saved 2 files from Drive\n  report\n  sheet",
      [{ line: 1, shown: "report", path: REPORT }, { line: 2, shown: "sheet", path: SHEET }]))).toEqual([{
      id: "connector-files:s1", name: "ConnectorFiles", label: "コネクタから保存 Q3 報告書.pdf ほか1件",
      file: REPORT, files: [REPORT, SHEET], commandTruncated: false, descriptionTruncated: false,
    }]);
  });

  it("ツールの結果の行に付いていても出し、同じファイルは 2 回出さない", async () => {
    const lines = [{ line: 0, shown: REPORT, path: REPORT }];
    const found = await cards(call, result({ connectorFileLines: lines }), notice(REPORT, lines),
      notice(`${REPORT}\n${SHEET}`, [...lines, { line: 1, shown: SHEET, path: SHEET }], { uuid: "s2" }));
    expect(found.map((card) => [card.id, card.files])).toEqual([
      ["connector-files:u1", [REPORT]], ["connector-files:s2", [SHEET]],
    ]);
  });

  it("絶対パスの欄が無ければ、本文に出ている形（~ から始まる）から読む", async () => {
    const [card] = await cards(notice("Saved 2 files from Drive", [{ line: 1, path: REPORT }, { line: 2, shown: `~/${SAVED}/売上 表.csv` }]));
    expect(card?.files).toEqual([REPORT, path.join(os.homedir(), SAVED, "売上 表.csv")]);
  });

  it("保存の知らせでない行・保存先の外の場所は出さない", async () => {
    expect(await cards(
      notice(REPORT, undefined),
      notice("Saved", [{ line: 0, shown: "key", path: "/Users/alice/.ssh/id_ed25519" }, { line: 0, path: "../connector-downloads/x" },
        { line: 0, path: `/Users/alice/${SAVED}/../../../../../.ssh/id_ed25519` }, null,
        { line: 0, path: "/Users/alice/work/connector-downloads/.env" }, { line: 0, path: `/Users/alice/${SAVED}` }, 1]),
    )).toEqual([]);
  });
});
