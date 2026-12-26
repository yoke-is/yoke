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
  const owner = {};
  parseMarkdown(huge, owner);
  for (let n = 0; n < 800; n++) parseMarkdown(`Other message ${n}`);
  const split = String.prototype.split;
  let largeReads = 0;
  vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof split>) {
    if (this.length >= huge.length) largeReads++;
    return Reflect.apply(split, this, args);
  });
  parseMarkdown(huge, owner);
  expect(largeReads).toBe(0);
});

it("keeps four live messages from evicting each other's large parse", () => {
  const messages = ["E", "F", "G", "H"].map(letter => ({ text: `data:image/png;base64,${letter.repeat(2 * 1024 * 1024)}` }));
  for (const message of messages) parseMarkdown(message.text, message);
  for (let n = 0; n < 800; n++) parseMarkdown(`More small messages ${n}`);
  const split = String.prototype.split;
  let reads = 0;
  vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof split>) {
    if (this.length >= 2 * 1024 * 1024) reads++;
    return Reflect.apply(split, this, args);
  });
  for (const message of messages) parseMarkdown(message.text, message);
  expect(reads).toBe(0);
});

it("forgets old edited versions while keeping the current message's parse", () => {
  const large = (letter: string) => `data:image/png;base64,${letter.repeat(3 * 1024 * 1024)}`;
  const first = large("B");
  const owner = {};
  parseMarkdown(first, owner);
  for (const letter of ["C", "D", "E", "F", "G", "H"]) parseMarkdown(large(letter), owner);
  const split = String.prototype.split;
  let reads = 0;
  vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<typeof split>) {
    if (this.length === first.length) reads++;
    return Reflect.apply(split, this, args);
  });
  parseMarkdown(first, owner);
  expect(reads).toBe(1);
});
