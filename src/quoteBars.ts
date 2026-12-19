// Quoted words are the one place Yoke draws a bar down a left edge (DESIGN.md, No left-edge accent
// bars): a 3px amber bar, in the chat, the composer and the words of a message replied to. The
// stylesheet guards take these declarations out, and only these, before they look for bars.

/** Each quote bar's stylesheet (from src/), its rule's selector and its one declaration. */
export const QUOTE_BARS: readonly { file: string; selector: string; declaration: string }[] = [
  { file: "styles.css", selector: ".md-quote", declaration: "border-left: 3px solid var(--amber)" },
  { file: "voice/voice.css", selector: ".vc-text .vc-quote", declaration: "box-shadow: inset 3px 0 0 var(--amber, #ffb200)" },
  { file: "reply.css", selector: ".reply-quote-text", declaration: "border-left: 3px solid var(--amber)" },
];

/** `css`, from the stylesheet `file` (its path under src/), with its quote bars taken out, and
 *  which of them it held. */
export function withoutQuoteBars(file: string, css: string): { css: string; found: string[] } {
  const found: string[] = [];
  // Comments become spaces, so a rule's selector is the selector alone and lines keep their numbers.
  const rest = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/([^{}]*)\{([^{}]*)\}/g, (rule, selector: string, body: string) => {
    const bar = QUOTE_BARS.find((q) => q.file === file && q.selector === selector.trim() && body.includes(q.declaration));
    if (!bar) return rule;
    found.push(`${file}:${bar.selector}`);
    return `${selector}{${body.replace(bar.declaration, "")}}`;
  });
  return { css: rest, found };
}
