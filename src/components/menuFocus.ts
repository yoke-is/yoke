import { focusKeyed } from "../dom";

/** Key an account menu item: a redraw rebuilds the open menu, and the key hands focus to the same
 *  item in the new one, so the arrow keys keep working, or to Help (always there) when that item
 *  is gone (dom.ts keepingFocus). */
export const menuFocusKey = <T extends HTMLElement>(el: T, name: string): T => focusKeyed(el, `account-menu:${name}`, "account-menu:Help");
