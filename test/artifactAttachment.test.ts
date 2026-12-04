// artifactAttachment.test.ts — 会話へのアーティファクトの添付（artifact-attachment）を発話にしない
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  artifactAttachmentNotice,
  artifactAttachmentOf,
  parseArtifactAttachmentTag,
} from "../src/shared/artifactAttachment.js";
import {
  findTrailingTurnEndMarker,
  findTrailingUserPromptText,
  TranscriptTailer,
} from "../src/chat/transcriptTailer.js";
import { scanTranscriptTail } from "../src/sessions/claudeSessionStore.js";

const URL = "https://claude.ai/artifact/AbCdEf0123456789";
const BODY = `<artifact-attached url="${URL}" title="試聴ページ" own/> The user attached the artifact ${URL} ` +
  "to this session as the current artifact of interest. Re-read it before editing or republishing. " +
  "A republish from elsewhere (another session, or someone saving from the page) starts no turn.";

/** 2.1.335 実測の形（ターンの終わりの後に、添付した時刻で書かれる isMeta の user 行）。 */
function attachmentLine(uuid = "att-1", timestamp = "2026-12-03T10:41:39.063Z"): string {
  return JSON.stringify({ parentUuid: "p0", isSidechain: false, type: "user", isMeta: true, uuid, timestamp,
    message: { role: "user", content: BODY } });
}

function userLine(uuid: string, text: string, timestamp: string): string {
  return JSON.stringify({ type: "user", uuid, timestamp, message: { role: "user", content: text } });
}

function assistantLine(uuid: string, text: string, timestamp: string): string {
  return JSON.stringify({ type: "assistant", uuid, timestamp,
    message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] } });
}

function withTranscript<T>(lines: string[], body: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-artifact-attach-"));
  try {
    const file = path.join(dir, "s.jsonl");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    return body(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("artifact-attachment: タグの読み取り", () => {
  it("isMeta の user 行の先頭タグから url と題名を読み、注記の本文にする", () => {
    const record = JSON.parse(attachmentLine()) as Record<string, unknown>;
    const attachment = artifactAttachmentOf(record, BODY);
    expect(attachment).toEqual({ url: URL, title: "試聴ページ" });
    expect(artifactAttachmentNotice(attachment!)).toBe(`📎 アーティファクトを添付: 試聴ページ\n${URL}`);
  });

  it("題名の文字参照を戻し、空白を畳む。題名が無ければ書き出しだけ", () => {
    expect(parseArtifactAttachmentTag(`<artifact-attached url="${URL}" title="A &amp; B &quot;C&quot;\n  D"/>`))
      .toEqual({ url: URL, title: "A & B \"C\" D" });
    // 閉じていないタグ（属性の外で改行・終端が無い）は読まない。
    expect(parseArtifactAttachmentTag(`<artifact-attached url="${URL}"\n`)).toBeNull();
    expect(parseArtifactAttachmentTag(`<artifact-attached url="${URL}"`)).toBeNull();
    const untitled = parseArtifactAttachmentTag(`  <artifact-attached url="${URL}" own/> The user attached…`);
    expect(untitled).toEqual({ url: URL, title: "" });
    expect(artifactAttachmentNotice(untitled!)).toBe(`📎 アーティファクトを添付\n${URL}`);
  });

  it("isMeta の無い発話・本文途中の言及・別タグ・https 以外の url には反応しない", () => {
    const typed = { type: "user", message: { role: "user", content: BODY } };
    expect(artifactAttachmentOf(typed, BODY)).toBeNull();
    const meta = { type: "user", isMeta: true };
    expect(artifactAttachmentOf(meta, `見て ${BODY}`)).toBeNull();
    expect(artifactAttachmentOf(meta, `<artifact-attached-x url="${URL}"/>`)).toBeNull();
    expect(artifactAttachmentOf(meta, `<artifact-attached url="http://claude.ai/artifact/x"/>`)).toBeNull();
    expect(artifactAttachmentOf(meta, `<artifact-attached url="javascript:alert(1)"/>`)).toBeNull();
    expect(artifactAttachmentOf(meta, "<artifact-attached title=\"t\"/>")).toBeNull();
    expect(artifactAttachmentOf({ type: "assistant", isMeta: true }, BODY)).toBeNull();
  });
});

describe("artifact-attachment: 会話画面と一覧", () => {
  it("会話画面へは利用者の発話ではなく札の注記で流し、turn_start を出さない", async () => {
    const lines = [
      userLine("u1", "ページを作って", "2026-12-03T10:40:00.000Z"),
      assistantLine("a1", "作りました", "2026-12-03T10:41:59.507Z"),
      attachmentLine(),
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-artifact-attach-tail-"));
    try {
      const file = path.join(dir, "s.jsonl");
      fs.writeFileSync(file, lines.join("\n") + "\n");
      const tailer = new TranscriptTailer({ tailDeadlineMs: 200, pollIntervalMs: 10 });
      const events: { kind: string; atMs: number }[] = [];
      tailer.setTurnLifecycleObserver((event) => events.push(event));
      const out: { role: string; text: string; streamId: string }[] = [];
      for await (const message of tailer.streamTranscript(file)) {
        if (message.type === "chat_output" && !message.streamId.startsWith("pc:")) {
          out.push({ role: message.role, text: message.text, streamId: message.streamId });
        }
      }
      expect(out.map((m) => [m.role, m.text])).toEqual([
        ["user", "ページを作って"],
        ["assistant", "作りました"],
        ["system", `📎 アーティファクトを添付: 試聴ページ\n${URL}`],
      ]);
      expect(out[2]!.streamId).toBe("att-1");
      expect(events.filter((event) => event.kind === "turn_start").map((event) => event.atMs))
        .toEqual([Date.parse("2026-12-03T10:40:00.000Z")]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("中断の後に書かれた添付は中断の印を隠さず、入力欄の残りの照合にも使わない", () => {
    const interrupted = userLine("i1", "[Request interrupted by user for tool use]", "2026-12-03T10:41:30.000Z");
    withTranscript([userLine("u1", "削除して", "2026-12-03T10:41:00.000Z"), interrupted, attachmentLine()], (file) => {
      expect(findTrailingTurnEndMarker(file)).toEqual({ outcome: "interrupted", atMs: Date.parse("2026-12-03T10:41:30.000Z") });
    });
    withTranscript([userLine("u1", "削除して", "2026-12-03T10:41:00.000Z"), attachmentLine()], (file) => {
      expect(findTrailingUserPromptText(file)).toBe("削除して");
    });
  });

  it("一覧のプレビューは添付の定型文ではなく、前の実発話・応答を出す", () => {
    withTranscript([
      userLine("u1", "ページを作って", "2026-12-03T10:40:00.000Z"),
      assistantLine("a1", "作りました", "2026-12-03T10:41:59.507Z"),
      attachmentLine(),
    ], (file) => {
      expect(scanTranscriptTail(file).lastMessage).toBe("作りました");
    });
  });
});
