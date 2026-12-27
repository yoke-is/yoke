// A click on a message's own area opens its thread. What a message holds that is pressed itself
// (links, pills, buttons, pictures, menus, forms) and selecting its words are left alone.

/** A second press within this selects a word, as it does anywhere, so the first waits for it:
 *  opening the thread narrows the chat, and the words would move from under the pointer. */
export const DOUBLE_CLICK_MS = 300;
/** A press that moved further than this was a drag. */
const DRAG_PX = 4;

const PRESSED_ITSELF = "a, button, summary, input, textarea, select, label, form, img, video, audio, canvas, iframe, "
  + "[role=button], [role=link], [role=menu], [role=dialog], [contenteditable], [tabindex], .msg-menu, .reaction-picker";

const OPEN_MENU = "details:is(.msg-menu, .reaction-add)[open]";

const selecting = () => window.getSelection()?.isCollapsed === false;

/** Calls `open` with the id of the message clicked in `list`. */
export function opensOnClick(list: HTMLElement, open: (id: string) => void) {
  let down: { x: number; y: number; taken: boolean } | null = null;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  list.addEventListener("pointerdown", (e) => {
    clearTimeout(waiting);
    // A press that only lets go of selected words, or closes a menu, opens nothing either.
    down = { x: e.clientX, y: e.clientY, taken: selecting() || !!document.querySelector(OPEN_MENU) };
  }, true);
  list.addEventListener("click", (e) => {
    clearTimeout(waiting);
    const from = down;
    down = null;
    if (e.defaultPrevented || e.button !== 0 || e.detail > 1 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (selecting() || from?.taken || (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > DRAG_PX)) return;
    const on = e.target as Element;
    const msg = on.closest<HTMLElement>("[data-msg]");
    const pressed = on.closest(PRESSED_ITSELF);
    if (!msg || (pressed && pressed !== msg && msg.contains(pressed))) return;
    const id = msg.dataset.msg!.split("#")[0];
    waiting = setTimeout(() => { if (list.isConnected && !selecting()) open(id); }, DOUBLE_CLICK_MS);
  });
}
