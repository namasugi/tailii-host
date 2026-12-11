import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import {
  classifySubmitFrame, inputBoxResidueText, planApprovalDialogVisible, screenAllowsDraftStash,
  screenDialogInputBlocked, screenShowsApprovalDialog, screenShowsDraftBlockedDialog,
  screenShowsPersonOnlyApproval, settleSubmitVerdict, TmuxSessionManager,
} from "../src/backend/tmux.js";
import type { SessionBackend } from "../src/backend/sessionBackend.js";
import type { HandlerContext } from "../src/engine/context.js";
import { modeHandlers } from "../src/engine/handlers/mode.js";
import { injectQuestionAnswers, isQuestionDialogFrame, questionDialogVisible } from "../src/hub/questionInjection.js";
import type { ControlMessage } from "../src/protocol.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok } from "./helpers.js";

function pane(name: string): string {
  return readFileSync(new URL(`./fixtures/pane/${name}.ansi`, import.meta.url), "utf8");
}

const draft = pane("question-draft-2.1.340");
const ready = pane("question-ready-2.1.340");

test.each(["question-draft-2.1.339", "question-draft-2.1.340", "question-multiple-draft-2.1.340",
  "question-context-draft-2.1.340", "question-multiselect-draft-2.1.340",
  "question-draft-narrow-40x14-2.1.340"])("%s is a blocked dialog with a stash shortcut", (name) => {
  const screen = pane(name);
  expect(screenShowsDraftBlockedDialog(screen)).toBe(true);
  expect(screenAllowsDraftStash(screen)).toBe(true);
  expect(classifySubmitFrame(screen)).toBe("dialog");
  expect(inputBoxResidueText(screen)).toBe(name.includes("narrow") ? "second draftthird draft" : "leftover draft");
  expect(isQuestionDialogFrame(screen)).toBe(false);
});

test.each(["question-ready-2.1.337", "question-ready-2.1.340", "question-multiselect-ready-2.1.340",
  "question-multiselect-submit-2.1.340", "question-review-ready-2.1.340",
  "question-review-narrow-ready-40x14-2.1.340", "question-draft-queued-2.1.340"])("%s allows question answers", (name) => {
  expect(screenDialogInputBlocked(pane(name))).toBe(false);
  expect(isQuestionDialogFrame(pane(name))).toBe(true);
});

test.each(["bash", "write", "edit", "external", "mcp", "person-only", "plan"])(
  "%s approval is detected even when its draft hides the cursor",
  (kind) => {
    const blocked = pane(`approval-${kind}-draft-2.1.340`);
    const active = pane(`approval-${kind}-ready-2.1.340`);
    expect(screenShowsDraftBlockedDialog(blocked)).toBe(true);
    expect(screenDialogInputBlocked(active)).toBe(false);
    for (const screen of [blocked, active]) {
      expect(screenShowsApprovalDialog(screen)).toBe(kind !== "plan");
      expect(screenShowsPersonOnlyApproval(screen)).toBe(kind === "person-only");
      expect(planApprovalDialogVisible(screen)).toBe(kind === "plan");
    }
  },
);

test("a footer typed inside a composer is only draft text", () => {
  const frame = pane("question-draft-restored-2.1.340")
    .replace("leftover draft", "first line\n  Send or clear your message to answer · ctrl+s to stash");
  expect(screenDialogInputBlocked(frame)).toBe(false);
  expect(classifySubmitFrame(frame)).toBe("pending");
});

test.each([false, true])("tmux rejects draft-blocked chat before writing keys (cancel choice: %s)", async (cancelChoiceDialog) => {
  const runner = new MockTmuxRunner((args) => ok(args[0] === "capture-pane" ? draft : ""));
  const tmux = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
  await expect(tmux.sendTextSubmit("work", "ask this instead", { cancelChoiceDialog }))
    .rejects.toThrow("dialog_waiting_for_draft");
  expect(runner.recorded.some((args) => args[0] === "send-keys")).toBe(false);
});

test("tmux startup reports the draft blocker before the general launch guard", async () => {
  const runner = new MockTmuxRunner((args) => ok(args[0] === "capture-pane" ? draft : ""));
  const store = makeTempStore();
  store.put({ name: "work", cwd: "/tmp", createdAt: 1, claudeLaunchId: "launch-draft-test" });
  const tmux = new TmuxSessionManager({ runner: runner.runner, store, startupReadyTimeoutMs: 0 });
  await expect(tmux.sendTextSubmit("work", "ask this instead", { cancelChoiceDialog: true }))
    .rejects.toThrow("dialog_waiting_for_draft");
  expect(runner.recorded.some((args) => args[0] === "send-keys")).toBe(false);
});

