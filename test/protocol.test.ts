import { appServerConfirmedPermissions } from "../src/protocol/codexConfirmedPermissions.js";
// protocol.test.ts — golden フィクスチャの byte-exact ラウンドトリップ（移植の受け入れ網）
//
// 同梱の protocol/approval-protocol-{v0,v1}.ndjson を読み込み、
// TS codec が Swift 版と同一バイト列で encode/decode できることを検証する。

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  decodeControlMessage,
  encodeControlMessage,
  ProtocolDecodeError,
  PROTOCOL_LEGACY,
} from "../src/protocol.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function goldenLines(name: string): string[] {
  return readFileSync(join(repoRoot, "protocol", name), "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

describe("Codex の確定権限の正規化", () => {
  it("未知欄とネットワーク・パスを落とし、granular とプロファイル由来を残す", () => {
    const normalized = appServerConfirmedPermissions({
      approvalPolicy: { granular: { sandboxApproval: true } },
      approvalsReviewer: "unknown",
      sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted", writableRoots: ["/tmp/private"] },
      activePermissionProfile: { id: "/tmp/private", extends: ":workspace" },
    }, "sandboxPolicy");
    expect(normalized).toEqual({
      state: "confirmed", approvalPolicy: "granular", sandboxType: "externalSandbox", profileKind: "custom",
    });
    expect(appServerConfirmedPermissions({
      approvalPolicy: "unknown", sandbox: { type: "unknown" },
      activePermissionProfile: { id: "tailii_bot_storage_generated_value" },
    }, "sandbox")).toEqual({ state: "confirmed", profileKind: "tailiiStorageProtection" });
    expect(appServerConfirmedPermissions({
      approvalPolicy: "unknown", approvalsReviewer: {}, sandbox: { type: "unknown" },
    }, "sandbox")).toEqual({ state: "unconfirmed" });
    expect(appServerConfirmedPermissions({
      activePermissionProfile: { id: "あ".repeat(120) },
    }, "sandbox")).toMatchObject({ profileName: "あ".repeat(79) + "…" });
  });
});

describe("golden roundtrip", () => {
  it("Codex の確定権限 v1 golden 全行を同じバイト列に戻す", () => {
    for (const line of goldenLines("codex-confirmed-permissions-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });
  it("Tailii bot v1 の golden 全行が同じバイト列に戻る", () => {
    for (const line of goldenLines("tailii-bot-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });
  it("タスク管理 v1 の golden 全行が同じバイト列に戻る", () => {
    for (const line of goldenLines("task-queue-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });
  it("API 利用額の取得方法 v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("api-usage-options-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });
  it("v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("approval-protocol-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("git/file browser v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("git-file-browser-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("worktree merge v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("worktree-merge-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });

  it("file-download v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("file-download-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("serve-list v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("serve-list-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("claude-model-list v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("claude-model-list-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });

  it("account-usage v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("account-usage-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });

  it("Antigravity の旧使用量応答はプランの項目がなくても往復する", () => {
    const response = { type: "account_usage_response", v: 1, id: "legacy-agy", agy: { groups: [] } } as const;
    const line = JSON.stringify(response);
    expect(JSON.parse(encodeControlMessage(decodeControlMessage(line)))).toStrictEqual(response);
  });

  it.each(["claude", "codex", "agy", "host", "api"] as const)("使用量要求の scope %s が往復する", (scope) => {
    const request = { type: "account_usage_request", v: 1, id: "scoped", scope } as const;
    expect(decodeControlMessage(encodeControlMessage(request))).toStrictEqual(request);
  });

  it.each([undefined, "future", 7, null])("使用量要求の未知の scope %s は省略として読む", (scope) => {
    const request = { type: "account_usage_request", v: 1, id: "legacy" } as const;
    expect(decodeControlMessage(JSON.stringify({ ...request, scope }))).toStrictEqual(request);
  });

  it("使用量の partial は真偽値のみを読み、pending は既知の scope を順に残す", () => {
    const request = { type: "account_usage_request", v: 1, id: "partial" } as const;
    for (const partial of [true, false]) {
      expect(decodeControlMessage(encodeControlMessage({ ...request, partial }))).toStrictEqual({ ...request, partial });
    }
    expect(decodeControlMessage(JSON.stringify({ ...request, partial: "true" }))).toStrictEqual(request);
    const response = { type: "account_usage_response", v: 1, id: "partial" } as const;
    expect(decodeControlMessage(JSON.stringify({ ...response, scope: "future", pending: ["host", "future", 7, "api"] })))
      .toStrictEqual({ ...response, pending: ["host", "api"] });
    expect(decodeControlMessage(JSON.stringify({ ...response, pending: [] }))).toStrictEqual({ ...response, pending: [] });
  });

  it("アカウント使用量の Antigravity 欄は順序を保ち、なくても読める", () => {
    const envelope = { type: "account_usage_response", v: 1, id: "agy" } as const;
    const responses = [
      envelope,
      { ...envelope, agyError: "Antigravity の使用量を取得できませんでした。" },
      { ...envelope, agy: { groups: [
        { id: "third_party", name: "Claude and GPT models", weeklyPercent: 0 },
        { id: "gemini", name: "Gemini Models", models: "Gemini 4 Neon", fiveHourPercent: 25 },
      ] } },
    ];
    for (const response of responses) {
      expect(decodeControlMessage(encodeControlMessage(response))).toEqual(response);
    }
  });

  it("backend v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("backend-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("peer-takeover v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("peer-takeover-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("pane-choice v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("pane-choice-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("pane-key v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("pane-key-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("input-residue v1 golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = goldenLines("input-residue-v1.ndjson");
    expect(lines.length).toBe(6);
    for (const line of lines) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
    expect(() => decodeControlMessage(
      '{"action":"send","id":"x","session":"s","text":"1","type":"input_residue_action","v":1}',
    )).toThrow();
  });

  it("prompt-cancelled v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("prompt-cancelled-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(decoded.type).toBe("chat_prompt_cancelled");
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("chat-cancel-choice v1 golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = goldenLines("chat-cancel-choice-v1.ndjson");
    for (const line of lines) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
    const send = decodeControlMessage(lines[0]!);
    expect(send.type === "chat_send" ? send.cancelQuestionId : null).toBe("toolu_01Qm7cancelchoice0000000001");
    // 省略時は欄ごと出さない（旧 host / 旧アプリとの相互運用）。
    const plain = decodeControlMessage(
      '{"clientMessageId":"c1","id":"i1","session":"s","text":"t","type":"chat_send","v":2}',
    );
    expect(plain.type === "chat_send" ? plain.cancelQuestionId : null).toBeUndefined();
    expect(encodeControlMessage(plain)).not.toContain("cancelQuestionId");
  });

  it("login-code v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("login-code-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("session-workdir-change v1 golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = goldenLines("session-workdir-change-v1.ndjson");
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
    expect(decodeControlMessage(lines[0]!)).toEqual({
      type: "session_workdir_change", v: 1, id: "req-wd-1", session: "tailii-abc", cwd: "/Users/u/other",
    });
    expect(decodeControlMessage(lines[2]!)).toMatchObject({ ok: false, error: "busy" });
    // アプリの名乗り（`pc:cwd` と session_workdir_change を理解する）。
    expect(decodeControlMessage(lines[4]!)).toMatchObject({ type: "channel_hello", workdirChange: 1 });
  });

  it("session_workdir_change_result の未知の理由は failed として読む", () => {
    const decoded = decodeControlMessage(
      '{"error":"future_reason","id":"x","ok":false,"type":"session_workdir_change_result","v":1}',
    );
    expect(decoded).toMatchObject({ type: "session_workdir_change_result", ok: false, error: "failed" });
  });

  it("session-title v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("session-title-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("conversation-delete v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("conversation-delete-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("session-prewarm v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("session-prewarm-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("background-command-stop v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("background-command-stop-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("background-sync-hints v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("background-sync-hints-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("remote-pending-snapshot v1 golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = goldenLines("remote-pending-snapshot-v1.ndjson");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
    expect(decodeControlMessage(lines[0]!)).toEqual({
      type: "remote_pending_snapshot", v: 1, kind: "question",
      items: [
        { id: "toolu_01RpSnapshotQuestion00000001", session: "s-d35e0729", summary: "どの方針で進めますか？" },
        { id: "toolu_01RpSnapshotQuestion00000002", session: "cs-01a15afa", summary: "選択" },
      ],
    });
  });

  it("remote_pending_snapshot は未知の kind・欠けた要素を decode で拒否し、上限を超えた分は捨てる", () => {
    for (const bad of [
      '{"items":[],"kind":"other","type":"remote_pending_snapshot","v":1}',
      '{"items":[],"type":"remote_pending_snapshot","v":1}',
      '{"kind":"question","type":"remote_pending_snapshot","v":1}',
      '{"items":[{"session":"s","summary":"x"}],"kind":"question","type":"remote_pending_snapshot","v":1}',
      '{"items":[{"id":"q","summary":"x"}],"kind":"question","type":"remote_pending_snapshot","v":1}',
      '{"items":[{"id":"q","session":"s"}],"kind":"question","type":"remote_pending_snapshot","v":1}',
      '{"items":["q"],"kind":"question","type":"remote_pending_snapshot","v":1}',
    ]) {
      expect(() => decodeControlMessage(bad), bad).toThrow();
    }
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `q-${i}`, session: `s-${i}`, summary: "x" }));
    const decoded = decodeControlMessage(JSON.stringify({ items: many, kind: "question", type: "remote_pending_snapshot", v: 1 }));
    expect(decoded.type === "remote_pending_snapshot" && decoded.items).toHaveLength(256);
  });

  it("background_sync_hints は負・小数の境界や欠けた要素を decode で拒否し、上限を超えた分は捨てる", () => {
    for (const bad of [
      '{"sessions":[{"newerThanMs":-1,"session":"a"}],"type":"background_sync_hints","v":1}',
      '{"sessions":[{"newerThanMs":1.5,"session":"a"}],"type":"background_sync_hints","v":1}',
      '{"sessions":[{"session":"a"}],"type":"background_sync_hints","v":1}',
      '{"sessions":["a"],"type":"background_sync_hints","v":1}',
      '{"type":"background_sync_hints","v":1}',
    ]) {
      expect(() => decodeControlMessage(bad), bad).toThrow();
    }
    const many = Array.from({ length: 300 }, (_, i) => ({ newerThanMs: i, session: `s-${i}` }));
    const decoded = decodeControlMessage(JSON.stringify({ sessions: many, type: "background_sync_hints", v: 1 }));
    expect(decoded.type === "background_sync_hints" && decoded.sessions).toHaveLength(256);
  });

  it("background_command_stop_response は未知の status を decode で拒否する", () => {
    expect(() => decodeControlMessage(
      '{"id":"x","nodeId":"b1","status":"killed","type":"background_command_stop_response","v":1}',
    )).toThrow();
  });

  it("conversation_delete は agent が claude / codex 以外なら decode で拒否する", () => {
    expect(() => decodeControlMessage(
      '{"agent":"gemini","id":"x","sessionId":"11111111-2222-3333-4444-555555555555","type":"conversation_delete","v":1}',
    )).toThrow();
  });

  it("chat-receipt-query v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("chat-receipt-query-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("chat_pending_query / _result と session_start の起動先の明示を読み書きできる（chat 第 2 段）", () => {
    const result = decodeControlMessage(JSON.stringify({
      type: "chat_pending_query_result", v: 2, id: "q", session: "s-1", processing: true,
      question: { id: "toolu_1", questions: [{ header: "h", question: "q", multiSelect: false, options: [{ label: "A", description: "" }] }] },
    }));
    expect(result).toMatchObject({ type: "chat_pending_query_result", question: { id: "toolu_1", questions: [{ options: [{ label: "A" }] }] } });
    expect(decodeControlMessage(encodeControlMessage(result))).toEqual(result);
    expect(decodeControlMessage('{"type":"chat_pending_query","v":2,"id":"q","session":"s-1"}'))
      .toEqual({ type: "chat_pending_query", v: 2, id: "q", session: "s-1" });
    const start = decodeControlMessage(JSON.stringify({ type: "session_start", v: 2, id: "x", cwd: "/w", name: "s",
      backend: "herdr", herdrSession: "work" }));
    expect(start).toMatchObject({ backend: "herdr", herdrSession: "work" });
    const bad = decodeControlMessage(JSON.stringify({ type: "session_start", v: 2, id: "x", cwd: "/w", name: "s",
      backend: "screen", herdrSession: "../x" }));
    expect(bad).not.toHaveProperty("backend");
    expect(bad).not.toHaveProperty("herdrSession");
  });

  it("chat_receipt_query_result は未知の status を decode で拒否する", () => {
    expect(() => decodeControlMessage(
      '{"id":"x","status":"accepted","type":"chat_receipt_query_result","v":1}',
    )).toThrow();
  });

  it("session-reattach-since v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("session-reattach-since-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("session_reattach の newerThanMs は負数・非整数なら指定なし扱いにする（全履歴の再送へ倒す）", () => {
    for (const bad of ["-1", "1.5", '"1759300000000"']) {
      expect(decodeControlMessage(
        `{"id":"r","name":"w","newerThanMs":${bad},"type":"session_reattach","v":1}`,
      )).toEqual({ type: "session_reattach", v: 1, id: "r", name: "w" });
    }
  });

  it("history-page v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("history-page-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("history_page_request の limit は 1 以上の整数のみ受け、上限で切る", () => {
    expect(() => decodeControlMessage('{"id":"x","limit":0,"name":"w","type":"history_page_request","v":1}')).toThrow();
    expect(decodeControlMessage('{"id":"x","limit":5000,"name":"w","type":"history_page_request","v":1}'))
      .toMatchObject({ limit: 200 });
  });

  it("session-preview-watch v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("session-preview-watch-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("live-pill v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("live-pill-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("host-name v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("host-name-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("v2 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("approval-protocol-v2.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("host-update v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("host-update-v1.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });

  it("forward-compat golden: 未知フィールド入りでも decode が成功する（decode-only・追加のみ規約の固定）", () => {
    for (const line of goldenLines("forward-compat-v1.ndjson")) {
      // ラウンドトリップは対象外(未知フィールドは落ちる)。decode が例外なく通り、
      // 既知フィールドが読めることだけを保証する。
      const decoded = decodeControlMessage(line);
      expect(decoded.type.length).toBeGreaterThan(0);
    }
  });

  it("v0 golden 全行が byte-exact でラウンドトリップする（v 欠落 = v0 互換）", () => {
    for (const line of goldenLines("approval-protocol-v0.ndjson")) {
      const decoded = decodeControlMessage(line);
      expect(decoded.v).toBe(PROTOCOL_LEGACY);
      expect(encodeControlMessage(decoded)).toBe(line);
    }
  });
});

describe("decode 詳細", () => {
  it("live-pill: annotate 入り一覧応答の生存セッション欄と resolved マーカーを復元する", () => {
    const resolved = decodeControlMessage(
      '{"claudeSessions":[{"cwd":"/w","hasProviderTitle":true,"liveSessionBackend":"herdr","liveSessionName":"s-d835de40","sessionId":"c1","title":"t"},{"cwd":"/w","sessionId":"c2","title":"t"}],"id":"r1","liveSessionsResolved":true,"type":"claude_session_list_response","v":2}',
    );
    expect(resolved).toMatchObject({
      type: "claude_session_list_response",
      liveSessionsResolved: true,
      claudeSessions: [
        {
          sessionId: "c1",
          hasProviderTitle: true,
          liveSessionName: "s-d835de40",
          liveSessionBackend: "herdr",
        },
        { sessionId: "c2" },
      ],
    });
    // 停止中の行には生存セッション欄が生えない（キー自体が存在しない）。
    const rows = (resolved as Extract<typeof resolved, { type: "claude_session_list_response" }>).claudeSessions;
    expect(Object.hasOwn(rows[1]!, "liveSessionName")).toBe(false);

    // 旧 host 相当（マーカーなし）は undefined のまま = iOS は従来 join へフォールバックする。
    const legacy = decodeControlMessage(
      '{"claudeSessions":[{"cwd":"/w","sessionId":"c1","title":"t"}],"id":"r2","type":"claude_session_list_response","v":2}',
    );
    expect(Object.hasOwn(legacy, "liveSessionsResolved")).toBe(false);
  });

  it("live-pill: liveSessionName の無い backend 欄と不正な backend 値は捨てる", () => {
    const orphanBackend = decodeControlMessage(
      '{"claudeSessions":[{"cwd":"/w","liveSessionBackend":"herdr","sessionId":"c1","title":"t"}],"id":"r3","type":"claude_session_list_response","v":2}',
    );
    const orphanRows = (orphanBackend as Extract<typeof orphanBackend, {
      type: "claude_session_list_response";
    }>).claudeSessions;
    expect(Object.hasOwn(orphanRows[0]!, "liveSessionBackend")).toBe(false);

    const bogusBackend = decodeControlMessage(
      '{"claudeSessions":[{"cwd":"/w","liveSessionBackend":"screen","liveSessionName":"s-1","sessionId":"c1","title":"t"}],"id":"r4","type":"claude_session_list_response","v":2}',
    );
    const bogusRows = (bogusBackend as Extract<typeof bogusBackend, {
      type: "claude_session_list_response";
    }>).claudeSessions;
    expect(bogusRows[0]).toMatchObject({ liveSessionName: "s-1" });
    expect(Object.hasOwn(bogusRows[0]!, "liveSessionBackend")).toBe(false);
  });

  it("live-pill: session_liveness_event をラウンドトリップし、alive 欠落は拒否する", () => {
    const line = '{"alive":false,"session":"cs-11111111","type":"session_liveness_event","v":2}';
    const decoded = decodeControlMessage(line);
    expect(decoded).toMatchObject({ type: "session_liveness_event", session: "cs-11111111", alive: false });
    expect(encodeControlMessage(decoded)).toBe(line);
    expect(() => decodeControlMessage('{"session":"cs-1","type":"session_liveness_event","v":2}'))
      .toThrow(ProtocolDecodeError);
  });

  it("official app の状態・操作を型付きでラウンドトリップする", () => {
    const status = decodeControlMessage(
      '{"canOpen":true,"canStart":false,"id":"s","launchUrl":"https://claude.ai/code/abc","provider":"claude","state":"active","type":"official_app_status_response","v":2,"version":"2.1.218"}',
    );
    expect(status).toMatchObject({
      type: "official_app_status_response",
      provider: "claude",
      state: "active",
    });
    expect(encodeControlMessage(status)).toBe(
      '{"canOpen":true,"canStart":false,"id":"s","launchUrl":"https://claude.ai/code/abc","provider":"claude","state":"active","type":"official_app_status_response","v":2,"version":"2.1.218"}',
    );

    const action = decodeControlMessage(
      '{"action":"repair","automaticEnable":true,"id":"a","paired":false,"provider":"codex","session":"tailii-1","type":"official_app_action_request","v":2}',
    );
    expect(action).toMatchObject({
      type: "official_app_action_request",
      provider: "codex",
      action: "repair",
      paired: false,
    });
    expect(encodeControlMessage(action)).toBe(
      '{"action":"repair","automaticEnable":true,"id":"a","paired":false,"provider":"codex","session":"tailii-1","type":"official_app_action_request","v":2}',
    );
  });

  it("official app の未知 provider/action/outcome を拒否する", () => {
    expect(() =>
      decodeControlMessage(
        '{"id":"x","provider":"other","session":"s","type":"official_app_status_request","v":2}',
      ),
    ).toThrow(ProtocolDecodeError);
    expect(() =>
      decodeControlMessage(
        '{"action":"shell","automaticEnable":true,"id":"x","paired":false,"provider":"codex","session":"s","type":"official_app_action_request","v":2}',
      ),
    ).toThrow(ProtocolDecodeError);
  });

  it("v 欠落のセッション制御型は破棄される（v0 は承認 2 型のみ）", () => {
    expect(() => decodeControlMessage('{"id":"x","type":"session_list_request"}')).toThrow(
      ProtocolDecodeError,
    );
  });

  it("未知 type は破棄される", () => {
    expect(() => decodeControlMessage('{"type":"nope","v":1}')).toThrow(ProtocolDecodeError);
  });

  it("不正 JSON は破棄される", () => {
    expect(() => decodeControlMessage("not json")).toThrow(ProtocolDecodeError);
  });

  it("preview_open は target 必須、preview_ready は url 必須", () => {
    expect(() => decodeControlMessage('{"id":"x","type":"preview_open","v":2}')).toThrow(
      ProtocolDecodeError,
    );
    expect(() => decodeControlMessage('{"id":"x","type":"preview_ready","v":2}')).toThrow(
      ProtocolDecodeError,
    );
    const open = decodeControlMessage(
      '{"id":"x","target":"/tmp/a.html","type":"preview_open","v":2}',
    );
    expect(open).toMatchObject({ type: "preview_open", target: "/tmp/a.html" });
  });

  it("v 欠落の preview 型は破棄される（v0 は承認 2 型のみ）", () => {
    expect(() => decodeControlMessage('{"id":"x","type":"preview_close"}')).toThrow(
      ProtocolDecodeError,
    );
  });

  it("session_start の Bot 相談は明示の真偽値だけを読む", () => {
    const start = { type: "session_start", v: 2, id: "x", cwd: "/w", name: "s", tailiiBotId: "bot" };
    expect(decodeControlMessage(JSON.stringify({ ...start, tailiiBotConsultation: true })))
      .toMatchObject({ tailiiBotId: "bot", tailiiBotConsultation: true });
    expect(decodeControlMessage(JSON.stringify({ ...start, tailiiBotConsultation: false })))
      .toMatchObject({ tailiiBotConsultation: false });
    expect(decodeControlMessage(JSON.stringify({ ...start, tailiiBotConsultation: "true" })))
      .not.toHaveProperty("tailiiBotConsultation");
    expect(decodeControlMessage(JSON.stringify(start))).not.toHaveProperty("tailiiBotConsultation");
  });

  it("session_start の agentType は codex/claude/agy のみ採用、未知/未指定は undefined", () => {
    const codex = decodeControlMessage(
      '{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n","agentType":"codex"}',
    );
    expect(codex).toMatchObject({ type: "session_start", agentType: "codex" });
    const agy = decodeControlMessage(
      '{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n","agentType":"agy"}',
    );
    expect(agy).toMatchObject({ type: "session_start", agentType: "agy" });
    const bad = decodeControlMessage(
      '{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n","agentType":"gpt"}',
    );
    expect((bad as { agentType?: string }).agentType).toBeUndefined();
    const none = decodeControlMessage('{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n"}');
    expect((none as { agentType?: string }).agentType).toBeUndefined();
    // 採用時はラウンドトリップで agentType が保持される。
    expect(encodeControlMessage(codex)).toContain('"agentType":"codex"');
    expect(encodeControlMessage(agy)).toContain('"agentType":"agy"');
  });

  it("session_start の agyMode / agyEffort は agy のときだけ採用する（agy の起動時のモード・工数）", () => {
    const agy = decodeControlMessage(
      '{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n","agentType":"agy","model":"gemini-4-neon","agyMode":"plan","agyEffort":"xhigh"}',
    );
    expect(agy).toMatchObject({ agentType: "agy", model: "gemini-4-neon", agyMode: "plan", agyEffort: "xhigh" });
    expect(encodeControlMessage(agy)).toContain('"agyMode":"plan"');
    expect(encodeControlMessage(agy)).toContain('"agyEffort":"xhigh"');
    const claude = decodeControlMessage(
      '{"type":"session_start","v":1,"id":"x","cwd":"/t","name":"n","agentType":"claude","agyMode":"plan","agyEffort":"xhigh"}',
    );
    expect(claude).not.toHaveProperty("agyMode");
    expect(claude).not.toHaveProperty("agyEffort");
  });

  it("agy_draft_models の要求と応答を往復できる", () => {
    const request = decodeControlMessage('{"type":"agy_draft_models_request","v":2,"id":"d1"}');
    expect(request).toEqual({ type: "agy_draft_models_request", v: 2, id: "d1" });
    const response = decodeControlMessage(
      '{"type":"agy_draft_models_response","v":2,"id":"d1","models":[{"modelId":"m","name":"M"}],"error":"e"}',
    );
    expect(response).toEqual({
      type: "agy_draft_models_response", v: 2, id: "d1", models: [{ modelId: "m", name: "M" }], error: "e",
    });
  });

  it("session_list_response は providerSessionId と agent を additive に復元する", () => {
    const decoded = decodeControlMessage(
      '{"id":"x","sessions":[{"agent":"codex","alive":true,"cwd":"/t","name":"n","providerSessionId":"thread-1"}],"type":"session_list_response","v":2}',
    );
    if (decoded.type !== "session_list_response") throw new Error("session_list_response を期待");
    expect(decoded.sessions[0]).toEqual({
      name: "n",
      cwd: "/t",
      alive: true,
      agent: "codex",
      providerSessionId: "thread-1",
    });
    expect(encodeControlMessage(decoded)).toContain('"providerSessionId":"thread-1"');
  });

  it("prepare 用の deferSubscribe と adoptedName を additive に復元する", () => {
    expect(decodeControlMessage(
      '{"type":"session_start","v":2,"id":"p","cwd":"/t","name":"n","resumeSessionId":"sid","deferSubscribe":true}',
    )).toMatchObject({ type: "session_start", deferSubscribe: true });
    expect(decodeControlMessage(
      '{"type":"session_list_response","v":2,"id":"p","sessions":[],"adoptedName":"s-live"}',
    )).toMatchObject({ type: "session_list_response", adoptedName: "s-live" });
  });

  it("session_start の model/permissionMode を復元する（permissionMode は既知4値のみ採用）", () => {
    const full = decodeControlMessage(
      '{"type":"session_start","v":2,"id":"x","cwd":"/t","name":"n","model":"opus","permissionMode":"acceptEdits"}',
    );
    expect(full).toMatchObject({
      type: "session_start",
      model: "opus",
      permissionMode: "acceptEdits",
    });
    // ラウンドトリップで保持される。
    expect(encodeControlMessage(full)).toContain('"model":"opus"');
    expect(encodeControlMessage(full)).toContain('"permissionMode":"acceptEdits"');
    // 未知モードは undefined（host 既定に委ねる）。
    const bad = decodeControlMessage(
      '{"type":"session_start","v":2,"id":"x","cwd":"/t","name":"n","permissionMode":"yolo"}',
    );
    expect((bad as { permissionMode?: string }).permissionMode).toBeUndefined();
    // 未指定はどちらも undefined。
    const none = decodeControlMessage('{"type":"session_start","v":2,"id":"x","cwd":"/t","name":"n"}');
    expect((none as { model?: string }).model).toBeUndefined();
    expect((none as { permissionMode?: string }).permissionMode).toBeUndefined();
  });

  it("v1 tool_activity(TodoWrite) の todos を復元する", () => {
    const lines = goldenLines("approval-protocol-v1.ndjson");
    const todoLine = lines.find((line) => line.includes('"name":"TodoWrite"'));
    expect(todoLine).toBeDefined();
    const decoded = decodeControlMessage(todoLine!);
    if (decoded.type !== "tool_activity") throw new Error("tool_activity を期待");
    expect(decoded.activity.label).toBe("Todoを更新しました");
    expect(decoded.activity.todos).toEqual([
      { content: "実装する", status: "completed" },
      { content: "テストする", status: "in_progress" },
      { content: "デプロイする", status: "pending" },
    ]);
  });

  it("v1 session_chat_output のセッション情報と本文を復元する", () => {
    const line = goldenLines("approval-protocol-v1.ndjson").find((entry) =>
      entry.includes('"type":"session_chat_output"'),
    );
    expect(line).toBeDefined();
    const decoded = decodeControlMessage(line!);
    expect(decoded).toEqual({
      type: "session_chat_output",
      v: 1,
      session: "proj-bg",
      serverSeq: 42,
      streamId: "chat-bg-0001-0000-0000-000000000001",
      role: "assistant",
      text: "バックグラウンドで処理中",
      eof: false,
    });
  });

  it("v1 session_chat_stream_alias のセッション情報とID対応を復元する", () => {
    const decoded = decodeControlMessage(JSON.stringify({
      type: "session_chat_stream_alias",
      v: 1,
      session: "proj-bg",
      serverSeq: 41,
      streamId: "codex-turn-1",
      aliasStreamIds: ["codex-item-msg-1"],
    }));
    expect(decoded).toEqual({
      type: "session_chat_stream_alias",
      v: 1,
      session: "proj-bg",
      serverSeq: 41,
      streamId: "codex-turn-1",
      aliasStreamIds: ["codex-item-msg-1"],
    });
  });

  it("v1 session_tool_activity の activity を flat wire から復元する", () => {
    const line = goldenLines("approval-protocol-v1.ndjson").find((entry) =>
      entry.includes('"type":"session_tool_activity"'),
    );
    expect(line).toBeDefined();
    const decoded = decodeControlMessage(line!);
    if (decoded.type !== "session_tool_activity") {
      throw new Error("session_tool_activity を期待");
    }
    expect(decoded.session).toBe("proj-bg");
    expect(decoded.serverSeq).toBe(43);
    expect(decoded.activity).toEqual({
      id: "tool-bg-0001-0000-0000-000000000001",
      name: "Edit",
      label: "編集済み Background.swift",
      file: "/Users/alice/project/Background.swift",
      addedLines: 2,
      removedLines: 1,
      commandTruncated: false,
      descriptionTruncated: false,
      diff: {
        oldString: "let value = 1",
        newString: "let value = 2",
        oldStringTruncated: false,
        newStringTruncated: false,
      },
    });
  });

  it("v1 question_prompt は任意の questionKey を保持する", () => {
    const question = { header: "Codex の質問", question: "どちら？", multiSelect: false, options: [] };
    const prompt = { type: "question_prompt", v: 1, id: "q1",
      questions: [question, { ...question, questionKey: '["thread","turn","item",1]' }] };
    expect(decodeControlMessage(JSON.stringify(prompt))).toEqual(prompt);
  });

  it("v1 question_answer の multiSelect 欠落は false として復元する（additive 互換）", () => {
    const legacyAnswer =
      '{"answers":[{"questionIndex":0,"selectedOptionIndexes":[1]}],"id":"q1","session":"s","type":"question_answer","v":1}';
    const decoded = decodeControlMessage(legacyAnswer);
    if (decoded.type !== "question_answer") throw new Error("question_answer を期待");
    expect(decoded.answers[0]?.multiSelect).toBe(false);
  });

  it("v1 slash_list_request/response を復元する", () => {
    const request = decodeControlMessage(
      '{"cwd":"/tmp/proj","id":"sl1","type":"slash_list_request","v":1}',
    );
    expect(request).toEqual({ type: "slash_list_request", v: 1, id: "sl1", cwd: "/tmp/proj" });
    expect(decodeControlMessage(
      '{"cwd":"/tmp/proj","id":"sl1","session":"work","type":"slash_list_request","v":1}',
    )).toEqual({ type: "slash_list_request", v: 1, id: "sl1", cwd: "/tmp/proj", session: "work" });

    const response = decodeControlMessage(
      '{"commands":[{"name":"/code-review","summary":"レビュー"}],"id":"sl1","type":"slash_list_response","v":1}',
    );
    expect(response).toEqual({
      type: "slash_list_response",
      v: 1,
      id: "sl1",
      commands: [{ name: "/code-review", summary: "レビュー" }],
    });
  });

  it("v2 session_search_request/response を復元する", () => {
    const lines = goldenLines("approval-protocol-v2.ndjson");
    const requestLine = lines.find((line) => line.includes('"type":"session_search_request"'));
    const responseLine = lines.find((line) => line.includes('"type":"session_search_response"'));
    expect(requestLine).toBeDefined();
    expect(responseLine).toBeDefined();

    const request = decodeControlMessage(requestLine!);
    expect(request).toEqual({
      type: "session_search_request",
      v: 2,
      id: "ss11aa22-0000-0000-0000-000000000401",
      query: "approval",
      limit: 2,
    });

    const response = decodeControlMessage(responseLine!);
    if (response.type !== "session_search_response") throw new Error("session_search_response を期待");
    expect(response.results[0]).toMatchObject({
      sessionId: "11111111-2222-3333-4444-555555555555",
      cwd: "/Users/alice/project",
      title: "Search implementation",
      updatedAt: 1720100000,
    });
  });

  it("本文検索のsource/cwd条件と対応flagを追加フィールドとして往復する", () => {
    const request = { type: "session_search_request", v: 2, id: "filtered-search", query: "needle", agents: ["codex"], cwd: "/repo", limit: 20 } as const;
    expect(decodeControlMessage(JSON.stringify(request))).toEqual(request);
    expect(decodeControlMessage(encodeControlMessage({ ...request, agents: ["codex"] }))).toEqual(request);
    expect(decodeControlMessage('{"type":"session_search_request","v":2,"id":"empty","query":"needle","agents":[]}'))
      .toMatchObject({ agents: [] });
    expect(decodeControlMessage('{"type":"session_search_request","v":2,"id":"both","query":"needle","agents":["claude","codex","claude"]}'))
      .toMatchObject({ agents: ["claude", "codex"] });
    const response = { type: "session_search_response", v: 2, id: "filtered-search", results: [], complete: false, supportsFilters: true } as const;
    expect(decodeControlMessage(encodeControlMessage({ ...response, results: [] }))).toEqual(response);
    expect(decodeControlMessage('{"type":"session_search_response","v":2,"id":"legacy","results":[]}'))
      .not.toHaveProperty("supportsFilters");
  });

  it("本文検索のAPI実行経路と対応flagを往復する", () => {
    for (const executionRoute of ["api", "terminal"] as const) {
      const request = { type: "session_search_request", v: 2, id: "sdk", query: "needle", executionRoute } as const;
      expect(decodeControlMessage(encodeControlMessage(request))).toEqual(request);
    }
    const response = { type: "session_search_response", v: 2, id: "sdk", supportsFilters: true, supportsExecutionRouteFilter: true,
      results: [{ sessionId: "sdk", title: "SDK", cwd: "/repo", snippet: "needle", agent: "claude", executionRoute: "api" as const },
        { sessionId: "terminal", title: "CLI", cwd: "/repo", snippet: "needle", agent: "claude", executionRoute: "terminal" as const }] } as const;
    expect(decodeControlMessage(encodeControlMessage({ ...response, results: [...response.results] }))).toEqual(response);
  });

  it("本文検索の不正な条件を無条件検索へ戻さず拒否する", () => {
    for (const condition of [
      { agents: "codex" }, { agents: ["openai"] }, { agents: [null] }, { agents: null },
      { executionRoute: null }, { executionRoute: 42 }, { executionRoute: "future" },
      { cwd: null }, { cwd: 42 }, { cwd: "" }, { cwd: "/repo\nother" }, { cwd: "/repo\u0000other" },
      { cwd: "x".repeat(4097) },
    ]) {
      expect(() => decodeControlMessage(JSON.stringify({ type: "session_search_request", v: 2, id: "invalid", query: "needle", ...condition })))
        .toThrow(ProtocolDecodeError);
    }
  });

  it("v2 subagent_node を復元する", () => {
    const line = goldenLines("approval-protocol-v2.ndjson").find((entry) =>
      entry.includes('"type":"subagent_node"') && entry.includes('"status":"running"')
    );
    expect(line).toBeDefined();
    const decoded = decodeControlMessage(line!);
    if (decoded.type !== "subagent_node") throw new Error("subagent_node を期待");
    expect(decoded.node).toMatchObject({
      nodeId: "a64248450ea4d7cec",
      toolUseId: "toolu_011oYuCoC9Uunee5rACf28de",
      parentNodeId: "root",
      agentType: "general-purpose",
      label: "Search food mechanics specs",
      depth: 1,
      status: "running",
      ts: 1783016361453,
      model: "claude-opus-5",
    });
  });

  it("v2 subagent_node は model 省略時に undefined で復元する", () => {
    const line = goldenLines("approval-protocol-v2.ndjson").find((entry) =>
      entry.includes('"type":"subagent_node"') && entry.includes('"kind":"command"')
    );
    expect(line).toBeDefined();
    const decoded = decodeControlMessage(line!);
    if (decoded.type !== "subagent_node") throw new Error("subagent_node を期待");
    expect(decoded.node.model).toBeUndefined();
    expect("model" in decoded.node).toBe(false);
  });

  it("subagent transcript entry の optional ts/kind を検証して復元する", () => {
    const decoded = decodeControlMessage(
      '{"entries":[{"kind":"tool_use","role":"tool","text":"Read: x","ts":1000},{"kind":"tool_use","role":"assistant","text":"ok","ts":"bad"}],"id":"tr","nodeId":"n","omitted":0,"type":"subagent_transcript_response","v":2}',
    );
    if (decoded.type !== "subagent_transcript_response") {
      throw new Error("subagent_transcript_response を期待");
    }
    expect(decoded.entries).toEqual([
      { role: "tool", text: "Read: x", ts: 1000, kind: "tool_use" },
      { role: "assistant", text: "ok" },
    ]);
  });

  it("subagent transcript の toolUseId は呼び出しだけ保持し、旧 host の省略も受け入れる", () => {
    const entries = [
      { role: "tool", text: "Agent: 調査", kind: "tool_use", toolUseId: "agent-call" },
      { role: "tool", text: "Read: x", kind: "tool_use" },
      { role: "tool", text: "Grep: x", kind: "tool_use", toolUseId: 42 },
      { role: "tool", text: "報告", kind: "tool_result", toolUseId: "ignored" },
      { role: "assistant", text: "発言", toolUseId: "ignored" },
    ];
    const decoded = decodeControlMessage(JSON.stringify({
      type: "subagent_transcript_response", v: 2, id: "tr", nodeId: "n", entries, omitted: 0,
    }));
    if (decoded.type !== "subagent_transcript_response") throw new Error("transcript を期待");
    expect(decoded.entries).toEqual([
      entries[0], entries[1],
      { role: "tool", text: "Grep: x", kind: "tool_use" },
      { role: "tool", text: "報告", kind: "tool_result" },
      { role: "assistant", text: "発言" },
    ]);
    expect(decodeControlMessage(encodeControlMessage(decoded))).toEqual(decoded);
  });

  it("v2 golden の codex_turn_interrupt を復元する", () => {
    const line = goldenLines("approval-protocol-v2.ndjson").find((entry) =>
      entry.includes('"type":"codex_turn_interrupt"')
    );
    expect(line).toBeDefined();
    expect(decodeControlMessage(line!)).toEqual({
      type: "codex_turn_interrupt",
      v: 2,
      id: "ci11aa22-0000-0000-0000-000000000901",
      session: "tailii-abc123",
    });
  });

  it("chat_send / chat_send_result を復元し、空本文を拒否する", () => {
    const lines = goldenLines("approval-protocol-v2.ndjson");
    const request = lines.find((entry) => entry.includes('"type":"chat_send"'));
    const result = lines.find((entry) => entry.includes('"type":"chat_send_result"'));
    expect(request).toBeDefined();
    expect(result).toBeDefined();
    expect(decodeControlMessage(request!)).toEqual({
      type: "chat_send", v: 2,
      id: "cs11aa22-0000-0000-0000-000000001002",
      session: "tailii-abc123",
      clientMessageId: "cs11aa22-0000-0000-0000-000000001001",
      text: "次の実装を進めてください。",
    });
    expect(decodeControlMessage(result!)).toEqual({
      type: "chat_send_result", v: 2,
      id: "cs11aa22-0000-0000-0000-000000001002", status: "accepted",
    });
    expect(() => decodeControlMessage(
      '{"clientMessageId":"c","id":"r","session":"s","text":"","type":"chat_send","v":2}',
    )).toThrow(ProtocolDecodeError);

    const explicitRetry = {
      type: "chat_send" as const, v: 2 as const, id: "retry", session: "s",
      clientMessageId: "c", text: "retry", explicitRetry: true,
    };
    expect(decodeControlMessage(encodeControlMessage(explicitRetry))).toEqual(explicitRetry);
    expect(decodeControlMessage(
      '{"clientMessageId":"c","explicitRetry":"yes","id":"r","session":"s","text":"x","type":"chat_send","v":2}',
    )).not.toHaveProperty("explicitRetry");
  });

  it("pending_message_delete / result を往復し、不正値を拒否する", () => {
    const request = {
      type: "pending_message_delete" as const,
      v: 2 as const,
      id: "delete-1",
      session: "work",
      clientMessageId: "client-1",
      kind: "chat" as const,
    };
    const result = {
      type: "pending_message_delete_result" as const,
      v: 2 as const,
      id: "delete-1",
      status: "deleted" as const,
    };
    expect(decodeControlMessage(encodeControlMessage(request))).toEqual(request);
    expect(decodeControlMessage(encodeControlMessage(result))).toEqual(result);
    expect(() => decodeControlMessage(
      '{"clientMessageId":"client-1","id":"delete-1","kind":"terminal","session":"work","type":"pending_message_delete","v":2}',
    )).toThrow(ProtocolDecodeError);
    expect(() => decodeControlMessage(
      '{"id":"delete-1","status":"accepted","type":"pending_message_delete_result","v":2}',
    )).toThrow(ProtocolDecodeError);
  });

  it("remote_pending / remote_pending_cleared を復元する", () => {
    expect(decodeControlMessage(
      '{"id":"a1","kind":"approval","session":"work","summary":"Run Bash","tool":"Bash","type":"remote_pending","v":1}',
    )).toEqual({
      type: "remote_pending",
      v: 1,
      id: "a1",
      session: "work",
      kind: "approval",
      tool: "Bash",
      summary: "Run Bash",
    });
    expect(decodeControlMessage(
      '{"id":"q1","kind":"question","session":"work","type":"remote_pending_cleared","v":1}',
    )).toEqual({
      type: "remote_pending_cleared",
      v: 1,
      id: "q1",
      session: "work",
      kind: "question",
    });
  });
});

describe("encode 詳細", () => {
  it("v=0 のメッセージは v フィールドを出力しない（v0 バイト互換）", () => {
    const encoded = encodeControlMessage({
      type: "approval_decision",
      v: PROTOCOL_LEGACY,
      id: "x",
      decision: "allow",
    });
    expect(encoded).not.toContain('"v"');
  });

  it("スラッシュと Unicode をエスケープしない（Swift .withoutEscapingSlashes 相当）", () => {
    const encoded = encodeControlMessage({
      type: "chat_output",
      v: 1,
      streamId: "s",
      role: "assistant",
      text: "パス /tmp/a を編集",
      eof: true,
    });
    expect(encoded).toContain("/tmp/a");
    expect(encoded).toContain("パス");
  });

  it("slash_list_request/response を canonical key order でエンコードする", () => {
    expect(
      encodeControlMessage({ type: "slash_list_request", v: 1, id: "sl1", cwd: "/tmp/proj" }),
    ).toBe('{"cwd":"/tmp/proj","id":"sl1","type":"slash_list_request","v":1}');
    expect(
      encodeControlMessage({ type: "slash_list_request", v: 1, id: "sl1", cwd: "/tmp/proj", session: "work" }),
    ).toBe('{"cwd":"/tmp/proj","id":"sl1","session":"work","type":"slash_list_request","v":1}');
    expect(
      encodeControlMessage({
        type: "slash_list_response",
        v: 1,
        id: "sl1",
        commands: [{ name: "/code-review", summary: "レビュー" }],
      }),
    ).toBe(
      '{"commands":[{"name":"/code-review","summary":"レビュー"}],"id":"sl1","type":"slash_list_response","v":1}',
    );
  });

  it("subagent_node は v2 と canonical key order でエンコードする", () => {
    expect(
      encodeControlMessage({
        type: "subagent_node",
        v: 2,
        node: {
          nodeId: "agent-a",
          toolUseId: "toolu-a",
          parentNodeId: null,
          agentType: "general-purpose",
          label: "調査",
          depth: 1,
          status: "running",
          ts: 1000,
        },
      }),
    ).toBe(
      '{"agentType":"general-purpose","depth":1,"label":"調査","nodeId":"agent-a","parentNodeId":null,"status":"running","toolUseId":"toolu-a","ts":1000,"type":"subagent_node","v":2}',
    );
  });

  it("subagent_node の model は指定時のみ canonical key order で載せる", () => {
    expect(
      encodeControlMessage({
        type: "subagent_node",
        v: 2,
        node: {
          nodeId: "agent-a",
          toolUseId: "toolu-a",
          parentNodeId: "root",
          agentType: "general-purpose",
          label: "調査",
          depth: 1,
          status: "running",
          ts: 1000,
          model: "claude-sonnet-5",
        },
      }),
    ).toBe(
      '{"agentType":"general-purpose","depth":1,"label":"調査","model":"claude-sonnet-5","nodeId":"agent-a","parentNodeId":"root","status":"running","toolUseId":"toolu-a","ts":1000,"type":"subagent_node","v":2}',
    );
    const decoded = decodeControlMessage(
      '{"agentType":"general-purpose","depth":1,"label":"調査","model":"claude-sonnet-5","nodeId":"agent-a","parentNodeId":"root","status":"running","toolUseId":"toolu-a","ts":1000,"type":"subagent_node","v":2}',
    );
    if (decoded.type !== "subagent_node") throw new Error("subagent_node を期待");
    expect(decoded.node.model).toBe("claude-sonnet-5");
  });

  it("session_search_request/response は v2 と canonical key order でエンコードする", () => {
    expect(
      encodeControlMessage({
        type: "session_search_request",
        v: 2,
        id: "ss1",
        query: "approval",
        limit: 2,
      }),
    ).toBe('{"id":"ss1","limit":2,"query":"approval","type":"session_search_request","v":2}');
    expect(
      encodeControlMessage({
        type: "session_search_response",
        v: 2,
        id: "ss1",
        results: [
          {
            sessionId: "s1",
            title: "Title",
            cwd: "/tmp/proj",
            snippet: "...approval...",
            updatedAt: 10,
          },
        ],
      }),
    ).toBe(
      '{"id":"ss1","results":[{"cwd":"/tmp/proj","sessionId":"s1","snippet":"...approval...","title":"Title","updatedAt":10}],"type":"session_search_response","v":2}',
    );
  });

  it("channel_hello の serverVersion は optional で canonical key order に従う", () => {
    expect(
      encodeControlMessage({
        type: "channel_hello",
        v: 2,
        maxVersion: 2,
        serverVersion: "0.1.0",
      }),
    ).toBe('{"maxVersion":2,"serverVersion":"0.1.0","type":"channel_hello","v":2}');
    expect(
      decodeControlMessage('{"maxVersion":2,"serverVersion":"0.1.0","type":"channel_hello","v":2}'),
    ).toEqual({ type: "channel_hello", v: 2, maxVersion: 2, serverVersion: "0.1.0" });
    expect(
      encodeControlMessage({ type: "channel_hello", v: 2, maxVersion: 2 }),
    ).toBe('{"maxVersion":2,"type":"channel_hello","v":2}');
  });

  it("remote_pending / remote_pending_cleared を canonical key order でエンコードする", () => {
    expect(encodeControlMessage({
      type: "remote_pending",
      v: 1,
      id: "a1",
      session: "work",
      kind: "approval",
      tool: "Bash",
      summary: "Run Bash",
    })).toBe(
      '{"id":"a1","kind":"approval","session":"work","summary":"Run Bash","tool":"Bash","type":"remote_pending","v":1}',
    );
    expect(encodeControlMessage({
      type: "remote_pending_cleared",
      v: 1,
      id: "q1",
      session: "work",
      kind: "question",
    })).toBe(
      '{"id":"q1","kind":"question","session":"work","type":"remote_pending_cleared","v":1}',
    );
  });

  it("codex_turn_start は App Server thread への user input を往復する", () => {
    const wire = encodeControlMessage({
      type: "codex_turn_start",
      v: 2,
      id: "req-1",
      session: "codex-work",
      text: "テストを実行して",
      clientUserMessageId: "client-1",
      effort: "xhigh",
      approvalPolicy: "never",
    });
    expect(wire).toBe(
      '{"approvalPolicy":"never","clientUserMessageId":"client-1","effort":"xhigh","id":"req-1","session":"codex-work","text":"テストを実行して","type":"codex_turn_start","v":2}',
    );
    expect(decodeControlMessage(wire)).toEqual({
      type: "codex_turn_start",
      v: 2,
      id: "req-1",
      session: "codex-work",
      text: "テストを実行して",
      clientUserMessageId: "client-1",
      effort: "xhigh",
      approvalPolicy: "never",
    });

    const retryWire = encodeControlMessage({
      type: "codex_turn_start", v: 2, id: "retry", session: "codex-work", text: "retry",
      clientUserMessageId: "client-1", explicitRetry: true,
    });
    expect(decodeControlMessage(retryWire)).toMatchObject({
      type: "codex_turn_start", id: "retry", explicitRetry: true,
    });
  });

  it("codex_turn_interrupt は session を指定して往復する", () => {
    const wire = encodeControlMessage({
      type: "codex_turn_interrupt",
      v: 2,
      id: "interrupt-1",
      session: "codex-work",
    });
    expect(wire).toBe(
      '{"id":"interrupt-1","session":"codex-work","type":"codex_turn_interrupt","v":2}',
    );
    expect(decodeControlMessage(wire)).toEqual({
      type: "codex_turn_interrupt",
      v: 2,
      id: "interrupt-1",
      session: "codex-work",
    });
  });

  it("codex_turn_start_result は相関 id と送達結果を往復する", () => {
    const wire = encodeControlMessage({
      type: "codex_turn_start_result", v: 2, id: "turn-ack-1",
      status: "failed", error: "hub timeout",
    });
    expect(wire).toBe(
      '{"error":"hub timeout","id":"turn-ack-1","status":"failed","type":"codex_turn_start_result","v":2}',
    );
    expect(decodeControlMessage(wire)).toEqual({
      type: "codex_turn_start_result", v: 2, id: "turn-ack-1",
      status: "failed", error: "hub timeout",
    });
  });

  it("codex_model_list は App Server 由来のモデル別 context を往復する", () => {
    const request = encodeControlMessage({
      type: "codex_model_list_request",
      v: 2,
      id: "models-1",
    });
    expect(request).toBe('{"id":"models-1","type":"codex_model_list_request","v":2}');
    expect(decodeControlMessage(request)).toEqual({
      type: "codex_model_list_request",
      v: 2,
      id: "models-1",
    });

    const response = encodeControlMessage({
      type: "codex_model_list_response",
      v: 2,
      id: "models-1",
      models: [
        {
          id: "gpt-5.6-sol",
          displayName: "GPT-5.6-Sol",
          description: "Latest frontier agentic coding model.",
          contextWindow: 353_400,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra"],
          isDefault: true,
        },
        {
          id: "gpt-5.6-terra",
          displayName: "GPT-5.6-Terra",
          description: "Frontier coding model.",
          isDefault: false,
        },
      ],
    });
    expect(response).toBe(
      '{"id":"models-1","models":[{"contextWindow":353400,"defaultReasoningEffort":"medium","description":"Latest frontier agentic coding model.","displayName":"GPT-5.6-Sol","id":"gpt-5.6-sol","isDefault":true,"supportedReasoningEfforts":["low","medium","high","xhigh","ultra"]},{"description":"Frontier coding model.","displayName":"GPT-5.6-Terra","id":"gpt-5.6-terra","isDefault":false}],"type":"codex_model_list_response","v":2}',
    );
    expect(decodeControlMessage(response)).toEqual({
      type: "codex_model_list_response",
      v: 2,
      id: "models-1",
      models: [
        {
          id: "gpt-5.6-sol",
          displayName: "GPT-5.6-Sol",
          description: "Latest frontier agentic coding model.",
          contextWindow: 353_400,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra"],
          isDefault: true,
        },
        {
          id: "gpt-5.6-terra",
          displayName: "GPT-5.6-Terra",
          description: "Frontier coding model.",
          isDefault: false,
        },
      ],
    });
  });

  it("codex-plan-goal v1 golden 全行が byte-exact でラウンドトリップする", () => {
    for (const line of goldenLines("codex-plan-goal-v1.ndjson")) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });

  it("agy v1 golden 全行が byte-exact でラウンドトリップする", () => {
    const lines = goldenLines("agy-v1.ndjson");
    expect(lines.length).toBe(32);
    for (const line of lines) {
      expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    }
  });

  it("codex_turn_start の collaborationMode は plan / default だけを受理し、未知値は落とす", () => {
    expect(decodeControlMessage(
      '{"collaborationMode":"plan","id":"t1","session":"codex-work","text":"計画","type":"codex_turn_start","v":2}',
    )).toEqual({
      type: "codex_turn_start", v: 2, id: "t1", session: "codex-work", text: "計画", collaborationMode: "plan",
    });
    expect(decodeControlMessage(
      '{"collaborationMode":"review","id":"t2","session":"codex-work","text":"x","type":"codex_turn_start","v":2}',
    )).not.toHaveProperty("collaborationMode");
  });

  it("codex_goal_request の action 不正と goal の形不正を拒否する", () => {
    expect(() => decodeControlMessage(
      '{"action":"pause","id":"g","session":"s","type":"codex_goal_request","v":2}',
    )).toThrow();
    expect(() => decodeControlMessage(
      '{"goal":{"objective":"x"},"session":"s","type":"codex_goal_state","v":2}',
    )).toThrow();
  });

  it("codex_model_set は thread の後続 turn 用モデル変更を往復する", () => {
    const request = encodeControlMessage({
      type: "codex_model_set_request",
      v: 2,
      id: "model-set-1",
      session: "codex-work",
      model: "gpt-6-astra",
    });
    expect(request).toBe(
      '{"id":"model-set-1","model":"gpt-6-astra","session":"codex-work","type":"codex_model_set_request","v":2}',
    );
    expect(decodeControlMessage(request)).toEqual({
      type: "codex_model_set_request",
      v: 2,
      id: "model-set-1",
      session: "codex-work",
      model: "gpt-6-astra",
    });

    const response = encodeControlMessage({
      type: "codex_model_set_response",
      v: 2,
      id: "model-set-1",
      model: "gpt-6-astra",
      status: "updated",
    });
    expect(response).toBe(
      '{"id":"model-set-1","model":"gpt-6-astra","status":"updated","type":"codex_model_set_response","v":2}',
    );
    expect(decodeControlMessage(response)).toEqual({
      type: "codex_model_set_response",
      v: 2,
      id: "model-set-1",
      model: "gpt-6-astra",
      status: "updated",
    });
  });

  it("agy_turn_start / agy_turn_start_result / agy_turn_interrupt を往復する", () => {
    const startWire = encodeControlMessage({
      type: "agy_turn_start",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      text: "実装して",
      clientUserMessageId: "client-agy-1",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    });
    expect(decodeControlMessage(startWire)).toEqual({
      type: "agy_turn_start",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      text: "実装して",
      clientUserMessageId: "client-agy-1",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    });

    const plainStart = encodeControlMessage({
      type: "agy_turn_start",
      v: 2,
      id: "agy-req-2",
      session: "agy-work",
      text: "テストして",
    });
    expect(decodeControlMessage(plainStart)).toEqual({
      type: "agy_turn_start",
      v: 2,
      id: "agy-req-2",
      session: "agy-work",
      text: "テストして",
    });

    const resultWire = encodeControlMessage({
      type: "agy_turn_start_result",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      clientUserMessageId: "client-agy-1",
      status: "started",
    });
    expect(decodeControlMessage(resultWire)).toEqual({
      type: "agy_turn_start_result",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      clientUserMessageId: "client-agy-1",
      status: "started",
    });

    const failedResultWire = encodeControlMessage({
      type: "agy_turn_start_result",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      status: "failed",
      error: "hub timeout",
    });
    expect(decodeControlMessage(failedResultWire)).toEqual({
      type: "agy_turn_start_result",
      v: 2,
      id: "agy-req-1",
      session: "agy-work",
      status: "failed",
      error: "hub timeout",
    });

    const interruptWire = encodeControlMessage({
      type: "agy_turn_interrupt",
      v: 2,
      id: "agy-int-1",
      session: "agy-work",
    });
    expect(decodeControlMessage(interruptWire)).toEqual({
      type: "agy_turn_interrupt",
      v: 2,
      id: "agy-int-1",
      session: "agy-work",
    });
  });

  it("agy_model_list / agy_model_set を往復する", () => {
    const listReq = encodeControlMessage({
      type: "agy_model_list_request",
      v: 2,
      id: "agy-models-1",
      session: "agy-work",
    });
    expect(decodeControlMessage(listReq)).toEqual({
      type: "agy_model_list_request",
      v: 2,
      id: "agy-models-1",
      session: "agy-work",
    });

    const listRes = encodeControlMessage({
      type: "agy_model_list_response",
      v: 2,
      id: "agy-models-1",
      session: "agy-work",
      models: [
        { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
      ],
      currentModelId: "gemini-2.5-pro",
    });
    expect(decodeControlMessage(listRes)).toEqual({
      type: "agy_model_list_response",
      v: 2,
      id: "agy-models-1",
      session: "agy-work",
      models: [
        { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
      ],
      currentModelId: "gemini-2.5-pro",
    });

    const setReq = encodeControlMessage({
      type: "agy_model_set_request",
      v: 2,
      id: "agy-set-1",
      session: "agy-work",
      modelId: "gemini-2.5-flash",
    });
    expect(decodeControlMessage(setReq)).toEqual({
      type: "agy_model_set_request",
      v: 2,
      id: "agy-set-1",
      session: "agy-work",
      modelId: "gemini-2.5-flash",
    });

    const setRes = encodeControlMessage({
      type: "agy_model_set_response",
      v: 2,
      id: "agy-set-1",
      session: "agy-work",
      ok: true,
    });
    expect(decodeControlMessage(setRes)).toEqual({
      type: "agy_model_set_response",
      v: 2,
      id: "agy-set-1",
      session: "agy-work",
      ok: true,
    });
  });

  it("session_list_response と claude_session_list_response で agent: agy を往復する", () => {
    const sessionList = encodeControlMessage({
      type: "session_list_response",
      v: 2,
      id: "sl-agy",
      sessions: [
        {
          name: "agy-1",
          cwd: "/tmp/proj",
          alive: true,
          agent: "agy",
          providerSessionId: "agy-uuid-1",
        },
      ],
    });
    expect(decodeControlMessage(sessionList)).toEqual({
      type: "session_list_response",
      v: 2,
      id: "sl-agy",
      sessions: [
        {
          name: "agy-1",
          cwd: "/tmp/proj",
          alive: true,
          agent: "agy",
          providerSessionId: "agy-uuid-1",
        },
      ],
    });

    const claudeList = encodeControlMessage({
      type: "claude_session_list_response",
      v: 2,
      id: "cl-agy",
      claudeSessions: [
        {
          sessionId: "agy-uuid-1",
          cwd: "/tmp/proj",
          title: "Agy session",
          agent: "agy",
        },
      ],
    });
    expect(decodeControlMessage(claudeList)).toEqual({
      type: "claude_session_list_response",
      v: 2,
      id: "cl-agy",
      claudeSessions: [
        {
          sessionId: "agy-uuid-1",
          cwd: "/tmp/proj",
          title: "Agy session",
          agent: "agy",
        },
      ],
    });
  });
});
