// authFlowManager.ts
// tailii (TS host) — Claude / Codex / Antigravity / MCP OAuth 統一認証マネージャ
//
// 稼働中セッションの TUI をスクレイピングせず、各 CLI の公式非対話・`--no-browser`
// 認証コマンドを独立した子プロセスで管理する。
//
// プライバシー・安全規則:
//   - 生のメールアドレスは `maskEmail` でマスクしてから返す（ワイヤーへ載せない）。
//   - 貼り付けられた認可コードやコールバック URL はログへ出さない。
//   - 認証情報ファイル（`credentials.json` 等）を削除する操作は提供しない。
//   - ローカルコールバック中継は authUrl の `redirect_uri` に含まれる
//     `127.0.0.1` / `localhost` の同一ポートのみ許可する（SSRF 防止）。

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import type {
  AuthFlowInputKind,
  AuthFlowSnapshot,
  AuthFlowTarget,
  AuthMcpHost,
  AuthMcpServerInfo,
  AuthMcpStatus,
  AuthProviderId,
  AuthProviderStatus,
} from "../protocol/messages.js";
import { execFileActive } from "../shared/execActive.js";
import { conversationPath, findCommand } from "../shared/executablePath.js";
import { maskEmail } from "./accountIdentity.js";

/** ANSI エスケープシーケンス（CSI / OSC）と、擬似端末が EOF を受け取ったときに出す `^D` の除去。 */
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|\^D\x08\x08/gu;
const WEB_URL_RE = /https?:\/\/(?:\[[\da-f:.]+\])?[^\s"'<>)\]]+/giu;
const LOOPBACK_HOST_RE = /^(?:(?:.+\.)?localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])$/u;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/u;
const AGY_EMAIL_RE = /Signed in as\s+([^\s()]+)/iu;

const STATUS_TIMEOUT_MS = 8_000;
const MCP_LIST_TIMEOUT_MS = 20_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const FLOW_LIFETIME_TIMEOUT_MS = 10 * 60_000;
const CALLBACK_RELAY_TIMEOUT_MS = 8_000;
const KILL_ESCALATION_MS = 2_000;
const MAX_SERVER_NAME_LEN = 200;
const MAX_SUBMIT_INPUT_LEN = 8_192;
const EMAIL_REDACT_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const URL_REDACT_RE = /https?:\/\/[^\s"'<>]+/giu;
const BEARER_REDACT_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/giu;
const SECRET_PARAM_RE = /(["']?\b[a-z0-9_-]*(?:secret|token|key|password|passwd|auth|authorization|cookie|credential|session|code)[a-z0-9_-]*\b["']?\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[redacted\])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^&\s"',}\]]+)/giu;

export interface ExecCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type AuthExecCommand = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ExecCommandResult>;

export interface AuthChildHandle {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  stdin: NodeJS.WritableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
}

export interface AuthSpawnOptions {
  /** 擬似端末の中で動かす（端末につながっていないと始めない CLI 用）。 */
  terminal?: boolean;
}

export type AuthSpawnProcess = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options?: AuthSpawnOptions,
) => AuthChildHandle;

export interface AuthCallbackRelayResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  /** 受け口にはつながったが、返事を受け取れなかった（認可コードは届いたかもしれない）。 */
  unanswered?: boolean;
}

export type AuthCallbackRelay = (port: number, pathAndQuery: string) => Promise<AuthCallbackRelayResult>;

export interface AuthStatusResult {
  providers: AuthProviderStatus[];
  mcpServers: AuthMcpServerInfo[];
  mcpErrors?: Partial<Record<AuthMcpHost, string>>;
  activeFlow?: AuthFlowSnapshot;
  fetchedAt: string;
}

export interface AuthFlowManagerOptions {
  execCommand?: AuthExecCommand;
  spawnProcess?: AuthSpawnProcess;
  relayLocalCallback?: AuthCallbackRelay;
  flowTimeoutMs?: number;
  now?: () => Date;
  onEvent?: (flow: AuthFlowSnapshot) => void;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/** サーバー名の基本バリデーション（オプションインジェクション・前後空白・制御文字を拒否）。 */
export function isValidMcpServerName(name: string): boolean {
  if (!name || name.length > MAX_SERVER_NAME_LEN) return false;
  if (name.trim() !== name || name.trim().length === 0) return false;
  if (name.startsWith("-")) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** ワイヤーへ載せる MCP URL から認証情報・パス内トークン・クエリ・フラグメントを除去し、origin のみ返す。 */
export function sanitizeMcpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** エラー文言などから URL パス/クエリ・メールアドレス・Bearer・JSON/KV 秘密値をマスクする。 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(BEARER_REDACT_RE, "$1 [redacted]")
    .replace(SECRET_PARAM_RE, "$1[redacted]")
    .replace(URL_REDACT_RE, (rawUrl) => {
      let end = rawUrl.length;
      let parens = 0;
      let brackets = 0;
      for (let i = 0; i < rawUrl.length; i += 1) {
        const c = rawUrl[i];
        if (c === "(") parens += 1;
        else if (c === ")") parens -= 1;
        else if (c === "[") brackets += 1;
        else if (c === "]") brackets -= 1;
      }
      while (end > 0) {
        const ch = rawUrl[end - 1]!;
        if (/[.,;:!?]/.test(ch)) { end -= 1; continue; }
        if (ch === ")" && parens < 0) { parens += 1; end -= 1; continue; }
        if (ch === "]" && brackets < 0) { brackets += 1; end -= 1; continue; }
        break;
      }
      const candidate = rawUrl.slice(0, end);
      const trailing = rawUrl.slice(end);
      try {
        const parsed = new URL(candidate);
        return `${parsed.origin}${trailing}`;
      } catch {
        return `[redacted-url]${trailing}`;
      }
    })
    .replace(EMAIL_REDACT_RE, (match) => maskEmail(match) ?? "[redacted]");
}

/** テキスト中から最初に見つかる有効な https:// URL を抽出する。 */
export function extractHttpsUrl(raw: string, options: { requireTerminated?: boolean } = {}): string | undefined {
  const [first] = webUrls(raw, options);
  return first;
}

/** テキスト中の有効な https:// URL を順に返す（`allowHttp` のときは http:// も）。 */
function* webUrls(raw: string, options: { requireTerminated?: boolean; allowHttp?: boolean }): Generator<string> {
  const clean = stripAnsi(raw);
  const re = new RegExp(WEB_URL_RE.source, WEB_URL_RE.flags);
  for (const match of clean.matchAll(re)) {
    const candidate = match[0];
    const endIndex = (match.index ?? 0) + candidate.length;
    if (options.requireTerminated && endIndex >= clean.length) continue;
    const trimmed = candidate.replace(/[.,;:!?]+$/u, "");
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || options.allowHttp) yield parsed.toString();
    } catch {
      // ignore invalid URL candidates
    }
  }
}

