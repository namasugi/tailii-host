import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { writeSessionBackendKind } from "../src/backend/sessionBackend.js";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { modelCacheDir, writeModelCache } from "../src/commands/chat/chatState.js";
import type { EngineLauncher } from "../src/commands/launch.js";
import { acquireTakeoverLock } from "../src/engine/handlers/peerCheck.js";
import { beginWorktreeLaunch } from "../src/engine/worktreeJanitor.js";
import { createApprovedOperations } from "../src/ops/approvedOperations.js";
import type { OpsArgs, OpsPlan, OpsResult } from "../src/ops/contract.js";
import { OpsLedger } from "../src/ops/ledger.js";
import { gitWorktreeCreate } from "../src/services/gitService.js";
import type { PeerProbe, PeerProcess } from "../src/services/peerTakeover.js";
import type { PeerSessionRecord } from "../src/services/peerSessions.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { claudeProjectSlug } from "../src/shared/paths.js";
import { makeTempDir } from "./helpers.js";

/** モデルの変更の確認の画面に答える所。答えた順も見る。 */
const confirmModel = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));
vi.mock("../src/hub/effortDialog.js", async (original) => ({ ...await original<object>(), confirmModelSwitchDialog: confirmModel }));

const conversationId = "12345678-1234-1234-1234-123456789abc";
const processStart = "Sat Nov 14 07:36:50 2026";
const cleanup: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(options: { launcher?: EngineLauncher } = {}) {
  const home = makeTempDir("tailii-ops-approved");
  cleanup.push(home);
  const cwd = path.join(home, "workspace");
  const lockDir = path.join(home, ".tailii", "run");
  const registry = path.join(home, ".claude", "sessions");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(registry, { recursive: true });
  vi.stubEnv("TAILII_CLAUDE_SESSIONS_DIR", registry);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  const metadataStore = new SessionMetadataStore(path.join(home, "metadata"));
  const sessionBackend = new TmuxSessionManager({
    store: metadataStore,
    runner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  const terminate = vi.fn(async () => true);
  /** ターミナルの側の打鍵を止めた・そろった・流し始めた順。 */
  const typing: string[] = [];
  let runtimeName: string | undefined;
  const peers: PeerSessionRecord[] = [];
  const processTable: PeerProcess[] = [
    { pid: 400, ppid: 1, uid: 501, tty: "ttys003", stat: "Ss", startedUtc: processStart, comm: "zsh" },
    { pid: 500, ppid: 400, uid: 501, tty: "ttys003", stat: "S+", startedUtc: processStart, comm: "claude" },
  ];
  const probe: PeerProbe = {
    processes: async (pids) => new Map(processTable.filter((item) => pids.includes(item.pid)).map((item) => [item.pid, item])),
    args: async (pid) => pid === 400 ? "-zsh" : "claude",
    herdrEnv: async () => ({}),
    registry: () => peers,
    uid: () => 501,
    pidDomain: () => "darwin",
    terminate,
  };
  const operations = createApprovedOperations({
    home, lockDir, sessionBackend, metadataStore, probe, hasHerdr: () => true,
    log: () => {}, launcher: options.launcher,
    hub: {
      opsApiLiveSession: () => undefined, opsApiLiveFolders: () => [],
      opsChatRuntime: (name) => name === runtimeName ? "generation-one" : undefined,
      opsModelIdle: () => true, opsRetireSession: () => {}, reserveOpsModelChange: () => () => {},
      pauseTerminalTyping: () => {
        typing.push("pause");
        let resumed = false;
        return {
          ready: Promise.resolve().then(() => { typing.push("ready"); }),
          resume: () => { if (!resumed) typing.push("resume"); resumed = true; },
        };
      },
    },
  });
  const ledgerDir = path.join(home, ".tailii", "ops", "requests");
  const ledger = new OpsLedger(ledgerDir, async (result) => result, async () => undefined,
    Date.now, { hasApprover: () => true, reopen: operations.reopen });

  function writeHistory() {
    const dir = path.join(home, ".claude", "projects", claudeProjectSlug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${conversationId}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: conversationId, cwd,
      message: { role: "user", content: "original" } }) + "\n");
    return file;
  }

  function external() {
    const peer: PeerSessionRecord = {
      pid: 500, sessionId: conversationId, cwd, name: "external", status: "idle",
      kind: "interactive", entrypoint: "cli", bridged: false, messagingSocketPath: null, startedAt: null,
      procStart: processStart, pidDomain: "darwin", version: "2.1.325",
    };
    peers.push(peer);
    return peer;
  }
  function live() {
    runtimeName = "s-approved-live";
    vi.spyOn(sessionBackend, "list").mockResolvedValue([{
      name: runtimeName, cwd, providerSessionId: conversationId, alive: true,
    }]);
    vi.spyOn(sessionBackend, "agentProcessIds").mockResolvedValue([process.pid]);
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId: conversationId, name: "active", cwd, status: "idle",
    }));
  }
  return { home, cwd, lockDir, operations, ledger, terminate, sessionBackend, writeHistory, external, live, typing };
}

