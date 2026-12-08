// agyEvents.ts
// agy ACP の `session/update` 通知および `session/new` / `session/load` / `session/prompt` 応答を
// Tailii 側が扱いやすい正規化イベント・構造体へ写像する純粋関数群。

export interface AgyMessageEvent {
  type: "message";
  role: "user" | "assistant";
  text: string;
}

export interface AgyToolLocation {
  path: string;
}

export interface AgyPermissionDiff {
  path: string;
  oldText?: string;
  newText?: string;
}

export interface AgyToolEvent {
  type: "tool";
  toolCallId: string;
  kind: string;
  title: string;
  status: string;
  name?: string;
  input?: unknown;
  output?: string;
  /** コマンドの終了コード（`rawOutput.exit_code`。execute の完了で付く）。 */
  exitCode?: number;
  locations: AgyToolLocation[];
  diffs?: AgyPermissionDiff[];
}

export interface AgyQuestionOption {
  label: string;
  recommended: boolean;
}

export interface AgyQuestion {
  question: string;
  options: AgyQuestionOption[];
  multiSelect: boolean;
}

export interface AgyQuestionEvent {
  type: "question";
  toolCallId: string;
  questions: AgyQuestion[];
}

export interface AgyTitleEvent {
  type: "title";
  title: string;
}

export interface AgyConfigChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AgyConfigOptionGroup {
  currentValue: string | null;
  options: AgyConfigChoice[];
}

export interface AgyModelCatalogEntry {
  modelId: string;
  name: string;
}

export interface AgyConfigState {
  model: AgyConfigOptionGroup | null;
  thoughtLevel: AgyConfigOptionGroup | null;
  mode: AgyConfigOptionGroup | null;
  /** models.currentModelId（思考レベル込みのモデル ID）。 */
  currentModelId: string | null;
  /** models.availableModels（思考レベル込みのモデル一覧）。 */
  availableModels: AgyModelCatalogEntry[];
  /** `configOptions` 配列を丸ごと受け取ったか（`thought_level` 欠落 = 工数なしのモデルと区別するため）。 */
  hasConfigOptions?: boolean;
}

/** 工数の標準順（速い → 賢い）。 */
export const AGY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * モデルごとの対応工数（`thought_level`）を返す。
 * いま選んでいるモデルは `configOptions` の `thought_level` を正とし、その他のモデルは
 * `models.availableModels` の `<modelId>-<effort>` 群から導く。
 */
export function deriveAgyModelSupportedEfforts(config: AgyConfigState, modelId: string): string[] {
  if (modelId.length === 0) return [];
  if (config.model?.currentValue === modelId) {
    if (config.thoughtLevel !== null && config.thoughtLevel.options.length > 0) {
      const seen = new Set<string>();
      const ordered: string[] = [];
      for (const opt of config.thoughtLevel.options) {
        if (opt.value.length > 0 && !seen.has(opt.value)) {
          seen.add(opt.value);
          ordered.push(opt.value);
        }
      }
      if (ordered.length > 0) return ordered;
    }
    if (config.hasConfigOptions === true && config.thoughtLevel === null) {
      return [];
    }
  }
  const prefix = `${modelId}-`;
  const found = new Set<string>();
  for (const entry of config.availableModels) {
    if (!entry.modelId.startsWith(prefix)) continue;
    const suffix = entry.modelId.slice(prefix.length);
    if ((AGY_EFFORT_ORDER as readonly string[]).includes(suffix)) {
      found.add(suffix);
    }
  }
  if (found.size < 2) return [];
  return AGY_EFFORT_ORDER.filter((level) => found.has(level));
}

export interface AgyConfigEvent extends AgyConfigState {
  type: "config";
}

export interface AgySlashCommand {
  name: string;
  description: string;
}

export interface AgyCommandsEvent {
  type: "commands";
  commands: AgySlashCommand[];
}

export interface AgyUsageUpdateEvent {
  type: "usage";
  used: number | null;
  size: number | null;
}