/** `claude mcp login` が認可のリンクの前に出す見出し（実測 2.1.358）。 */
const AUTHORIZE_HEADING = "Visit this URL to authorize:";

/** `claude mcp login` の出力から認可のリンクを選ぶ。案内などの URL が、前にも後にも出ることがある。 */
function claudeMcpAuthorizeUrl(raw: string, allowHttp: boolean): string | undefined {
  const clean = stripAnsi(raw);
  const options = { requireTerminated: true, allowHttp };
  const urls = [...webUrls(clean, options)];
  const heading = clean.lastIndexOf(AUTHORIZE_HEADING);
  const [first] = heading < 0 ? urls : webUrls(clean.slice(heading), options);
  return urls.find((candidate) => extractLocalCallbackTarget(candidate) !== undefined) ?? first;
}

export interface LocalCallbackTarget {
  port: number;
  pathname: string;
}

/** OAuth 認証 URL の `redirect_uri` が `localhost` / `127.0.0.1` の場合、ポートとパスを返す。 */
export function extractLocalCallbackTarget(authUrl: string | undefined): LocalCallbackTarget | undefined {
  if (!authUrl) return undefined;
  try {
    const outer = new URL(authUrl);
    const redirectUri = outer.searchParams.get("redirect_uri");
    if (!redirectUri) return undefined;
    const redirect = new URL(redirectUri);
    if (redirect.protocol !== "http:") return undefined;
    if (redirect.hostname !== "localhost" && redirect.hostname !== "127.0.0.1") return undefined;
    const port = Number.parseInt(redirect.port, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return undefined;
    return { port, pathname: redirect.pathname };
  } catch {
    return undefined;
  }
}

/** OAuth 認証 URL の `redirect_uri` が `localhost` / `127.0.0.1` の場合、そのポート番号を返す。 */
export function extractLocalCallbackPort(authUrl: string | undefined): number | undefined {
  return extractLocalCallbackTarget(authUrl)?.port;
}

/**
 * ユーザーが貼り付けたコールバック URL が期待ポート（および期待パス）の localhost/127.0.0.1 か検証し、
 * ローカル中継先の path + query を返す（SSRF 防止）。
 */
export function parseLocalCallbackTarget(
  rawInput: string,
  expectedPort: number,
  expectedPathname?: string,
): string | undefined {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("http://")) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return undefined;
    if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return undefined;
    const port = Number.parseInt(parsed.port, 10);
    if (port !== expectedPort) return undefined;
    if (expectedPathname !== undefined && parsed.pathname !== expectedPathname) return undefined;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

/**
 * 貼り付けられたアドレスが、いまのサインインの結果か。`state` は認証 URL のものと同じこと（URL に無ければ問わない）。
 * `code` も `error` も無いアドレスには、CLI の受け口が返事をしない。
 */
function isSignInResult(authUrl: string | undefined, rawInput: string): boolean {
  try {
    const expected = new URL(authUrl ?? "").searchParams.get("state");
    const given = new URL(rawInput.trim()).searchParams;
    return Boolean(given.get("code") || given.get("error")) && (expected === null || given.get("state") === expected);
  } catch {
    return false;
  }
}

/** Codex `--device-auth` 出力からワンタイムデバイスコード（例: `1CZ3-JO9BE`）を抽出する。 */
export function extractDeviceCode(raw: string, options: { requireTerminated?: boolean } = {}): string | undefined {
  const clean = stripAnsi(raw);
  const scanText = options.requireTerminated
    ? (() => {
        const lastBreak = Math.max(clean.lastIndexOf("\n"), clean.lastIndexOf("\r"));
        return lastBreak >= 0 ? clean.slice(0, lastBreak) : "";
      })()
    : clean;
  if (!scanText) return undefined;
  const lines = scanText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (/^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/u.test(line)) return line;
    if (/code|コード/iu.test(line)) {
      const next = lines[i + 1]?.trim();
      if (next && /^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/u.test(next)) return next;
    }
  }
  // URL 内やバージョン文字列（v0.177.4）に誤爆しないよう URL 行を除外してフォールバック検索
  const withoutUrls = scanText.replace(WEB_URL_RE, "");
  const match = DEVICE_CODE_RE.exec(withoutUrls);
  return match?.[1];
}

