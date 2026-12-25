import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthFlowManager,
  defaultSpawnProcess,
  extractDeviceCode,
  extractHttpsUrl,
  extractLocalCallbackPort,
  isValidMcpServerName,
  parseAgyAuthStatus,
  parseClaudeAuthStatus,
  parseClaudeMcpList,
  parseCodexAuthStatus,
  parseCodexMcpListJson,
  parseLocalCallbackTarget,
  redactSensitiveText,
  sanitizeMcpUrl,
  type AuthChildHandle,
} from "../src/services/authFlowManager.js";
import { decodeControlMessage, encodeControlMessage, PROTOCOL_V1, type AuthFlowSnapshot } from "../src/protocol.js";
import { startHubSocket } from "../src/hub/hubDaemon.js";
import { decodeHubServerLine, encodeHubMessage } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok } from "./helpers.js";
import { connectUnixClient, SocketLineReader, tempSocketPath, writeLine } from "./socketHelpers.js";

function createFakeChild() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", (chunk) => stdinChunks.push(String(chunk)));
  let killedWith: NodeJS.Signals | undefined;

  const handle: AuthChildHandle = {
    stdout,
    stderr,
    stdin,
    kill(signal = "SIGTERM") {
      killedWith = signal;
      return true;
    },
    on(event, listener) {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return emitter;
    },
  };

  return {
    handle,
    stdout,
    stderr,
    stdinChunks,
    get killedWith() { return killedWith; },
    close(code: number | null, signal: NodeJS.Signals | null = null) {
      emitter.emit("close", code, signal);
    },
    error(err: NodeJS.ErrnoException) {
      emitter.emit("error", err);
    },
  };
}

describe("authFlowManager parsers & security validators", () => {
  it("masks raw email addresses from claude auth status and agy login --status", () => {
    const claude = parseClaudeAuthStatus({
      code: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        email: "alice.smith@example.com",
        subscriptionType: "max",
        loginExpiresAt: "2027-01-01T00:00:00Z",
      }),
      stderr: "",
    });
    expect(claude).toEqual({
      provider: "claude",
      available: true,
      loggedIn: true,
      account: "a***@example.com",
      method: "claude.ai",
      plan: "max",
      expiresAt: "2027-01-01T00:00:00Z",
    });

    const agy = parseAgyAuthStatus({
      code: 0,
      stdout: "Signed in as bob@example.org (Google OAuth).\n",
      stderr: "",
    });
    expect(agy).toEqual({
      provider: "agy",
      available: true,
      loggedIn: true,
      account: "b***@example.org",
      method: "Google OAuth",
    });

    const codex = parseCodexAuthStatus({
      code: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "",
    });
    expect(codex).toEqual({
      provider: "codex",
      available: true,
      loggedIn: true,
      method: "ChatGPT",
    });
  });

  it("parses claude mcp list and codex mcp list --json accurately", () => {
    const claudeServers = parseClaudeMcpList([
      "Checking MCP server health…",
      "",
      "claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected",
      "plugin:docs:notion: https://mcp.notion.com/mcp (HTTP) - ! Needs authentication",
      "local-tool: /usr/local/bin/tool - ✔ Connected",
    ].join("\n"));

    expect(claudeServers).toEqual([
      {
        host: "claude",
        name: "claude.ai Gmail",
        status: "connected",
        canLogin: true,
        transport: "http",
        url: "https://gmailmcp.googleapis.com",
        detail: "接続済み",
      },
      {
        host: "claude",
        name: "plugin:docs:notion",
        status: "needs_auth",
        canLogin: true,
        transport: "http",
        url: "https://mcp.notion.com",
        detail: "認証が必要",
      },
      {
        host: "claude",
        name: "local-tool",
        status: "connected",
        canLogin: false,
        transport: "stdio",
        detail: "接続済み",
      },
    ]);

    const codexServers = parseCodexMcpListJson(JSON.stringify([
      {
        name: "docs",
        enabled: true,
        transport: { type: "streamable_http", url: "https://docs.example.com/mcp" },
        auth_status: "not_logged_in",
      },
      {
        name: "local_stdio",
        enabled: false,
        transport: { type: "stdio", command: "/bin/mcp" },
        auth_status: "unsupported",
      },
    ]));

    expect(codexServers).toEqual([
      {
        host: "codex",
        name: "docs",
        status: "needs_auth",
        canLogin: true,
        transport: "streamable_http",
        url: "https://docs.example.com",
        detail: "認証が必要",
      },
      {
        host: "codex",
        name: "local_stdio",
        status: "unsupported",
        canLogin: false,
        transport: "stdio",
        detail: "ローカル (stdio)",
      },
    ]);
  });

  it("extracts https URLs, device codes, and strictly validates localhost callback targets", () => {
    expect(extractHttpsUrl("Open:\n  \x1b[32mhttps://auth.openai.com/codex/device\x1b[0m\n")).toBe(
      "https://auth.openai.com/codex/device",
    );
    expect(extractHttpsUrl("javascript:alert(1)")).toBeUndefined();
    expect(extractHttpsUrl("Open: http://auth.example.test/device\n")).toBeUndefined();

    expect(extractDeviceCode("Welcome to Codex [v0.177.4]\n\n2. Enter this one-time code\n   1CZ3-JO9BE\n")).toBe(
      "1CZ3-JO9BE",
    );

    const urlWithLocalRedirect = "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=abc";
    expect(extractLocalCallbackPort(urlWithLocalRedirect)).toBe(54321);

    // Exact matching localhost port & pathname allowed
    expect(parseLocalCallbackTarget("http://localhost:54321/callback?code=xyz&state=abc", 54321, "/callback")).toBe(
      "/callback?code=xyz&state=abc",
    );
    // Pathname mismatch rejected (SSRF path widening protection)
    expect(parseLocalCallbackTarget("http://localhost:54321/admin?code=xyz", 54321, "/callback")).toBeUndefined();
    // Different port or non-localhost rejected (SSRF protection)
    expect(parseLocalCallbackTarget("http://localhost:9999/callback?code=xyz", 54321)).toBeUndefined();
    expect(parseLocalCallbackTarget("http://169.254.169.254:54321/latest/meta-data", 54321)).toBeUndefined();
    expect(parseLocalCallbackTarget("https://evil.example.com:54321/callback", 54321)).toBeUndefined();

    // Server name validation rejects option injection, surrounding whitespace, and control chars
    expect(isValidMcpServerName("plugin:docs:notion")).toBe(true);
    expect(isValidMcpServerName("--evil-flag")).toBe(false);
    expect(isValidMcpServerName(" --evil-flag")).toBe(false);
    expect(isValidMcpServerName("   ")).toBe(false);
    expect(isValidMcpServerName("bad\nname")).toBe(false);

    // MCP URL sanitization returns origin ONLY (strips path tokens, credentials, query, fragment)
    expect(sanitizeMcpUrl("https://user:pass@mcp.example.com/secret-token-path/mcp?api_key=secret#frag")).toBe("https://mcp.example.com");
    expect(redactSensitiveText("failed for alice@example.com with Authorization: Bearer secretToken123 and token=abc123")).toBe(
      "failed for a***@example.com with Authorization: Bearer [redacted] and token=[redacted]",
    );
    // H-4: URL paths with parens/queries, JSON client_secret with escaped quotes (including URL inside), and quoted password with spaces must all be redacted
    const redactedComplex = redactSensitiveText(
      `url=https://example.org/a(b)/PRIVATE?state=DEMO {"client_secret":"abc\\"PRIVATE suffix","password":"SAMPLE suffix"}`,
    );
    expect(redactedComplex).not.toContain("PRIVATE");
    expect(redactedComplex).not.toContain("SAMPLE");
    expect(redactedComplex).not.toContain("DEMO");
    expect(redactedComplex).not.toContain("suffix");
    expect(redactedComplex).toContain("https://example.org");

    const redactedUrlInSecret = redactSensitiveText(
      JSON.stringify({ client_secret: "https://example.org/a(b)\"PRIVATE suffix" }),
    );
    expect(redactedUrlInSecret).toBe('{"client_secret":[redacted]}');
    expect(redactedUrlInSecret).not.toContain("PRIVATE");
    expect(redactedUrlInSecret).not.toContain("suffix");

    const redactedBackslashUrl = redactSensitiveText("https://example.org/path\\PRIVATE");
    expect(redactedBackslashUrl).toBe("https://example.org");
    expect(redactedBackslashUrl).not.toContain("PRIVATE");

    // H-4: stdio MCP command arguments containing `: ` must NOT leak into server name
    const stdioWithHeaders = parseClaudeMcpList(
      `demo: npx tool --header "Authorization: Bearer SAMPLE" --header "Accept: application/json" - Connected`,
    );
    expect(stdioWithHeaders).toEqual([
      {
        host: "claude",
        name: "demo",
        status: "connected",
        canLogin: false,
        transport: "stdio",
        detail: "接続済み",
      },
    ]);
    expect(JSON.stringify(stdioWithHeaders)).not.toContain("SAMPLE");

    // Negated statuses must NOT be parsed as loggedIn / connected (L-1)
    expect(parseAgyAuthStatus({ code: 0, stdout: "Not signed in\n", stderr: "" }).loggedIn).toBe(false);
    expect(parseClaudeAuthStatus({ code: 0, stdout: "Not logged in\n", stderr: "" }).loggedIn).toBe(false);
    expect(parseCodexAuthStatus({ code: 0, stdout: "Not logged in\n", stderr: "" }).loggedIn).toBe(false);
    const disconnectedMcp = parseClaudeMcpList("srv: https://mcp.example.com/tok - Disconnected (failed alice@example.org)");
    expect(disconnectedMcp).toEqual([
      {
        host: "claude",
        name: "srv",
        status: "failed",
        canLogin: true,
        transport: "http",
        url: "https://mcp.example.com",
        detail: "接続エラー",
      },
    ]);
  });
});

