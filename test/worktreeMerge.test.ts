import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { utteranceDigest } from "../src/hub/chatDeliveryLog.js";
import { decodeHubServerLine, type HubServerMessage } from "../src/hub/hubProtocol.js";
import { SessionHub, type AgyTurnControllerRuntime, type ChatInjectContext } from "../src/hub/sessionHub.js";
import type { AgyTurnControllerCallbacks } from "../src/agy/agyTurnController.js";
import { ChatInjectionRejectedError } from "../src/backend/tmux.js";
import { autoMergeCheckFailure, mergePrompt, parseMergeIntent, verifyMerge } from "../src/hub/worktreeMerge.js";
import { gitDiff, gitMergeCheck, gitMergeSummary } from "../src/services/gitService.js";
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
  const worktrees = ["one", "two", "three"].map((name) => join(root, ".claude", "worktrees", name));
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

const mergeOptions = { target: "main", method: "merge", onConflict: "stop", endAfter: false } as const;

function mergeHub(worktrees: string[], options: Partial<ConstructorParameters<typeof SessionHub>[0]> = {}) {
  const metadataStore = makeTempStore();
  const sessions = ["one", "two", "three"];
  for (const [index, cwd] of worktrees.entries()) {
    const name = sessions[index]!;
    metadataStore.put({ name, cwd, createdAt: 0, providerSessionId: `thread-${name}` });
  }
  const inject = vi.fn(async (_text: string, _session: string) => {});
  const onMergeFinished = vi.fn(async () => {});
  const onMergeState = vi.fn(async () => {});
  const hub = new SessionHub({
    metadataStore, runner: async () => ok(""), heartbeatDir: makeTempDir("merge-hb"), timeoutSeconds: 1800,
    chatInjector: inject, onMergeFinished, onMergeState, turnEndedDelayMs: 0, transcriptPathFor: () => null, ...options,
  });
  hubs.push(hub);
  const messages: Array<HubServerMessage | null> = [];
  const client = {};
  hub.registerClient(client, (line) => messages.push(decodeHubServerLine(line)));
  const send = (type: string, args: object) => hub.handleClientMessage(client, JSON.stringify({ type, ...args }));
  const submit = (session: string, text: string, id = `rpc-${session}`) =>
    send("chat_send", { id, session, clientMessageId: `${session}-id`, text });
  const start = Date.now();
  const active = (session: string, text: string) => hub.handleRelayMessage({ type: "session_processing", session, state: "active",
    event: "UserPromptSubmit", atMs: start + 10, promptDigest: utteranceDigest(text) });
  const stop = (session: string) => hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: start + 11 });
  const awaitAccept = (id: string, queued = false) => vi.waitFor(() => expect(messages).toContainEqual({
    type: "chat_send_result", id, status: "accepted", ...(queued ? { mergeQueued: true } : {}),
  }), { timeout: 10_000 });
  const awaitHeld = (session: string, clientMessageId: string) => vi.waitFor(() => expect(messages).toContainEqual({
    type: "pending_message_state", session, kind: "chat", clientMessageId, state: "held",
  }), { timeout: 10_000 });
  return { hub, inject, onMergeFinished, onMergeState, messages, client, send, submit, active, stop, awaitAccept, awaitHeld };
}

