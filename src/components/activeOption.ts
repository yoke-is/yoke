// Which row of an open list is chosen, said on the field that keeps focus while the arrows move
// through it: a screen reader follows aria-activedescendant there, and never sees a class.

/** `option` is the chosen row of `field`'s list; none when nothing is. Each row has an id. */
export function pointTo(field: HTMLElement, option: HTMLElement | undefined): void {
  if (option) field.setAttribute("aria-activedescendant", option.id);
  else field.removeAttribute("aria-activedescendant");
}

const OPEN = { role: "combobox", "aria-autocomplete": "list", "aria-expanded": "true" };

/** The same for a message box, which has a list only while a name is typed: a combobox while
 *  `option` of `list` is chosen, since a plain textbox can't be expanded, and a textbox again once
 *  none is. A box can have several lists: one that closes leaves another's alone. */
export function pointBoxTo(box: HTMLElement, list: HTMLElement, option: HTMLElement | undefined): void {
  if (!option && box.getAttribute("aria-controls") !== list.id) return;
  if (option) {
    for (const [name, value] of Object.entries(OPEN)) box.setAttribute(name, value);
    box.setAttribute("aria-controls", list.id);
    box.removeAttribute("aria-multiline");
  } else {
    for (const name of [...Object.keys(OPEN), "aria-controls"]) box.removeAttribute(name);
    box.setAttribute("role", "textbox");
    box.setAttribute("aria-multiline", "true");
  }
  pointTo(box, option);
}
