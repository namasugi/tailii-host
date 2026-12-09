import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensureDirectory0700 } from "../shared/paths.js";

export type CodexReasoningSummary = "auto" | "concise" | "detailed" | "none";
export type CodexAppliedReasoningSummary = CodexReasoningSummary | "inherit";

export function decodeCodexReasoningSummary(value: unknown): CodexReasoningSummary | undefined {
  return value === "auto" || value === "concise" || value === "detailed" || value === "none" ? value : undefined;
}

function decodeAppliedSummary(value: unknown): CodexAppliedReasoningSummary | undefined {
  return value === "inherit" ? value : decodeCodexReasoningSummary(value);
}

function key(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function threadDirectory(threadId: string): string {
  return join(homedir(), ".tailii", "host", "codex-reasoning-summary", key(threadId));
}

function markerPath(threadId: string, kind: "pending" | "accepted" | "turn", id: string): string {
  return join(threadDirectory(threadId), kind, key(id));
}

function remove(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function write(file: string, value: string): void {
  const temporary = `${file}.tmp-${randomUUID()}`;
  ensureDirectory0700(dirname(file));
  try {
    writeFileSync(temporary, value, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, file);
  } finally {
    remove(temporary);
  }
}

export function getCodexReasoningSummary(threadId: string): CodexReasoningSummary | undefined {
  try {
    const value = decodeCodexReasoningSummary(readFileSync(join(threadDirectory(threadId), "setting"), "utf8"));
    if (value === undefined) throw new Error("Invalid Codex reasoning summary setting");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Engines can change a setting while the hub is running. The hub reads the same file at submission. */
export function setCodexReasoningSummary(threadId: string, summary: CodexReasoningSummary): void {
  write(join(threadDirectory(threadId), "setting"), summary);
}

export function recordPendingCodexReasoningSummary(threadId: string, clientId: string, summary: CodexAppliedReasoningSummary): void {
  write(markerPath(threadId, "pending", clientId), summary);
}

function readReceipt(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function pendingCodexReasoningSummary(threadId: string, clientId: string): CodexAppliedReasoningSummary | undefined {
  return decodeAppliedSummary(readReceipt(markerPath(threadId, "pending", clientId)));
}

function acceptedReceipt(threadId: string, clientId: string): { turnId: string; summary: CodexAppliedReasoningSummary } | undefined {
  const stored = readReceipt(markerPath(threadId, "accepted", clientId));
  if (stored === undefined) return undefined;
  const boundary = stored.indexOf("\n");
  const summary = decodeAppliedSummary(stored.slice(0, boundary));
  const turnId = stored.slice(boundary + 1);
  return boundary > 0 && summary !== undefined && turnId.length > 0 ? { turnId, summary } : undefined;
}

export function acceptedCodexReasoningSummaryTurn(threadId: string, clientId: string): string | undefined {
  return acceptedReceipt(threadId, clientId)?.turnId;
}

export function clearPendingCodexReasoningSummary(threadId: string, clientId: string): void {
  remove(markerPath(threadId, "pending", clientId));
}

export function hasPendingCodexReasoningSummary(threadId: string): boolean {
  try {
    return readdirSync(join(threadDirectory(threadId), "pending")).some((entry) => /^[a-f0-9]{64}$/.test(entry));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function hasCodexReasoningSummaryReceipts(threadId: string): boolean {
  return existsSync(join(threadDirectory(threadId), "accepted")) || hasPendingCodexReasoningSummary(threadId);
}

export function hasPendingSuppressedCodexReasoningSummary(threadId: string): boolean {
  const directory = join(threadDirectory(threadId), "pending");
  try {
    return readdirSync(directory).some((entry) => /^[a-f0-9]{64}$/.test(entry) &&
      readReceipt(join(directory, entry)) === "none");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Bind a submission to its turn from the start response or the first user item.
 * Write the turn marker before removing the pending record so either lookup can recover after a restart.
 */
export function reconcileCodexReasoningSummaryTurn(threadId: string, turnId: string, clientId: string): void {
  const pending = pendingCodexReasoningSummary(threadId, clientId);
  const accepted = acceptedReceipt(threadId, clientId);
  const summary = pending ?? accepted?.summary;
  if (summary === undefined) return;
  if (summary === "none" && !isCodexReasoningSummarySuppressed(threadId, turnId)) write(markerPath(threadId, "turn", turnId), "");
  if (accepted === undefined) write(markerPath(threadId, "accepted", clientId), `${summary}\n${turnId}`);
  if (pending !== undefined) clearPendingCodexReasoningSummary(threadId, clientId);
}

export function isCodexReasoningSummarySuppressed(threadId: string, turnId: string): boolean {
  return existsSync(markerPath(threadId, "turn", turnId));
}
