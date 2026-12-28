// The rows of the agents panel for Macs whose agents this window doesn't list one by one: other
// people's in a shared project, and the person's own that Yoke has no connection to.
import { Monitor } from "lucide";
import { state } from "../app";
import { h } from "../dom";
import type { Project } from "../logic";
import { noCounts, roleOf, roleWords, sharedCounts, type SharedMac } from "../memberMacsLogic";
import { isGuestIn, joinedIn } from "../role";
import { hostMemberMacs } from "../room";
import { countsBadge } from "./agentCounts";
import { icon } from "./icons";

/** Everyone's Macs in `p`: an invited person's from what the host shared, the host's own from its
 *  status and the others' from the room. */
export function sharedMacs(p: Project): SharedMac[] {
  const st = state.status.get(p.id);
  const sent = st && typeof st === "object" && "agents" in st ? (st.macs ?? []) : [];
  if (!isGuestIn(p.id)) return [...sent, ...hostMemberMacs(p)];
  // Only the host's Yoke takes counts back once they are old, so with it away none of them holds.
  return joinedIn(p.id)?.host_online ? sent : sent.map(({ agents: _, others: __, ...m }) => m);
}

/** What a Mac is for, beside its name; null when nobody said. */
export function roleChip(role: string | undefined): HTMLElement | null {
  const says = roleWords(role);
  return says && h("span", { class: "mac-role", title: says.title }, says.label);
}

/** The chip for the host's own Mac called `name`, one this window lists with its agents. */
export const ownRoleChip = (all: readonly SharedMac[], name: string) => roleChip(roleOf(all, name));

/** One Mac's row: its name, what it is for, and its agents' counts or why there are none. `counts`
 *  is false for the Mac the project's own agents are listed under. */
export function sharedMacRow(m: SharedMac, counts = true): HTMLElement {
  const none = counts ? noCounts(m) : null;
  return h(
    "li",
    { class: "mac-head shared-mac" },
    h("span", { class: "kind" }, icon(Monitor)),
    h("span", { class: "name", title: m.name }, m.name),
    roleChip(m.role),
    none ? h("span", { class: "mac-none" }, none) : counts ? countsBadge(sharedCounts(m)) : null,
  );
}
