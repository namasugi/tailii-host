import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { ReviewCardsError, type ReviewConversation } from "./types.js";

function canonicalDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function uniqueConversations(entries: readonly ReviewConversation[]): ReviewConversation[] {
  const conversations = new Map<string, ReviewConversation>();
  for (const entry of entries) {
    const previous = conversations.get(entry.conversationId);
    if (!previous || (entry.active !== false && previous.active === false)) {
      conversations.set(entry.conversationId, entry);
    }
  }
  return [...conversations.values()];
}

export function resolveConversation(
  conversations: readonly ReviewConversation[],
  input: { conversation?: string; environmentConversation?: string; codexThreadId?: string; cwd: string },
): ReviewConversation {
  const requested = input.conversation ?? input.environmentConversation;
  let matches: ReviewConversation[];
  if (requested !== undefined) {
    const names = conversations.filter((entry) => entry.conversation === requested);
    matches = uniqueConversations(names.length ? names : conversations.filter((entry) => entry.conversationId === requested));
  } else {
    const threadMatches = input.codexThreadId
      ? uniqueConversations(conversations.filter((entry) => entry.codexThreadId === input.codexThreadId))
      : [];
    if (threadMatches.length === 1) return threadMatches[0]!;

    const cwd = canonicalDirectory(input.cwd);
    matches = uniqueConversations(conversations.filter((entry) =>
      entry.active !== false && canonicalDirectory(entry.cwd) === cwd));
  }

  if (matches.length === 1) return matches[0]!;
  const candidates = [...new Set(matches.map((entry) => entry.conversation))].sort();
  throw new ReviewCardsError(
    "conversation_ambiguous",
    "確認カードを出す会話を決められません。",
    "--conversation で会話名か会話 ID を指定してください。",
    candidates,
  );
}
