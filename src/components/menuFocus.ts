import { focusKeyed } from "../dom";

const MENU = "account-menu";

/** Key an account menu item: a redraw rebuilds the open menu, and the key hands focus to the same
 *  item in the new one, so the arrow keys keep working, or to the menu itself when that item is
 *  gone (dom.ts keepingFocus). */
export const menuFocusKey = <T extends HTMLElement>(el: T, name: string): T => focusKeyed(el, `${MENU}:${name}`, MENU);

/** Key the open menu, which can take focus but isn't a Tab stop. */
export function menuKey<T extends HTMLElement>(el: T): T {
  el.tabIndex = -1;
  return focusKeyed(el, MENU);
}