test("同じ取り込み先への予約を即時に受理し、切断後も最新 HEAD で一度だけ取り込む（取り込み中の送信は終わってから届ける）", async () => {
  const { root, worktrees, one, two } = await fixture();
  const { hub, inject, onMergeFinished, onMergeState, messages, client, send, submit, active, stop, awaitAccept, awaitHeld } = mergeHub(worktrees);
  const first = mergePrompt(one, mergeOptions);
  writeFileSync(join(two.sourcePath, "uncommitted"), "commit after dequeue\n");
  const dirty = await gitMergeCheck(two.sourcePath, "main");
  if ("error" in dirty) throw new Error(dirty.error);
  const second = mergePrompt(dirty, { ...mergeOptions, method: "squash", onConflict: "resolve", endAfter: true }, "予約時のコミット定型文");
  submit("one", first);
  send("chat_send", { id: "normal", session: "one", clientMessageId: "normal-id", text: "another message" });
  submit("two", second);
  await Promise.all([awaitAccept("rpc-one"), awaitAccept("rpc-two", true), awaitHeld("one", "normal-id")]);
  // 取り込みの途中に届いたふつうの送信は断らずに送信待ちにし、取り込みが終わるまで会話へ届けない。
  expect(inject.mock.calls.map(([, session]) => session)).toEqual(["one"]);
  expect(messages).not.toContainEqual(expect.objectContaining({ id: "normal", status: "failed" }));
  send("git_merge_busy", { id: "busy", path: two.sourcePath, target: "main" });
  expect(messages).toContainEqual({ type: "git_merge_busy_result", id: "busy", busy: "one", canQueue: true, mergeState: "queued" });
  submit("two", second, "rpc-retry");
  await awaitAccept("rpc-retry", true);

  // The mismatched prompt cannot finish the owner or start the reservation.
  active("one", "different prompt");
  stop("one");
  expect(onMergeFinished).not.toHaveBeenCalled();
  expect(hub.mergeOwner(root, "main")).toBe("one");

  hub.unregisterClient(client);
  active("one", first);
  writeFileSync(join(root, "unrelated"), "untracked stays\n");
  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", one.branch);
  const updatedHead = git(root, "rev-parse", "HEAD");
  expect(inject.mock.calls.map(([, session]) => session)).toEqual(["one"]);
  stop("one");
  await vi.waitFor(() => expect(inject.mock.calls.map(([, session]) => session).sort()).toEqual(["one", "one", "two"]), { timeout: 10_000 });
  // 待たせた送信は、取り込みの依頼の後に届く。
  expect(inject.mock.calls.filter(([, session]) => session === "one").map(([text]) => text)).toEqual([first, "another message"]);
  const next = inject.mock.calls.find(([, session]) => session === "two")![0];
  expect(parseMergeIntent(next)).toMatchObject({ sourceHead: two.sourceHead, targetHead: updatedHead,
    method: "squash", onConflict: "resolve", endAfter: true });
  expect(next).toContain("予約時のコミット定型文");
  expect(onMergeFinished).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({
    target: "main", aheadCount: 0, state: "merged", commit: updatedHead, commitCount: 1, mergedAtMs: expect.any(Number),
  }));
  expect(onMergeState.mock.calls).toEqual([["two", "two-id", "queued"], ["two", "two-id", "running"]]);
  expect(hub.mergeOwner(root, "main")).toBe("two");
  expect(git(root, "status", "--porcelain")).toContain("?? unrelated");
}, 30_000);

