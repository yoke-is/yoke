/** The little of a DOM element the blur needs, so the relay, which has no DOM types, can inline it. */
export type Blur = {
  className: string;
  textContent: string | null;
  dataset: Record<string, string | undefined>;
  setAttribute(name: string, value: string): void;
};
export type BlurDocument = { createElement(tag: "span"): Blur };

/**
 * The words of `text` with each placeholder the host's Mac left where it removed something (U+E000,
 * a kind letter, a length, U+E001) drawn as a blur: a `span.redacted` of that many figure spaces,
 * which a screen reader reads as "Hidden email" and the like. Nothing the Mac removed was sent, so
 * there is no text under the blur. A placeholder with no end blurs to the end of the text.
 *
 * Call it only where placeholders can come from the redactor alone: a shared item whose snapshot
 * says `floor` or `full`, or the live stream's viewer. Anywhere else they stay literal characters.
 *
 * The shared-item page inlines this function's source, so it refers to nothing outside itself.
 */
export function redactedParts(text: string, doc: BlurDocument): (string | Blur)[] {
  const NAMES: Record<string, string> = {
    s: "key", v: "secret", k: "invite link", u: "link", e: "email", p: "phone number", a: "street address",
    h: "file path", i: "IP address", c: "card number", n: "name", x: "withheld text",
  };
  const parts: (string | Blur)[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf("\uE000", at);
    if (start < 0) break;
    if (start > at) parts.push(text.slice(at, start));
    const close = text.indexOf("\uE001", start + 1);
    const inner = text.slice(start + 1, close < 0 ? text.length : close);
    const kind = /^[a-z]/.test(inner) ? inner[0] : "x";
    const written = Number.parseInt(inner.slice(1), 10);
    const length = Number.isSafeInteger(written) ? Math.min(Math.max(written, 4), 48) : 12;
    const blur = doc.createElement("span");
    blur.className = "redacted";
    blur.dataset.kind = kind;
    blur.setAttribute("role", "img");
    blur.setAttribute("aria-label", `Hidden ${NAMES[kind] ?? "text"}`);
    blur.textContent = "\u2007".repeat(length);
    parts.push(blur);
    if (close < 0) return parts;
    at = close + 1;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}
