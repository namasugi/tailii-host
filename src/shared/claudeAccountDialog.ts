import { createHash } from "node:crypto";
import { ENTER_TO_CONFIRM, ESC_TO_CANCEL } from "./claudeDialogFooter.js";

const titles = [
  "This session belongs to another account",
  "This session belongs to another organization",
  "Copy this session to ",
  "Continue this session as ",
] as const;
const accountOptions = ["Exit Claude Code", "Change login", "Copy to ", "Continue, and don't ask again for "];
const confirmOptions = ["Continue", "Go Back"];

interface AccountDialog {
  fingerprint: string;
  selected: number;
  optionCount: number;
  copyConfirmation: boolean;
}

function dialogBody(screen: string): string[] | null {
  if (!titles.some((title) => screen.includes(title))) return null;
  const lines = screen.split("\n").map((line) => {
    // eslint-disable-next-line no-control-regex
    return line.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "").trim();
  }).filter(Boolean);
  let divider = lines.length - 1;
  while (divider >= 0 && !/^(?:─{3,}|▔{3,})$/u.test(lines[divider]!)) divider -= 1;
  if (divider < 0) return null;
  const body = lines.slice(divider + 1);
  return isAccountChoice(body[0] ?? "") || titles.slice(2).some((title) => body[0]?.startsWith(title)) ? body : null;
}

export function claudeAccountDialogVisible(screen: string): boolean {
  const body = dialogBody(screen);
  return body !== null && [...body.slice(-2)].join(" ").toLowerCase().includes(ENTER_TO_CONFIRM);
}

export function claudeAccountDialog(screen: string): AccountDialog | null {
  const body = dialogBody(screen);
  if (body === null) return null;
  const title = body[0] ?? "";
  const accountChoice = isAccountChoice(title);
  const footer = ENTER_TO_CONFIRM + " · " + (accountChoice ? "esc to exit" : ESC_TO_CANCEL);
  const last = body.pop()?.toLowerCase();
  if (last !== footer && `${body.pop()?.toLowerCase()} ${last}` !== footer) return null;
  const options = accountChoice ? accountOptions : confirmOptions;
  const firstOption = body.findIndex((line, index) => index > 0 && withoutCursor(line) === options[0]);
  if (firstOption < 1) return null;
  if (accountChoice && (!body.slice(1, firstOption).some((line) => /^Started as\s+/u.test(line)) ||
    !body.slice(1, firstOption).some((line) => /^Logged in as\s+/u.test(line)))) return null;
  if (!accountChoice && !body.slice(1, firstOption).join(" ").includes("shares its history")) return null;
  const menu = body.slice(firstOption);
  const matches = options.map((option) => menu.findIndex((line, index) => {
    const label = withoutCursor(line);
    return option.endsWith(" ")
      ? label.startsWith(option) || (label === option.trimEnd() && index + 1 < menu.length)
      : label === option;
  }));
  const required = accountChoice ? 3 : options.length;
  if (matches[0] !== 0 || matches.slice(0, required).some((index, i) => index < 0 || (i > 0 && index <= matches[i - 1]!))) {
    return null;
  }
  if (accountChoice && matches[3]! >= 0 && matches[3]! <= matches[2]!) return null;
  if (accountChoice) {
    const copy = menu.slice(matches[2], matches[3] === -1 ? undefined : matches[3]).map(withoutCursor).join(" ");
    if (!copy.startsWith("Copy to ") || !copy.endsWith(" and continue")) return null;
  }
  if (!accountChoice && menu.length !== options.length) return null;
  const cursor = menu.findIndex((line) => line.startsWith("❯"));
  const selected = matches.indexOf(cursor);
  if (cursor < 0 || selected < 0 || menu.filter((line) => line.startsWith("❯")).length !== 1) return null;
  // プレビューを表示したときと同じ確認かを照合する。選択位置の変更だけは許容する。
  const fingerprint = createHash("sha256").update(body.map(withoutCursor).join("\n")).digest("hex");
  return {
    fingerprint,
    selected,
    optionCount: matches.filter((index) => index >= 0).length,
    copyConfirmation: title.startsWith(titles[2]),
  };
}

function isAccountChoice(title: string): boolean {
  return title === titles[0] || title === titles[1];
}

function withoutCursor(line: string): string {
  return line.startsWith("❯") ? line.slice(1).trim() : line;
}
