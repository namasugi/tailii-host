import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthFlowManager,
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

    const started = manager.startFlow({ kind: "mcp", host: "claude", serverName: "plugin:docs:notion" });
    child.stdout.write("Visit: https://mcp.notion.com/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A41234%2Fcallback\n");

    const res = await manager.submitInput(started.flowId, "http://localhost:41234/callback?code=secret123&state=ok");
    expect(res).toEqual({ ok: true });
    expect(relay).not.toHaveBeenCalled();
    expect(child.stdinChunks.join("")).toBe("http://localhost:41234/callback?code=secret123&state=ok\n");
    child.close(0);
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
