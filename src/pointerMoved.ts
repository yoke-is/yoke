/** Where the pointer was last seen, and whether it got there by moving: a page that changes under a still
 *  pointer sends pointerover and pointerenter too, which are no reason to open a card. */
export const pointer = { x: 0, y: 0, moved: true };
for (const type of ["pointermove", "pointerover"] as const) document.addEventListener(type, ({ clientX: x, clientY: y }) => {
  Object.assign(pointer, { x, y, moved: x !== pointer.x || y !== pointer.y });
}, { capture: true, passive: true });
