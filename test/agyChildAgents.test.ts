// agyChildAgents.test.ts — agy の手元の記録から、子のエージェント（サブエージェント・swarm のワーカー）を読む

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGY_CHILD_RECENT_ACTIVITY_MS,
  AGY_CHILD_RUNNING_STALE_MS,
  AgyChildAgentReader,
  parseAgyChildTranscript,
} from "../src/agy/agyChildAgents.js";
import { loadNodeSqlite } from "../src/shared/nodeSqlite.js";

const PARENT = "11111111-aaaa-4bbb-8ccc-000000000001";
const CHILD_A = "22222222-aaaa-4bbb-8ccc-000000000002";
const CHILD_B = "33333333-aaaa-4bbb-8ccc-000000000003";
const CHILD_C = "44444444-aaaa-4bbb-8ccc-000000000004";
const NOW = Date.parse("2026-01-02T03:04:05Z");

describe("AgyChildAgentReader", () => {
  let root: string;
  let dataDir: string;
  const logs: string[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-agy-children-"));
    dataDir = root;
    logs.length = 0;
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function reader(options: { sqlite?: boolean } = {}): AgyChildAgentReader {
    return new AgyChildAgentReader({
      dataDir,
      now: () => NOW,
      onLog: (message) => logs.push(message),
      ...(options.sqlite === false ? { loadSqlite: () => null } : {}),
    });
  }

  function register(
    childId: string,
    fields: { role?: string; typeName?: string; state?: string; spawnStepIndex?: number } = {},
    parent: string = PARENT,
  ): void {
    const dir = path.join(dataDir, "brain", parent, ".system_generated", "subagents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${childId}.json`), JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: fields.typeName ?? "research", role: fields.role ?? "Researcher" },
      state: fields.state ?? "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: fields.spawnStepIndex ?? 13,
      workspaceUris: ["file:///work/project"],
    }));
  }

  function writeTranscript(childId: string, lines: unknown[], modifiedAtMs?: number): string {
    const dir = path.join(dataDir, "brain", childId, ".system_generated", "logs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcript.jsonl");
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    if (modifiedAtMs !== undefined) fs.utimesSync(file, new Date(modifiedAtMs), new Date(modifiedAtMs));
    return file;
  }

  function writeSummaries(rows: Array<{
    id: string; status: string; notFullyIdle?: number; killed?: number; modified: string;
  }>): void {
    const DatabaseSync = loadNodeSqlite()!;
    const db = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text, " +
      "not_fully_idle numeric, killed numeric, last_modified_time datetime)",
    );
    for (const row of rows) {
      db.exec(
        "INSERT INTO conversation_summaries VALUES (" +
        `'${row.id}', '${row.status}', ${row.notFullyIdle ?? 0}, ${row.killed ?? 0}, '${row.modified}')`,
      );
    }
    db.close();
  }

  it("登録が無い・親の id がおかしいときは空を返す", () => {
    expect(reader().list(PARENT)).toEqual([]);
    expect(reader().list("../../etc")).toEqual([]);
    expect(reader().list("")).toEqual([]);
    expect(reader().transcript("../../etc/passwd")).toEqual({ entries: [], omitted: 0 });
  });

  it.skipIf(loadNodeSqlite() === null)(
    "登録と会話の一覧の記録から、役割・動いているか・止められたかを読む（起こした順）",
    () => {
      register(CHILD_B, { role: "Swarm Worker (verifier)", typeName: "worker", spawnStepIndex: 74 });
      register(CHILD_A, { role: "iOS UI & Rendering Researcher", spawnStepIndex: 13 });
      register(CHILD_C, { role: "Swarm Worker (old)", typeName: "worker", state: "SUBAGENT_STATE_KILLED", spawnStepIndex: 202 });
      writeSummaries([
        { id: CHILD_A, status: "CASCADE_RUN_STATUS_RUNNING", modified: "2026-01-02 03:04:00.123456+00:00" },
        { id: CHILD_B, status: "CASCADE_RUN_STATUS_IDLE", modified: "2026-01-02 03:00:00.5+00:00" },
        { id: CHILD_C, status: "CASCADE_RUN_STATUS_RUNNING", killed: 1, modified: "2026-01-02 03:03:00+00:00" },
      ]);

      const children = reader().list(PARENT);
      expect(children.map((child) => child.conversationId)).toEqual([CHILD_A, CHILD_B, CHILD_C]);
      expect(children[0]).toMatchObject({
        role: "iOS UI & Rendering Researcher",
        typeName: "research",
        killed: false,
        running: true,
        updatedAtMs: Date.parse("2026-01-02T03:04:00.123Z"),
      });
      expect(children[0]!.startedAtMs).toBeGreaterThan(0);
      expect(children[1]).toMatchObject({ role: "Swarm Worker (verifier)", typeName: "worker", running: false });
      // 止められた子は、状態の記録が「動いている」のままでも動いていない。
      expect(children[2]).toMatchObject({ killed: true, running: false });
      expect(logs).toEqual([]);
    },
  );

  it.skipIf(loadNodeSqlite() === null)(
    "止まっていても裏の作業が残っていれば動いている扱いにし、長く動きが無い「動いている」は信じない",
    () => {
      register(CHILD_A);
      register(CHILD_B);
      writeSummaries([
        { id: CHILD_A, status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, modified: "2026-01-02 03:04:00+00:00" },
        {
          id: CHILD_B,
          status: "CASCADE_RUN_STATUS_RUNNING",
          modified: new Date(NOW - AGY_CHILD_RUNNING_STALE_MS - 1_000).toISOString(),
        },
      ]);
      const children = reader().list(PARENT);
      expect(children.find((child) => child.conversationId === CHILD_A)?.running).toBe(true);
      expect(children.find((child) => child.conversationId === CHILD_B)?.running).toBe(false);
    },
  );

  it("状態の記録が読めないときは、会話ログが最近書かれた子だけを動いている扱いにする", () => {
    register(CHILD_A);
    register(CHILD_B);
    register(CHILD_C, { state: "SUBAGENT_STATE_KILLED" });
    writeTranscript(CHILD_A, [{ type: "USER_INPUT", content: "x" }], NOW - 5_000);
    writeTranscript(CHILD_B, [{ type: "USER_INPUT", content: "x" }], NOW - AGY_CHILD_RECENT_ACTIVITY_MS - 5_000);
    writeTranscript(CHILD_C, [{ type: "USER_INPUT", content: "x" }], NOW - 5_000);

    const children = reader({ sqlite: false }).list(PARENT);
    expect(children.map((child) => [child.conversationId, child.running, child.updatedAtMs])).toEqual([
      [CHILD_A, true, NOW - 5_000],
      [CHILD_B, false, NOW - AGY_CHILD_RECENT_ACTIVITY_MS - 5_000],
      [CHILD_C, false, NOW - 5_000],
    ]);
  });

  it.skipIf(loadNodeSqlite() === null)(
    "起こした直後の子（状態の記録にまだ行が無い・会話ログもまだ無い）は、動いている扱いにする",
    () => {
      register(CHILD_A);
      register(CHILD_B, { state: "SUBAGENT_STATE_KILLED" });
      // 状態の記録は読めるが、子の行はまだ書かれていない。
      writeSummaries([]);
      // 登録の時刻は今の時計なので、読み手にも今の時計を渡す。
      const fresh = new AgyChildAgentReader({ dataDir });
      expect(fresh.list(PARENT).map((child) => [child.conversationId, child.running])).toEqual([
        [CHILD_A, true],
        [CHILD_B, false],
      ]);
      // 起こされてから時間がたっていて、動きも無ければ動いていない。
      const later = new AgyChildAgentReader({ dataDir, now: () => Date.now() + AGY_CHILD_RECENT_ACTIVITY_MS + 10_000 });
      expect(later.list(PARENT).map((child) => child.running)).toEqual([false, false]);
    },
  );

  it.skipIf(loadNodeSqlite() === null)("状態の記録の形が変わっていたら 1 回だけ記録し、会話ログで代用する", () => {
    register(CHILD_A);
    writeTranscript(CHILD_A, [{ type: "USER_INPUT", content: "x" }], NOW - 1_000);
    const DatabaseSync = loadNodeSqlite()!;
    const db = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, renamed text)");
    db.close();

    const subject = reader();
    expect(subject.list(PARENT)[0]).toMatchObject({ running: true });
    expect(subject.list(PARENT)[0]).toMatchObject({ running: true });
    expect(logs).toHaveLength(1);
  });

  it("壊れた登録・親自身・id のおかしい登録は読み飛ばす", () => {
    register(CHILD_A);
    const dir = path.join(dataDir, "brain", PARENT, ".system_generated", "subagents");
    fs.writeFileSync(path.join(dir, "broken.json"), "{");
    fs.writeFileSync(path.join(dir, "note.txt"), "x");
    fs.writeFileSync(path.join(dir, `${PARENT}.json`), JSON.stringify({ conversationId: PARENT }));
    fs.writeFileSync(path.join(dir, "evil.json"), JSON.stringify({ conversationId: "../../x" }));
    expect(reader({ sqlite: false }).list(PARENT).map((child) => child.conversationId)).toEqual([CHILD_A]);
  });

  it("子の会話ログを、エージェントの会話画面の行へ写す", () => {
    const preface = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.\n\n";
    const systemStep = (sender: string, text: string, createdAt: string) => ({
      type: "SYSTEM_MESSAGE",
      created_at: createdAt,
      content: `${preface}<SYSTEM_MESSAGE>\n[Message] timestamp=${createdAt} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>`,
    });
    writeTranscript(CHILD_A, [
      // 子への指示は、親の会話からのメッセージとして入る。
      systemStep(PARENT, "Investigate the parser.\nReport findings.", "2026-01-02T02:59:00Z"),
      systemStep("system", "[Notice] All your subagents have been stopped.", "2026-01-02T02:59:01Z"),
      systemStep(`${CHILD_A}/task-7`, "Task id finished with result:\nCommand exited with code 0.", "2026-01-02T02:59:02Z"),
      {
        step_index: 0, type: "USER_INPUT", created_at: "2026-01-02T03:00:00Z",
        content: "<USER_REQUEST>\nInvestigate the parser.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-01-02T03:00:05Z", content: "まず構成を確認します。",
        tool_calls: [
          { name: "read_file", args: { Path: "\"/work/project/README.md\"" } },
          { name: "run_command", args: { CommandLine: "ls -la", toolSummary: "List files", WaitMsBeforeAsync: 5000 } },
        ],
      },
      {
        step_index: 2, type: "GENERIC", created_at: "2026-01-02T03:00:06Z",
        content: "Created At: 2026-01-02T12:00:06+09:00\nCompleted At: 2026-01-02T12:00:07+09:00\nCommand exited with code 0.\n\nCommand output:\nREADME.md\n",
      },
      { step_index: 3, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>ignored</SYSTEM_MESSAGE>" },
      { step_index: 4, type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "manage_task", args: { Action: "list" } }] },
      { step_index: 5, type: "PLANNER_RESPONSE", created_at: "2026-01-02T03:01:00Z", content: "調査が終わりました。" },
    ]);

    const result = reader().transcript(CHILD_A);
    expect(result.omitted).toBe(0);
    expect(result.entries).toEqual([
      { role: "user", text: "Investigate the parser.\nReport findings.", ts: Date.parse("2026-01-02T02:59:00Z") },
      {
        role: "tool", kind: "tool_result",
        text: "Task id finished with result:\nCommand exited with code 0.",
        ts: Date.parse("2026-01-02T02:59:02Z"),
      },
      { role: "user", text: "Investigate the parser.", ts: Date.parse("2026-01-02T03:00:00Z") },
      { role: "assistant", text: "まず構成を確認します。", ts: Date.parse("2026-01-02T03:00:05Z") },
      { role: "assistant", kind: "tool_use", text: "read_file /work/project/README.md", ts: Date.parse("2026-01-02T03:00:05Z") },
      { role: "assistant", kind: "tool_use", text: "run_command List files", ts: Date.parse("2026-01-02T03:00:05Z") },
      {
        role: "tool", kind: "tool_result",
        text: "Command exited with code 0.\n\nCommand output:\nREADME.md",
        ts: Date.parse("2026-01-02T03:00:06Z"),
      },
      { role: "assistant", kind: "tool_use", text: "manage_task" },
      { role: "assistant", text: "調査が終わりました。", ts: Date.parse("2026-01-02T03:01:00Z") },
    ]);
    // 読めない会話は空。
    expect(reader().transcript(CHILD_B)).toEqual({ entries: [], omitted: 0 });
  });

  it.skipIf(loadNodeSqlite() === null)("記録の時刻が読めない「動いている」は、起こされた時刻で古さを見る", () => {
    register(CHILD_A);
    const DatabaseSync = loadNodeSqlite()!;
    const db = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text, " +
      "not_fully_idle numeric, killed numeric, last_modified_time datetime)",
    );
    db.exec(`INSERT INTO conversation_summaries VALUES ('${CHILD_A}', 'CASCADE_RUN_STATUS_RUNNING', 0, 0, NULL)`);
    db.close();

    // 起こされたばかりなら、動いている。
    expect(new AgyChildAgentReader({ dataDir }).list(PARENT)[0]).toMatchObject({ running: true, updatedAtMs: null });
    // 起こされてから長くたっていれば、印が残っていても動いていない。
    const muchLater = new AgyChildAgentReader({ dataDir, now: () => Date.now() + AGY_CHILD_RUNNING_STALE_MS + 60_000 });
    expect(muchLater.list(PARENT)[0]).toMatchObject({ running: false });
  });

  it("大きすぎる会話ログは末尾だけを読み、先頭に「省略した」の 1 行を置いて、さかのぼり読みの番号を揃える", () => {
    // アプリは、先頭が ⚙️ の利用者の行を「知らせ」として中央の札にする。
    const omittedNote = { role: "user", text: "⚙️ 会話ログが大きいため、これより前は省略しています" };
    const file = writeTranscript(CHILD_A, [{ type: "USER_INPUT", content: "<USER_REQUEST>最初の指示</USER_REQUEST>" }]);
    // 末尾の 8MB より前に、最初の指示と巨大な 1 行がある。
    fs.appendFileSync(file, JSON.stringify({ type: "GENERIC", content: "x".repeat(9 * 1024 * 1024) }) + "\n");
    fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", content: "終わりました。" }) + "\n");
    expect(reader().transcript(CHILD_A)).toEqual({
      entries: [omittedNote, { role: "assistant", text: "終わりました。" }],
      omitted: 0,
    });

    // 末尾の窓に 1 ページ（200 行）より多く入っているとき: 2 ページに分けて読んでも、1 行も欠けず、重ならない。
    for (let index = 0; index < 300; index++) {
      fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", content: `行 ${index}` }) + "\n");
    }
    const latest = reader().transcript(CHILD_A);
    expect(latest.entries).toHaveLength(200);
    expect(latest.omitted).toBe(102);
    expect(latest.entries.at(-1)).toEqual({ role: "assistant", text: "行 299" });
    const older = reader().transcript(CHILD_A, latest.omitted);
    expect(older.omitted).toBe(0);
    expect(older.entries).toHaveLength(102);
    expect(older.entries[0]).toEqual(omittedNote);
    expect([...older.entries, ...latest.entries].map((entry) => entry.text).slice(1)).toEqual([
      "終わりました。",
      ...Array.from({ length: 300 }, (_, index) => `行 ${index}`),
    ]);
  });

  it.skipIf(process.platform === "win32")("会話ログがふつうのファイルでなければ読まない（名前付きパイプは、読むと戻ってこない）", () => {
    const dir = path.join(dataDir, "brain", CHILD_A, ".system_generated", "logs");
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("mkfifo", [path.join(dir, "transcript.jsonl")]);
    expect(reader().transcript(CHILD_A)).toEqual({ entries: [], omitted: 0 });
  });

  it("登録が上限より多いときは、新しく書かれたものを残す", () => {
    // 古い登録 5 件と、新しい登録 200 件。
    const ids = Array.from({ length: 205 }, (_, index) => `55555555-aaaa-4bbb-8ccc-${String(index).padStart(12, "0")}`);
    const dir = path.join(dataDir, "brain", PARENT, ".system_generated", "subagents");
    ids.forEach((id, index) => {
      register(id, { spawnStepIndex: index });
      const writtenAt = new Date(NOW - (index < 5 ? 3_600_000 : 60_000) + index);
      fs.utimesSync(path.join(dir, `${id}.json`), writtenAt, writtenAt);
    });
    const listed = reader({ sqlite: false }).list(PARENT).map((child) => child.conversationId);
    expect(listed).toHaveLength(200);
    expect(listed).toEqual(ids.slice(5));
  });

  it.skipIf(loadNodeSqlite() === null)(
    "状態の記録（WAL 方式）を読んでも、agy のフォルダに補助ファイルを作らない。agy が開いている間は、書きかけの分まで読む",
    () => {
      // 置き場所の名前に、空白や URL で意味を持つ文字が入っていても読める。
      dataDir = path.join(dataDir, "data dir #1 ?x=1 %41 日本語");
      fs.mkdirSync(dataDir);
      register(CHILD_A);
      const DatabaseSync = loadNodeSqlite()!;
      const file = path.join(dataDir, "conversation_summaries.db");
      const create = new DatabaseSync(file);
      create.exec("PRAGMA journal_mode = WAL");
      create.exec(
        "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text, " +
        "not_fully_idle numeric, killed numeric, last_modified_time datetime)",
      );
      create.exec(`INSERT INTO conversation_summaries VALUES ('${CHILD_A}', 'CASCADE_RUN_STATUS_IDLE', 0, 0, '2026-01-02 03:04:00+00:00')`);
      create.close();
      const auxiliary = (): string[] => fs.readdirSync(dataDir).filter((name) => /-(shm|wal)$/u.test(name));
      // agy が閉じた後: 補助ファイルは無い。
      expect(auxiliary()).toEqual([]);

      // 1. agy が開いていない間に読む: 本体だけを読み、補助ファイルを作らない。
      expect(reader().list(PARENT)[0]).toMatchObject({ running: false });
      expect(auxiliary()).toEqual([]);
      expect(logs).toEqual([]);

      // 2. agy が開いていて、まだ本体へ移していない書き込みがある: その分まで読む。
      const writer = new DatabaseSync(file);
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer.exec(`UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', last_modified_time = '2026-01-02 03:04:04+00:00'`);
      expect(auxiliary().sort()).toEqual(["conversation_summaries.db-shm", "conversation_summaries.db-wal"]);
      expect(reader().list(PARENT)[0]).toMatchObject({ running: true });
      expect(logs).toEqual([]);

      // 3. 書きかけはあるのに索引（-shm）が無い: ふつうに開くと索引を作ってしまうので、本体だけを読む（古い値でよい）。
      fs.unlinkSync(`${file}-shm`);
      expect(reader().list(PARENT)[0]).toMatchObject({ running: false });
      expect(auxiliary()).toEqual(["conversation_summaries.db-wal"]);
      writer.close();
    },
  );

  it("長いツールの結果は切り詰め、壊れた行は読み飛ばす", () => {
    const entries = parseAgyChildTranscript([
      "{broken",
      JSON.stringify({ type: "GENERIC", content: "x".repeat(5_000) }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "ok" }),
    ].join("\n"));
    expect(entries).toHaveLength(2);
    expect(entries[0]!.text).toHaveLength(1_000);
    expect(entries[0]!.text.endsWith("…")).toBe(true);
    expect(entries[1]).toEqual({ role: "assistant", text: "ok" });
  });

  it("本文に混ざったシステムの知らせ（`user` + <SYSTEM_MESSAGE>）は出さない", () => {
    const entries = parseAgyChildTranscript(JSON.stringify({
      type: "PLANNER_RESPONSE",
      content:
        "調査が終わりました。\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n" +
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-02T03:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=…\n</SYSTEM_MESSAGE>",
    }));
    expect(entries).toEqual([{ role: "assistant", text: "調査が終わりました。" }]);
  });
});