test.each([
  ["stop", "merge", true],
  ["resolve", "merge", true],
  ["resolve", "squash", true],
  ["resolve", "merge", false],
] as const)("取り込み開始時に予測した競合を記録する（%s, %s, auto=%s）", async (onConflict, method, automatic) => {
  const { root, worktrees } = await fixture();
  writeFileSync(join(root, "file-0"), "別の内容");
  git(root, "add", "file-0");
  git(root, "commit", "-m", "target change");
  const check = await gitMergeCheck(worktrees[0]!, "main");
  if ("error" in check) throw new Error(check.error);
  expect(check.conflictPaths).toEqual(["file-0"]);
  const saved = vi.fn(async () => {});
  const cleaned = vi.fn(async () => {});
  const { submit, awaitAccept, active, stop, inject, onMergeFinished, messages } = mergeHub(worktrees, {
    isAutoMerge: () => automatic, onAutoMergeCheckpoint: saved, onMergeCleaned: cleaned,
    endMergedConversation: async () => {
      expect(onMergeFinished).toHaveBeenCalledTimes(1);
      return true;
    },
  });
  const text = mergePrompt(check, { ...mergeOptions, method, onConflict, endAfter: true });
  submit("one", text);
  if (onConflict === "stop") {
    await vi.waitFor(() => expect(messages).toContainEqual({
      type: "chat_send_result", id: "rpc-one", status: "failed", error: "merge_conflict",
    }), { timeout: 10_000 });
    expect(inject).not.toHaveBeenCalled();
    expect(git(root, "rev-parse", "HEAD")).toBe(check.targetHead);
    expect(onMergeFinished).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({
      error: "merge_conflict", paths: ["file-0"], pathCount: 1,
    }));
    return;
  }
  await awaitAccept("rpc-one");
  if (automatic) {
    expect(saved).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({ conflictPaths: ["file-0"], conflictCount: 1 }));
  }
  const sourceMerge = "取り込み元で git merge --no-ff --no-commit --no-overwrite-ignore";
  const targetMerge = method === "squash" ? "git merge --squash --no-overwrite-ignore" : "git merge --no-ff --no-overwrite-ignore";
  expect(inject.mock.calls[0]?.[0]).toBe(text);
  expect(text).toContain(sourceMerge);
  expect(text).toContain(targetMerge);
  expect(text.indexOf(sourceMerge)).toBeLessThan(text.indexOf(targetMerge));
  expect(text).toContain("テストが通らない場合は、取り込み元で git merge --abort");

  writeFileSync(join(root, "unrelated"), "untracked stays\n");
  const destinationStatus = git(root, "status", "--porcelain");
  active("one", text);
  expect(() => git(check.sourcePath, "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", check.targetHead)).toThrow();
  expect(git(root, "status", "--porcelain")).toBe(destinationStatus);
  expect(git(root, "rev-parse", "HEAD")).toBe(check.targetHead);
  expect(git(check.sourcePath, "diff", "--name-only", "--diff-filter=U")).toBe("file-0");
  writeFileSync(join(check.sourcePath, "file-0"), "別の内容\nchange\n");
  git(check.sourcePath, "add", "file-0");
  git(check.sourcePath, "commit", "-m", "resolve");
  const resolvedHead = git(check.sourcePath, "rev-parse", "HEAD");
  if (method === "squash") {
    git(root, "merge", "--squash", "--no-overwrite-ignore", resolvedHead);
    git(root, "commit", "-m", "squash");
  } else {
    git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", resolvedHead);
  }
  stop("one");
  await vi.waitFor(() => expect(cleaned).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const destinationHead = git(root, "rev-parse", "HEAD");
  expect(onMergeFinished).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({
    state: "merged", commit: destinationHead, resolvedPaths: ["file-0"], resolvedCount: 1,
  }));
  const { diff } = await gitDiff(root, { commit: destinationHead });
  expect(diff).toContain("diff --git a/file-0 b/file-0");
  expect(diff).toContain("+change");
  await expect(gitMergeSummary(check.sourcePath)).resolves.toEqual({ target: "main", aheadCount: 0 });
  expect(git(root, "status", "--porcelain")).toBe(destinationStatus);
}, 30_000);

test("開始時に予測できなかったワークツリー側の競合も、自動取り込みが中断したときに記録する", async () => {
  const { root, worktrees } = await fixture();
  writeFileSync(join(root, "late"), "target\n");
  git(root, "add", "late");
  git(root, "commit", "-m", "target change");
  const source = worktrees[0]!;
  writeFileSync(join(source, "late"), "source\n");
  const check = await gitMergeCheck(source, "main");
  if ("error" in check) throw new Error(check.error);
  expect(check.conflictPaths).toBeUndefined();
  const { submit, awaitAccept, active, stop, onMergeFinished } = mergeHub(worktrees, { isAutoMerge: () => true });
  const text = mergePrompt(check, { ...mergeOptions, onConflict: "resolve" });
  submit("one", text);
  await awaitAccept("rpc-one");
  active("one", text);
  git(source, "add", "late");
  git(source, "commit", "-m", "source change");
  expect(() => git(source, "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", check.targetHead)).toThrow();
  stop("one");
  await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({
    error: "merge_conflict", paths: ["late"], pathCount: 1,
  })), { timeout: 10_000 });
  expect(git(root, "rev-parse", "HEAD")).toBe(check.targetHead);
}, 30_000);

