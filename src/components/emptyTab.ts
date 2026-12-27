// What Build, Ship and Use say in a project with nothing there yet: what the tab is for, and one way
// to get the first thing in.
import type { Project } from "../logic";
import { button, focusKeyed, h, type Child } from "../dom";
import { writeRequest } from "./composer";

interface EmptyTab {
  title: string;
  says: string;
  /** Beside the title, as Ship's Refresh. */
  aside?: HTMLElement;
  /** The way in; none where what follows on the page is it. */
  next?: Child[];
}

export function emptyTab({ title, says, aside, next = [] }: EmptyTab): HTMLElement {
  return h("section", { class: "empty-tab" },
    h("div", { class: "empty-tab-head" }, h("h2", {}, title), aside ?? null),
    h("p", {}, says), ...next);
}

/** A request to start from, and the button that puts it in `p`'s message box: the person sends it. */
export function firstRequest(p: Project, request: string): Child[] {
  return [
    h("p", { class: "empty-tab-example" }, `Ask for it in Chat, for example: “${request}”`),
    focusKeyed(button("Put this in the message box", () => writeRequest(p, request), "btn primary"), `empty-tab:${p.id}`),
  ];
}
