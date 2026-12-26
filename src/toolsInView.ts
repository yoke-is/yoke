// A message's actions sit at its top right. While its top is scrolled out of view, pointing at the
// message shows them at the top of the part in view instead.

/** Between the actions and the top of the chat, in px. */
const GAP_PX = 4;
let pointed: HTMLElement | null = null;

const toolsOf = (msg: HTMLElement) => msg.querySelector<HTMLElement>(":scope > .who > .who-tools");

function place(msg: HTMLElement) {
  const tools = toolsOf(msg);
  const view = msg.closest(".thread, .thread-list");
  if (!tools || !view) return;
  const at = tools.getBoundingClientRect();
  const own = at.top - (parseFloat(tools.style.getPropertyValue("--tools-down")) || 0);
  // Never past the message's end, where they would take the pointer from the next one.
  const lowest = msg.getBoundingClientRect().bottom - at.height;
  const down = Math.min(view.getBoundingClientRect().top + GAP_PX, lowest) - own;
  if (down > 0) tools.style.setProperty("--tools-down", `${down}px`);
  else tools.style.removeProperty("--tools-down");
}

document.addEventListener("pointerover", (e) => {
  if (e.pointerType === "touch") return;
  const msg = e.target instanceof Element ? e.target.closest<HTMLElement>(".msg") : null;
  if (msg === pointed) return;
  const left = pointed && toolsOf(pointed);
  // An open menu, or the keyboard's place, stays where it is.
  if (left && !left.querySelector("details[open], :focus-visible")) left.style.removeProperty("--tools-down");
  pointed = msg;
  if (msg) place(msg);
}, { capture: true, passive: true });

document.addEventListener("scroll", (e) => {
  if (pointed?.isConnected && e.target instanceof Node && e.target.contains(pointed)) place(pointed);
}, { capture: true, passive: true });
