// Code and commands as Slack shows them (monospace, dark red on light gray, rounded), each with
// a small copy button right after it that copies exactly the text shown. Chat Markdown and
// dialogs both use these, so every command the user may run looks and copies the same way.
import { h } from "../dom";
import { copyButton } from "./copyButton";
import { taskAlone } from "./taskAlone";

/** An inline code span and its copy button. */
export function codeChip(text: string): HTMLElement {
  return h("span", { class: "code-chip" }, h("code", {}, text), copy(text, "Copy"));
}

/** Code styled the same, with no button: for code inside a link, where a click opens the link. */
export function codeText(text: string): HTMLElement {
  return h("span", { class: "code-chip" }, h("code", {}, text));
}

/** A code block and its copy button (and `extra`, if given), kept outside the <pre> so they
 *  don't scroll away. */
export function codeBlock(text: string, extra: HTMLElement | null = null): HTMLElement {
  const buttons = extra ? h("div", { class: "code-actions" }, copy(text, "Copy code"), extra) : copy(text, "Copy code");
  return h("div", { class: "code-block" }, h("pre", {}, h("code", {}, text)), buttons);
}

function copy(text: string, label: string): HTMLButtonElement {
  const b = copyButton(() => text, label, 12);
  b.classList.add("code-copy");
  return b;
}

const FENCE = /\n?```[^\n`]*\n([\s\S]*?)\n?```\n?/g;
const INLINE = /`([^`\n]+)`/g;

/** Plain text with its code drawn as chat draws it: a ```fenced``` block as a code block,
 *  `inline` code as a chip, each with its copy button; the rest stays text. A task or epic that
 *  `decorate` draws as a pill gets it alone in backticks too. */
export function codeRuns(raw: string, decorate: (text: string) => (HTMLElement | Text | string)[] = (text) => [text]): (HTMLElement | Text | string)[] {
  const text = raw.replace(/\r\n?/g, "\n");
  const out: (HTMLElement | Text | string)[] = [];
  let at = 0;
  for (const m of text.matchAll(FENCE)) {
    out.push(...inlineRuns(text.slice(at, m.index), decorate), codeBlock(m[1]));
    at = m.index + m[0].length;
  }
  out.push(...inlineRuns(text.slice(at), decorate));
  return out.filter((x) => x !== "");
}

function inlineRuns(text: string, decorate: (text: string) => (HTMLElement | Text | string)[]): (HTMLElement | Text | string)[] {
  const out: (HTMLElement | Text | string)[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    out.push(...decorate(text.slice(at, m.index)), taskAlone(m[1], decorate) ?? codeChip(m[1]));
    at = m.index + m[0].length;
  }
  out.push(...decorate(text.slice(at)));
  return out;
}
