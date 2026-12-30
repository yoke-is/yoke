import { button, h } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar, photoAt } from "../photos";
import { ringFor } from "../ringLogic";
import type { DmPerson } from "../sketchDm";

/** Who a sketch goes to as a DM: each person a checkbox, several at once. */
export class SketchDmPicker {
  private readonly people = h("div", { class: "sketch-dm-people", role: "group", "aria-label": "Send this sketch to" });
  private readonly send = button("Send DM", () => this.go(this.chosen()), "btn primary") as HTMLButtonElement;
  readonly el = h("div", { class: "sketch-dm" }, this.people,
    h("div", { class: "sketch-dm-foot" },
      h("span", { class: "muted" }, "Each person gets it in their own conversation with you. It can't be recalled."),
      button("Cancel", () => this.close(), "btn"), this.send));
  private readonly picked = new Set<string>();
  private list: DmPerson[] = [];
  private drawn = "";
  private blocked = false;

  constructor(private readonly go: (to: DmPerson[]) => void, private readonly close: () => void) {
    this.el.hidden = true;
  }

  private chosen() {
    return this.list.filter((x) => this.picked.has(x.id));
  }

  /** Nothing can be sent now: the canvas is empty, or something is on its way. */
  block(on: boolean) {
    this.blocked = on;
    this.send.disabled = on || !this.chosen().length;
  }

  /** Draw `list`; the same people again change nothing, so focus and ticks stay. */
  show(list: DmPerson[]) {
    const key = JSON.stringify(list);
    if (key === this.drawn) return;
    this.drawn = key;
    this.list = list;
    this.people.replaceChildren(...(list.length ? list.map((x) => {
      const box = h("input", { type: "checkbox", "data-person": x.id });
      box.checked = this.picked.has(x.id);
      box.addEventListener("change", () => {
        if (box.checked) this.picked.add(x.id);
        else this.picked.delete(x.id);
        this.block(this.blocked);
      });
      return h("label", { class: "sketch-dm-person" }, box, memberAvatar(initials(x.name), x.name, photoAt(x.photo), null, ringFor(x)), h("span", {}, x.name));
    }) : [h("p", { class: "muted" }, "There's no one to send it to yet. Invite people to this project from Share.")]));
    this.block(this.blocked);
  }

  focus() {
    this.el.querySelector<HTMLElement>("input, button")?.focus();
  }
}
