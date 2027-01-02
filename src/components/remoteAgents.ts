// The agents panel's other Macs: each of the host's other Macs, with its lead and its agents,
// shown in every project this Mac hosts. A Mac's name shows its lead's live screen over the chat
// that is open; its chat opens from the row's menu, as selecting a project does.

import { forgetMac, select, setMode, state } from "../app";
import { conciergeName } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, isRemoteAgent, isUnreachable, orderAgents, type AgentState, type Project } from "../logic";
import { ensureBrief } from "../agents";
import { ensureBeadIds } from "../chat";
import { cachedForm } from "./forms";
import { renameForm } from "./sidebar";
import { trashButton } from "./trash";
import { remoteProblem } from "../remoteStatus";
import { macRestartSays, restartOf } from "../kitchenRestartLogic";
import { restartNote } from "./kitchenRestart";
import { heldNote } from "./startAgents";
import { remoteProblemNote } from "./remoteProblem";
import { CircleAlert, Monitor, Unplug } from "lucide";
import { icon } from "./icons";
import { menuItem, rowMenu } from "./rowMenu";
import { isGuestIn } from "../role";
import { openLive } from "./liveView";
import { roleChip } from "./memberMacs";

/** Draws one of another Mac's agents: the Agents panel's row, passed in so this module needn't import it. */
export type AgentRowOf = (r: Project, a: AgentState) => HTMLElement;

/** How each other Mac's agents fold under its row. */
export interface MacFold {
  /** The button that folds or shows the Mac's agents, beside its mark. */
  caret: (r: Project) => HTMLElement;
  /** Whether the Mac's agents are folded, by its own caret or its person's. */
  shut: (r: Project) => boolean;
  /** The rows still shown while folded: those that need the person, unless the Mac itself is folded. */
  keep: (r: Project, a: AgentState) => boolean;
  /** The person's own group is folded: a Mac's row shows only for a problem or a row it keeps. */
  personShut: boolean;
}

/** The Mac the person opened from a project's panel, and that project, for the Mac's way back. */
let openedFrom: { from: string; to: string } | null = null;

/** The host's other Macs, other than `here`; none in someone else's project, whose agents these aren't. */
export function otherMacs(here: Project): Project[] {
  if (isGuestIn(here.id)) return [];
  return state.projects.filter((r) => r.id !== here.id && isRemoteAgent(r));
}

/** Each other Mac's row, with `role`, what it is for, and `counts` of its agents (how many are working and idle), then its lead
 *  with its agents nested under it. */
export function macRows(here: Project, agentRow: AgentRowOf, counts?: (r: Project) => HTMLElement | null, fold?: MacFold, role?: (r: Project) => HTMLElement | null): HTMLElement[] {
  return otherMacs(here).flatMap((r) => {
    const head = remoteRow(r, here);
    const who = head.querySelector(":scope > .who");
    const chip = role?.(r);
    if (chip) who?.append(chip);
    const badge = counts?.(r);
    if (badge) who?.append(badge);
    // A row being renamed has no caret to show its agents again, so it folds nothing meanwhile.
    const kind = who?.querySelector(":scope > .kind");
    if (fold && kind) kind.after(fold.caret(r));
    const shut = !!fold && !!kind && fold.shut(r);
    const cooks = remoteCooks(r, agentRow, shut ? (a) => fold.keep(r, a) : undefined);
    if (shut && fold.personShut && !cooks && !head.matches(".problem, .disconnected")) return [];
    return [head, cooks].filter((x): x is HTMLElement => !!x);
  });
}

/** The heading over this Mac's own agents, when the person has other Macs too. */
export function thisMacHead(p: Project, role?: string): HTMLElement {
  const where = isRemote(p.kitchen.host) ? p.kitchen.host : "This Mac";
  return h("li", { class: "mac-head" }, h("span", { class: "kind" }, icon(Monitor)), h("span", { class: "name" }, where), roleChip(role));
}

/** Status is already polled for every project; read task facts without opening its chat. */
function remoteCooks(r: Project, agentRow: AgentRowOf, keep?: (a: AgentState) => boolean): HTMLElement | null {
  const st = state.status.get(r.id);
  const wrap = (...children: HTMLElement[]) => h("li", { class: "remote-cooks" }, ...children);
  if (!st || st === "loading") return keep ? null : wrap(h("p", { class: "note remote-cook-state" }, "Checking agents…"));
  const restart = restartOf(st);
  if (restart) {
    // Folded, only one that is starting goes: the others wait for the person.
    if (keep && restart.state === "starting") return null;
    return wrap(restartNote(r, restart, macRestartSays(restart, r.kitchen.host)));
  }
  if ("kind" in st) return wrap(h("p", { class: "note remote-cook-state" }, isUnreachable(st) ? `Can't reach ${r.kitchen.host}.` : `Couldn't read agents on ${r.kitchen.host}.`));
  if (state.role !== "guest") {
    ensureBrief(r.id, st.agents);
    ensureBeadIds(r.id);
  }
  // The Mac's lead is drawn as this Mac's is, with its agents nested under it.
  // Folded, only the rows `keep` picks stay, nested only under a lead that is drawn.
  const listed = orderAgents(st.agents);
  const all = keep ? listed.filter(keep) : listed;
  // It waits for the person, so it stays while the Mac is folded.
  const held = heldNote(r, "panel");
  if (!all.length) return held && wrap(held);
  const lead = all.some((a) => a.role === "sous");
  const rows = all.map((a) => {
    const row = agentRow(r, a);
    if (lead && a.role !== "sous") row.classList.add("agent-child");
    return row;
  });
  return wrap(...(held ? [held] : []), h("ul", { class: "agents remote-cook-list", "aria-label": `Agents on ${r.name}` }, ...rows));
}

