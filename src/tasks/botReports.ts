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

const tidy = array(object({
  candidateId: optional(string), kind: optional(choice(["duplicate", "mismatch"])), itemId: optional(string),
  peerId: optional(string), against: optional(choice(["persona", "settings"])), text: string,
}));
const conflicts = array(object({ upperId: string, lowerId: string }));

export function botReportSchema(job: "review" | "scheduled" | "closed" | "weekly" | "tidy", keys: string[]): Schema {
  const scope = choice(keys);
  const memory = array(object({
    scope, title: optional(string), text: string, source: choice(["user", "bot"]), derivedFrom: array(string), durable: boolean, global: boolean, pin: boolean,
  }));
  const pins = array(string);
  const rules = array(object({ scope, text: string, scene: choice(["always", "chat", "review", "scheduled"]) }));
  return {
    review: object({
      reviews: array(object({ id: string, verdict: choice(["pass", "redo", "ask"]), note: string })),
      memory, rules, conflicts, pins,
    }),
    scheduled: object({
      message: string, memory, rules, conflicts, pins,
      proposals: array(object({
        key: string, cwd: optional(string), title: string, prompt: string, after: array(string),
        priority: choice(TASK_PRIORITIES), kind: optional(choice(TASK_KINDS)),
      })),
      mission: optional(object({ name: string, purpose: string })),
    }),
    closed: object({ memory, rules, pins }),
    weekly: object({
      memory, conflicts, pins, merges: array(object({ scope, title: optional(string), text: string, itemIds: array(string) })),
      tidy,
    }),
    tidy: object({ tidy, conflicts }),
  }[job];
}

export function readBotReport<T>(result: Extract<BotRunResult, { kind: "success" }>,
  matches: (value: unknown) => value is T): T | undefined {
  return matches(result.structured) ? result.structured : readReport(result.text, matches);
}