test("取り込み先の重なり・ステージ済みの変更・Git 操作を区別する", async () => {
  const { root, one } = await fixture();
  writeFileSync(join(root, "file-0"), "取り込み先の作業");
  let check = await gitMergeCheck(one.sourcePath, "main");
  expect(autoMergeCheckFailure(check, "stop")).toMatchObject({
    error: "merge_target_overlap", paths: ["file-0"], pathCount: 1, targetPath: root,
  });
  git(root, "add", "file-0");
  check = await gitMergeCheck(one.sourcePath, "main");
  expect(autoMergeCheckFailure(check, "stop")).toMatchObject({
    error: "merge_target_staged", paths: ["file-0"], pathCount: 1, targetPath: root,
  });
  writeFileSync(join(root, ".git", "MERGE_HEAD"), one.sourceHead);
  check = await gitMergeCheck(one.sourcePath, "main");
  expect(autoMergeCheckFailure(check, "stop")).toMatchObject({ error: "merge_target_operation", targetPath: root });
});

test.each(["source-advanced", "source-became-dirty", "target-rewritten", "session-retired"])("予約後の %s で再送せず、押さえを解く", async (change) => {
  const { root, worktrees, one, two } = await fixture();
  if (change === "target-rewritten") {
    git(root, "commit", "--allow-empty", "-m", "target-only");
    const next = await gitMergeCheck(one.sourcePath, "main");
    if ("error" in next) throw new Error(next.error);
    one.targetHead = next.targetHead;
    two.targetHead = next.targetHead;
  }
  const { hub, inject, onMergeFinished, submit, send, active, stop, awaitAccept } = mergeHub(worktrees);
  const first = mergePrompt(one, mergeOptions);
  const second = mergePrompt(two, mergeOptions);
  submit("one", first);
  await awaitAccept("rpc-one");
  submit("two", second);
  await awaitAccept("rpc-two", true);
  let error = "merge_check_stale";
  if (change === "source-advanced") git(two.sourcePath, "commit", "--allow-empty", "-m", "changed since booking");
  if (change === "source-became-dirty") writeFileSync(join(two.sourcePath, "later"), "work started after approval\n");
  if (change === "target-rewritten") git(root, "reset", "--hard", "HEAD^");
  if (change === "session-retired") {
    error = "merge_session_changed";
    send("session_retire", { session: "two" });
  }
  active("one", first);
  stop("one");
  await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("two", "two-id",
    expect.objectContaining({ target: "main", error })), { timeout: 10_000 });
  expect(inject).toHaveBeenCalledTimes(1);
  expect(hub.isMergeActive("two", "two-id")).toBe(false);
}, 30_000);

test("端末で書いている途中のため依頼を見送っても押さえは保ち、依頼を消したらすぐ外す", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const { root, worktrees, one, two } = await fixture();
    const chatInjector = vi.fn(async (_text: string, _session: string, context: ChatInjectContext) => { await context.beforeTyping?.(); });
    const { hub, onMergeFinished, submit, send, active, stop, awaitAccept } =
      mergeHub(worktrees, { chatInjector, terminalComposerEmpty: () => Promise.resolve(false) });
    // 手を止めるよう頼まれたとき、もう書き始めている端末。
    const terminal = {}, typing: boolean[] = [];
    hub.registerClient(terminal, (line) => {
      const message = decodeHubServerLine(line);
      if (message?.type !== "terminal_typing") return;
      typing.push(message.on);
      if (message.on) {
        hub.handleClientMessage(terminal, JSON.stringify({ type: "terminal_hold_paused", session: "two", id: message.id, idleMs: 20 }));
      }
    });
    hub.handleClientMessage(terminal, JSON.stringify({ type: "terminal_hold_begin", session: "two" }));
    const first = mergePrompt(one, mergeOptions);
    submit("one", first);
    await awaitAccept("rpc-one");
    submit("two", mergePrompt(two, mergeOptions));
    await awaitAccept("rpc-two", true);
    active("one", first);
    stop("one");
    await vi.waitFor(() => expect(typing).toEqual([true, false]), { timeout: 10_000 });
    expect(chatInjector.mock.calls.map(([, session]) => session)).toEqual(["one", "two"]);
    // 依頼を届けたのに始まらないときの見張りは、待っている間は外さない。
    vi.advanceTimersByTime(120_000);
    expect(hub.mergeOwner(root, "main")).toBe("two");
    send("pending_message_delete", { id: "delete", session: "two", clientMessageId: "two-id", kind: "chat" });
    await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("two", "two-id",
      expect.objectContaining({ error: "pending_message_deleted" })));
    expect(hub.mergeOwner(root, "main")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
}, 30_000);

