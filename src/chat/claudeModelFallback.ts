/** 会話全体で一時的に使うモデル。応答単位の再試行とは区別する。 */
export interface ClaudeModelFallback {
  from: string;
  to: string;
}

export interface ClaudeModelCommand {
  uuid: string;
  args: string;
}

function modelId(value: unknown): string | null {
  return typeof value === "string" && value.length <= 128 &&
    /^claude-(?:[a-z0-9]+-)*\d+(?:-[a-z0-9]+)*(?:\[1m\])?$/i.test(value)
    ? value : null;
}

/** Claude Code 2.1.332 の transcript に記録される会話単位の切替。 */
export function sessionModelFallback(record: Record<string, unknown>): ClaudeModelFallback | undefined {
  if (record["type"] !== "system" || record["subtype"] !== "model_refusal_fallback" ||
    record["scope"] !== "session" || record["direction"] !== "retry" || record["trigger"] !== "refusal" ||
    record["neutralizedByFork"] === true || record["isSidechain"] === true) return undefined;
  const from = modelId(record["originalModel"]);
  const to = modelId(record["fallbackModel"]);
  return from !== null && to !== null && from !== to ? { from, to } : undefined;
}

export function modelCommandInvocation(record: Record<string, unknown>, body: string): ClaudeModelCommand | null {
  const uuid = record["uuid"];
  if (typeof uuid !== "string" || !body.startsWith("<command-name>/model</command-name>")) return null;
  const args = /<command-args>([^<]*)<\/command-args>$/.exec(body.trimEnd());
  return { uuid, args: args?.[1]?.trim() ?? "" };
}

/**
 * 選択を完了した /model の出力を取り出す。待機中は user、実行中は system/local_command
 * として書かれ、出力行の parentUuid は起動行の uuid を指す（2.1.322 実測）。
 * 選択画面を閉じたときの Kept model as や、表示だけの Current model: は確定ではない。
 */
export function confirmedModelSelection(
  record: Record<string, unknown>, body: string, invocation: ClaudeModelCommand | null,
): { model: string | null } | null {
  const commandRun = record["commandRun"] as { command?: unknown; args?: unknown } | undefined;
  const structured = record["type"] === "system" && commandRun?.command === "model";
  if (!structured && (invocation === null || record["parentUuid"] !== invocation.uuid)) return null;
  const stdout = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(body);
  if (stdout === null) return null;
  const detail = stdout[1]!.replace(/\u001b\[[0-9;]*m/g, "").trim();
  const confirmed = /^Set model to ([^\n]+?)(?: (?:for this session only|and saved as your default for new sessions)(?:[\s.·,][\s\S]*)?)?$/.exec(detail);
  if (confirmed === null) return null;
  const label = confirmed[1]!.replace(/^`([^`]+)`$/, "$1").replace(/ \(default\)$/, "");
  const named = /^(Opus|Sonnet|Haiku|Fable|Mythos) (\d{1,2}(?:\.\d{1,2})?)( \(1M\))?$/.exec(label);
  const args = structured ? commandRun?.args : invocation?.args;
  const model = modelId(label) ?? modelId(args) ??
    (named === null ? null : `claude-${named[1]!.toLowerCase()}-${named[2]!.replaceAll(".", "-")}${named[3] ? "[1m]" : ""}`);
  return { model };
}
