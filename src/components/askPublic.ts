import { button, focusKeyed, h } from "../dom";

/** A question asked in place before a change: what the change does, then Cancel and `yes`. `key` names
 *  it for keepingFocus, which lands on `${key}:cancel`. Cancel gives focus back to `back`, the control
 *  that asked; that control is off while the change is saved, so `yes` gives it to the first of `saving` that is there. */
export function askFirst(kind: string, label: string, says: (Node | string)[], yes: string, key: string, back: string, saving: string[], answer: (yes: boolean) => void): HTMLElement {
  return h("div", { class: kind, role: "group", "aria-label": label },
    h("p", {}, ...says),
    h("div", { class: "row" },
      focusKeyed(button("Cancel", () => answer(false), "btn"), `${key}:cancel`, back),
      focusKeyed(button(yes, () => answer(true), "btn"), `${key}:yes`, ...saving)));
}

/** Asked before a preview goes public, on Shipped and on Deploy. */
export const askPublic = (key: string, back: string, saving: string, answer: (makePublic: boolean) => void): HTMLElement =>
  askFirst("ask-public", "Make it public?", ["Once public, anyone with the link can open it."], "Make public", key, back, [saving], answer);
