import { button, focusKeyed, h } from "../dom";

/** Asked in place before a preview goes public, on Shipped and on Deploy. `key` names the question
 *  for keepingFocus, which lands on `${key}:cancel`. Cancel gives focus back to `back`, the control
 *  that asked; that control is off while the change is saved, so Make public gives it to `saving`. */
export function askPublic(key: string, back: string, saving: string, answer: (makePublic: boolean) => void): HTMLElement {
  return h("div", { class: "ask-public", role: "group", "aria-label": "Make it public?" },
    h("p", {}, "Once public, anyone with the link can open it."),
    h("div", { class: "row" },
      focusKeyed(button("Cancel", () => answer(false), "btn"), `${key}:cancel`, back),
      focusKeyed(button("Make public", () => answer(true), "btn"), `${key}:yes`, saving)));
}