export interface AgyUnknownEvent {
  type: "unknown";
  sessionUpdate: string;
  raw: Record<string, unknown>;
}

export type AgyEvent =
  | AgyMessageEvent
  | AgyToolEvent
  | AgyQuestionEvent
  | AgyTitleEvent
  | AgyConfigEvent
  | AgyCommandsEvent
  | AgyUsageUpdateEvent
  | AgyUnknownEvent;

export interface AgyTierInfo {
  id: string;
  name: string;
  upgradeUri?: string;
}

export interface AgySessionMetadata {
  sessionId: string;
  config: AgyConfigState;
  tier: AgyTierInfo | null;
}

export interface AgyUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

export interface AgyPromptResult {
  stopReason: string;
  usage: AgyUsage | null;
}

const RECOMMENDED_PREFIX = "(Recommended) ";

/**
 * 選択肢文字列の先頭にある `(Recommended) ` を取り除き、`recommended: true` の印に変える。
 */
export function normalizeQuestionOption(rawOption: string): AgyQuestionOption {
  if (rawOption.startsWith(RECOMMENDED_PREFIX)) {
    return {
      label: rawOption.slice(RECOMMENDED_PREFIX.length),
      recommended: true,
    };
  }
  return {
    label: rawOption,
    recommended: false,
  };
}

/**
 * `ask_question` ツールの input / args から設問一覧を抽出する。
 */
export function extractAgyQuestions(input: unknown): AgyQuestion[] {
  const record = asRecord(input);
  if (!record) return [];
  const rawQuestions = record["questions"];
  if (!Array.isArray(rawQuestions)) return [];

  const questions: AgyQuestion[] = [];
  for (const item of rawQuestions) {
    const q = asRecord(item);
    if (!q) continue;
    const questionText = q["question"];
    if (typeof questionText !== "string" || questionText.length === 0) continue;

    const rawOptions = Array.isArray(q["options"]) ? q["options"] : [];
    const options: AgyQuestionOption[] = [];
    for (const opt of rawOptions) {
      if (typeof opt === "string") {
        options.push(normalizeQuestionOption(opt));
      }
    }

    // camelCase と snake_case の重複キーは camelCase を優先して読む。
    const multiSelect = pickBoolean(q, "multiSelect", "isMultiSelect", "is_multi_select") ?? false;
    questions.push({
      question: questionText,
      options,
      multiSelect,
    });
  }
  return questions;
}

/**
 * `session/new` / `session/load` の応答や `config_option_update` / `current_mode_update` から
 * model / thought_level / mode の設定状態を組み立てる。
 */
