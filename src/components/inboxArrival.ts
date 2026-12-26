// An Inbox item can belong to a project other than the one that was open. Opening one says which
// project the person is in now, over its chat or Board, with the way back to where they were.
import "./inboxArrival.css";
import { X } from "lucide";
import { inboxShown, refreshProject, render, setMode, state } from "../app";
import { button, focusKeyed, h } from "../dom";
import { iconButton } from "./icons";
import type { Project } from "../logic";

/** `landed` once the project has been drawn: opening an item can draw the old project first. */
let arrival: { project: string; landed: boolean; back: () => void } | null = null;

/** Reads what the Inbox shows (its search and filter) and gives back what puts it there again. */
let keepPlace: () => () => void = () => () => {};
export function onLeavingInbox(keep: typeof keepPlace) {
  keepPlace = keep;
}

/** The Inbox's own scroller, whether it is the Inbox page or your inbox under People. */
const scroller = () => document.querySelector<HTMLElement>(".window > main");

/** An Inbox item is about to open `project`. Call it before anything changes the page. */
export function leaveInboxFor(project: string) {
  arrival = null;
  const { selected: from, mode } = state;
  if (!inboxShown() || from === project) return;
  const restore = keepPlace();
  const top = scroller()?.scrollTop ?? 0;
  arrival = {
    project,
    landed: false,
    back: () => {
      arrival = null;
      restore();
      // Not select(): it would draw that project's chat on the way, and count it as read.
      if (from && state.projects.some((p) => p.id === from)) {
        state.selected = from;
        void refreshProject(from, false);
      }
      setMode(mode);
      const main = scroller();
      if (main) main.scrollTop = top;
    },
  };
}

/** The strip naming `p` when an Inbox item brought the person to it, until they leave it or close it.
 *  Asked on every draw, so leaving is noticed. */
export function arrivalBar(p: Project | undefined): HTMLElement | null {
  if (!arrival) return null;
  if (!p || state.mode.kind !== "view" || p.id !== arrival.project) {
    if (arrival.landed) arrival = null;
    return null;
  }
  arrival.landed = true;
  const { back } = arrival;
  const close = () => {
    arrival = null;
    render();
  };
  return h("div", { class: "inbox-arrival", role: "group", "aria-label": `Now in ${p.name}` },
    h("span", { class: "inbox-arrival-at" }, "Now in ", h("strong", { title: p.name }, p.name)),
    focusKeyed(button("Back to Inbox", back, "btn inbox-arrival-back"), "inbox-arrival-back"),
    focusKeyed(iconButton(X, "Close", close, "inbox-arrival-close"), "inbox-arrival-close"));
}