/** `claude auth status --json` の出力を構造化する。 */
export function parseClaudeAuthStatus(result: ExecCommandResult): AuthProviderStatus {
  if (result.errorCode === "ENOENT") {
    return { provider: "claude", available: false, loggedIn: false };
  }
  const combined = stripAnsi(result.stdout || result.stderr).trim();
  if (result.code === null) {
    return {
      provider: "claude",
      available: true,
      loggedIn: false,
      error: firstLine(combined) || "認証状態の確認がタイムアウトしました。",
    };
  }
  try {
    const parsed = JSON.parse(combined) as Record<string, unknown>;
    const loggedIn = parsed["loggedIn"] === true;
    const account = maskEmail(typeof parsed["email"] === "string" ? parsed["email"] : undefined);
    const method = typeof parsed["authMethod"] === "string" && parsed["authMethod"] ? parsed["authMethod"] : undefined;
    const plan = typeof parsed["subscriptionType"] === "string" && parsed["subscriptionType"]
      ? parsed["subscriptionType"]
      : undefined;
    const expiresAt = typeof parsed["loginExpiresAt"] === "string" && parsed["loginExpiresAt"]
      ? parsed["loginExpiresAt"]
      : undefined;
    return {
      provider: "claude",
      available: true,
      loggedIn,
      ...(account ? { account } : {}),
      ...(method ? { method } : {}),
      ...(plan ? { plan } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  } catch {
    if (result.code === 0 && /\blogged\s*in\b/iu.test(combined) && !/\bnot\s+logged\s*in\b/iu.test(combined)) {
      return { provider: "claude", available: true, loggedIn: true };
    }
    return {
      provider: "claude",
      available: true,
      loggedIn: false,
      ...(combined ? { error: "認証状態の解析に失敗しました。" } : {}),
    };
  }
}

/** `codex login status` の出力を構造化する。 */
export function parseCodexAuthStatus(result: ExecCommandResult): AuthProviderStatus {
  if (result.errorCode === "ENOENT") {
    return { provider: "codex", available: false, loggedIn: false };
  }
  const combined = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
  if (result.code === null) {
    return {
      provider: "codex",
      available: true,
      loggedIn: false,
      error: firstLine(combined) || "認証状態の確認がタイムアウトしました。",
    };
  }
  const loggedIn = result.code === 0
    && /\blogged\s+in\b/iu.test(combined)
    && !/\bnot\s+logged\s+in\b/iu.test(combined);
  const methodMatch = /logged in using\s+(.+)/iu.exec(combined);
  const method = loggedIn && methodMatch?.[1] ? redactSensitiveText(methodMatch[1].trim()) : undefined;
  return {
    provider: "codex",
    available: true,
    loggedIn,
    ...(method ? { method } : {}),
    ...(!loggedIn && result.code !== 0 && combined && !/\bnot\s+logged\s+in\b/iu.test(combined)
      ? { error: firstLine(combined) }
      : {}),
  };
}

/** `agy login --status` の出力を構造化する。 */
export function parseAgyAuthStatus(result: ExecCommandResult): AuthProviderStatus {
  if (result.errorCode === "ENOENT") {
    return { provider: "agy", available: false, loggedIn: false };
  }
  const combined = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
  if (result.code === null) {
    return {
      provider: "agy",
      available: true,
      loggedIn: false,
      error: firstLine(combined) || "認証状態の確認がタイムアウトしました。",
    };
  }
  const loggedIn = result.code === 0
    && /\bsigned\s+in\b/iu.test(combined)
    && !/\bnot\s+signed\s+in\b/iu.test(combined);
  const emailMatch = AGY_EMAIL_RE.exec(combined);
  const account = loggedIn ? maskEmail(emailMatch?.[1]) : undefined;
  const methodMatch = /\(([^)]+)\)/u.exec(combined);
  const method = loggedIn && methodMatch?.[1] ? redactSensitiveText(methodMatch[1].trim()) : undefined;
  return {
    provider: "agy",
    available: true,
    loggedIn,
    ...(account ? { account } : {}),
    ...(method ? { method } : {}),
    ...(!loggedIn && result.code !== 0 && result.code !== 1 && combined
      ? { error: firstLine(combined) }
      : {}),
  };
}

/** `claude mcp list` のテキスト出力を MCP サーバー一覧へ変換する。 */
export function parseClaudeMcpList(stdout: string): AuthMcpServerInfo[] {
  const clean = stripAnsi(stdout);
  const out: AuthMcpServerInfo[] = [];
  for (const rawLine of clean.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Checking MCP") || line.startsWith("No MCP servers")) continue;
    const dashIdx = line.lastIndexOf(" - ");
    if (dashIdx <= 0) continue;
    const left = line.slice(0, dashIdx).trim();
    const statusText = line.slice(dashIdx + 3).trim();
    // サーバー名とターゲット（URL またはコマンド）を最初の `: ` で分離する。
    // `plugin:foo:bar: https://...` は名前内部に空白無しコロン `:` のみを含むため、
    // 最初の `: ` を使えば stdio コマンド引数の `--header "Authorization: Bearer ..."` を名前へ取り込まない。
    const splitIdx = left.indexOf(": ");
    if (splitIdx <= 0) continue;
    const name = left.slice(0, splitIdx).trim();
    const target = left.slice(splitIdx + 2).trim();
    if (!isValidMcpServerName(name)) continue;

    let transport: string | undefined;
    let url: string | undefined;
    const transportMatch = /\((HTTP|SSE|WebSocket|stdio)\)\s*$/iu.exec(target);
    if (transportMatch) {
      transport = transportMatch[1]!.toLowerCase();
    }
    const urlPart = target.replace(/\s*\([^)]+\)\s*$/u, "").trim();
    if (/^https?:\/\//iu.test(urlPart)) {
      url = sanitizeMcpUrl(urlPart);
      if (!transport) transport = "http";
    } else if (!transport) {
      transport = "stdio";
    }

    let status: AuthMcpStatus = "unknown";
    if (/\b(?:disconnected|not\s+connected)\b|✗|\bfailed\b|\berror\b/iu.test(statusText)) {
      status = "failed";
    } else if (/needs\s+authentication|\breauth\b|\bunauthorized\b/iu.test(statusText)) {
      status = "needs_auth";
    } else if (/pending\s+approval/iu.test(statusText)) {
      status = "pending_approval";
    } else if (/\bconnected\b|✔/iu.test(statusText)) {
      status = "connected";
    }

    const detail = status === "connected" ? "接続済み"
      : status === "needs_auth" ? "認証が必要"
        : status === "pending_approval" ? "承認待ち"
          : status === "failed" ? "接続エラー"
            : undefined;

    const isConnectorOrRemote = Boolean(url) || isClaudeAiConnector(name) || transport === "http" || transport === "sse";
    const canLogin = isConnectorOrRemote && status !== "pending_approval";
    out.push({
      host: "claude",
      name,
      status,
      canLogin,
      transport,
      ...(url ? { url } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return out;
}

/** `codex mcp list --json` の JSON 出力を MCP サーバー一覧へ変換する。 */
export function parseCodexMcpListJson(stdout: string): AuthMcpServerInfo[] {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return [];
  const parsed = JSON.parse(clean) as unknown;
  if (!Array.isArray(parsed)) return [];
  const out: AuthMcpServerInfo[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
    if (!name) continue;
    const transportObj = rec["transport"] && typeof rec["transport"] === "object"
      ? (rec["transport"] as Record<string, unknown>)
      : undefined;
    const transport = typeof transportObj?.["type"] === "string" ? transportObj["type"] : undefined;
    const rawUrl = typeof transportObj?.["url"] === "string" ? transportObj["url"] : undefined;
    const url = sanitizeMcpUrl(rawUrl);
    const authRaw = typeof rec["auth_status"] === "string" ? rec["auth_status"].toLowerCase() : "unknown";
    let status: AuthMcpStatus = "unknown";
    let detail: string | undefined;
    if (authRaw === "oauth" || authRaw === "bearer_token" || authRaw === "authenticated") {
      status = "connected";
      detail = authRaw === "oauth" ? "OAuth 認証済み" : "認証済み";
    } else if (authRaw === "not_logged_in" || authRaw === "needs_auth" || authRaw === "reauthentication_required") {
      status = "needs_auth";
      detail = "認証が必要";
    } else if (authRaw === "unsupported") {
      status = "unsupported";
      detail = transport === "stdio" ? "ローカル (stdio)" : "OAuth 非対応";
    } else {
      detail = authRaw;
    }
    const isRemote = transport !== "stdio" && (Boolean(url) || transport === "streamable_http" || transport === "http" || transport === "sse");
    const canLogin = isRemote && authRaw !== "unsupported";
    out.push({
      host: "codex",
      name,
      status,
      canLogin,
      ...(transport ? { transport } : {}),
      ...(url ? { url } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return out;
}

function firstLine(text: string): string {
  const line = redactSensitiveText(
    text.split(/\r?\n/u).map((l) => l.trim()).find(Boolean) ?? text.trim(),
  );
  return line.length > 180 ? `${line.slice(0, 180)}…` : line;
}

/** claude.ai のコネクタか（`claude mcp list` では「claude.ai 」で始まる名前になる）。 */
const isClaudeAiConnector = (serverName: string): boolean => serverName.startsWith("claude.ai ");

/** 会話を始めるときと同じ場所から CLI を探す。 */
const authEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: conversationPath(), NO_COLOR: "1" });

function createTrackedExecCommand(activeChildren: Set<ChildProcess>): AuthExecCommand {
  return (command: string, args: readonly string[], timeoutMs: number): Promise<ExecCommandResult> => {
    return new Promise((resolve) => {
      const child = execFileActive(
        command,
        [...args],
        {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          env: authEnv(),
        },
        (error, stdout, stderr) => {
          activeChildren.delete(child);
          const err = error as (NodeJS.ErrnoException & { code?: string | number }) | null;
          if (!err) {
            resolve({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
            return;
          }
          const errorCode = typeof err.code === "string" ? err.code : undefined;
          const exitCode = typeof err.code === "number" ? err.code : null;
          resolve({
            code: exitCode,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            ...(errorCode ? { errorCode } : {}),
          });
        },
      );
      activeChildren.add(child);
    });
  };
}

const commandMissing = (command: string): string => `コマンド「${command}」がホストに見つかりません。`;

/**
 * 擬似端末の中で、CLI の前に見張りを置く。fd 3 はホストとつながっていて、閉じたら（やめる・ホストが落ちる）CLI を組ごと終わらせる。
 * `script` は CLI を別のセッションで動かすので、外から組ごと止めても CLI までは届かない。
 */
const TERMINAL_RUNNER = `{ trap '' HUP TERM; cat <&3; kill -TERM 0; sleep ${KILL_ESCALATION_MS / 1_000}; kill -KILL 0; } </dev/null >/dev/null 2>&1 &
exec "$@" 3<&-`;

/** 擬似端末を作る `script`（macOS に標準。Linux は util-linux）。引数の形が OS で違うので、macOS ではほかから入れたものを使わない。 */
function terminalScript(env: NodeJS.ProcessEnv): string {
  const script = process.platform === "darwin" ? "/usr/bin/script" : findCommand("script", env["PATH"] ?? "");
  if (script !== null) return script;
  throw new Error("擬似端末を作る script コマンドがホストにありません。会話の中か、ホストのターミナルでサインインしてください。");
}

/** 擬似端末の中で CLI を動かす。標準入力は渡さない。 */
function spawnInTerminal(command: string, args: readonly string[], env: NodeJS.ProcessEnv): AuthChildHandle {
  const script = terminalScript(env);
  const inner = ["/bin/sh", "-c", TERMINAL_RUNNER, "sh", command, ...args];
  const quoted = inner.map((value) => `'${value.replaceAll("'", `'\\''`)}'`).join(" ");
  const child: ChildProcess = spawn(script, process.platform === "darwin" ? ["-q", "/dev/null", ...inner] : ["-qec", quoted, "/dev/null"], {
    env: { ...env, TERM: "dumb", SHELL: "/bin/sh" },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  // ファイル記述子が足りずに起動できないと、stdio は無い（このあと error が届く）。
  const lifeline = child.stdio?.[3];
  lifeline?.on("error", () => {});
  child.once("exit", () => lifeline?.destroy());
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    stdin: null,
    kill(signal = "SIGTERM") {
      lifeline?.destroy();
      return signal === "SIGKILL" ? child.kill(signal) : true;
    },
    on: child.on.bind(child) as AuthChildHandle["on"],
  };
}

/** 認証の CLI を起動する（TESTABLE）。 */
export function defaultSpawnProcess(
  command: string, args: readonly string[], env: NodeJS.ProcessEnv, options: AuthSpawnOptions = {},
): AuthChildHandle {
  // spawn は、コマンドが無くても投げずにあとから知らせる。始められないことは、始める前に伝える。
  if (findCommand(command, env["PATH"] ?? "") === null) throw new Error(commandMissing(command));
  if (options.terminal) return spawnInTerminal(command, args, env);
  const child: ChildProcess = spawn(command, [...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return child;
}

function createTrackedRelay(activeRequests: Set<http.ClientRequest>): AuthCallbackRelay {
  return (port: number, pathAndQuery: string): Promise<AuthCallbackRelayResult> => {
    return new Promise((resolve) => {
      let settled = false;
      let connected = false;
      const done = (result: AuthCallbackRelayResult) => {
        if (settled) return;
        settled = true;
        activeRequests.delete(req);
        resolve(result);
      };
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: pathAndQuery,
          method: "GET",
          agent: false,
          headers: { Connection: "close" },
          timeout: CALLBACK_RELAY_TIMEOUT_MS,
        },
        (res) => {
          res.resume();
          const statusCode = res.statusCode ?? 0;
          done({
            ok: statusCode >= 200 && statusCode < 400,
            statusCode,
            ...(statusCode >= 400 ? { error: `ローカルコールバック応答エラー (HTTP ${statusCode})` } : {}),
          });
        },
      );
      activeRequests.add(req);
      req.once("socket", (socket) => socket.once("connect", () => { connected = true; }));
      req.on("timeout", () => {
        req.destroy();
        done({ ok: false, error: "ローカルコールバックの応答がタイムアウトしました。", unanswered: connected });
      });
      req.on("error", (err) => {
        done({ ok: false, error: redactSensitiveText(err.message), unanswered: connected });
      });
      req.end();
    });
  };
}

interface ActiveFlowInternal {
  snapshot: AuthFlowSnapshot;
  child: AuthChildHandle;
  /** 擬似端末の中で動いている（標準入力では渡さない。端末のエコーで、認可コードが出力に混ざる）。 */
  terminal: boolean;
  /** CLI はリンクを出して終わり、ブラウザでの許可だけが残っている claude.ai のコネクタの名前。 */
  awaitingBrowser?: string;
  buffer: string;
  callbackTarget?: LocalCallbackTarget;
  timer: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  inFlightSubmit: boolean;
  closed: boolean;
  cancelled: boolean;
}

export function buildAuthCommandSpec(target: AuthFlowTarget): {
  command: string;
  args: string[];
  inputKind: AuthFlowInputKind;
  startingMessage: string;
  terminal?: boolean;
} {
  if (target.kind === "provider") {
    switch (target.provider) {
      case "claude":
        return {
          command: "claude",
          args: ["auth", "login", target.mode === "console" ? "--console" : "--claudeai"],
          inputKind: "code",
          startingMessage: "Claude 認証 URL を準備中…",
        };
      case "codex":
        return {
          command: "codex",
          args: ["login", "--device-auth"],
          inputKind: "device_code",
          startingMessage: "Codex デバイス認証コードを取得中…",
        };
      case "agy":
        return {
          command: "agy",
          args: ["login", "--no-browser"],
          inputKind: "code",
          startingMessage: "Antigravity 認証 URL を準備中…",
        };
    }
  }
  if (!isValidMcpServerName(target.serverName)) {
    throw new Error("無効な MCP サーバー名です。");
  }
  if (target.host === "claude") {
    return {
      command: "claude",
      args: ["mcp", "login", "--no-browser", target.serverName],
      inputKind: "callback_url",
      startingMessage: `MCP「${target.serverName}」の認証 URL を取得中…`,
      // 端末につながっていないと、HTTP / SSE のサーバーは URL を出さずに終わる（実測 2.1.358）。claude.ai のコネクタは出す。
      terminal: !isClaudeAiConnector(target.serverName),
    };
  }
  return {
    command: "codex",
    args: ["mcp", "login", "--no-browser", target.serverName],
    inputKind: "callback_url",
    startingMessage: `MCP「${target.serverName}」の認証 URL を取得中…`,
  };
}

export class AuthFlowManager {
  private readonly execCommand: AuthExecCommand;
  private readonly spawnProcess: AuthSpawnProcess;
  private readonly relayLocalCallback: AuthCallbackRelay;
  private readonly flowTimeoutMs: number;
  private readonly now: () => Date;
  private readonly onEvent?: (flow: AuthFlowSnapshot) => void;
  private readonly listeners = new Set<(flow: AuthFlowSnapshot) => void>();
  private readonly activeExecChildren = new Set<ChildProcess>();
  private readonly activeRelayRequests = new Set<http.ClientRequest>();
  private readonly liveAuthChildren = new Set<{ child: AuthChildHandle; closed: Promise<void>; isClosed: () => boolean }>();
  /** 一覧で見た、claude.ai のコネクタの状態。order は、その一覧を取り始めた順。 */
  private readonly connectorStatus = new Map<string, { status: AuthMcpStatus; order: number }>();
  private listOrder = 0;
  private active: ActiveFlowInternal | null = null;

  constructor(options: AuthFlowManagerOptions = {}) {
    this.execCommand = options.execCommand ?? createTrackedExecCommand(this.activeExecChildren);
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.relayLocalCallback = options.relayLocalCallback ?? createTrackedRelay(this.activeRelayRequests);
    this.flowTimeoutMs = options.flowTimeoutMs ?? FLOW_LIFETIME_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.onEvent = options.onEvent;
  }

  activeFlowSnapshot(): AuthFlowSnapshot | undefined {
    return this.active ? { ...this.active.snapshot } : undefined;
  }

  async getAuthStatus(includeMcp = true): Promise<AuthStatusResult> {
    // 一覧を取り始める前から待っていたものだけを、その結果で判定する（途中で始めたものは、始める前の状態を見てしまう）。
    const waiting = this.active?.awaitingBrowser === undefined ? undefined : this.active;
    const order = ++this.listOrder;
    const [claudeRes, codexRes, agyRes, claudeMcpRes, codexMcpRes] = await Promise.all([
      this.execCommand("claude", ["auth", "status", "--json"], STATUS_TIMEOUT_MS),
      this.execCommand("codex", ["login", "status"], STATUS_TIMEOUT_MS),
      this.execCommand("agy", ["login", "--status"], STATUS_TIMEOUT_MS),
      includeMcp ? this.execCommand("claude", ["mcp", "list"], MCP_LIST_TIMEOUT_MS) : Promise.resolve(null),
      includeMcp ? this.execCommand("codex", ["mcp", "list", "--json"], MCP_LIST_TIMEOUT_MS) : Promise.resolve(null),
    ]);

    const providers: AuthProviderStatus[] = [
      parseClaudeAuthStatus(claudeRes),
      parseCodexAuthStatus(codexRes),
      parseAgyAuthStatus(agyRes),
    ];

    const mcpServers: AuthMcpServerInfo[] = [];
    const mcpErrors: Partial<Record<AuthMcpHost, string>> = {};

    if (claudeMcpRes) {
      if (claudeMcpRes.errorCode === "ENOENT") {
        // claude 未導入時はエラーではなく空一覧
      } else if (claudeMcpRes.code === 0 || claudeMcpRes.stdout.includes(" - ")) {
        mcpServers.push(...parseClaudeMcpList(claudeMcpRes.stdout));
      } else {
        mcpErrors.claude = firstLine(stripAnsi(claudeMcpRes.stderr || claudeMcpRes.stdout)) || "Claude MCP 一覧を取得できませんでした。";
      }
    }

    if (codexMcpRes) {
      if (codexMcpRes.errorCode === "ENOENT") {
        // codex 未導入時は空一覧
      } else if (codexMcpRes.code === 0) {
        try {
          mcpServers.push(...parseCodexMcpListJson(codexMcpRes.stdout));
        } catch {
          mcpErrors.codex = "Codex MCP 一覧の解析に失敗しました。";
        }
      } else {
        mcpErrors.codex = firstLine(stripAnsi(codexMcpRes.stderr || codexMcpRes.stdout)) || "Codex MCP 一覧を取得できませんでした。";
      }
    }

    for (const server of mcpServers) this.noteConnector(server, order, waiting);

    return {
      providers,
      mcpServers,
      ...(Object.keys(mcpErrors).length > 0 ? { mcpErrors } : {}),
      ...(this.active ? { activeFlow: { ...this.active.snapshot } } : {}),
      fetchedAt: this.now().toISOString(),
    };
  }

  /**
   * claude.ai のコネクタの状態を覚え、許可を待っているものが「認証が必要」から「接続済み」に変わったら完了にする。
   * つなぎ直しは接続済みのままなので、許可が済んだとは言えない。接続の失敗と「不明」も、変わったとは数えない。
   */
  private noteConnector(server: AuthMcpServerInfo, order: number, waiting: ActiveFlowInternal | undefined): void {
    if (server.host !== "claude" || !isClaudeAiConnector(server.name)) return;
    // 待ち始める前に取り始めた一覧は、許可の前か後か分からないので、待ち始めたときの状態としてだけ覚える。
    const flow = waiting && waiting === this.active && waiting.awaitingBrowser === server.name ? waiting : undefined;
    // 待つ間の一時的な失敗では、「認証が必要」だったことを忘れない。
    if (flow && server.status !== "connected" && server.status !== "needs_auth") return;
    const before = this.connectorStatus.get(server.name);
    // 後から取り始めた一覧が先に届いていた。または、同じ一覧の中に同じ名前の行がもう 1 つある。
    if (before && before.order >= order) return;
    this.connectorStatus.set(server.name, { status: server.status, order });
    if (flow && before?.status === "needs_auth" && server.status === "connected") {
      this.finishFlow(flow, "succeeded", "認証が完了しました。");
    }
  }

  get hasActiveFlow(): boolean {
    return this.active !== null && !this.active.closed;
  }

  subscribe(listener: (flow: AuthFlowSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  startFlow(target: AuthFlowTarget): AuthFlowSnapshot {
    // ターゲット検証を先に行い、不正要求で既存の正常フローを壊さない
    const spec = buildAuthCommandSpec(target);

    const env: NodeJS.ProcessEnv = { ...authEnv(), BROWSER: "/usr/bin/true" };
    const terminal = spec.terminal === true;
    const flowId = `auth-${randomUUID()}`;
    // CLI が無くて始められないときも既存のフローを壊さないよう、起動できてから止める。
    const child = this.spawnProcess(spec.command, spec.args, env, { terminal });
    // stdin が途中で閉じられた場合の非同期 EPIPE / ERR_STREAM_DESTROYED でプロセスが落ちないようにする
    child.stdin?.on("error", () => {});
    if (this.active && !this.active.closed) {
      this.cancelFlow(this.active.snapshot.flowId);
    }

    let resolveChildClosed!: () => void;
    let childIsClosed = false;
    const childClosedPromise = new Promise<void>((resolve) => { resolveChildClosed = resolve; });
    const trackedAuthChild = {
      child,
      closed: childClosedPromise,
      isClosed: () => childIsClosed,
    };
    this.liveAuthChildren.add(trackedAuthChild);
    const markChildClosed = () => {
      if (childIsClosed) return;
      childIsClosed = true;
      this.liveAuthChildren.delete(trackedAuthChild);
      resolveChildClosed();
    };

    const snapshot: AuthFlowSnapshot = {
      flowId,
      seq: 1,
      target,
      phase: "starting",
      inputKind: spec.inputKind,
      message: spec.startingMessage,
    };

    const timer = setTimeout(() => {
      if (flow.closed) return;
      if (flow.awaitingBrowser) {
        // 別の端末で許可したときは、一覧を取り直すきっかけが無い。やめる前に 1 回だけ確かめる。
        void this.getAuthStatus().catch(() => undefined).then((result) => {
          if (flow.closed) return;
          // 許可が済んだかどうかは分からないので、失敗とも完了とも言わない。つながっていれば、そのことだけ伝える。
          const connected = result?.mcpServers.some((server) =>
            server.host === "claude" && server.name === flow.awaitingBrowser && server.status === "connected");
          this.finishFlow(flow, "cancelled", connected
            ? "時間が経ったため、許可を待つのをやめました。コネクタは接続済みです。"
            : "時間が経ったため、許可を待つのをやめました。");
        });
        return;
      }
      this.terminateChild(flow);
      this.finishFlow(flow, "failed", undefined, "認証がタイムアウトしました。もう一度お試しください。");
    }, this.flowTimeoutMs);
    timer.unref?.();

    const flow: ActiveFlowInternal = {
      snapshot,
      child,
      terminal,
      buffer: "",
      inFlightSubmit: false,
      closed: false,
      cancelled: false,
      timer,
    };
    this.active = flow;

    const onChunk = (chunk: Buffer | string) => {
      if (flow.closed) return;
      const text = String(chunk);
      flow.buffer = `${flow.buffer}${text}`.slice(-16_384);
      this.inspectOutput(flow, text);
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", (err) => {
      markChildClosed();
      if (flow.closed) return;
      const reason = err.code === "ENOENT"
        ? commandMissing(spec.command)
        : redactSensitiveText(err.message);
      this.finishFlow(flow, "failed", undefined, reason);
    });

    child.on("close", (code) => {
      markChildClosed();
      if (flow.killTimer) {
        clearTimeout(flow.killTimer);
        flow.killTimer = undefined;
      }
      if (flow.closed) return;
      if (flow.cancelled) {
        this.finishFlow(flow, "cancelled", "認証をキャンセルしました。");
        return;
      }
      if (code === 0) {
        if (target.kind === "mcp" && target.host === "claude" && isClaudeAiConnector(target.serverName)
          && flow.snapshot.authUrl !== undefined) {
          // CLI は、許可を待たずにリンクだけ出して終わる。まだ許可されていないので、リンクを残す。
          flow.awaitingBrowser = target.serverName;
          this.updateSnapshot(flow, {
            phase: "awaiting_user",
            inputKind: "none",
            message: "リンクを開いて許可してください。次に始める会話から使えます。許可が済んだら、この表示は閉じてかまいません。",
            error: undefined,
          });
          return;
        }
        this.finishFlow(flow, "succeeded", "認証が完了しました。");
        return;
      }
      const clean = stripAnsi(flow.buffer).trim();
      const lines = clean.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
      const errLine = [...lines].reverse().find((l) => /error|failed|invalid|denied|expired|失敗|エラー/iu.test(l))
        ?? lines[lines.length - 1]
        ?? `認証プロセスが終了しました (code=${String(code)})`;
      this.finishFlow(flow, "failed", undefined, firstLine(errLine));
    });

    // 全リスナーを接続した後に初期スナップショットを通知する
    this.emit(flow.snapshot);

    return { ...flow.snapshot };
  }

  async submitInput(flowId: string, rawInput: string): Promise<{ ok: boolean; error?: string }> {
    const flow = this.active;
    if (!flow || flow.snapshot.flowId !== flowId || flow.closed) {
      return { ok: false, error: "進行中の認証フローが見つかりません。" };
    }
    if (flow.snapshot.inputKind === "device_code" || flow.snapshot.inputKind === "none") {
      return { ok: false, error: "この認証方式では入力送信は不要です。" };
    }
    if (flow.snapshot.phase === "starting") {
      return { ok: false, error: "認証 URL の準備完了を待っています。" };
    }
    if (flow.inFlightSubmit) {
      return { ok: false, error: "入力を処理中です。少しお待ちください。" };
    }
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return { ok: false, error: "コードまたはリダイレクト URL を入力してください。" };
    }
    if (trimmed.length > MAX_SUBMIT_INPUT_LEN) {
      return { ok: false, error: "入力が長すぎます。" };
    }
    if (trimmed.includes("\0") || /[\r\n]/u.test(trimmed)) {
      return { ok: false, error: "入力に改行や制御文字は含められません。" };
    }

    flow.inFlightSubmit = true;
    try {
      // 擬似端末で動く CLI には、標準入力では渡さない。期待ポート・期待パス・`state` の合うものだけをホストの受け口へ中継する。
      // 端末なしで動く `--no-browser` の MCP CLI (`inputKind === "callback_url"`) は stdin で直接コールバック URL を受け取る。
      // 一方 `inputKind === "code"`（claude auth login 等）でローカルコールバック URL が貼り付けられた場合は、
      // 期待ポートかつ期待パスの 127.0.0.1 へのみ直接中継する（SSRF 防止）。
      const relayTo = flow.terminal || flow.snapshot.inputKind !== "callback_url" ? flow.callbackTarget : undefined;
      const localPath = relayTo && parseLocalCallbackTarget(trimmed, relayTo.port, relayTo.pathname);
      if (flow.terminal) {
        const refused = flow.snapshot.phase === "verifying"
          // 受け口は 1 回で閉じる。もう一度中継すると、進んでいるサインインに接続エラーを出してしまう。
          ? "認証を検証中です。少しお待ちください。"
          : !localPath || !isSignInResult(flow.snapshot.authUrl, trimmed)
            ? "このサインインのアドレスではありません。ブラウザの最後のページのアドレスを貼り付けてください。"
            : undefined;
        if (refused) return { ok: false, error: refused };
      }
      if (relayTo && localPath !== undefined) {
        this.updateSnapshot(flow, { phase: "verifying", message: "認証を検証中…", error: undefined });
        // 渡す前の出力（貼り付けの案内など）を、失敗したときの理由に混ぜない。
        flow.buffer = "";
        const relayed = await this.relayLocalCallback(relayTo.port, localPath);
        // 擬似端末で動く CLI の受け口は 1 回で閉じる。届いたかもしれないなら、貼り直させずに CLI の終わりを待つ。
        if (!relayed.ok && !(flow.terminal && relayed.unanswered)) {
          if (!flow.closed) {
            this.updateSnapshot(flow, { phase: "awaiting_user", error: relayed.error });
          }
          return { ok: false, error: relayed.error ?? "ローカルコールバックの中継に失敗しました。" };
        }
        return { ok: true };
      }

      return this.writeToStdin(flow, trimmed);
    } finally {
      flow.inFlightSubmit = false;
    }
  }

  cancelFlow(flowId: string): { ok: boolean; error?: string } {
    const flow = this.active;
    if (!flow || flow.snapshot.flowId !== flowId) {
      return { ok: false, error: "指定された認証フローはありません。" };
    }
    if (flow.closed) {
      return { ok: true };
    }
    flow.cancelled = true;
    this.terminateChild(flow);
    this.finishFlow(flow, "cancelled", "認証をキャンセルしました。");
    return { ok: true };
  }

  async logoutMcp(host: AuthMcpHost, serverName: string): Promise<{ ok: boolean; error?: string }> {
    if (!isValidMcpServerName(serverName)) {
      return { ok: false, error: "無効な MCP サーバー名です。" };
    }
    const command = host === "claude" ? "claude" : "codex";
    const res = await this.execCommand(command, ["mcp", "logout", serverName], LOGOUT_TIMEOUT_MS);
    if (res.code === 0) return { ok: true };
    const detail = firstLine(stripAnsi(res.stderr || res.stdout)) || "ログアウトに失敗しました。";
    return { ok: false, error: detail };
  }

  async dispose(graceMs = KILL_ESCALATION_MS): Promise<void> {
    if (this.active && !this.active.closed) {
      this.active.cancelled = true;
      clearTimeout(this.active.timer);
      if (this.active.killTimer) {
        clearTimeout(this.active.killTimer);
        this.active.killTimer = undefined;
      }
      this.active.closed = true;
    }
    this.active = null;
    for (const req of this.activeRelayRequests) {
      try { req.destroy(); } catch { /* ignore */ }
    }
    this.activeRelayRequests.clear();

    const authTargets = [...this.liveAuthChildren];
    const execTargets = [...this.activeExecChildren];
    this.activeExecChildren.clear();

    const waitTargets: Array<{ kill: (signal?: NodeJS.Signals) => unknown; closed: Promise<void>; isClosed: () => boolean }> = [];
    for (const entry of authTargets) {
      try { entry.child.stdin?.end(); } catch { /* ignore */ }
      try { entry.child.kill("SIGTERM"); } catch { /* ignore */ }
      waitTargets.push({ kill: (sig) => entry.child.kill(sig), closed: entry.closed, isClosed: entry.isClosed });
    }
    for (const child of execTargets) {
      let done = child.exitCode !== null || child.signalCode !== null;
      const closed = done
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            child.once("close", () => { done = true; resolve(); });
            child.once("error", () => { done = true; resolve(); });
          });
      if (!done) {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }
      waitTargets.push({ kill: (sig) => child.kill(sig), closed, isClosed: () => done });
    }
    if (waitTargets.length === 0) return;

    const waitWithTimeout = (promises: Promise<void>[], ms: number) => new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      void Promise.allSettled(promises).then(() => {
        clearTimeout(t);
        resolve();
      });
    });

    await waitWithTimeout(waitTargets.map((w) => w.closed), graceMs);
    const survivors = waitTargets.filter((w) => !w.isClosed());
    if (survivors.length > 0) {
      for (const s of survivors) {
        try { s.kill("SIGKILL"); } catch { /* ignore */ }
      }
      await waitWithTimeout(survivors.map((w) => w.closed), Math.min(250, graceMs));
    }
  }

  private updateSnapshot(flow: ActiveFlowInternal, patch: Partial<AuthFlowSnapshot>): void {
    flow.snapshot = {
      ...flow.snapshot,
      ...patch,
      seq: (flow.snapshot.seq ?? 0) + 1,
    };
    this.emit(flow.snapshot);
  }

  private writeToStdin(flow: ActiveFlowInternal, value: string): { ok: boolean; error?: string } {
    const stdin = flow.child.stdin as (NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean }) | null;
    if (!stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) {
      return { ok: false, error: "この認証プロセスは入力を受け付けません。" };
    }
    try {
      this.updateSnapshot(flow, { phase: "verifying", message: "認証を検証中…", error: undefined });
      stdin.write(`${value}\n`, (err) => {
        if (err && !flow.closed) {
          this.updateSnapshot(flow, { phase: "awaiting_user", error: redactSensitiveText(err.message) });
        }
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? redactSensitiveText(err.message) : "入力の送信に失敗しました。" };
    }
  }

  private inspectOutput(flow: ActiveFlowInternal, latestChunk = ""): void {
    const prev = flow.snapshot;
    let url = prev.authUrl;
    if (prev.target.kind !== "mcp" || prev.target.host !== "claude") {
      url ??= extractHttpsUrl(flow.buffer, { requireTerminated: true });
    } else if (flow.callbackTarget === undefined) {
      // 手元や社内の MCP サーバーは、認可ページも http のことがある。claude.ai のコネクタは https だけ。
      url = claudeMcpAuthorizeUrl(flow.buffer, flow.terminal) ?? url;
    }
    const userCode = prev.inputKind === "device_code"
      ? (prev.userCode ?? extractDeviceCode(flow.buffer, { requireTerminated: true }))
      : undefined;

    if (url && flow.callbackTarget === undefined) {
      flow.callbackTarget = extractLocalCallbackTarget(url);
    }

    const ready = prev.inputKind === "device_code"
      ? Boolean(url && userCode)
      : Boolean(url);

    let nextPhase = prev.phase;
    let nextInputKind = prev.inputKind;
    let nextMessage = prev.message;
    let nextError = prev.error;
    if (ready && (prev.phase === "starting" || url !== prev.authUrl)) {
      nextPhase = "awaiting_user";
      // 戻り先が URL から分からないと、貼られたアドレスを確かめて中継できない。認可ページがホスト自身にあると、
      // ほかの端末では開けない。どちらも、ホストのブラウザで開けばそのまま終わる。
      if (flow.terminal && url !== undefined) {
        nextInputKind = flow.callbackTarget === undefined || LOOPBACK_HOST_RE.test(new URL(url).hostname)
          ? "none" : "callback_url";
      }
      nextMessage = nextInputKind === "device_code"
        ? "リンクを開き、下のワンタイムコードを入力してください。"
        : nextInputKind === "none"
          ? "ホストのブラウザでリンクを開いて許可してください。ほかの端末のブラウザからは終えられません。"
          : nextInputKind === "callback_url"
            ? "リンクで認証し、リダイレクト先の URL を貼り付けて送信してください。"
            : "リンクで認証し、表示されたコード（またはリダイレクト URL）を貼り付けて送信してください。";
    } else if (
      prev.phase === "verifying"
      && (prev.inputKind === "code" || prev.inputKind === "callback_url")
      && !flow.terminal // 受け口へ渡せたら閉じるので、貼り直しは無い。結果は終了コードで決まる。
      && latestChunk
    ) {
      const cleanChunk = stripAnsi(latestChunk).trim();
      if (cleanChunk && /\b(?:invalid|incorrect|expired|try again|retry|re-?enter|paste|failed)\b|無効|再入力|もう一度|失敗/iu.test(cleanChunk)) {
        nextPhase = "awaiting_user";
        nextMessage = prev.inputKind === "callback_url"
          ? "リダイレクト先の URL をもう一度貼り付けて送信してください。"
          : "コード（またはリダイレクト URL）をもう一度入力してください。";
        nextError = firstLine(cleanChunk);
      }
    }

    if (
      url !== prev.authUrl ||
      userCode !== prev.userCode ||
      nextPhase !== prev.phase ||
      nextMessage !== prev.message ||
      nextError !== prev.error
    ) {
      this.updateSnapshot(flow, {
        phase: nextPhase,
        inputKind: nextInputKind,
        ...(url ? { authUrl: url } : {}),
        ...(userCode ? { userCode } : {}),
        ...(nextMessage ? { message: nextMessage } : {}),
        error: nextError,
      });
    }
  }

  private finishFlow(
    flow: ActiveFlowInternal,
    phase: "succeeded" | "failed" | "cancelled",
    message?: string,
    error?: string,
  ): void {
    if (flow.closed) return;
    flow.closed = true;
    clearTimeout(flow.timer);
    this.updateSnapshot(flow, {
      phase,
      ...(message ? { message } : {}),
      ...(error ? { error } : { error: undefined }),
    });
    if (this.active === flow) {
      this.active = null;
    }
  }

  private terminateChild(flow: ActiveFlowInternal): void {
    try {
      flow.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      flow.child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (!flow.killTimer) {
      flow.killTimer = setTimeout(() => {
        flow.killTimer = undefined;
        try {
          flow.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, KILL_ESCALATION_MS);
      flow.killTimer.unref?.();
    }
  }

  private emit(snapshot: AuthFlowSnapshot): void {
    this.onEvent?.({ ...snapshot });
    for (const listener of this.listeners) {
      try { listener({ ...snapshot }); } catch { /* ignore listener failure */ }
    }
  }
}
