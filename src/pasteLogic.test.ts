import { describe, expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { PILL_CHARS, PILL_LINES, PASTED, fencePasted, isLongPaste, lineCount, summarize, withPastes } from "./pasteLogic";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("long pastes", () => {
  it("are long from either many lines or many characters, not from a sentence or a link", () => {
    expect(isLongPaste("https://example.com/a/very/long/path?with=query")).toBe(false);
    expect(isLongPaste(lines(PILL_LINES - 1))).toBe(false);
    expect(isLongPaste(lines(PILL_LINES))).toBe(true);
    expect(isLongPaste("x".repeat(PILL_CHARS - 1))).toBe(false);
    expect(isLongPaste("x".repeat(PILL_CHARS))).toBe(true);
    // Blank lines around the words don't make a short paste long.
    expect(isLongPaste(`\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nhi\n\n\n`)).toBe(false);
  });

  it("travel whole in a pasted fence that nothing inside can close", () => {
    const text = "Notes\n```ts\nconst a = 1;\n```\n\n````\nmore\n````\nend";
    const fenced = fencePasted(text);
    expect(fenced.startsWith(`\`\`\`\`\`${PASTED}\n`)).toBe(true);
    expect(parseMarkdown(fenced)).toEqual([{ kind: "code", lang: PASTED, text }]);
  });

  it("follow the words, one block each, and stand alone without words", () => {
    const sent = withPastes("Have a look:  ", ["first\nblock", "second"]);
    expect(sent).toBe("Have a look:\n\n```pasted\nfirst\nblock\n```\n\n```pasted\nsecond\n```");
    expect(parseMarkdown(sent).filter((b) => b.kind === "code").map((b) => b.kind === "code" && b.text)).toEqual(["first\nblock", "second"]);
    expect(withPastes("", ["only"])).toBe("```pasted\nonly\n```");
    expect(withPastes("words", [])).toBe("words");
  });

  it("are summed up by their first words and how many lines they have", () => {
    expect(summarize("\n\n  Hey,   from just watching it really quick, I think what you're doing is\nmore")).toEqual({ start: "Hey, from just watching it really quick, I think…", lines: 2 });
    expect(summarize("short")).toEqual({ start: "short", lines: 1 });
    expect(lineCount(1)).toBe("1 line");
    expect(lineCount(1200)).toBe("1,200 lines");
  });
});
