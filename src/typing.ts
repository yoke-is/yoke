// Whether someone is in the middle of typing, for what would otherwise take the keyboard from them.

/** How long after a key in a text field the next one can still be on its way. */
const TYPING_MS = 5000;
let typedAt = -Infinity;

// Heard before anything on the page can stop the key, and before its letter reaches the field.
window.addEventListener("keydown", () => {
  const at = document.activeElement;
  if (at instanceof HTMLElement && (at.isContentEditable || at.matches("input, textarea"))) typedAt = Date.now();
}, true);

/** A key went into a text field moments ago. The focus alone doesn't count, since the message box
 *  has it most of the time, nor does a draft, which can sit there for days. */
export const typingNow = () => Date.now() - typedAt < TYPING_MS;
