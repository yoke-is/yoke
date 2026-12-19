// A chat message's Markdown is drawn twice, apart: in the app (components/markdownView.ts) and on
// the shared item page (relay/src/shared-item-client.js). Both tests render every case in
// test-fixtures/chat-markdown.json and compare what they drew in this one vocabulary, so a block or
// style one of them learns fails the other's test until the other draws it too, or the case says
// why it differs there (`sharedPage`).
import cases from "../test-fixtures/chat-markdown.json";

export type ChatMarkdownCase = {
  name: string;
  text: string;
  /** What the app draws. */
  shape: string[];
  /** What the shared item page draws instead, and why, where the two differ on purpose or for now. */
  sharedPage?: { shape: string[]; why: string };
};

export const chatMarkdownCases: ChatMarkdownCase[] = cases;

const BLOCKS: [string, string][] = [
  ["pre, .code-block", "code"],
  [".markdown-table, table", "table"],
  ["h1, h2, h3, h4, h5, h6", "heading"],
  ["hr", "hr"],
  ["ul", "ul"],
  ["ol", "ol"],
  ["p", "p"],
];
const INLINE: [string, string][] = [["strong", "strong"], ["em", "em"], ["code", "code"], ["a", "link"]];

/** Each drawn block as its kind and then the inline kinds inside it, sorted: `p code link`. A code
 *  block or a table is its kind alone. */
export function chatMarkdownShape(blocks: Iterable<Element>): string[] {
  return [...blocks].map((b) => {
    const kind = BLOCKS.find(([selector]) => b.matches(selector))?.[1] ?? b.tagName.toLowerCase();
    if (kind === "code" || kind === "table") return kind;
    return [kind, ...INLINE.filter(([selector]) => b.querySelector(selector)).map(([, k]) => k).sort()].join(" ");
  });
}
