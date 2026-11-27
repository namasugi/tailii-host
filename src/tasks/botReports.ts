import { tailiiBotScopeKinds } from "../tailiiBot/store.js";
import type { BotRunResult } from "./botRun.js";
import { readReport } from "./reviews.js";
import { TASK_KINDS, TASK_PRIORITIES } from "./types.js";

type Schema = Record<string, unknown>;

// Codex の strict な出力では、すべてのオブジェクトに必須のキーを明示する。
const object = (properties: Record<string, Schema>): Schema => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const array = (items: Schema): Schema => ({ type: "array", items });
const choice = (values: readonly string[]): Schema => ({ type: "string", enum: values });
const optional = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const string = { type: "string" };
const boolean = { type: "boolean" };

const scope = { anyOf: [
  object({ kind: choice(["main"]) }),
  object({ kind: choice(tailiiBotScopeKinds.filter((kind) => kind !== "main")), id: string }),
] };
const memory = array(object({
  scope, text: string, source: choice(["user", "bot"]), derivedFrom: array(string), durable: boolean, global: boolean,
}));
const rules = array(object({ scope, text: string, scene: choice(["always", "chat", "review", "scheduled"]) }));
const conflicts = array(object({ upperId: string, lowerId: string }));

export const botReportSchemas = {
  review: object({
    reviews: array(object({ id: string, verdict: choice(["pass", "redo", "ask"]), note: string })),
    memory, rules, conflicts,
  }),
  scheduled: object({
    message: string, memory, rules, conflicts,
    proposals: array(object({
      key: string, cwd: optional(string), title: string, prompt: string, after: array(string),
      priority: choice(TASK_PRIORITIES), kind: optional(choice(TASK_KINDS)),
    })),
    mission: optional(object({ name: string, purpose: string })),
  }),
  closed: object({ memory, rules }),
  weekly: object({ memory, conflicts, merges: array(object({ scope, text: string, itemIds: array(string) })) }),
};

export function readBotReport<T>(result: Extract<BotRunResult, { kind: "success" }>,
  matches: (value: unknown) => value is T): T | undefined {
  return matches(result.structured) ? result.structured : readReport(result.text, matches);
}
