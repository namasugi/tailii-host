import { existsSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isConversationId } from "../sessions/claudeSessionStore.js";
import { ensureDirectory0700 } from "../shared/paths.js";

const markerDirectory = (root: string): string => join(root, ".deleted-conversations");

/** 会話ログを消した直後に記録する。hub が切れていても次の周期で写しを消せる。 */
export function markReviewCardsCleanup(root: string, conversationId: string): void {
  if (!isConversationId(conversationId)) throw new Error("Invalid conversation ID");
  const directory = markerDirectory(root);
  ensureDirectory0700(directory);
  try {
    writeFileSync(join(directory, conversationId), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function hasReviewCardsCleanup(root: string, conversationId: string): boolean {
  return isConversationId(conversationId) && existsSync(join(markerDirectory(root), conversationId));
}

export async function pendingReviewCardsCleanups(root: string): Promise<string[]> {
  try {
    return (await readdir(markerDirectory(root))).filter(isConversationId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function clearReviewCardsCleanup(root: string, conversationId: string): Promise<void> {
  if (isConversationId(conversationId)) {
    await rm(join(markerDirectory(root), conversationId), { force: true });
  }
}
