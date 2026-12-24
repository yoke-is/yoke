// Whether someone is in the middle of typing, for what would otherwise take the keyboard from them.

/** How long after a key in a text field the next one can still be on its way. */
const TYPING_MS = 3000;
let typedAt = -Infinity;

const inField = () => {
  const at = document.activeElement;
  return at instanceof HTMLElement && (at.isContentEditable || at.matches("input, textarea"));
};

// Heard before anything on the page can stop the key, and before its letter reaches the field.
window.addEventListener("keydown", () => {
  if (inField()) typedAt = Date.now();
}, true);

/** The field with the focus holds words. */
export function focusedWords(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
    ? !["checkbox", "radio", "button", "submit"].includes(active.type) && !!active.value.trim()
    : active instanceof HTMLElement && active.isContentEditable && !!active.textContent?.trim();
}

/** Someone is typing: the field with the focus holds words, or had a key moments ago. An empty
 *  field with the focus isn't typing: the message box has it most of the time. */
export const typingNow = () => focusedWords() || (inField() && Date.now() - typedAt < TYPING_MS);
