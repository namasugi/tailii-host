export type CodexConfirmedPermissions =
  | { state: "unconfirmed" | "disconnected" }
  | {
      state: "confirmed";
      approvalPolicy?: "untrusted" | "on-request" | "never" | "granular";
      approvalsReviewer?: "user" | "auto_review" | "guardian_subagent";
      sandboxType?: "readOnly" | "workspaceWrite" | "dangerFullAccess" | "externalSandbox";
      profileKind?: "builtin" | "custom" | "tailiiStorageProtection";
      profileName?: string;
    };

export const CODEX_STORAGE_PROFILE_PREFIX = "tailii_bot_storage_";
const approvalPolicies = ["untrusted", "on-request", "never", "granular"] as const;
const approvalsReviewers = ["user", "auto_review", "guardian_subagent"] as const;
const sandboxTypes = ["readOnly", "workspaceWrite", "dangerFullAccess", "externalSandbox"] as const;
const builtinProfiles = [":read-only", ":workspace", ":danger-full-access"] as const;
const MAX_PROFILE_NAME_LENGTH = 80;

function oneOf<T extends string>(value: unknown, options: readonly T[]): T | undefined {
  return options.find((option) => option === value);
}

export function codexPermissionRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function profileNameForDisplay(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(value) || value.trim() !== value) return undefined;
  // パスの可能性がある文字列や、生成した保護プロファイルの ID は公開しない。
  if (value.includes("/") || value.includes("\\") || value.startsWith(CODEX_STORAGE_PROFILE_PREFIX)) return undefined;
  const characters = Array.from(value);
  return characters.length <= MAX_PROFILE_NAME_LENGTH ? value : characters.slice(0, MAX_PROFILE_NAME_LENGTH - 1).join("") + "…";
}

function confirmedFields(
  raw: Record<string, unknown> | undefined,
  sandbox: unknown,
  approval: unknown,
  profile: { profileKind?: "builtin" | "custom" | "tailiiStorageProtection"; profileName?: string },
): CodexConfirmedPermissions {
  const approvalPolicy = oneOf(approval, approvalPolicies);
  const approvalsReviewer = oneOf(raw?.["approvalsReviewer"], approvalsReviewers);
  const sandboxType = oneOf(sandbox, sandboxTypes);
  if (approvalPolicy === undefined && approvalsReviewer === undefined && sandboxType === undefined &&
      profile.profileKind === undefined) return { state: "unconfirmed" };
  return {
    state: "confirmed",
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
    ...(approvalsReviewer === undefined ? {} : { approvalsReviewer }),
    ...(sandboxType === undefined ? {} : { sandboxType }),
    ...profile,
  };
}

/** App Server スレッド応答・設定通知から表示可能な欄だけ取り出す。 */
export function appServerConfirmedPermissions(
  value: unknown, sandboxKey: "sandbox" | "sandboxPolicy",
): CodexConfirmedPermissions {
  const raw = codexPermissionRecord(value);
  const approval = raw?.["approvalPolicy"];
  const granular = codexPermissionRecord(codexPermissionRecord(approval)?.["granular"]);
  const sandbox = codexPermissionRecord(raw?.[sandboxKey])?.["type"];
  const activeProfile = raw?.["activePermissionProfile"];
  const id = codexPermissionRecord(activeProfile)?.["id"];
  const name = profileNameForDisplay(id);
  return confirmedFields(
    raw, sandbox, granular === undefined ? approval : "granular",
    typeof id === "string" && id.startsWith(CODEX_STORAGE_PROFILE_PREFIX) ? { profileKind: "tailiiStorageProtection" }
      : activeProfile == null ? {}
        : name === undefined ? { profileKind: "custom" }
          : { profileKind: oneOf(name, builtinProfiles) === undefined ? "custom" : "builtin", profileName: name },
  );
}

/** ワイヤー値も独立した欄で検査し、未知の値・生のオブジェクトは採用しない。 */
export function decodeCodexConfirmedPermissions(raw: Record<string, unknown>): CodexConfirmedPermissions | null {
  const state = raw["state"];
  if (state === "unconfirmed" || state === "disconnected") return { state };
  if (state !== "confirmed") return null;
  const kind = raw["profileKind"];
  const name = profileNameForDisplay(raw["profileName"]);
  return confirmedFields(
    raw, raw["sandboxType"], raw["approvalPolicy"],
    kind === "tailiiStorageProtection" ? { profileKind: kind }
      : kind === "custom" ? { profileKind: kind,
          ...(name !== undefined && oneOf(name, builtinProfiles) === undefined ? { profileName: name } : {}) }
        : kind === "builtin" && name !== undefined && oneOf(name, builtinProfiles) !== undefined
          ? { profileKind: kind, profileName: name } : {},
  );
}
