import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeControlMessage } from "../src/protocol.js";
import { formatReviewResult } from "../src/reviewCards/result.js";
import { decodeReviewCliRequest } from "../src/hub/reviewCardsRelay.js";

const lines = readFileSync(new URL("../protocol/review-cards-v1.ndjson", import.meta.url), "utf8").trimEnd().split("\n");

describe("review cards v1 golden", () => {
  it("matches the text delivered to the conversation", () => {
    const messages = lines.filter((line) => !line.includes('"type":"review_cards_request"') &&
      !line.includes('"type":"review_cards_response"')).map(decodeControlMessage);
    const get = messages.find((message) => message.type === "review_cards_get_response");
    const answer = messages.find((message) => message.type === "review_cards_answer_result");
    if (get?.deck == null || answer?.ok !== true) throw new Error("golden requires a deck and successful answer");
    expect(formatReviewResult(get.deck, answer.result.answers, answer.result.note)).toBe(answer.result.text);
  });

  for (const line of lines) {
    const golden = JSON.parse(line);
    if (golden.type === "review_cards_request") {
      it(`decodes the ${golden.op} CLI request`, () => expect(decodeReviewCliRequest(golden)).toEqual(golden));
    } else if (golden.type !== "review_cards_response") {
      it(`decodes ${golden.type}${golden.deck === null ? " with no open deck" : ""}`, () => {
        expect(decodeControlMessage(line)).toEqual(golden);
      });
    }
  }
});