export function normalizeAgyConfig(source: unknown): AgyConfigState {
  const record = asRecord(source);
  if (!record) {
    return {
      model: null,
      thoughtLevel: null,
      mode: null,
      currentModelId: null,
      availableModels: [],
    };
  }

  let model: AgyConfigOptionGroup | null = null;
  let thoughtLevel: AgyConfigOptionGroup | null = null;
  let mode: AgyConfigOptionGroup | null = null;

  // 1. configOptions から読み取る（camelCase 優先）
  const rawConfigOptions = pickValue(record, "configOptions", "config_options");
  const hasConfigOptions = Array.isArray(rawConfigOptions);
  if (hasConfigOptions) {
    for (const item of rawConfigOptions) {
      const opt = asRecord(item);
      if (!opt) continue;
      const categoryOrId = pickString(opt, "category") ?? pickString(opt, "id");
      const currentValue = pickString(opt, "currentValue", "current_value");
      const choices = parseConfigChoices(opt["options"]);
      const group: AgyConfigOptionGroup = {
        currentValue,
        options: choices,
      };
      if (categoryOrId === "model") {
        model = group;
      } else if (categoryOrId === "thought_level" || categoryOrId === "thoughtLevel") {
        thoughtLevel = group;
      } else if (categoryOrId === "mode") {
        mode = group;
      }
    }
  }

  // 2. models から読み取る（availableModels / currentModelId の保持と、model 未設定時の補完）
  let currentModelId: string | null = null;
  const availableModels: AgyModelCatalogEntry[] = [];
  const modelsRecord = asRecord(record["models"]);
  if (modelsRecord) {
    currentModelId = pickString(modelsRecord, "currentModelId", "current_model_id");
    const rawAvailable = pickValue(modelsRecord, "availableModels", "available_models");
    if (Array.isArray(rawAvailable)) {
      for (const entry of rawAvailable) {
        const m = asRecord(entry);
        if (!m) continue;
        const modelId = pickString(m, "modelId", "model_id", "id");
        const name = pickString(m, "name") ?? modelId;
        if (modelId !== null && name !== null) {
          availableModels.push({ modelId, name });
        }
      }
    }
    if (model === null && (currentModelId !== null || availableModels.length > 0)) {
      model = {
        currentValue: currentModelId,
        options: availableModels.map((m) => ({ value: m.modelId, name: m.name })),
      };
    }
  }

  // 3. modes から読み取る（configOptions に mode が無い場合の補完）
  const modesRecord = asRecord(record["modes"]);
  if (modesRecord) {
    const currentModeId = pickString(modesRecord, "currentModeId", "current_mode_id");
    const rawModes = pickValue(modesRecord, "availableModes", "available_modes");
    const modeChoices: AgyConfigChoice[] = [];
    if (Array.isArray(rawModes)) {
      for (const entry of rawModes) {
        const m = asRecord(entry);
        if (!m) continue;
        const id = pickString(m, "id", "value");
        const name = pickString(m, "name") ?? id;
        const description = pickString(m, "description") ?? undefined;
        if (id !== null && name !== null) {
          const choice: AgyConfigChoice = { value: id, name };
          if (description !== undefined) choice.description = description;
          modeChoices.push(choice);
        }
      }
    }
    if (mode === null && (currentModeId !== null || modeChoices.length > 0)) {
      mode = {
        currentValue: currentModeId,
        options: modeChoices,
      };
    } else if (mode !== null && mode.currentValue === null && currentModeId !== null) {
      mode = { ...mode, currentValue: currentModeId };
    }
  }

  // 4. current_mode_update のような直下の currentModeId
  const directModeId = pickString(record, "currentModeId", "current_mode_id");
  if (directModeId !== null) {
    if (mode === null) {
      mode = { currentValue: directModeId, options: [] };
    } else {
      mode = { ...mode, currentValue: directModeId };
    }
  }

  return {
    model,
    thoughtLevel,
    mode,
    currentModelId,
    availableModels,
    ...(hasConfigOptions ? { hasConfigOptions: true } : {}),
  };
}

/**
 * `tool_call` / `tool_call_update` オブジェクトを `AgyToolEvent` に正規化する。
 */
export function normalizeAgyToolCall(raw: unknown): AgyToolEvent | null {
  const record = asRecord(raw);
  if (!record) return null;

  const toolCallId = pickString(record, "toolCallId", "tool_call_id");
  if (toolCallId === null) return null;

  const kind = pickString(record, "kind") ?? "other";
  const title = pickString(record, "title") ?? "";
  const status = pickString(record, "status") ?? "in_progress";
  const name = pickString(record, "name") ?? undefined;

  const rawInput = pickValue(record, "rawInput", "raw_input");
  const input = rawInput !== undefined ? rawInput : record["args"];

  const rawOutput = asRecord(pickValue(record, "rawOutput", "raw_output"));
  const outputText = rawOutput ? pickString(rawOutput, "output") : null;
  const exitCode = rawOutput ? pickNumber(rawOutput, "exitCode", "exit_code") : null;

  const locations = parseLocations(record["locations"]);
  const diffs = parseToolDiffs(record["content"]);

  const event: AgyToolEvent = {
    type: "tool",
    toolCallId,
    kind,
    title,
    status,
    locations,
  };
  if (name !== undefined) event.name = name;
  if (input !== undefined) event.input = input;
  if (outputText !== null) event.output = outputText;
  if (exitCode !== null && Number.isSafeInteger(exitCode)) event.exitCode = exitCode;
  if (diffs.length > 0) event.diffs = diffs;
  return event;
}

