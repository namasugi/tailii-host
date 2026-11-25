import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { utteranceDigest } from "../src/hub/chatDeliveryLog.js";
import { decodeHubServerLine, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { ChatInjectionRejectedError } from "../src/backend/tmux.js";
import { mergePrompt, verifyMerge } from "../src/hub/worktreeMerge.js";
import { gitMergeCheck, gitMergeSummary } from "../src/services/gitService.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function fixture() {
  const root = realpathSync(makeTempDir("merge-hub"));
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  git(root, "commit", "--allow-empty", "-m", "base");
  mkdirSync(join(root, ".claude", "worktrees"), { recursive: true });
  const worktrees = [join(root, ".claude", "worktrees", "one"), join(root, ".claude", "worktrees", "two")];
  for (const [index, cwd] of worktrees.entries()) {
    git(root, "worktree", "add", "-b", `feature-${index}`, cwd, "main");
    writeFileSync(join(cwd, `file-${index}`), "change\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "feature work");
  }
  const checks = await Promise.all(worktrees.map((cwd) => gitMergeCheck(cwd, "main")));
  const [one, two] = checks;
  if (one === undefined || "error" in one || two === undefined || "error" in two) throw new Error(JSON.stringify(checks));
  return { root, worktrees, one, two };
}

const hubs: SessionHub[] = [];
afterEach(() => { for (const hub of hubs.splice(0)) hub.close(); });

test("同じ取り込み先への同時送信と会話への割り込みを断り、一致する発話が終わってから検証する", async () => {
  const { root, worktrees, one, two } = await fixture();
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "one", cwd: worktrees[0]!, createdAt: 0, providerSessionId: "thread-one" });
  metadataStore.put({ name: "two", cwd: worktrees[1]!, createdAt: 0, providerSessionId: "thread-two" });
  const inject = vi.fn(async () => {});
  const onMergeFinished = vi.fn(async () => {});
  const hub = new SessionHub({
    metadataStore, runner: async () => ok(""), heartbeatDir: makeTempDir("merge-hb"), timeoutSeconds: 1800,
    chatInjector: inject, onMergeFinished, turnEndedDelayMs: 0, transcriptPathFor: () => null,
  });
  hubs.push(hub);
  const messages: Array<HubServerMessage | null> = [];
  const client = {};
  hub.registerClient(client, (line) => messages.push(decodeHubServerLine(line)));
  const send = (type: string, args: object) => hub.handleClientMessage(client, JSON.stringify({ type, ...args }));
  const options = { target: "main", method: "merge", onConflict: "stop", endAfter: false } as const;
  const first = mergePrompt(one, options);
  send("chat_send", { id: "rpc-one", session: "one", clientMessageId: "one-id", text: first });
  send("chat_send", { id: "normal", session: "one", clientMessageId: "normal-id", text: "another message" });
  send("chat_send", { id: "rpc-two", session: "two", clientMessageId: "two-id", text: mergePrompt(two, options) });
  await vi.waitFor(() => expect(messages.filter((event) => event?.type === "chat_send_result")).toHaveLength(3), { timeout: 10_000 });
  const accepted = messages.find((event) => event?.type === "chat_send_result" && event.status === "accepted");
  const session = accepted?.id === "rpc-one" ? "one" : "two";
  const check = session === "one" ? one : two;
  const sentText = mergePrompt(check, options);
  expect(inject).toHaveBeenCalledTimes(1);
  expect(messages).toContainEqual({ type: "chat_send_result", id: "normal", status: "failed", error: "merge_session_busy" });
  expect(messages).toContainEqual({ type: "chat_send_result", id: session === "one" ? "rpc-two" : "rpc-one", status: "failed", error: "merge_target_busy" });
  send("git_merge_busy", { id: "busy", path: check.sourcePath, target: "main" });
  expect(messages).toContainEqual({ type: "git_merge_busy_result", id: "busy", busy: session });

  const start = Date.now();
  hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit",
    atMs: start, promptDigest: utteranceDigest("different prompt") });
  hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: start + 1 });
  expect(onMergeFinished).not.toHaveBeenCalled();
  expect(hub.mergeOwner(root, "main")).toBe(session);

  hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit",
    atMs: start + 2, promptDigest: utteranceDigest(sentText) });
  writeFileSync(join(root, "unrelated"), "untracked stays\n");
  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", check.branch);
  hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: start + 3 });
  await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith(session, `${session}-id`,
    { target: "main", aheadCount: 0, state: "merged" }), { timeout: 10_000 });
  expect(hub.mergeOwner(root, "main")).toBeUndefined();
  expect(git(root, "status", "--porcelain")).toContain("?? unrelated");
}, 30_000);

test("注入前に拒否された取り込みは押さえを外す", async () => {
  const { one } = await fixture();
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "one", cwd: one.sourcePath, createdAt: 0, providerSessionId: "thread-one" });
  const hub = new SessionHub({
    metadataStore, runner: async () => ok(""), heartbeatDir: makeTempDir("merge-hb"), timeoutSeconds: 1800,
    transcriptPathFor: () => null, chatInjector: async () => { throw new ChatInjectionRejectedError("test rejection"); },
  });
  hubs.push(hub);
  const messages: Array<HubServerMessage | null> = [];
  const client = {};
  hub.registerClient(client, (line) => messages.push(decodeHubServerLine(line)));
  const text = mergePrompt(one, { target: "main", method: "merge", onConflict: "stop", endAfter: false });
  hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "rpc", session: "one", clientMessageId: "one", text }));
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "chat_send_result", id: "rpc", status: "failed", error: "test rejection" }), { timeout: 10_000 });
  expect(hub.mergeOwner(one.repoRoot, "main")).toBeUndefined();
}, 30_000);

test("同じツリーを取り込んだスカッシュだけを検証し、Git の確認に反映する", async () => {
  const { root, one } = await fixture();
  writeFileSync(join(root, "unrelated"), "different change\n");
  git(root, "add", "unrelated");
  git(root, "commit", "-m", "unrelated");
  await expect(verifyMerge(one.sourcePath, one, "squash")).resolves.toBeUndefined();
  git(root, "reset", "--hard", one.targetHead);
  git(root, "merge", "--squash", "--no-overwrite-ignore", one.branch);
  git(root, "commit", "-m", "squash");
  await expect(verifyMerge(one.sourcePath, one, "squash")).resolves.toMatchObject({ target: "main" });
  await expect(gitMergeSummary(one.sourcePath)).resolves.toEqual({ target: "main", aheadCount: 0 });
}, 30_000);
