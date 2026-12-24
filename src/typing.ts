// Whether someone is in the middle of typing, for what would otherwise take the keyboard from them.

/** How long after a key in a text field the next one can still be on its way. */
const TYPING_MS = 3000;
let typedAt = -Infinity;

/** Inputs nobody types words into. Some, such as a slider, always have a value. */
const NOT_TEXT = ["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"];

/** What the text field with the focus holds; null when the focus isn't in one. */
function focusedText(): string | null {
  const at = document.activeElement;
  if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) return at.readOnly || NOT_TEXT.includes(at.type) ? null : at.value;
  return at instanceof HTMLElement && at.isContentEditable ? at.textContent ?? "" : null;
}

// Heard before anything on the page can stop the key, and before its letter reaches the field.
window.addEventListener("keydown", () => {
  if (focusedText() !== null) typedAt = Date.now();
}, true);

/** Someone is typing: the text field with the focus holds words, or had a key moments ago. An
 *  empty one isn't typing: the message box has the focus most of the time. */
export function typingNow(): boolean {
  const text = focusedText();
  return text !== null && (!!text.trim() || Date.now() - typedAt < TYPING_MS);
}
