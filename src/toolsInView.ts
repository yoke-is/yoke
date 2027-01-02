// A message's actions sit at its top right. While its top is scrolled out of view, pointing at the
// message shows them at the top of the part in view instead.

/** Between moved actions and the top of the chat, in px: room for a button's tooltip. */
const GAP_PX = 24;
let pointed: HTMLElement | null = null;
/** How far down each message's actions are, and the animation that holds them there. An animation,
 *  since a style on them would make the message differ from the one a redraw makes, and the chat
 *  would replace it under the reader. */
const held = new WeakMap<HTMLElement, { down: number; by: Animation }>();

const toolsOf = (msg: HTMLElement) => msg.querySelector<HTMLElement>(":scope > .who > .who-tools");

function release(tools: HTMLElement) {
  held.get(tools)?.by.cancel();
  held.delete(tools);
}

function place(msg: HTMLElement) {
  const tools = toolsOf(msg);
  const view = msg.closest(".thread, .thread-list");
  if (!tools || !view) return;
  const was = held.get(tools)?.down ?? 0;
  const at = tools.getBoundingClientRect();
  const own = at.top - was;
  const top = view.getBoundingClientRect().top;
  if (own >= top) return release(tools);
  // Never past the message's end, where they would take the pointer from the next one.
  const lowest = msg.getBoundingClientRect().bottom - at.height;
  const down = Math.min(top + GAP_PX, lowest) - own;
  if (down <= 0) return release(tools);
  if (down === was) return;
  const to = (parseFloat(getComputedStyle(tools).top) || 0) - was + down;
  // Above the code and pictures they lie over, as an open menu of theirs is.
  const by = tools.animate({ top: `${to}px`, zIndex: 6 }, { fill: "forwards" });
  held.get(tools)?.by.cancel();
  held.set(tools, { down, by });
}

function point(msg: HTMLElement | null) {
  if (msg === pointed) return;
  const left = pointed && toolsOf(pointed);
  // An open menu, or the keyboard's place, stays where it is.
  if (left && !left.querySelector("details[open], :focus-visible")) release(left);
  pointed = msg;
  if (msg) place(msg);
}

document.addEventListener("pointerover", (e) => {
  if (e.pointerType === "touch") return;
  const at = e.target instanceof Element ? e.target : null;
  const msg = at?.closest<HTMLElement>(".msg") ?? null;
  const tools = msg && msg !== pointed ? toolsOf(msg) : null;
  // Straight onto the actions where they sit, or on from there to a menu of theirs that is open: they
  // stay, as moving them would take them, or its items, from a press.
  const stay = tools && !held.has(tools) && (tools.contains(at) || tools.querySelector("details[open]"));
  point(stay ? null : msg);
}, { capture: true, passive: true });

document.addEventListener("scroll", (e) => {
  if (pointed?.isConnected && e.target instanceof Node && e.target.contains(pointed)) place(pointed);
}, { capture: true, passive: true });
