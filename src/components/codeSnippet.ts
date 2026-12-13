// Code and commands as Slack shows them (monospace, dark red on light gray, rounded), each with
// a small copy button right after it that copies exactly the text shown. Chat Markdown and
// dialogs both use these, so every command the user may run looks and copies the same way.
import type { Child } from "../dom";
import { h } from "../dom";
import { copyButton } from "./copyButton";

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

/** Plain text with each `backquoted` run shown as a code chip. */
export function withCode(text: string): Child[] {
  return text.split(/`([^`\n]+)`/).map((part, i) => (i % 2 ? codeChip(part) : part)).filter((p) => p !== "");
}

function copy(text: string, label: string): HTMLButtonElement {
  const b = copyButton(() => text, label, 12);
  b.classList.add("code-copy");
  return b;
}