test("先行するマージの MERGE_HEAD が残っていても予約でき、別の取り込み先を止めない", async () => {
  const { root, worktrees, one, two } = await fixture();
  git(root, "branch", "release");
  const { hub, inject, submit, send, messages, active, stop, awaitAccept } = mergeHub(worktrees);
  const first = mergePrompt(one, mergeOptions);
  submit("one", first);
  await awaitAccept("rpc-one");
  active("one", first);
  git(root, "merge", "--no-ff", "--no-commit", one.branch);
  expect(git(root, "rev-parse", "MERGE_HEAD")).toBe(one.sourceHead);
  send("git_merge_check", { id: "preflight", path: two.sourcePath, target: "main" });
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "git_merge_check_result", id: "preflight",
    result: expect.objectContaining({ busy: "one", canQueue: true, targetLocation: expect.objectContaining({ path: root }) }) }),
    { timeout: 10_000 });
  submit("two", mergePrompt(two, mergeOptions));
  await awaitAccept("rpc-two", true);
  const third = await gitMergeCheck(worktrees[2]!, "release");
  if ("error" in third) throw new Error(third.error);
  submit("three", mergePrompt(third, { ...mergeOptions, target: "release" }));
  await awaitAccept("rpc-three");
  expect(hub.mergeOwner(root, "release")).toBe("three");

  git(root, "commit", "-m", "finish first merge");
  stop("one");
  await vi.waitFor(() => expect(inject.mock.calls.map(([, session]) => session)).toEqual(["one", "three", "two"]), { timeout: 10_000 });
}, 30_000);

test.each([false, true])("同じ取り込み先の予約順を守る（最初の予約の検証失敗=%s）", async (failSecond) => {
  const { root, worktrees, one, two } = await fixture();
  const third = await gitMergeCheck(worktrees[2]!, "main");
  if ("error" in third) throw new Error(third.error);
  const { hub, inject, onMergeFinished, submit, active, stop, awaitAccept } = mergeHub(worktrees);
  const first = mergePrompt(one, mergeOptions);
  submit("one", first);
  await awaitAccept("rpc-one");
  // Submit both before their asynchronous Git checks complete.
  submit("two", mergePrompt(two, mergeOptions));
  submit("three", mergePrompt(third, mergeOptions));
  await Promise.all([awaitAccept("rpc-two", true), awaitAccept("rpc-three", true)]);
  if (failSecond) git(two.sourcePath, "commit", "--allow-empty", "-m", "invalidate the first reservation");
  active("one", first);
  git(root, "merge", "--no-ff", "-m", "merge one", one.branch);
  stop("one");
  if (failSecond) {
    await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("two", "two-id",
      expect.objectContaining({ error: "merge_check_stale" })), { timeout: 10_000 });
  } else {
    await vi.waitFor(() => expect(inject.mock.calls.map(([, session]) => session)).toEqual(["one", "two"]), { timeout: 10_000 });
    expect(hub.mergeOwner(root, "main")).toBe("two");
    active("two", inject.mock.calls[1]![0]);
    git(root, "merge", "--no-ff", "-m", "merge two", two.branch);
    stop("two");
  }
  await vi.waitFor(() => expect(inject.mock.calls.map(([, session]) => session))
    .toEqual(failSecond ? ["one", "three"] : ["one", "two", "three"]), { timeout: 10_000 });
  expect(hub.mergeOwner(root, "main")).toBe("three");
}, 30_000);