function backend(frames: string[]) {
  const next = (): string => frames.length > 1 ? frames.shift()! : frames[0]!;
  const sendKeys = vi.fn(async () => {});
  const sessionManager = { capturePane: async () => next(), captureVisibleAnsi: async () => next(), sendKeys } as unknown as SessionBackend;
  const writer = { write: vi.fn() };
  let work: Promise<void> | undefined;
  const ctx = { sessionManager, writer, homeDir: makeTempDir("dialog-draft-action"), state: { negotiatedVersion: 2 },
    trackBackground: (promise: Promise<void>) => { work = promise; } } as unknown as HandlerContext;
  const act = async (action: "clear" | "stash" | "submit", text = "leftover draft", dialogWaiting = true) => {
    const message: Extract<ControlMessage, { type: "input_residue_action" }> = {
      type: "input_residue_action", id: "draft", v: 2, session: "work", action, text, dialogWaiting,
    };
    await modeHandlers.input_residue_action!(message, ctx);
    await work;
  };
  return { sessionManager, sendKeys, writer, ctx, act };
}

test("a draft action sends one Ctrl+S and only acknowledges a ready question", async () => {
  const state = backend([draft, ready]);
  await state.act("stash");
  expect(state.sendKeys.mock.calls).toEqual([["work", ["\u0013"], true]]);
  expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
});

test("a transient empty composer cannot confirm clear before approval is ready", async () => {
  const blocked = pane("approval-person-only-draft-2.1.340");
  const settling = pane("approval-person-only-settling-2.1.340");
  const approval = pane("approval-person-only-ready-2.1.340");
  const state = backend([blocked, settling, approval]);
  await state.act("clear");
  expect(state.sendKeys.mock.calls).toEqual([["work", ["\u0015"], true]]);
  expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
  const stuck = backend([blocked, settling]);
  await stuck.act("clear");
  expect(stuck.sendKeys).toHaveBeenCalledTimes(1);
  expect(stuck.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: "input_residue_unconfirmed" }));
});

test.each([40, 60, 80])("stash is refused when a previous draft occupies it (%s columns)", async (width) => {
  const screen = pane(`question-draft-stash-occupied-${width}x${width === 40 ? 14 : width === 60 ? 18 : 24}-2.1.340`);
  const state = backend([screen]);
  expect(screenShowsDraftBlockedDialog(screen)).toBe(true);
  await state.act("stash", inputBoxResidueText(screen));
  expect(state.sendKeys).not.toHaveBeenCalled();
  expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: "input_residue_stash_occupied" }));
});

test("changed draft and legacy submit are rejected before any key", async () => {
  const state = backend([draft]);
  await state.act("clear", "obsolete");
  await state.act("submit", "leftover draft", false);
  expect(state.sendKeys).not.toHaveBeenCalled();
  expect(state.writer.write).toHaveBeenNthCalledWith(1, expect.objectContaining({ ok: false, error: "input_residue_changed" }));
  expect(state.writer.write).toHaveBeenNthCalledWith(2, expect.objectContaining({ ok: false, error: "dialog_waiting_for_draft" }));
});

test("pane approval commands reject the blocked or settling frame", async () => {
  for (const screen of [draft, pane("approval-person-only-settling-2.1.340")]) {
    const state = backend([screen]);
    const action = { v: 2, session: "work", id: "reply" };
    await modeHandlers.pane_choice_send!({ ...action, type: "pane_choice_send", key: "1" }, state.ctx);
    await modeHandlers.pane_key_send!({ ...action, type: "pane_key_send", key: "Enter", dialogReady: true }, state.ctx);
    expect(state.writer.write).toHaveBeenCalledTimes(2);
    expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: "dialog_waiting_for_draft" }));
    expect(state.sendKeys).not.toHaveBeenCalled();
  }
});

test("a draft restored after ordinary send leaves submit unconfirmed, stopping retries", async () => {
  const restored = pane("question-draft-restored-after-submit-2.1.340");
  expect(classifySubmitFrame(restored)).toBe("pending");
  expect(await settleSubmitVerdict({ windowMs: 0, capture: async () => restored, stashWasPresent: true })).toBe("unknown");
});

test("question presence and injection refuse an outstanding or newly inserted draft", async () => {
  const questions = [{ question: "Choose a color?", header: "Color", multiSelect: false, options: [] }];
  const answers = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
  expect(await questionDialogVisible("work", backend([draft]).sessionManager)).toBe("waiting-for-draft");
  const race = backend([ready, draft]);
  await expect(injectQuestionAnswers(answers, "work", race.sessionManager, { questions, isCurrent: () => true }))
    .rejects.toThrow("dialog_waiting_for_draft");
  expect(race.sendKeys).not.toHaveBeenCalled();
});