/**
 * `session/update` の params（または update オブジェクト単体 / JSON-RPC 通知全体）を
 * 正規化イベントの配列に変換する。
 * `ask_question` の `tool_call` は `tool` イベントに加えて `question` イベントも返す。
 */
export function normalizeSessionUpdate(paramsOrUpdate: unknown): AgyEvent[] {
  const update = unwrapUpdateObject(paramsOrUpdate);
  if (!update) return [];

  const sessionUpdate = pickString(update, "sessionUpdate", "session_update");
  if (sessionUpdate === null) return [];

  switch (sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk": {
      const role = sessionUpdate === "user_message_chunk" ? "user" : "assistant";
      const content = asRecord(update["content"]);
      const text = content ? pickStringAllowEmpty(content, "text") : null;
      if (text === null) return [];
      return [{ type: "message", role, text }];
    }

    case "tool_call":
    case "tool_call_update": {
      const toolEvent = normalizeAgyToolCall(update);
      if (!toolEvent) return [];
      const events: AgyEvent[] = [toolEvent];
      // ask_question は未完了（in_progress / pending）の初回 tool_call のときだけ設問イベントを出す。
      // session/load の再送で届く終了済み（failed / completed）の ask_question は設問として出さない。
      if (
        sessionUpdate === "tool_call" &&
        toolEvent.name === "ask_question" &&
        (toolEvent.status === "in_progress" || toolEvent.status === "pending")
      ) {
        const questions = extractAgyQuestions(toolEvent.input ?? update["args"]);
        if (questions.length > 0) {
          events.push({
            type: "question",
            toolCallId: toolEvent.toolCallId,
            questions,
          });
        }
      }
      return events;
    }

    case "session_info_update": {
      const title = pickString(update, "title");
      if (title === null) return [];
      return [{ type: "title", title }];
    }

    case "config_option_update":
    case "current_mode_update": {
      const config = normalizeAgyConfig(update);
      return [{ type: "config", ...config }];
    }

    case "available_commands_update": {
      const rawCommands = pickValue(update, "availableCommands", "available_commands");
      const commands: AgySlashCommand[] = [];
      if (Array.isArray(rawCommands)) {
        for (const item of rawCommands) {
          const cmd = asRecord(item);
          if (!cmd) continue;
          const name = pickString(cmd, "name");
          if (name === null) continue;
          const description = pickStringAllowEmpty(cmd, "description") ?? "";
          commands.push({ name, description });
        }
      }
      return [{ type: "commands", commands }];
    }

    case "usage_update": {
      const used = pickNumber(update, "used");
      const size = pickNumber(update, "size");
      if (used === null && size === null) return [];
      return [
        {
          type: "usage",
          used,
          size,
        },
      ];
    }

    default:
      return [
        {
          type: "unknown",
          sessionUpdate,
          raw: update,
        },
      ];
  }
}

/**
 * `session/new` または `session/load` の result 応答を正規化する。
 */
export function normalizeSessionResponse(result: unknown): AgySessionMetadata {
  const record = asRecord(result);
  const sessionId = (record ? pickString(record, "sessionId", "session_id") : null) ?? "";
  const config = normalizeAgyConfig(record);
  const tier = extractTierInfo(record);
  return {
    sessionId,
    config,
    tier,
  };
}

/**
 * `session/prompt` の result 応答（stopReason / usage）を正規化する。
 */