test("取り込み先が空くまで会話でき、会話が処理中なら予約を取り消す", async () => {
  const { worktrees, one, two } = await fixture();
  const { inject, onMergeFinished, submit, send, active, stop, awaitAccept } = mergeHub(worktrees);
  const first = mergePrompt(one, mergeOptions);
  submit("one", first);
  await awaitAccept("rpc-one");
  submit("two", mergePrompt(two, mergeOptions));
  await awaitAccept("rpc-two", true);

  send("chat_send", { id: "ordinary", session: "two", clientMessageId: "ordinary-id", text: "予約元で別の作業" });
  await awaitAccept("ordinary");
  active("two", "予約元で別の作業");
  active("one", first);
  stop("one");
  await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("two", "two-id",
    expect.objectContaining({ error: "merge_session_changed" })), { timeout: 10_000 });
  expect(inject.mock.calls.map(([text]) => text)).toEqual([first, "予約元で別の作業"]);
}, 30_000);

test("予約を確認した後に先行取り込みが終わっていても、確認した先端の子孫なら取り込める", async () => {
  const { root, worktrees, two } = await fixture();
  git(root, "commit", "--allow-empty", "-m", "previous merge has advanced the target");
  const { inject, submit, awaitAccept } = mergeHub(worktrees);
  submit("two", mergePrompt(two, { ...mergeOptions, allowTargetAdvance: true }));
  await awaitAccept("rpc-two", true);
  await vi.waitFor(() => expect(inject).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(parseMergeIntent(inject.mock.calls[0]![0])?.targetHead).toBe(git(root, "rev-parse", "HEAD"));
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

/** agy の会話（端末なし・ACP）を持つ hub。ターンの完了は制御役の知らせで起こす。 */
function agyMergeHub(cwd: string, options: Partial<ConstructorParameters<typeof SessionHub>[0]> = {},
  startTurnImpl?: () => Promise<{ status: "started" }>) {
  const metadataStore = makeTempStore();
  metadataStore.put({ name: "agy", cwd, createdAt: 0, agent: "agy", providerSessionId: "agy-conversation" });
  let callbacks!: AgyTurnControllerCallbacks;
  const opened = new Set<string>();
  const openSession = vi.fn(async (params: { session: string; cwd: string; providerSessionId?: string }) => {
    opened.add(params.session);
    return { providerSessionId: params.providerSessionId ?? "agy-conversation", history: [] };
  });
  const startTurn = vi.fn(async (_params: { session: string; text: string; clientUserMessageId?: string }) =>
    startTurnImpl === undefined ? { status: "started" as const } : await startTurnImpl());
  const runtime = {
    openSession, startTurn,
    interruptTurn: vi.fn(async () => {}), answerQuestion: vi.fn(async () => true),
    listModels: vi.fn(() => []), currentModelId: vi.fn(() => undefined), setModel: vi.fn(async () => {}),
    closeSession: vi.fn((session: string) => { opened.delete(session); }), closeAll: vi.fn(() => opened.clear()),
    hasSession: vi.fn((session: string) => opened.has(session)), isConnected: vi.fn((session: string) => opened.has(session)),
    canReconnect: vi.fn((session: string) => opened.has(session)),
  } as unknown as AgyTurnControllerRuntime;
  const onMergeFinished = vi.fn(async () => {});
  const endMergedConversation = vi.fn(async () => true);
  const hub = new SessionHub({
    metadataStore, runner: async () => ok(""), heartbeatDir: makeTempDir("merge-hb"), timeoutSeconds: 1800,
    onMergeFinished, endMergedConversation, turnEndedDelayMs: 0, transcriptPathFor: () => null,
    agyTurnControllerFactory: (cb) => { callbacks = cb; return runtime; }, ...options,
  });
  hubs.push(hub);
  const messages: Array<HubServerMessage | null> = [];
  const client = {};
  hub.registerClient(client, (line) => messages.push(decodeHubServerLine(line)));
  const submit = (text: string, id = "rpc-agy", clientUserMessageId = "agy-merge") =>
    hub.handleClientMessage(client, JSON.stringify({ type: "agy_turn_submit", id, session: "agy", text, clientUserMessageId }));
  const completeTurn = () => {
    callbacks.onProcessing("agy", "active");
    callbacks.onProcessing("agy", "done");
    callbacks.onTurnComplete?.("agy", { status: "completed", lastAssistantText: "取り込みました" });
  };
  return { hub, metadataStore, messages, client, submit, completeTurn, openSession, startTurn, onMergeFinished, endMergedConversation };
}

test("agy の会話の取り込みも hub が押さえて確かめ、取り込めたら会話を終える", async () => {
  const { root, one } = await fixture();
  const { hub, messages, submit, completeTurn, startTurn, onMergeFinished, endMergedConversation } = agyMergeHub(one.sourcePath);
  const text = mergePrompt(one, { ...mergeOptions, endAfter: true });
  submit(text);
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-agy", status: "started" }), { timeout: 10_000 });
  expect(startTurn).toHaveBeenCalledTimes(1);
  expect(hub.mergeOwner(root, "main")).toBe("agy");

  // agy がワークツリーのブランチを main へ取り込み、ターンを終える。
  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", one.branch);
  completeTurn();
  await vi.waitFor(() => expect(endMergedConversation).toHaveBeenCalledWith("agy", "agy-conversation", one.sourcePath), { timeout: 10_000 });
  expect(onMergeFinished).toHaveBeenCalledWith("agy", "agy-merge", expect.objectContaining({ state: "merged" }));
  expect(hub.mergeOwner(root, "main")).toBeUndefined();
}, 30_000);

test("agy の会話の取り込みは、取り込まれないままターンが終わったら押さえを外し、会話は終えない", async () => {
  const { root, one } = await fixture();
  const { hub, messages, submit, completeTurn, onMergeFinished, endMergedConversation } = agyMergeHub(one.sourcePath);
  submit(mergePrompt(one, { ...mergeOptions, endAfter: true }));
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-agy", status: "started" }), { timeout: 10_000 });
  completeTurn();
  await vi.waitFor(() => expect(hub.mergeOwner(root, "main")).toBeUndefined(), { timeout: 10_000 });
  expect(onMergeFinished).toHaveBeenCalled();
  expect(onMergeFinished).not.toHaveBeenCalledWith("agy", "agy-merge", expect.objectContaining({ state: "merged" }));
  expect(endMergedConversation).not.toHaveBeenCalled();
}, 30_000);

test("片付けた（消えた）ワークツリーの agy の会話は、本体で開き直して記録も本体へ直す", async () => {
  const { root } = await fixture();
  const gone = join(root, ".claude", "worktrees", "gone");
  const { metadataStore, messages, submit, openSession } = agyMergeHub(gone);
  submit("続けて", "rpc-normal", "normal");
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-normal", status: "started" }), { timeout: 10_000 });
  expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ session: "agy", cwd: root }));
  expect(metadataStore.get("agy")?.cwd).toBe(root);
}, 30_000);