async function approve(
  world: ReturnType<typeof fixture>, operation: string, args: OpsArgs, id: string, before?: () => void,
): Promise<OpsResult> {
  expect((await world.ledger.execute(501, operation, args, id, world.operations.handle)).status).toBe("approval_required");
  const approval = world.ledger.getApproval(id)!;
  before?.();
  expect(world.ledger.decideApproval(id, approval.digest, approval.expiresAt, "allow").status).toBe("in_progress");
  return (await Promise.all(world.ledger.pendingWork()))[0]!;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe("承認付きの既存操作", () => {
  test("既定バックエンドは同じ値への書き戻しも検出し、新しい依頼なら既存の設定ファイルへ反映する", async () => {
    const world = fixture();
    const file = path.join(world.home, ".tailii", "backend");
    writeSessionBackendKind("tmux", file);
    const args = { backend: "herdr" };
    expect(await approve(world, "settings.set-backend", args, "stale", () => {
      writeSessionBackendKind("herdr", file);
      writeSessionBackendKind("tmux", file);
    })).toMatchObject({ status: "target_changed" });
    expect(fs.readFileSync(file, "utf8")).toBe("tmux\n");
    expect(await approve(world, "settings.set-backend", args, "fresh")).toMatchObject({ status: "completed", backend: "herdr" });
    expect(fs.readFileSync(file, "utf8")).toBe("herdr\n");
  });

  test("Claude の既定モデルが同じ値に戻っても、古い承認の /model を送信しない", async () => {
    const world = fixture();
    world.writeHistory();
    world.live();
    const file = path.join(world.home, ".claude", "settings.json");
    fs.writeFileSync(file, JSON.stringify({ model: "opus" }));
    writeModelCache("claude", { fetchedAtMs: Date.now(), models: [{ id: "sonnet", displayName: "Sonnet" }] }, modelCacheDir(world.home));
    const inject = vi.spyOn(world.sessionBackend, "sendTextSubmit").mockResolvedValue();
    expect(await approve(world, "chat.set-model", { conversationId, model: "sonnet" }, "old-model", () => {
      fs.writeFileSync(file, JSON.stringify({ model: "haiku" }));
      fs.writeFileSync(file, JSON.stringify({ model: "opus" }));
    })).toMatchObject({ status: "target_changed" });
    expect(inject).not.toHaveBeenCalled();
  });

  test("モデルの変更を打ち込む間だけ、ターミナルの側の打鍵を止める", async () => {
    const world = fixture();
    const history = world.writeHistory();
    world.live();
    fs.writeFileSync(path.join(world.home, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
    writeModelCache("claude", { fetchedAtMs: Date.now(), models: [{ id: "sonnet", displayName: "Sonnet" }] }, modelCacheDir(world.home));
    const send = vi.spyOn(world.sessionBackend, "sendTextSubmit").mockImplementation(async (_name, text, options) => {
      await options?.beforeTyping?.();
      world.typing.push(text);
      options?.opsBeforeSubmit?.();
      const line = (content: string) => JSON.stringify({ type: "user", timestamp: new Date(Date.now() + 5).toISOString(), message: { role: "user", content } }) + "\n";
      fs.appendFileSync(history, line("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>")
        + line("<local-command-stdout>Set model to `Sonnet`</local-command-stdout>"));
    });
    confirmModel.mockImplementation(() => { world.typing.push("confirm"); return Promise.resolve(true); });
    const args = { conversationId, model: "sonnet" };
    expect(await approve(world, "chat.set-model", args, "typing")).toMatchObject({ status: "completed" });
    expect(world.typing).toEqual(["pause", "ready", "/model sonnet", "confirm", "resume"]);
    // 打ち込めなかったときも、止めたままにしない。
    world.typing.length = 0;
    send.mockImplementation(async (_name, _text, options) => { await options?.beforeTyping?.(); throw new Error("端末が応えません"); });
    expect(await approve(world, "chat.set-model", args, "typing-failed")).toMatchObject({ status: "outcome_unknown" });
    expect(world.typing).toEqual(["pause", "ready", "resume"]);
  });

  test("履歴の追記を検出し、変化のない停止済み会話だけ削除し、同じ ID で結果を返す", async () => {
    const world = fixture();
    const file = world.writeHistory();
    const args = { conversationId };
    expect(await approve(world, "chat.delete", args, "stale", () => fs.appendFileSync(file, "{}\n")))
      .toMatchObject({ status: "target_changed" });
    expect(fs.existsSync(file)).toBe(true);
    expect(await approve(world, "chat.delete", args, "fresh")).toMatchObject({
      status: "completed", stages: [{ name: "delete", status: "completed" }],
    });
    expect(fs.existsSync(file)).toBe(false);
    expect(await world.ledger.execute(501, "chat.delete", args, "fresh", world.operations.handle))
      .toMatchObject({ status: "completed" });
  });

  test("会話削除の対象がシンボリックリンク経由で管理外へ出る場合は受付を拒否する", async () => {
    const world = fixture();
    const file = world.writeHistory();
    const unrelated = path.join(world.home, "unrelated");
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(unrelated, `${conversationId}.jsonl`), "unrelated");
    fs.symlinkSync(unrelated, path.join(path.dirname(path.dirname(file)), "other-slug"));
    expect(await world.operations.handle("chat.delete", { conversationId }, "linked"))
      .toMatchObject({ status: "invalid_arguments" });
    expect(fs.readFileSync(path.join(unrelated, `${conversationId}.jsonl`), "utf8")).toBe("unrelated");
  });

  test("外部プロセスの処理状態を承認直前に再確認し、書き換わった場合は停止しない", async () => {
    const world = fixture();
    const peer = world.external();
    expect(await approve(world, "chat.stop", { conversationId }, "stale", () => { peer.status = "busy"; }))
      .toMatchObject({ status: "target_changed" });
    expect(world.terminate).not.toHaveBeenCalled();
    expect(await approve(world, "chat.stop", { conversationId }, "fresh"))
      .toMatchObject({ status: "completed", stopped: true });
    expect(world.terminate).toHaveBeenCalledTimes(1);
  });

  test("引き継ぎは起動直前の共有排他で外部を停止し、停止後の起動失敗を記録する", async () => {
    const calls: string[] = [];
    const launcher: EngineLauncher = async (cwd, _name, _base, _resume, _new, _title, options) => {
      calls.push("prepared");
      expect(acquireTakeoverLock(conversationId, world.lockDir)).toBeNull();
      expect(await options!.takeover!.terminate(cwd)).toBe(true);
      calls.push("start");
      return { exitCode: 1, errorText: "backend launch rejected" };
    };
    const world = fixture({ launcher });
    world.external();
    world.writeHistory();
    world.terminate.mockImplementation(async () => { calls.push("terminate"); return true; });
    expect(await approve(world, "chat.take-over", { conversationId }, "take-over")).toMatchObject({
      status: "partially_failed", failedStage: "start", stages: [
        { name: "stop", status: "completed", result: { stopped: true } },
        { name: "start", status: "execution_failed" },
      ],
    });
    expect(calls).toEqual(["prepared", "terminate", "start"]);
  });

  test("別ワークツリーへの並行起動は通り、承認後の無視対象ファイルは削除しない", async () => {
    const world = fixture();
    git(world.cwd, "init", "-b", "main");
    git(world.cwd, "config", "user.email", "tailii@example.invalid");
    git(world.cwd, "config", "user.name", "Tailii Test");
    fs.writeFileSync(path.join(world.cwd, ".gitignore"), "private.out\n");
    git(world.cwd, "add", ".gitignore");
    git(world.cwd, "commit", "-m", "initial");
    const first = await gitWorktreeCreate(world.cwd, "main");
    const second = await gitWorktreeCreate(world.cwd, "main");
    expect(first.ok && second.ok).toBe(true);
    const firstLock = beginWorktreeLaunch(first.worktreePath);
    const secondLock = beginWorktreeLaunch(second.worktreePath);
    try {
      expect(firstLock).not.toBeNull();
      expect(secondLock).not.toBeNull();
      expect(beginWorktreeLaunch(path.join(first.worktreePath, "nested"))).toBeNull();
    } finally {
      firstLock?.();
      secondLock?.();
    }
    const args = { path: first.worktreePath };
    const ignored = path.join(first.worktreePath, "private.out");
    expect(await approve(world, "worktree.delete", args, "changed", () => fs.writeFileSync(ignored, "keep")))
      .toMatchObject({ status: "target_changed" });
    expect(fs.readFileSync(ignored, "utf8")).toBe("keep");
    fs.unlinkSync(ignored);
    expect(await approve(world, "worktree.delete", args, "fresh")).toMatchObject({ status: "completed" });
    expect(fs.existsSync(first.worktreePath)).toBe(false);
    expect(git(world.cwd, "branch", "--list", first.branch)).toContain(first.branch);
  });

  test("保存時の操作タグを検証する", async () => {
    const world = fixture();
    world.external();
    const plan = await world.operations.handle("chat.stop", { conversationId }, "valid") as OpsPlan;
    expect(plan.approval).toBeDefined();
    expect(await world.operations.reopen("chat.stop", { ...plan.target, operation: "chat.delete" }, "invalid"))
      .toMatchObject({ status: "target_changed" });
  });
});