test("guarded approval Enter checks the current selection", async () => {
  const state = backend([pane("approval-person-only-ready-2.1.340")]);
  await modeHandlers.pane_key_send!({
    v: 2, type: "pane_key_send", session: "work", id: "reply", key: "Enter", dialogReady: true, dialogSelected: "Yes",
  }, state.ctx);
  expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: "dialog_not_ready" }));
  expect(state.sendKeys).not.toHaveBeenCalled();
});

test("guarded MCP approval Enter checks the title across viewport changes", async () => {
  const cropped = pane("approval-mcp-40x14-2.1.345");
  const compact = pane("approval-mcp-33x10-2.1.345");
  const normal = pane("approval-mcp-100x28-2.1.345");
  const persist = "2:Yes, and don't ask again for this tool in this project";
  const persistPath = "2:Yes, and don't ask again for fixture — List Directory commands in /private/tmp/sample…";
  const deny = "2:No";
  const withSidebar = cropped.replace(/(❯ 2\. [^\n]+|tool in this project)/gu, "$1   │ +1 file");
  for (const [screen, dialogSelected, ok] of [
    [cropped, persist, true], [compact, persist, false],
    [compact, deny, true], [cropped, deny, false],
    [normal, persistPath, true], [withSidebar, persist, true],
  ] as const) {
    const state = backend([screen]);
    await modeHandlers.pane_key_send!({
      v: 2, type: "pane_key_send", session: "work", id: "reply", key: "Enter", dialogReady: true, dialogSelected,
    }, state.ctx);
    expect(state.writer.write).toHaveBeenLastCalledWith(expect.objectContaining({
      ok, error: ok ? null : "dialog_not_ready",
    }));
    if (ok) expect(state.sendKeys).toHaveBeenCalledExactlyOnceWith("work", ["Enter"]);
    else expect(state.sendKeys).not.toHaveBeenCalled();
  }
});

test.each([false, true])("modern single multiselect uses inline Submit (existing Red check: %s)", async (alreadyChecked) => {
  const active = pane("question-multiselect-ready-2.1.340");
  let frame = alreadyChecked ? active.replace("1. [ ]", "1. [✔]") : active;
  let row = 1;
  const sent: string[] = [];
  const sessionManager = {
    captureVisibleAnsi: async () => frame,
    sendKeys: async (_session: string, keys: string[]) => {
      sent.push(...keys);
      if (keys[0] === "Down") row += 1;
      if (keys[0] === "Space") frame = frame.replace(`${row}. [ ]`, `${row}. [✔]`);
      if (keys[0] === "Right") frame = pane("question-multiselect-submit-2.1.340");
      if (keys[0] === "Enter") frame = pane("question-draft-stashed-2.1.340");
    },
  } as unknown as SessionBackend;
  const questions = [{ question: "Which colors?", header: "Colors", multiSelect: true,
    options: ["Red", "Blue", "Green"].map((label) => ({ label, description: "" })) }];
  await injectQuestionAnswers([{ questionIndex: 0, selectedOptionIndexes: [0, 1], multiSelect: true }],
    "work", sessionManager, { questions, isCurrent: () => true });
  expect(sent).toEqual(alreadyChecked ? ["Down", "Space", "Right", "Enter"] : ["Space", "Down", "Space", "Right", "Enter"]);
});

test("modern review sends only the final submit key when the displayed answers match", async () => {
  const review = pane("question-review-narrow-ready-40x14-2.1.340");
  const questions = ["Color", "Size"].map((header, index) => ({ question: header, header, multiSelect: false,
    options: (index === 0 ? ["Red", "Blue"] : ["Small", "Large"]).map((label) => ({ label, description: "" })) }));
  const answers = [0, 1].map((index) => ({ questionIndex: index, selectedOptionIndexes: [index], multiSelect: false }));
  const state = backend([review, review, pane("question-draft-stashed-2.1.340")]);
  await injectQuestionAnswers(answers, "work", state.sessionManager, { questions, isCurrent: () => true });
  expect(state.sendKeys).toHaveBeenCalledOnce();
  expect(state.sendKeys).toHaveBeenCalledWith("work", ["1"], false, expect.any(Function));

  const mismatch = backend([review]);
  const changes = answers.map((answer) => ({ ...answer, selectedOptionIndexes: [1] }));
  await expect(injectQuestionAnswers(changes, "work", mismatch.sessionManager, { questions, isCurrent: () => true }))
    .rejects.toThrow("review does not match");
  expect(mismatch.sendKeys).not.toHaveBeenCalled();
});
