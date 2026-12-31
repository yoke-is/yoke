import { button, h } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar, photoAt } from "../photos";
import { Users } from "lucide";
import { ringFor } from "../ringLogic";
import type { DmGroup, DmPerson } from "../sketchDm";
import { icon } from "./icons";

/** Who a sketch goes to as a DM: each person a checkbox, several at once. A group's checkbox ticks
 *  the people in it, so what is ticked by name is always who gets it. */
export class SketchDmPicker {
  private readonly people = h("div", { class: "sketch-dm-people", role: "group", "aria-label": "Send this sketch to" });
  private readonly send = button("Send DM", () => this.go(this.chosen()), "btn primary") as HTMLButtonElement;
  readonly el = h("div", { class: "sketch-dm" }, this.people,
    h("div", { class: "sketch-dm-foot" },
      h("span", { class: "muted" }, "Each person gets it in their own conversation with you. It can't be recalled."),
      button("Cancel", () => this.close(), "btn"), this.send));
  private readonly picked = new Set<string>();
  private list: DmPerson[] = [];
  private boxes: { box: HTMLInputElement; ids: string[] }[] = [];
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

  /** Every box as `picked` has it; a group's is ticked when all its people are, and half when some are. */
  private sync() {
    for (const { box, ids } of this.boxes) {
      const on = ids.filter((id) => this.picked.has(id)).length;
      box.checked = on === ids.length;
      box.indeterminate = on > 0 && on < ids.length;
    }
    this.block(this.blocked);
  }

  /** A checkbox that ticks `ids` together. */
  private box(ids: string[], data: Record<string, string>) {
    const box = h("input", { type: "checkbox", ...data });
    box.addEventListener("change", () => {
      for (const id of ids) {
        if (box.checked) this.picked.add(id);
        else this.picked.delete(id);
      }
      this.sync();
    });
    this.boxes.push({ box, ids });
    return box;
  }

  /** Draw `list` under its `groups`; the same ones again change nothing, so focus and ticks stay. */
  show(list: DmPerson[], groups: DmGroup[]) {
    const key = JSON.stringify([list, groups]);
    if (key === this.drawn) return;
    this.drawn = key;
    this.list = list;
    this.boxes = [];
    const teams = groups.map((g) => {
      const n = g.people.length;
      const count = `${n < g.size ? `${n} of ${g.size}` : n} ${g.size === 1 ? "person" : "people"}`;
      return h("label", { class: "sketch-dm-pick sketch-dm-group" }, this.box(g.people, { "data-group": g.id, "aria-label": `${g.name}, ${count}` }), icon(Users, 14), h("span", { class: "sketch-dm-name" }, g.name), h("span", { class: "muted" }, count));
    });
    const people = list.map((x) =>
      h("label", { class: "sketch-dm-pick sketch-dm-person" }, this.box([x.id], { "data-person": x.id }), memberAvatar(initials(x.name), x.name, photoAt(x.photo), null, ringFor(x)), h("span", { class: "sketch-dm-name" }, x.name)));
    this.people.replaceChildren(...(list.length
      ? [...(teams.length ? [h("div", { class: "sketch-dm-groups", role: "group", "aria-label": "Groups" }, ...teams)] : []), ...people]
      : [h("p", { class: "muted" }, "There's no one to send it to yet. Invite people to this project from Share.")]));
    this.sync();
  }

  focus() {
    this.el.querySelector<HTMLElement>("input, button")?.focus();
  }
}