describe("AuthFlowManager lifecycle", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("runs codex --device-auth flow and transitions starting -> awaiting_user -> succeeded", () => {
    const child = createFakeChild();
    const events: AuthFlowSnapshot[] = [];
    let spawned: { cmd: string; args: readonly string[]; browser?: string } | undefined;

    const manager = new AuthFlowManager({
      spawnProcess(cmd, args, env) {
        spawned = { cmd, args, browser: env["BROWSER"] };
        return child.handle;
      },
      onEvent: (flow) => events.push(flow),
    });

    const initial = manager.startFlow({ kind: "provider", provider: "codex" });
    expect(spawned).toEqual({
      cmd: "codex",
      args: ["login", "--device-auth"],
      browser: "/usr/bin/true",
    });
    expect(initial.phase).toBe("starting");

    child.stdout.write("1. Open https://auth.openai.com/codex/device\n2. Enter code\n   AB12-CD34\n");
    const awaiting = events[events.length - 1];
    expect(awaiting?.phase).toBe("awaiting_user");
    expect(awaiting?.authUrl).toBe("https://auth.openai.com/codex/device");
    expect(awaiting?.userCode).toBe("AB12-CD34");

    child.close(0);
    const done = events[events.length - 1];
    expect(done?.phase).toBe("succeeded");
    expect(manager.activeFlowSnapshot()).toBeUndefined();
  });

  it("ホスト自身の PATH にだけある CLI でもサインインを始められる", () => {
    vi.stubEnv("PATH", "/opt/tools/bin:/usr/bin");
    const child = createFakeChild();
    let searched = "";
    const manager = new AuthFlowManager({
      spawnProcess(_cmd, _args, env) {
        searched = env["PATH"] ?? "";
        return child.handle;
      },
    });
    manager.startFlow({ kind: "provider", provider: "claude" });
    expect(searched.split(":")).toContain("/opt/tools/bin");
    child.close(0);
  });

  it("writes pasted authorization code to stdin for agy login --no-browser", async () => {
    const child = createFakeChild();
    const events: AuthFlowSnapshot[] = [];
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
      onEvent: (flow) => events.push(flow),
    });

    const started = manager.startFlow({ kind: "provider", provider: "agy" });
    child.stdout.write("Open:\n  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\n");
    expect(events[events.length - 1]?.phase).toBe("awaiting_user");

    const res = await manager.submitInput(started.flowId, "4/0A-sample-auth-code");
    expect(res).toEqual({ ok: true });
    expect(child.stdinChunks.join("")).toBe("4/0A-sample-auth-code\n");
    expect(events[events.length - 1]?.phase).toBe("verifying");

    child.close(0);
    expect(events[events.length - 1]?.phase).toBe("succeeded");
  });

  it("relays matching localhost callback URL (port + pathname) for provider code flows", async () => {
    const child = createFakeChild();
    const relay = vi.fn().mockResolvedValue({ ok: true, statusCode: 200 });
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
      relayLocalCallback: relay,
    });

    const started = manager.startFlow({ kind: "provider", provider: "claude", mode: "claudeai" });
    child.stdout.write("Visit: https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n");

    const res = await manager.submitInput(started.flowId, "http://localhost:41234/callback?code=secret123&state=ok");
    expect(res).toEqual({ ok: true });
    expect(relay).toHaveBeenCalledWith(41234, "/callback?code=secret123&state=ok");
    child.close(0);
  });

  it("writes callback URL directly to stdin for --no-browser MCP flows without calling localhost relay", async () => {
    const child = createFakeChild();
    const relay = vi.fn().mockResolvedValue({ ok: true, statusCode: 200 });
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
      relayLocalCallback: relay,
    });

    const started = manager.startFlow({ kind: "mcp", host: "codex", serverName: "plugin:docs:notion" });
    child.stdout.write("Visit: https://mcp.notion.com/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n");

    const res = await manager.submitInput(started.flowId, "http://localhost:41234/callback?code=secret123&state=ok");
    expect(res).toEqual({ ok: true });
    expect(relay).not.toHaveBeenCalled();
    expect(child.stdinChunks.join("")).toBe("http://localhost:41234/callback?code=secret123&state=ok\n");
    child.close(0);
  });

  it("Claude の MCP は擬似端末で動かし、合うアドレスだけをホストの受け口へ中継する（標準入力には書かない）", async () => {
    const child = createFakeChild();
    const relay = vi.fn().mockResolvedValue({ ok: true, statusCode: 200 });
    let terminal: boolean | undefined;
    const manager = new AuthFlowManager({
      spawnProcess(_command, _args, _env, options) {
        terminal = options?.terminal;
        return child.handle;
      },
      relayLocalCallback: relay,
    });

    const started = manager.startFlow({ kind: "mcp", host: "claude", serverName: "plugin:docs:notion" });
    expect(terminal).toBe(true);
    child.stdout.write("Visit: https://mcp.notion.com/oauth?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n");

    for (const wrong of [
      "http://localhost:41235/callback?code=c1&state=s1",
      "http://localhost:41234/other?code=c1&state=s1",
      "http://localhost:41234/callback?code=c1&state=other",
      "http://localhost:41234/callback?code=c1",
      "c1",
    ]) {
      const refused = await manager.submitInput(started.flowId, wrong);
      expect(refused, wrong).toEqual({ ok: false, error: expect.stringContaining("このサインインのアドレスではありません") });
    }
    expect(relay).not.toHaveBeenCalled();
    expect(manager.activeFlowSnapshot()?.phase).toBe("awaiting_user");

    expect(await manager.submitInput(started.flowId, "http://localhost:41234/callback?code=c1&state=s1")).toEqual({ ok: true });
    // CLI が途中経過に「失敗」や「貼り付けて」と書いても、受け口は閉じているので貼り直しへは戻さない。
    child.stdout.write("Token request failed, retrying\nOr paste the redirect URL here: ");
    expect(manager.activeFlowSnapshot()).toMatchObject({ phase: "verifying" });
    // 受け口はもう閉じている。二度押しで、進んでいるサインインに接続エラーを出さない。
    expect(await manager.submitInput(started.flowId, "http://localhost:41234/callback?code=c1&state=s1"))
      .toEqual({ ok: false, error: expect.stringContaining("検証中") });
    expect(manager.activeFlowSnapshot()).toMatchObject({ phase: "verifying", error: undefined });
    expect(relay).toHaveBeenCalledExactlyOnceWith(41234, "/callback?code=c1&state=s1");
    expect(child.stdinChunks).toEqual([]);
    child.close(0);
    expect(manager.activeFlowSnapshot()).toBeUndefined();
  });

  it("中継に失敗したら、もう一度渡せる", async () => {
    const child = createFakeChild();
    const relay = vi.fn().mockResolvedValueOnce({ ok: false, error: "HTTP 400" }).mockResolvedValue({ ok: true });
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle, relayLocalCallback: relay });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    child.stdout.write("Visit: https://mcp.example.test/oauth?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n");
    const address = "http://localhost:41234/callback?code=c1&state=s1";
    expect(await manager.submitInput(flowId, address)).toEqual({ ok: false, error: "HTTP 400" });
    expect(manager.activeFlowSnapshot()).toMatchObject({ phase: "awaiting_user", error: "HTTP 400" });
    expect(await manager.submitInput(flowId, address)).toEqual({ ok: true });
    child.close(0);
  });

  it("案内などの別の URL が先に出ても、認可のリンクへ替えて、アドレスを受け取る", async () => {
    const child = createFakeChild();
    const relay = vi.fn().mockResolvedValue({ ok: true });
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle, relayLocalCallback: relay });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    child.stdout.write("Notice: see https://docs.example.test/mcp for details\n");
    const link = "https://mcp.example.test/oauth?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback";
    child.stdout.write(`Visit this URL to authorize:\n  ${link}\n`);
    expect(manager.activeFlowSnapshot()).toMatchObject({
      phase: "awaiting_user", inputKind: "callback_url", authUrl: link, message: expect.stringContaining("貼り付けて"),
    });
    expect(await manager.submitInput(flowId, "http://localhost:41234/callback?code=c1&state=s1")).toEqual({ ok: true });
    expect(relay).toHaveBeenCalledExactlyOnceWith(41234, "/callback?code=c1&state=s1");
    child.close(0);
  });

  it("戻り先の分からない認可のリンクでも、先に出た案内の URL ではなく、認可のリンクを出す", () => {
    const child = createFakeChild();
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    child.stdout.write("Notice: see https://docs.example.test/mcp for details\n");
    const link = "https://mcp.example.test/oauth?request_uri=urn%3Aexample";
    child.stdout.write(`Visit this URL to authorize:\n  ${link}\nOr paste the redirect URL here: `);
    child.stdout.write("Help: https://docs.example.test/help\n");
    expect(manager.activeFlowSnapshot()).toMatchObject({ phase: "awaiting_user", inputKind: "none", authUrl: link });
    manager.cancelFlow(flowId);
  });

  it("認可ページが http の Claude の MCP でも、リンクを出す", () => {
    const child = createFakeChild();
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    const link = "http://192.0.2.10:3000/authorize?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback";
    child.stdout.write(`Visit this URL to authorize:\r\n  \x1b]8;;${link}\x07${link}\x1b]8;;\x07\r\n`);
    expect(manager.activeFlowSnapshot()).toMatchObject({ phase: "awaiting_user", inputKind: "callback_url", authUrl: link });
    manager.cancelFlow(flowId);
  });

  it.each(["localhost", "127.0.0.1", "auth.localhost", "0.0.0.0", "[::1]"])("認可ページがホスト自身（%s）にあるときは、ホストのブラウザで開くよう伝える", (host) => {
    const child = createFakeChild();
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    child.stdout.write(`Visit: http://${host}:3000/authorize?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n`);
    expect(manager.activeFlowSnapshot()).toMatchObject({
      phase: "awaiting_user", inputKind: "none", message: expect.stringContaining("ホストのブラウザ"),
    });
    manager.cancelFlow(flowId);
  });

  it("戻り先を確かめられない Claude の MCP では、貼り付ける欄を出さずに、ホストのブラウザで開くよう先に伝える", async () => {
    const child = createFakeChild();
    const relay = vi.fn();
    const manager = new AuthFlowManager({ spawnProcess: () => child.handle, relayLocalCallback: relay });
    const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
    child.stdout.write("Visit: https://mcp.example.test/oauth?request_uri=urn%3Aexample\nOr paste the redirect URL here: ");
    expect(manager.activeFlowSnapshot()).toMatchObject({
      phase: "awaiting_user", inputKind: "none", message: expect.stringContaining("ホストのブラウザ"),
    });
    for (const input of ["secret-code", "http://localhost:41234/callback?code=secret-code"]) {
      expect(await manager.submitInput(flowId, input)).toMatchObject({ ok: false });
    }
    expect(relay).not.toHaveBeenCalled();
    expect(child.stdinChunks).toEqual([]);
    manager.cancelFlow(flowId);
  });

  describe("claude.ai のコネクタ（CLI はリンクを出して終わる）", () => {
    const GMAIL = "claude.ai Gmail";
    const LINK = "https://claude.ai/connect/abc?source=cli";

    function connector(options: { flowTimeoutMs?: number } = {}) {
      const child = createFakeChild();
      const events: AuthFlowSnapshot[] = [];
      const listing = (status: string) => `${GMAIL}: https://gmail.example.test/mcp - ${status}\n`;
      let listed: { code: number | null; stdout: string } = { code: 0, stdout: listing("! Needs authentication") };
      let beforeList: Promise<void> | undefined;
      let terminal: boolean | undefined;
      const manager = new AuthFlowManager({
        ...options,
        spawnProcess: (_command, _args, _env, spawnOptions) => { terminal = spawnOptions?.terminal; return child.handle; },
        execCommand: async (command, args) => {
          const result = command === "claude" && args[0] === "mcp" ? listed : { code: 0, stdout: "" };
          await beforeList;
          return { ...result, stderr: "" };
        },
        onEvent: (flow) => events.push(flow),
      });
      return {
        manager,
        last: () => events.at(-1),
        terminal: () => terminal,
        connect: () => { listed = { code: 0, stdout: listing("✔ Connected") }; },
        disconnect: () => { listed = { code: 0, stdout: listing("! Needs authentication") }; },
        fail: () => { listed = { code: 0, stdout: listing("✗ Failed to connect") }; },
        /** 名前に「: 」を含むコネクタが並ぶと、どれも同じ名前に読める。 */
        sameName: () => { listed = { code: 0, stdout: `${listing("! Needs authentication")}${listing("✔ Connected")}` }; },
        /** 時間切れなどで、途中までしか取れない一覧。 */
        cutList: (withGmail = "") => {
          listed = { code: null, stdout: `docs: https://docs.example.test/mcp (HTTP) - ✔ Connected\n${withGmail && listing(withGmail)}` };
        },
        holdList: (until: Promise<void>) => { beforeList = until; },
        start: (notice = "") => {
          const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName: GMAIL });
          child.stdout.write(notice);
          child.stdout.write(`Visit this URL to authorize:\n  ${LINK}\n\nOnce authorized on claude.ai, the connector will be available the next time you start Claude Code.\n`);
          child.close(0);
          return flowId;
        },
      };
    }

    it("まだ許可していないので完了にせず、リンクを残して、接続を確かめてから完了にする", async () => {
      const { manager, last, connect, start, terminal } = connector();
      const flowId = start();
      // 端末なしでもリンクが出る。擬似端末を作れないホストでも使えるように、端末は使わない。
      expect(terminal()).toBe(false);
      expect(last()).toMatchObject({ phase: "awaiting_user", inputKind: "none", authUrl: LINK });
      expect(await manager.submitInput(flowId, "code")).toMatchObject({ ok: false });

      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, authUrl: LINK });
      connect();
      expect((await manager.getAuthStatus()).activeFlow).toBeUndefined();
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
      expect(manager.hasActiveFlow).toBe(false);
    });

    it("案内の URL が先に出ても、許可のリンクを残す", () => {
      const { manager, last, start } = connector();
      const flowId = start("Notice: https://docs.example.test/news\n");
      expect(last()).toMatchObject({ phase: "awaiting_user", inputKind: "none", authUrl: LINK });
      manager.cancelFlow(flowId);
    });

    it("一時的に失敗しているだけのコネクタをつなぎ直すときは、前の「認証が必要」を数えない", async () => {
      for (const whileListing of [false, true]) {
        const { manager, connect, fail, holdList, start } = connector();
        await manager.getAuthStatus();
        fail(); // 前の一覧のあとに別の場所でつないだが、いまは接続に失敗している。
        let release = () => {};
        if (whileListing) holdList(new Promise((resolve) => { release = () => resolve(); }));
        const listing = manager.getAuthStatus();
        if (!whileListing) await listing;
        const flowId = start();
        release();
        await listing;
        connect();
        expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user", authUrl: LINK });
        manager.cancelFlow(flowId);
      }
    });

    it("許可を待つ間に一時的に失敗しても、つながったら完了にする", async () => {
      const { manager, last, connect, fail, start } = connector();
      await manager.getAuthStatus();
      const flowId = start();
      fail();
      await manager.getAuthStatus();
      connect();
      await manager.getAuthStatus();
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
    });

    it("始める前から取っていた一覧では、完了にしない（つなぎ直しのリンクが消えないように）", async () => {
      const { manager, connect, holdList, start } = connector();
      await manager.getAuthStatus();
      connect(); // 前の一覧のあとに、別の場所でつないだ。
      let release!: () => void;
      holdList(new Promise((resolve) => { release = resolve; }));
      const listing = manager.getAuthStatus();
      const flowId = start();
      release();
      expect((await listing).activeFlow).toMatchObject({ flowId, phase: "awaiting_user", authUrl: LINK });
      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user", authUrl: LINK });
      manager.cancelFlow(flowId);
    });

    it("接続済みのコネクタをつなぎ直すときは、一覧が接続済みのままでも完了にしない", async () => {
      const { manager, last, connect, disconnect, fail, cutList, start } = connector();
      connect();
      await manager.getAuthStatus();
      // 途中までしか取れなかった一覧や、一時的な接続の失敗を、「認証が要る」とは数えない。
      cutList();
      await manager.getAuthStatus();
      fail();
      await manager.getAuthStatus();
      const flowId = start();
      connect();
      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user", authUrl: LINK });

      // 待つ間に切れていると分かったら、次につながったときに完了にする。
      disconnect();
      await manager.getAuthStatus();
      connect();
      expect((await manager.getAuthStatus()).activeFlow).toBeUndefined();
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
    });

    it("ほかのサーバーが返事をせず一覧が途中で切れても、つながったと分かれば完了にする", async () => {
      const { manager, last, cutList, start } = connector();
      cutList("! Needs authentication");
      await manager.getAuthStatus();
      const flowId = start();
      cutList("✔ Connected");
      await manager.getAuthStatus();
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
    });

    it("先に取り始めた一覧が後から届いても、状態を戻さない", async () => {
      const { manager, connect, holdList, start } = connector();
      let release!: () => void;
      holdList(new Promise((resolve) => { release = resolve; }));
      const slow = manager.getAuthStatus();
      holdList(Promise.resolve());
      connect();
      await manager.getAuthStatus();
      release();
      await slow;
      const flowId = start();
      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user" });
      manager.cancelFlow(flowId);
    });

    it("待ち始める前に取り始めた一覧の「認証が必要」は、そのあと届いても数える", async () => {
      const { manager, last, connect, holdList, start } = connector();
      let release!: () => void;
      holdList(new Promise((resolve) => { release = resolve; }));
      const slow = manager.getAuthStatus();
      const flowId = start();
      release();
      await slow;
      connect();
      await manager.getAuthStatus();
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
    });

    it("別の端末で許可したときのように、一覧が取り直されなくても、やめる前に 1 回確かめる", async () => {
      const { manager, last, connect, start } = connector({ flowTimeoutMs: 20 });
      await manager.getAuthStatus();
      const flowId = start();
      connect();
      await vi.waitFor(() => expect(manager.hasActiveFlow).toBe(false));
      expect(last()).toMatchObject({ flowId, phase: "succeeded" });
    });

    it("同じ名前の行が 2 つある一覧では、行の違いを変化と数えない", async () => {
      const { manager, sameName, start } = connector();
      sameName();
      const flowId = start();
      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user" });
      manager.cancelFlow(flowId);
    });

    it("つながっていたかが分からないうちは、完了とは言わない", async () => {
      const { manager, connect, start } = connector();
      const flowId = start();
      connect();
      expect((await manager.getAuthStatus()).activeFlow).toMatchObject({ flowId, phase: "awaiting_user" });
      manager.cancelFlow(flowId);
    });

    it("ほかの MCP サーバーが、ホストのブラウザで済んで終わったときは、これまでどおり完了にする", () => {
      const child = createFakeChild();
      const events: AuthFlowSnapshot[] = [];
      const manager = new AuthFlowManager({ spawnProcess: () => child.handle, onEvent: (flow) => events.push(flow) });
      manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" });
      child.stdout.write("Visit: https://mcp.example.test/oauth?request_uri=urn%3Aexample\nAuthenticated with docs.\n");
      child.close(0);
      expect(events.at(-1)).toMatchObject({ phase: "succeeded" });
    });

    it("やめられる。時間が経ったときは、失敗とは言わずに待つのをやめる", async () => {
      const stopped = connector();
      expect(stopped.manager.cancelFlow(stopped.start())).toEqual({ ok: true });
      expect(stopped.last()).toMatchObject({ phase: "cancelled" });

      const waited = connector({ flowTimeoutMs: 20 });
      waited.start();
      await vi.waitFor(() => expect(waited.last()).toMatchObject({ phase: "cancelled", error: undefined }));
      expect(waited.last()?.message).not.toContain("接続済み");
      expect(waited.manager.hasActiveFlow).toBe(false);
    });

    it("時間が経ったとき、つながっていれば、そう伝える", async () => {
      // 一覧を取っている間に許可が済むと、「認証が必要」から変わったところを見られない。
      const waited = connector({ flowTimeoutMs: 20 });
      waited.connect();
      waited.start();
      await vi.waitFor(() => expect(waited.last()).toMatchObject({ phase: "cancelled", error: undefined }));
      expect(waited.last()?.message).toContain("接続済み");
    });
  });

  describe("端末につながっていないと始めない CLI（本物の擬似端末を通す）", () => {
    /** `claude mcp login` と同じく、端末でなければ断り、ホストの受け口で戻り先を待つ偽の CLI を起動する。 */
    function launchFakeClaude(serverName: string) {
      const dir = makeTempDir();
      const pidFile = join(dir, "pid");
      writeFileSync(join(dir, "claude"), `#!${process.execPath}
const http = require("node:http");
if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error("this isn't an interactive terminal"); process.exit(1); }
if (process.argv.at(-1) === "missing") { console.log("No MCP server named missing."); process.exit(1); }
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = http.createServer((req, res) => {
  const query = new URL(req.url, "http://localhost").searchParams;
  if (query.get("code") === "cut") { req.socket.destroy(); setTimeout(() => process.exit(0), 200); return; }
  if (query.get("code") === "busy") { server.close(); server.closeAllConnections(); return; }
  if (!query.get("code") && !query.get("error")) return; // 本物も、結果の無いアドレスには返事をしない
  res.end("done", () => {
    const failure = query.get("error");
    console.log(failure ? "OAuth error: " + failure : "\\nAuthenticated with " + process.argv.at(-1));
    process.exit(failure ? 3 : 0);
  });
});
server.listen(0, "127.0.0.1", () => {
  const url = "https://signin.example.test/authorize?state=s1&redirect_uri="
    + encodeURIComponent("http://localhost:" + server.address().port + "/callback");
  process.stdout.write("Visit this URL to authorize:\\n  \\x1b]8;;" + url + "\\x07" + url + "\\x1b]8;;\\x07\\n\\nOr paste the redirect URL here: ");
});
`, { mode: 0o755 });
      const events: AuthFlowSnapshot[] = [];
      const manager = new AuthFlowManager({
        onEvent: (flow) => events.push(flow),
        // ホストが足す置き場所に本物の claude があっても、偽物を先に見つける。
        spawnProcess: (command, args, env, options) =>
          defaultSpawnProcess(command, args, { ...env, PATH: `${dir}:${env["PATH"] ?? ""}` }, options),
      });
      const { flowId } = manager.startFlow({ kind: "mcp", host: "claude", serverName });
      return { manager, flowId, last: () => events.at(-1), pid: () => Number(readFileSync(pidFile, "utf8")) };
    }

    async function startWithFakeClaude() {
      const flow = launchFakeClaude("it's a server");
      await vi.waitFor(() => expect(flow.last()).toMatchObject({ phase: "awaiting_user" }), { timeout: 10_000 });
      return { ...flow, port: extractLocalCallbackPort(flow.last()?.authUrl)! };
    }

    it("URL を出し、アドレスを渡すと成功で終わる", async () => {
      const { manager, flowId, port, last } = await startWithFakeClaude();
      expect(await manager.submitInput(flowId, `http://localhost:${port}/callback?code=c1&state=s1`)).toEqual({ ok: true });
      await vi.waitFor(() => expect(last()?.phase).toBe("succeeded"), { timeout: 10_000 });
    });

    it("アドレスを渡したあと返事を受け取れなくても、貼り直させずに CLI の終わりを待つ", async () => {
      const { manager, flowId, port, last } = await startWithFakeClaude();
      expect(await manager.submitInput(flowId, `http://localhost:${port}/callback?code=cut&state=s1`)).toEqual({ ok: true });
      expect(last()).toMatchObject({ phase: "verifying", error: undefined });
      await vi.waitFor(() => expect(last()?.phase).toBe("succeeded"), { timeout: 10_000 });
    });

    it("結果の欠けたアドレスは渡さずに断り、続けて正しいアドレスを受け取る", async () => {
      const { manager, flowId, port, last } = await startWithFakeClaude();
      for (const query of ["state=s1", "code=&state=s1"]) {
        expect(await manager.submitInput(flowId, `http://localhost:${port}/callback?${query}`))
          .toEqual({ ok: false, error: expect.stringContaining("このサインインのアドレスではありません") });
      }
      expect(last()?.phase).toBe("awaiting_user");
      expect(await manager.submitInput(flowId, `http://localhost:${port}/callback?code=c1&state=s1`)).toEqual({ ok: true });
      await vi.waitFor(() => expect(last()?.phase).toBe("succeeded"), { timeout: 10_000 });
    }, 40_000);

    it("受け口につながらなければ、貼り直せるようにして理由を出す", async () => {
      const { manager, flowId, port, last } = await startWithFakeClaude();
      await fetch(`http://127.0.0.1:${port}/callback?code=busy`).catch(() => undefined); // 受け口を閉じさせる
      const result = await manager.submitInput(flowId, `http://localhost:${port}/callback?code=c1&state=s1`);
      expect(result.ok).toBe(false);
      expect(last()).toMatchObject({ phase: "awaiting_user", error: result.error });
      manager.cancelFlow(flowId);
    });

    it("ブラウザで断ると、CLI の理由つきで失敗になる", async () => {
      const { manager, flowId, port, last } = await startWithFakeClaude();
      expect(await manager.submitInput(flowId, `http://localhost:${port}/callback?error=access_denied&state=s1`)).toEqual({ ok: true });
      await vi.waitFor(() => expect(last()).toMatchObject({ phase: "failed", error: "OAuth error: access_denied" }), { timeout: 10_000 });
    });

    it("やめると、中で動いている CLI まで終わる", async () => {
      const cli = await startWithFakeClaude();
      const { manager, flowId } = cli;
      const pid = cli.pid();
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(manager.cancelFlow(flowId)).toEqual({ ok: true });
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 });
    });

    it("言うことを聞かない CLI は、強制終了するまで終わったことにしない", async () => {
      const child = defaultSpawnProcess(
        "sh", ["-c", "trap '' HUP TERM; echo pid=$$; while :; do sleep 1; done"], process.env, { terminal: true },
      );
      let output = "";
      child.stdout?.on("data", (chunk) => { output += String(chunk); });
      const closed = new Promise((resolve) => child.on("close", resolve));
      await vi.waitFor(() => expect(output).toMatch(/pid=\d+/u), { timeout: 10_000 });
      child.kill();
      await closed;
      expect(() => process.kill(Number(/pid=(\d+)/u.exec(output)![1]), 0)).toThrow();
    });

    it("始められないときの理由に、端末の記号を混ぜない", async () => {
      const { last } = launchFakeClaude("missing");
      await vi.waitFor(() => expect(last()).toMatchObject({ phase: "failed", error: "No MCP server named missing." }), { timeout: 10_000 });
    });

    it.each([true, false])("CLI がホストに無いときは、始める前に見つからないことを伝える（擬似端末: %s）", (terminal) => {
      expect(() => defaultSpawnProcess("tailii-no-such-cli", ["login"], process.env, { terminal }))
        .toThrow("コマンド「tailii-no-such-cli」がホストに見つかりません。");
    });
  });

  it("waits for complete line before latching split-chunk URLs and device codes", () => {
    const child = createFakeChild();
    const events: AuthFlowSnapshot[] = [];
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
      onEvent: (flow) => events.push(flow),
    });

    manager.startFlow({ kind: "provider", provider: "codex" });
    child.stdout.write("Open https://auth.openai.com/codex/");
    expect(events[events.length - 1]?.authUrl).toBeUndefined();
    child.stdout.write("device\nEnter code:\n   AB12-CD3");
    expect(events[events.length - 1]?.authUrl).toBe("https://auth.openai.com/codex/device");
    expect(events[events.length - 1]?.userCode).toBeUndefined();
    child.stdout.write("4\n");
    expect(events[events.length - 1]?.userCode).toBe("AB12-CD34");
    expect(events[events.length - 1]?.phase).toBe("awaiting_user");
    child.close(0);
  });

  it("新しいサインインを始められないときは、進行中のサインインを止めない", () => {
    const child = createFakeChild();
    const spawnProcess = vi.fn().mockReturnValueOnce(child.handle)
      .mockImplementation(() => { throw new Error("コマンド「claude」がホストに見つかりません。"); });
    const manager = new AuthFlowManager({ spawnProcess });
    const { flowId } = manager.startFlow({ kind: "provider", provider: "codex" });
    expect(() => manager.startFlow({ kind: "mcp", host: "claude", serverName: "docs" })).toThrow("見つかりません");
    expect(manager.activeFlowSnapshot()).toMatchObject({ flowId });
    expect(child.killedWith).toBeUndefined();
    manager.cancelFlow(flowId);
  });

  it("does not cancel an active flow when startFlow rejects an invalid target, and handles stdin EPIPE / concurrent submits / device_code safely", async () => {
    const child = createFakeChild();
    let releaseRelay!: (v: { ok: boolean }) => void;
    const relay = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { releaseRelay = resolve; }));
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
      relayLocalCallback: relay,
    });

    const active = manager.startFlow({ kind: "provider", provider: "claude", mode: "claudeai" });
    expect(() => manager.startFlow({ kind: "mcp", host: "claude", serverName: "--bad" })).toThrow();
    expect(manager.activeFlowSnapshot()?.flowId).toBe(active.flowId);

    // Emit EPIPE on stdin — must not crash process
    child.handle.stdin?.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));

    // Reject submit while still starting
    expect((await manager.submitInput(active.flowId, "code")).ok).toBe(false);

    child.stdout.write("Visit https://claude.ai/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcb\n");
    const firstSubmit = manager.submitInput(active.flowId, "http://localhost:41234/cb?code=1");
    const secondSubmit = await manager.submitInput(active.flowId, "http://localhost:41234/cb?code=2");
    expect(secondSubmit.ok).toBe(false);
    releaseRelay({ ok: true });
    expect((await firstSubmit).ok).toBe(true);
    child.close(0);

    // Reject submit on device_code flow
    const codexChild = createFakeChild();
    const codexManager = new AuthFlowManager({ spawnProcess: () => codexChild.handle });
    const codexFlow = codexManager.startFlow({ kind: "provider", provider: "codex" });
    codexChild.stdout.write("https://auth.openai.com/device\nAB12-CD34\n");
    expect((await codexManager.submitInput(codexFlow.flowId, "AB12-CD34")).ok).toBe(false);
    codexManager.dispose();
  });

  it("cancels and disposes active and cancelled child processes, awaiting SIGKILL escalation when SIGTERM is ignored", async () => {
    vi.useFakeTimers();
    try {
      const child = createFakeChild();
      const signals: NodeJS.Signals[] = [];
      const origKill = child.handle.kill.bind(child.handle);
      child.handle.kill = (signal = "SIGTERM") => {
        signals.push(signal);
        if (signal === "SIGKILL") child.close(null, "SIGKILL");
        return origKill(signal);
      };
      const manager = new AuthFlowManager({
        spawnProcess: () => child.handle,
      });
      manager.startFlow({ kind: "provider", provider: "claude", mode: "claudeai" });
      const disposePromise = manager.dispose(100);
      expect(signals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(120);
      await disposePromise;
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(manager.activeFlowSnapshot()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("round-trips auth protocol messages via encodeControlMessage / decodeControlMessage", () => {
    const sample = {
      type: "auth_status_response" as const,
      v: PROTOCOL_V1,
      id: "req-1",
      providers: [
        { provider: "claude" as const, available: true, loggedIn: true, account: "a***@example.com", method: "claude.ai" },
      ],
      mcpServers: [
        { host: "claude" as const, name: "plugin:docs:notion", status: "needs_auth" as const, canLogin: true, transport: "http" },
      ],
      fetchedAt: "2026-12-14T12:00:00.000Z",
    };
    const encoded = encodeControlMessage(sample);
    const decoded = decodeControlMessage(encoded);
    expect(decoded).toEqual(sample);

    const startReq = {
      type: "auth_flow_start_request" as const,
      v: PROTOCOL_V1,
      id: "req-2",
      target: { kind: "mcp" as const, host: "codex" as const, serverName: "docs" },
    };
    expect(decodeControlMessage(encodeControlMessage(startReq))).toEqual(startReq);
  });

  it("reports status check timeouts as errors instead of silent logged-out (M-1) and allows re-entry when CLI rejects code during verifying (L-1)", async () => {
    // M-1: code === null (timeout) must surface error instead of silent loggedIn: false
    const claudeTimeout = parseClaudeAuthStatus({ code: null, stdout: "", stderr: "" });
    expect(claudeTimeout).toMatchObject({ provider: "claude", available: true, loggedIn: false });
    expect(claudeTimeout.error).toBeTruthy();

    const codexTimeout = parseCodexAuthStatus({ code: null, stdout: "", stderr: "" });
    expect(codexTimeout).toMatchObject({ provider: "codex", available: true, loggedIn: false });
    expect(codexTimeout.error).toBeTruthy();

    const agyTimeout = parseAgyAuthStatus({ code: null, stdout: "", stderr: "" });
    expect(agyTimeout).toMatchObject({ provider: "agy", available: true, loggedIn: false });
    expect(agyTimeout.error).toBeTruthy();

    // L-1: CLI rejects submitted code during verifying -> returns to awaiting_user and accepts retry
    const child = createFakeChild();
    const events: AuthFlowSnapshot[] = [];
    const manager = new AuthFlowManager({
      spawnProcess: () => child.handle,
    });
    const unsub = manager.subscribe((ev) => events.push(ev));
    try {
      const flow = manager.startFlow({ kind: "provider", provider: "claude", mode: "claudeai" });
      expect(manager.hasActiveFlow).toBe(true);
      child.stdout.write("Open https://claude.ai/oauth/authorize?state=xyz\n");
      expect(events[events.length - 1]?.phase).toBe("awaiting_user");

      const first = await manager.submitInput(flow.flowId, "wrong-code");
      expect(first.ok).toBe(true);
      expect(events[events.length - 1]?.phase).toBe("verifying");

      child.stderr.write("Invalid code, please try again:\n");
      expect(events[events.length - 1]?.phase).toBe("awaiting_user");
      expect(events[events.length - 1]?.error).toContain("Invalid code");

      const second = await manager.submitInput(flow.flowId, "good-code");
      expect(second.ok).toBe(true);
      expect(child.stdinChunks).toEqual(["wrong-code\n", "good-code\n"]);

      child.close(0, null);
      expect(manager.hasActiveFlow).toBe(false);
    } finally {
      unsub();
      await manager.dispose();
    }
  });

  it("keeps auth flows alive on persistent hub across client disconnect and reconnect (H-1)", async () => {
    const child = createFakeChild();
    const manager = new AuthFlowManager({
      execCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      spawnProcess: () => child.handle,
    });
    const dir = makeTempDir();
    const hub = new SessionHub({
      runner: new MockTmuxRunner(() => ok("")).runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: 1800,
    });
    const socketPath = tempSocketPath("auth-hub");
    const server = await startHubSocket({ hub, authFlowManager: manager, socketPath, version: "test" });
    if (!server) throw new Error("could not start hub socket");
    try {
      // Client 1 connects, receives authFlow: true in hub_hello_ack, starts a Codex device flow, then disconnects
      const c1 = await connectUnixClient(socketPath);
      const r1 = new SocketLineReader(c1);
      await writeLine(c1, encodeHubMessage({ type: "hub_hello" }));
      const hello1 = decodeHubServerLine(await r1.nextLine());
      expect(hello1).toMatchObject({ type: "hub_hello_ack", authFlow: true });

      await writeLine(c1, encodeHubMessage({
        type: "auth_control",
        id: "rpc-start",
        payload: {
          type: "auth_flow_start_request",
          v: PROTOCOL_V1,
          id: "req-start",
          target: { kind: "provider", provider: "codex" },
        },
      }));
      let startedFlowId = "";
      for (let i = 0; i < 4; i++) {
        const msg = decodeHubServerLine(await r1.nextLine());
        if (msg?.type === "auth_control_result" && msg.id === "rpc-start" && msg.payload.type === "auth_flow_start_response") {
          expect(msg.payload.ok).toBe(true);
          startedFlowId = msg.payload.flow?.flowId ?? "";
          break;
        }
      }
      expect(startedFlowId).toBeTruthy();

      // Simulate mobile tab switch dropping client 1's WebSocket / engine
      c1.destroy();
      await new Promise((r) => setTimeout(r, 30));
      expect(manager.hasActiveFlow).toBe(true);
      expect(child.killedWith).toBeUndefined();

      // Client 2 (fresh engine after reconnect) fetches auth_status -> resumes the same activeFlow & receives live events
      const c2 = await connectUnixClient(socketPath);
      const r2 = new SocketLineReader(c2);
      const nextMatching = async (predicate: (m: NonNullable<ReturnType<typeof decodeHubServerLine>>) => boolean) => {
        for (let i = 0; i < 8; i++) {
          const msg = decodeHubServerLine(await r2.nextLine());
          if (msg && predicate(msg)) return msg;
        }
        throw new Error("expected hub message not received");
      };
      await writeLine(c2, encodeHubMessage({ type: "hub_hello" }));
      expect(await nextMatching((m) => m.type === "hub_hello_ack")).toMatchObject({ type: "hub_hello_ack", authFlow: true });

      await writeLine(c2, encodeHubMessage({
        type: "auth_control",
        id: "rpc-status",
        payload: { type: "auth_status_request", v: PROTOCOL_V1, id: "req-status", includeMcp: false },
      }));
      const statusMsg = await nextMatching((m) => m.type === "auth_control_result" && m.id === "rpc-status");
      if (statusMsg.type === "auth_control_result" && statusMsg.payload.type === "auth_status_response") {
        expect(statusMsg.payload.activeFlow?.flowId).toBe(startedFlowId);
      } else {
        throw new Error(`unexpected status payload: ${JSON.stringify(statusMsg)}`);
      }

      // Live child output broadcasts auth_control_event to Client 2
      child.stdout.write("Open https://auth.openai.com/codex/device\nEnter code ABCD-1234\n");
      const evtMsg = await nextMatching((m) => m.type === "auth_control_event");
      expect(evtMsg).toMatchObject({
        type: "auth_control_event",
        payload: {
          type: "auth_flow_event",
          flow: {
            flowId: startedFlowId,
            phase: "awaiting_user",
            userCode: "ABCD-1234",
          },
        },
      });
      c2.destroy();
    } finally {
      await manager.dispose();
      await server.close();
      hub.close();
    }
  });
});