/** The Mac's own row: its name shows its lead's live screen in place, leaving the window in the
 *  project it was in, and its menu opens its chat; how it is connected shows here, and its lead's
 *  state on the lead's row under it. */
function remoteRow(r: Project, here: Project): HTMLElement {
  const st = state.status.get(r.id);
  const problem = remoteProblem(r, st);
  const checking = !st || st === "loading";
  const restart = restartOf(st);
  const needsPerson = !!restart && restart.state !== "starting";
  const sous = !problem && st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
  const mark = h("span", { class: "kind" }, icon(problem ? problem.connected ? CircleAlert : Unplug : needsPerson ? CircleAlert : Monitor));
  mark.setAttribute("title", `${r.kitchen.host}${problem ? `, ${problem.label}` : checking ? ", checking connection" : restart ? `, its agents ${restart.state === "version" ? "can't be read" : restart.state === "off" ? "aren't running" : needsPerson ? "couldn't start again" : "are starting again"}` : sous ? `, ${conciergeName(r)} leads it` : ", no Concierge in swarm"}`);
  const host = state.role !== "guest";
  const lead = conciergeName(r);
  const openChat = () => { openedFrom = { from: here.id, to: r.id }; select(r.id); };
  const open = sous && host
    ? withContext(button(r.name, () => openLive(r, sous.name), "name"), controlContext(`Show ${lead}'s live screen on ${r.kitchen.host}`, r))
    : h("span", { class: "name" }, r.name);
  if (sous && host) open.setAttribute("title", `Show ${lead}'s live screen`);
  // Renamed here because the sidebar, where projects are renamed, doesn't list it.
  const renaming = host && state.mode.kind === "rename" && state.mode.id === r.id;
  // The sidebar doesn't list it, so forgetting it is here; its question takes a line of its own.
  const forget = host ? trashButton(`remove:${r.id}`, `Remove ${r.name}`, `Forget ${r.name}? Its Library and past sketches kept here are deleted. Links you shared from it stop working.`, "Forget", async () => { await forgetMac(r); }) : null;
  const asking = !!forget?.classList.contains("ask-del");
  // Its name shows the lead's live screen, so Open its chat and Rename are in the ⋯ menu, which
  // leaves the name as it is on hover.
  const more =
    host && !renaming
      ? rowMenu(
          `remote:${r.id}`,
          r.name,
          [
            withContext(menuItem("Open its chat", openChat, sous ? `Message ${lead} on ${r.kitchen.host}` : `Open the chat with ${r.name}`), controlContext(`Open the chat with ${r.name}, an agent on ${r.kitchen.host}`)),
            withContext(menuItem("Rename", () => setMode({ kind: "rename", id: r.id }), "Change its name in Yoke"), controlContext(`Rename ${r.name}`)),
            forget && !asking
              ? withContext(menuItem("Forget this Mac", () => forget.click(), `Remove it from Yoke; ${r.kitchen.host} keeps its agents`), controlContext(`Remove ${r.name}`))
              : null,
          ],
        )
      : null;
  return h(
    "li",
    { class: `agent mac-head remote-mac ${problem ? problem.connected ? "problem mark-amber" : "disconnected mark-red" : needsPerson ? "problem mark-amber" : checking ? "checking mark-gray" : "idle mark-gray"}` },
    renaming ? cachedForm(`rename:${r.id}:remote`, () => renameForm(r, false)) : h("span", { class: "who" }, mark, open),
    more ? h("span", { class: "acts" }, more.button) : null,
    more?.menu,
    problem ? remoteProblemNote(r, problem) : checking ? h("span", { class: "now" }, "Checking connection…") : !sous && !restart ? h("span", { class: "now" }, "No Concierge in swarm") : null,
    asking ? forget : null,
  );
}

/** For one of the person's Macs, opened from a project's panel: the way back to that project. Null
 *  otherwise: a Mac is never offered as a project, nor a project as a Mac. */
export function makeRemoteAgent(p: Project): HTMLElement | null {
  // The way back lasts while that Mac stays selected; reached another way later, it has none.
  if (openedFrom && state.selected !== openedFrom.to) openedFrom = null;
  if (isGuestIn(p.id) || !isRemoteAgent(p)) return null;
  const from = openedFrom?.to === p.id ? state.projects.find((x) => x.id === openedFrom!.from) : undefined;
  if (!from) return null;
  return h("p", { class: "note remote-switch" }, withContext(button(`Back to ${from.name}`, () => select(from.id), "link back"), controlContext(`Go back to ${from.name}`, from)));
}
