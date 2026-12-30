// What Build, Ship and Use say in a project with nothing there yet: what the tab is for, and one way
// to get the first thing in.
import { state } from "../app";
import { peopleOnly, type Project } from "../logic";
import { button, focusKeyed, h, type Child } from "../dom";
import { accessIn, onServer } from "../role";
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

/** `p` has no agents, nor a Concierge: nobody would take up a request. */
export const noAgents = (p: Project) => peopleOnly(p, state.status.get(p.id));

/** A request to start from, and the button that puts it in `p`'s message box: the person sends it.
 *  Nothing in a project with no agents. */
export function firstRequest(p: Project, request: string): Child[] {
  if (noAgents(p)) return [];
  return [
    h("p", { class: "empty-tab-example" }, `Ask for it in Chat, for example: “${request}”`),
    focusKeyed(button("Put this in the message box", () => writeRequest(p, request), "btn primary"), `empty-tab:${p.id}`),
  ];
}

/** Build with no tasks. */
export function noTasks(p: Project): HTMLElement {
  return emptyTab({
    title: "No tasks yet",
    says: "Build shows this project's tasks: what's waiting, what agents are working on, and what's done.",
    // On the server there is no Concierge to ask: the board has its own form for a new task. A Viewer can't add one.
    next: onServer(p.id) || accessIn(p.id) === "viewer" ? [] : firstRequest(p, "Break the first version of this project into a few small tasks and add them to the board."),
  });
}
