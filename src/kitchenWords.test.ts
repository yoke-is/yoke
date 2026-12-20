import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Yoke's words are project, swarm, lead agent and agent; agents are started and stopped.
// The runtime's own vocabulary stays out of what people and agents read. A real command
// stays in code formatting (`kitchen status`), which this check skips along with URLs.
// `kitchen_words` in src-tauri/src/preamble.rs holds the same list for the rendered preamble.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORDS = /\b(kitchens?|cooks?|sous|chefs?|hir(?:e|es|ed|ing)|clock(?:s|ed|ing)?[ -]?outs?)\b/gi;

/** `md` without fenced blocks, inline code and URLs: what is left is prose. */
function prose(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ""))
    .replace(/`[^`\n]*`/g, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "");
}

function kitchenWords(text: string): string[] {
  return prose(text).split("\n").flatMap((line, i) => [...line.matchAll(WORDS)].map((m) => `${i + 1}: ${m[0]}`));
}

const INSTRUCTIONS = [
  "AGENTS.md",
  "REVIEW.md",
  "README.md",
  "docs/development.md",
  "docs/local-agent-activity.md",
  ...readdirSync(join(ROOT, "src-tauri/preamble")).map((f) => `src-tauri/preamble/${f}`),
];

describe("no kitchen words", () => {
  it("finds them in prose but not in commands or links", () => {
    expect(kitchenWords("Hire a cook.\nThe Sous clocked out; Kitchens close.")).toEqual(["1: Hire", "1: cook", "2: Sous", "2: clocked out", "2: Kitchens"]);
    expect(kitchenWords("Run `kitchen status`, see [it](https://x/kitchen).\n```sh\nkitchen ticket sous\n```")).toEqual([]);
    expect(kitchenWords("```\na\n```\nthe cook")).toEqual(["4: cook"]);
    expect(kitchenWords("a chief cookie hireling")).toEqual([]);
  });

  it.each(INSTRUCTIONS)("%s", (path) => {
    expect(kitchenWords(readFileSync(join(ROOT, path), "utf8"))).toEqual([]);
  });
});