test("予約に回った agy の取り込みは、先の取り込みが終わってから最新の依頼文で届く", async () => {
  const { root, one, two } = await fixture();
  const inject = vi.fn(async (_text: string, _session: string) => {});
  const { hub, metadataStore, messages, client, submit, completeTurn, startTurn, onMergeFinished } =
    agyMergeHub(two.sourcePath, { chatInjector: inject });
  metadataStore.put({ name: "one", cwd: one.sourcePath, createdAt: 0, providerSessionId: "thread-one" });
  const first = mergePrompt(one, mergeOptions);
  hub.handleClientMessage(client, JSON.stringify({ type: "chat_send", id: "rpc-one", session: "one", clientMessageId: "one-id", text: first }));
  await vi.waitFor(() => expect(inject).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  submit(mergePrompt(two, mergeOptions));
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-agy", status: "started" }), { timeout: 10_000 });
  expect(startTurn).not.toHaveBeenCalled();

  const start = Date.now();
  hub.handleRelayMessage({ type: "session_processing", session: "one", state: "active", event: "UserPromptSubmit",
    atMs: start + 10, promptDigest: utteranceDigest(first) });
  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", one.branch);
  hub.handleRelayMessage({ type: "session_processing", session: "one", state: "done", event: "Stop", atMs: start + 11 });
  await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const delivered = startTurn.mock.calls[0]![0].text;
  expect(parseMergeIntent(delivered)).toMatchObject({ sourceHead: two.sourceHead, targetHead: git(root, "rev-parse", "HEAD") });

  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", two.branch);
  completeTurn();
  await vi.waitFor(() => expect(onMergeFinished).toHaveBeenCalledWith("agy", "agy-merge", expect.objectContaining({ state: "merged" })), { timeout: 10_000 });
}, 30_000);

test("agy のターンを始められなかった取り込みは押さえを外す", async () => {
  const { root, one } = await fixture();
  const { hub, messages, submit } = agyMergeHub(one.sourcePath, {}, async () => { throw new Error("agy acp process exited"); });
  submit(mergePrompt(one, mergeOptions));
  await vi.waitFor(() => expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-agy", status: "failed", error: "agy acp process exited" }), { timeout: 10_000 });
  expect(hub.mergeOwner(root, "main")).toBeUndefined();
}, 30_000);

test("agy の会話の取り込み中は、ほかの送信と id の無い取り込みの依頼を断る", async () => {
  const { one } = await fixture();
  const { hub, messages, client, submit, startTurn } = agyMergeHub(one.sourcePath);
  submit(mergePrompt(one, mergeOptions));
  await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  submit("ついでにこれも", "rpc-other", "other");
  expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-other", status: "failed", error: "merge_session_busy" });
  hub.handleClientMessage(client, JSON.stringify({ type: "agy_turn_submit", id: "rpc-no-id", session: "agy", text: "id なし" }));
  expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-no-id", status: "failed", error: "merge_session_busy" });
  expect(startTurn).toHaveBeenCalledTimes(1);
}, 30_000);

test("id の無い agy の送信は取り込みの依頼にしない", async () => {
  const { one } = await fixture();
  const { hub, messages, client, startTurn } = agyMergeHub(one.sourcePath);
  hub.handleClientMessage(client, JSON.stringify({ type: "agy_turn_submit", id: "rpc-no-id", session: "agy", text: mergePrompt(one, mergeOptions) }));
  expect(messages).toContainEqual({ type: "agy_turn_result", id: "rpc-no-id", status: "failed", error: "merge_invalid_request" });
  expect(startTurn).not.toHaveBeenCalled();
}, 30_000);

test("取り込み後に会話を終える設定でも、取り込みの途中に届いた送信があれば終えずに届ける", async () => {
  const { root, worktrees, one } = await fixture();
  const endMergedConversation = vi.fn(async () => true);
  const { send, submit, awaitAccept, awaitHeld, active, stop, inject, onMergeFinished, messages } = mergeHub(worktrees, { endMergedConversation });
  const text = mergePrompt(one, { ...mergeOptions, endAfter: true });
  submit("one", text);
  await awaitAccept("rpc-one");
  active("one", text);
  // 依頼を届けた後（取り込みのターンの途中）に利用者が送った。
  send("chat_send", { id: "during", session: "one", clientMessageId: "during-id", text: "終わったらこれも見て" });
  await awaitHeld("one", "during-id");
  git(root, "merge", "--no-ff", "--no-overwrite-ignore", "-m", "merge", one.branch);
  expect(inject.mock.calls.map(([body]) => body)).toEqual([text]);
  stop("one");
  await vi.waitFor(() => expect(inject.mock.calls.map(([body]) => body)).toEqual([text, "終わったらこれも見て"]), { timeout: 10_000 });
  expect(onMergeFinished).toHaveBeenCalledWith("one", "one-id", expect.objectContaining({ state: "merged" }));
  expect(endMergedConversation).not.toHaveBeenCalled();
  await awaitAccept("during");
  expect(messages).not.toContainEqual(expect.objectContaining({ id: "during", status: "failed" }));
}, 30_000);