export function normalizePromptResult(result: unknown): AgyPromptResult {
  const record = asRecord(result);
  const stopReason = (record ? pickString(record, "stopReason", "stop_reason") : null) ?? "end_turn";
  const rawUsage = record ? asRecord(record["usage"]) : null;
  if (!rawUsage) {
    return { stopReason, usage: null };
  }
  return {
    stopReason,
    usage: {
      inputTokens: pickNumber(rawUsage, "inputTokens", "input_tokens") ?? 0,
      outputTokens: pickNumber(rawUsage, "outputTokens", "output_tokens") ?? 0,
      cachedReadTokens: pickNumber(rawUsage, "cachedReadTokens", "cached_read_tokens") ?? 0,
      cachedWriteTokens: pickNumber(rawUsage, "cachedWriteTokens", "cached_write_tokens") ?? 0,
      thoughtTokens: pickNumber(rawUsage, "thoughtTokens", "thought_tokens") ?? 0,
      totalTokens: pickNumber(rawUsage, "totalTokens", "total_tokens") ?? 0,
    },
  };
}

function extractTierInfo(record: Record<string, unknown> | null): AgyTierInfo | null {
  if (!record) return null;
  const meta = asRecord(record["_meta"]);
  const agy = meta ? asRecord(meta["antigravity"]) : null;
  const tier = agy ? asRecord(agy["tier"]) : null;
  if (!tier) return null;
  const id = pickString(tier, "id");
  const name = pickString(tier, "name");
  if (id === null || name === null) return null;
  const upgradeUri = pickString(tier, "upgradeUri", "upgrade_uri") ?? undefined;
  const info: AgyTierInfo = { id, name };
  if (upgradeUri !== undefined) info.upgradeUri = upgradeUri;
  return info;
}

function unwrapUpdateObject(input: unknown): Record<string, unknown> | null {
  const record = asRecord(input);
  if (!record) return null;
  if (typeof record["sessionUpdate"] === "string" || typeof record["session_update"] === "string") {
    return record;
  }
  const nestedUpdate = asRecord(record["update"]);
  if (nestedUpdate) return nestedUpdate;
  const params = asRecord(record["params"]);
  if (params) {
    const paramsUpdate = asRecord(params["update"]);
    if (paramsUpdate) return paramsUpdate;
  }
  return null;
}

function parseConfigChoices(rawOptions: unknown): AgyConfigChoice[] {
  if (!Array.isArray(rawOptions)) return [];
  const choices: AgyConfigChoice[] = [];
  for (const item of rawOptions) {
    const opt = asRecord(item);
    if (!opt) continue;
    const value = pickString(opt, "value", "id");
    const name = pickString(opt, "name") ?? value;
    const description = pickString(opt, "description") ?? undefined;
    if (value !== null && name !== null) {
      const choice: AgyConfigChoice = { value, name };
      if (description !== undefined) choice.description = description;
      choices.push(choice);
    }
  }
  return choices;
}

function parseLocations(rawLocations: unknown): AgyToolLocation[] {
  if (!Array.isArray(rawLocations)) return [];
  const locations: AgyToolLocation[] = [];
  for (const item of rawLocations) {
    const loc = asRecord(item);
    if (!loc) continue;
    const locPath = pickString(loc, "path");
    if (locPath !== null) {
      locations.push({ path: locPath });
    }
  }
  return locations;
}

function parseToolDiffs(rawContent: unknown): AgyPermissionDiff[] {
  if (!Array.isArray(rawContent)) return [];
  const diffs: AgyPermissionDiff[] = [];
  for (const item of rawContent) {
    const entry = asRecord(item);
    if (!entry || entry["type"] !== "diff") continue;
    const diffPath = pickString(entry, "path");
    if (diffPath === null) continue;
    const oldText = pickStringAllowEmpty(entry, "oldText", "old_text");
    const newText = pickStringAllowEmpty(entry, "newText", "new_text");
    const diff: AgyPermissionDiff = { path: diffPath };
    if (oldText !== null) diff.oldText = oldText;
    if (newText !== null) diff.newText = newText;
    diffs.push(diff);
  }
  return diffs;
}

function pickValue(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

function pickStringAllowEmpty(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return null;
}

function pickBoolean(record: Record<string, unknown>, ...keys: string[]): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") {
      return value;
    }
  }
  return null;
}

function pickNumber(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
