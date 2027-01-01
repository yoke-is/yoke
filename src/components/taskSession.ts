// A task card's way to the session of the agent that worked on it, or why there is none.
import { setView, state } from "../app";
import { agents } from "../agents";
import { agentName, claimNames } from "../agentLogic";
import type { Bead } from "../boardLogic";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { callOwner, isGuestIn, onServer } from "../role";
import { agentWork } from "./agentsPanel";
import { openLive } from "./liveView";
import { otherMacs } from "./remoteAgents";

/** `leave` is called first when a session opens, for a task open over a page outside its project. */
export function taskSession(p: Project, b: Pick<Bead, "id" | "assignee">, leave?: () => void): HTMLElement {
  const none = (why: string) => h("p", { class: "task-session muted" }, why);
  // Only the host's window opens a session; these say nothing about this task's own.
  if (onServer(p.id)) return none("An agent's session opens only on the Mac it runs on.");
  if (isGuestIn(p.id)) return none(callOwner("Only the project owner can open an agent's session.", p.id));
  const who = b.assignee?.trim().toLowerCase() ?? "";
  let unread = false;
  const all = [p, ...otherMacs(p)].flatMap((r) => {
    const st = state.status.get(r.id), here = r === p, mac = { host: r.kitchen.host, name: r.name };
    if (st && typeof st === "object" && "agents" in st) return st.agents.map((a) => {
      const shown = agentName(r, a, agents.aliases[r.id]), { task } = agentWork(r, a, !here, p.id);
      const names = here ? [a.name, shown] : claimNames(a.name, mac);
      return { r, a, here, shown, now: task?.bead === b.id && task.project === p.id, held: names.some((n) => n.toLowerCase() === who) };
    });
    // Another Mac matters only when the task's holder is named after it.
    unread ||= here || claimNames("", mac).some((prefix) => who.startsWith(prefix.toLowerCase()));
    return [];
  });
  // Who is on it now, else who holds it.
  const found = [all.filter((x) => x.now), all.filter((x) => x.held)].find((l) => l.length);
  if (found) return h("div", { class: "task-session" }, ...found.map(({ r, a, here, shown }) => focusKeyed(button(`Open ${shown}'s session${here ? "" : ` on ${r.name}`}`, () => {
    leave?.();
    if (state.view !== "chat") setView("chat");
    openLive(r, a.name);
  }, "link"), `task-session:${r.id}:${a.name}`)));
  if (unread) return none("Yoke can't read the agents right now, so there's no session to open.");
  // The name may be a person's or a removed agent's, which can't be told apart: true of both, and of nobody.
  return none("No agent that's here now is recorded on this task.");
}
