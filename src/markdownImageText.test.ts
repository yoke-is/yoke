import { afterEach, expect, it, vi } from "vitest";
import { parseMarkdown } from "./markdown";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const paragraph = (text: string) => ({ kind: "p", inline: [{ kind: "text", text }] });

afterEach(() => vi.restoreAllMocks());

it("draws a saved bare picture between its surrounding words", () => {
  expect(parseMarkdown(`Before\n\n${png}\n\nAfter`)).toEqual([
    paragraph("Before"), { kind: "image", src: png, alt: "" }, paragraph("After"),
  ]);
});

it("keeps a picture example literal in code and names it in a quote", () => {
  expect(parseMarkdown(`\`\`\`text\n${png}\n\`\`\``)).toEqual([{ kind: "code", text: png, lang: "text" }]);
  expect(parseMarkdown(`> ${png}`)).toEqual([{ kind: "quote", blocks: [paragraph("Picture")] }]);
});

it("does not discard words after an inline image example", () => {
  expect(JSON.stringify(parseMarkdown("![shot](data:image/png;base64,broken!) Keep these words."))).toContain("Keep these words.");
});

it.each([
  "data:image/png;base64,not-valid!",
  "data:image/svg+xml;base64,PHN2Zz4=",
  "![shot](data:image/png;base64,not-valid!)",
])("keeps malformed or unsupported picture text short: %s", (src) => {
  expect(parseMarkdown(src)).toEqual([paragraph("This image can't be shown.")]);
});

it("does not parse a huge message again after drawing hundreds of short messages", () => {
  const huge = `data:image/png;base64,${"A".repeat(2 * 1024 * 1024)}`;
  parseMarkdown(huge);
  for (let n = 0; n < 800; n++) parseMarkdown(`Other message ${n}`);
  const split = String.prototype.split;
  let largeReads = 0;
  vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof split>) {
    if (this.length >= huge.length) largeReads++;
    return Reflect.apply(split, this, args);
  });
  parseMarkdown(huge);
  expect(largeReads).toBe(0);
});

it("evicts old large parses when their combined source exceeds the cache's budget", () => {
  const large = (letter: string) => `data:image/png;base64,${letter.repeat(3 * 1024 * 1024)}`;
  const first = large("B");
  parseMarkdown(first);
  parseMarkdown(large("C"));
  parseMarkdown(large("D"));
  const split = String.prototype.split;
  let reads = 0;
  vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof split>) {
    if (this.length === first.length) reads++;
    return Reflect.apply(split, this, args);
  });
  parseMarkdown(first);
  expect(reads).toBe(1);
});
