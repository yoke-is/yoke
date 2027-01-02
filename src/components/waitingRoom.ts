// What a joined project shows before anything of it can: that this person waits to be let in, or that it is loading.

import { state, type GuestView } from "../app";
import { chat } from "../chat";
import { h } from "../dom";
import type { Project } from "../logic";
import { browserGuest } from "../platform";
import { isGuestIn, joinedIn, shutOut } from "../role";
import { spelled } from "../spelledName";

/** Whether this guest joined the project but isn't let in yet. */
function waitsForAdmit(v: GuestView): boolean {
  return !v.admitted && !shutOut(v) && !v.other_account && !v.not_let_in && !v.problem;
}

/** The name of who was asked to let this guest in, when it is known. */
export const askedName = (v: GuestView): string | null => spelled(v.asked?.name ?? "") || null;

/** Whom the wait is for, and whether they can answer now, as far as the server has said. */
function whoWasAsked(v: GuestView): string {
  const name = askedName(v);
  if (!v.asked) return "The person who shared it still has to let you in.";
  const who = name ?? "The person who shared it";
  return v.asked.here
    ? `${who} has been asked to let you in and is online now.`
    : `${who} has been asked to let you in but isn't online in this project now. They'll see it when they open it in Yoke.`;
}

/** Whether a joined project's first data can still arrive: this guest is let in, and both ends are connected. */
export function onItsWay(p: Project): boolean {
  const v = joinedIn(p.id);
  return !!v && isGuestIn(p.id) && v.admitted && !shutOut(v) && !v.problem && v.connected && v.host_online;
}

/** Whether the project's first word came: its agents, or that none are running. */
function heard(p: Project): boolean {
  const status = state.status.get(p.id);
  return !!status && typeof status === "object" && ("agents" in status || status.kind === "agents_closed");
}

/** What the Board says of a joined project's tasks that haven't come; null when they can't now. The host
 *  sends them ahead of its agents, so agents without tasks can mean it has none set up. */
export function tasksAwaited(p: Project): string | null {
  if (!onItsWay(p)) return null;
  return heard(p) ? "No tasks have come yet." : "Loading tasks…";
}

/** In place of a joined project's empty view: that this guest waits to be let in, or, in the chat of
 *  one let in, that nothing has come from the project yet. Null once there is anything to show. */
export function waitingRoom(p: Project, where: "chat" | "board" | "library"): HTMLElement | null {
  const v = joinedIn(p.id);
  if (!v || !isGuestIn(p.id) || chat.threads.get(p.id)?.length) return null;
  if (waitsForAdmit(v)) {
    // The web app takes no message until the room key comes, which a single-use link brings only then.
    const writes = where === "chat" && v.access !== "viewer" && !browserGuest;
    return h("div", { class: "chat-start", role: "status" },
      h("h2", {}, "Waiting to be let in"),
      h("p", { class: "muted" }, `You've joined ${p.name}. ${whoWasAsked(v)} Its chat and Board show here once they ${v.asked ? "let you in" : "do"}. ${writes
        ? "You can write a message now: it goes once they let you in."
        : "There's nothing more for you to do."}`));
  }
  // The agents, or that none are running, come with the project's first word, even when nobody has
  // written in its chat.
  return where === "chat" && onItsWay(p) && !heard(p)
    ? h("p", { class: "muted", role: "status" }, "Loading the chat…")
    : null;
}
