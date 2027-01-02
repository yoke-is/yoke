import "../agents.css";
import { render, showNotice, state } from "../app";
import { remoteProblem } from "../remoteStatus";
import { remoteProblemNote } from "./remoteProblem";
import { kitchenDetails, restartNote, restartUnseen } from "./kitchenRestart";
import { heldNote } from "./startAgents";
import { macRestartSays, restartOf } from "../kitchenRestartLogic";
import { agents, autoRetire, clearFrontDesk, ensureBrief, keepAgent, renameAgent, renameConcierge, retireAgent } from "../agents";
import { clockKey, retireText, foundWaiting, retiresIn } from "../autoRetire";
import { agentName, conciergeName, guestWorkingLine, hasWork, heldDetails, heldLine, heldTone, kindOf, leadingBead, retireQuestion, rowTask, stateWord, taskBead, workingLine } from "../agentLogic";
import { beadTitle, chat, ensureBeadIds, isBlockedBead, loadBeadIds, threadTurns } from "../chat";
import { elapsed, oldestWaiting } from "../thread";
import { resumeBox } from "./pausedThread";
import { connectionsRunning } from "../stopSignal";
import { conciergeOff, exitedConcierge } from "../kitchenRestartLogic";
import { beadChip } from "./beadChip";
import { agentContext, controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { startSetup } from "../setup";
import { noAgentsForGuest, noAgentsYet } from "./noAgents";
import { agentRow, isUnreachable, orderAgents, peopleOnly, withoutAgents, type AgentState, type Project } from "../logic";
import { ownerGroups, rowOwnerLine, ownerTitle, withViewerFirst, type OwnerGroup } from "../ownerLogic";
import { modelText } from "../addAgent";
import { shownName, signedInPerson } from "../signin";
import { callOwner, featuresIn, isGuestIn, joinedIn, onServer, seesPictures } from "../role";
import { BotPlus, ChevronRight, Images, Monitor, PanelRightClose, PanelRightOpen, Pencil } from "lucide";
import { isFolded, isOpen, setFolded, setOpen } from "../agentOpen";
import { icon, iconButton } from "./icons";
import { kindIcon } from "./kindIcon";
import { macRows, makeRemoteAgent, otherMacs, thisMacHead, type MacFold } from "./remoteAgents";
import { addCounts, countMarks, countsLabel, type MarkCounts } from "../agentCountsLogic";
import { countsBadge } from "./agentCounts";
import { avatar } from "../photos";
import { ownPhoto } from "../profile";
import { sessionGroup } from "./sessionMembers";
import { plowChatsGroup } from "./plowChats";
import { replyTimes } from "./replyTimes";
import { nodeAgents } from "./nodeAgents";
import { listedOwnerAgents, ownerAgentsGroup } from "./ownerAgents";
import { ownerAgentCounts } from "../ownerAgentsLogic";
import { ownRoleChip, sharedMacRow, sharedMacs } from "./memberMacs";
import { agentsElsewhere, macsByMember, otherHostMacs, sharedCounts, type SharedMac } from "../memberMacsLogic";
import { liveCook, openLive } from "./liveView";
import { openPictures } from "./agentPanel";
import { ask, isAsking, trashButton } from "./trash";
import { markColor } from "./agentColor";
import { setAgentsPanelCollapsed } from "./panes";
import { atTip, leadAgents } from "../agentPrompts";
import { macClaim, taskGap, type LightColor, type OtherAgents } from "../agentLogic";
import { isRemote } from "../logic";
import { limitedChannel } from "./channelsPanel";
import { openAutonomy, openDialog, openInstructions, openSessionSetup } from "./dialogs";
import { browserGuest } from "../platform";
import { agentPreview, previewFailing, previewOf } from "./agentPreview";
import { withShortcut } from "../shortcuts";
import { leadsList } from "./leadsView";
import { menuItem, menuNote, rowMenu } from "./rowMenu";
import { keptPaused, setKeptPaused } from "./limitBanner";
import { spelled } from "../spelledName";
import { withHelpAsk } from "./helpAsk";
import { needsRestart, restartSays } from "../agentLogic";
import { isRestarting, releasedRuns, restartAgent } from "../agents";

/** Kitchen's own words for why it holds an agent, in the row's ⋯ menu. */
function detailsNote(details: string): HTMLElement {
  const note = menuNote(`Details: ${details}`);
  note.classList.add("held-details");
  return note;
}

/** The brief tickets each project's bead ids were last read for, and when. */
const beadsReadFor = new Map<string, { key: string; at: number }>();
const BEADS_MS = 60_000;

/** Right panel in the chat view: the project's agents, from `kitchen status`. In a channel that
 *  holds only some of them, those alone. */
export function agentsPanel(p: Project): HTMLElement {
  if (onServer(p.id)) return serverAgents(p);
  const panel = swarmAgents(p);
  const times = limitedChannel(p.id) ? null : replyTimes(p);
  if (times) panel.append(times);
  return panel;
}

/** The id of `p`'s swarm; empty while its agents can't be read. */
function swarmId(p: Project): string {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? st.kitchen_id : "";
}

function swarmAgents(p: Project): HTMLElement {
  const only = limitedChannel(p.id);
  const st = state.status.get(p.id);
  const problem = remoteProblem(p, st);
  let body: Node;
  /** Whether this project's agents are listed, with the person's other Macs among them. */
  let listed = false;
  // Another Mac's agents, and the jobs below, are the project's, never a channel's.
  const macs = only ? [] : otherMacs(p);
  // Everyone's Macs are the project's too: those of the viewer and of the host that this window doesn't
  // list with their agents, and each other person's.
  const everyMac = only ? [] : sharedMacs(p);
  const guest = isGuestIn(p.id);
  const myId = guest ? joinedIn(p.id)?.member : undefined;
  const members = macsByMember(everyMac, myId);
  const hostMacs = otherHostMacs(everyMac, guest ? [] : macs.map((r) => r.name));
  const myMacs = guest ? everyMac.filter((m) => !!m.member && m.member === myId) : hostMacs;
  /** The Mac the project's agents run on, and it as a row of its own, for when it heads none of them:
   *  not in the host's window when it has a row there already, or when no other Mac is listed. */
  const here = everyMac.find((m) => !m.member && m.here);
  const hostLists = !guest && (macs.length > 0 || myMacs.length > 0 || members.length > 0);
  const hereRow = !here || (!guest && (!hostLists || macs.some((r) => r.name === here.name))) ? [] : [!guest && p.kitchen.host === "local" ? { ...here, name: "This Mac" } : here];
  const macRole = (r: Project) => ownRoleChip(everyMac, r.name);
  /** Whether the note only says to wait: the agents are being read, or are starting again. */
  const passing = st === undefined || st === "loading" || restartOf(st)?.state === "starting";
  /** The Macs without agents listed here, below the jobs: the viewer's own, then each person's. */
  const macsAlone = () => {
    const head = (key: string, name: string, theirs: SharedMac[]) => theirs.length ? [personHead(p, { key, owner: { name, this_mac: false }, you: false, agents: [] }), ...(isFolded(p.id, `person:${key}`) ? [] : theirs.map((m) => sharedMacRow(m)))] : [];
    return [...(guest ? myMacs : [...hereRow, ...myMacs]).map((m) => sharedMacRow(m)), ...(guest ? head("host", hostsName(p), [...hereRow, ...hostMacs]) : []), ...members.flatMap((m) => head(`id:${m.member}`, m.name, m.macs))];
  };
  /** The project's own agents by person and Mac, or `note` in their place while they can't be listed. */
  const everyone = (ordered: AgentState[], note: Node | null = null) => {
    const ul = h("ul", { class: "agents" });
    // With more than one person's agents here, or the person's other Macs, each person gets a header
    // with their agents under it. The person's own come first: each of their Macs, this one first,
    // with its lead and that lead's agents nested under it.
    const me = signedInPerson();
    // A channel's panel lists only that channel's agents, so it has no row for a viewer with none there.
    const owned = ownerGroups(ordered, me, isGuestIn(p.id));
    const groups = only ? owned : withViewerFirst(owned, !!me || isGuestIn(p.id));
    // An Owner who joined has a row of their own on top, to add agents from, before they have any.
    const ownRow = macs.length > 0 || myMacs.length > 0 || (!guest && members.length > 0) || (!only && guest && canAddAgents(p));
    if (ownRow && !groups.some((g) => g.you)) groups.unshift({ key: "you", owner: null, you: true, agents: [] });
    /** The Macs drawn as rows under each person, by group. */
    const macsOf = new Map<string, SharedMac[]>([["you", myMacs]]);
    /** In someone else's project, the group of the person whose Mac the project's agents run on. */
    let hosts: string | null = null;
    if (guest && everyMac.some((m) => !m.member)) {
      const theirs = groups.filter((g) => !g.you && g.key);
      const g = theirs.find((g) => g.agents.some((a) => a.role === "sous")) ?? theirs[0];
      hosts = g?.key ?? "host";
      if (!g) groups.push({ key: hosts, owner: { name: hostsName(p), this_mac: false }, you: false, agents: [] });
      macsOf.set(hosts, hostMacs);
    }
    for (const m of members) {
      // The host's window knows the account an agent was added under; a member's id is theirs.
      const key = `id:${m.member}`;
      if (!groups.some((g) => g.key === key)) groups.push({ key, owner: { name: m.name, user_id: m.member, this_mac: false }, you: false, agents: [] });
      macsOf.set(key, m.macs);
    }
    // The agents of other projects on that Mac, without those the person's other Macs' rows count.
    const project = agentCounts(p, ordered);
    const swarms = macs.filter((r) => r.kitchen.host === p.kitchen.host).map(swarmId).filter((id) => id !== swarmId(p));
    // Without a swarm of its own running, the project has none of the agents there, so its host can't
    // say which are others': they all are.
    const noneHere = !swarmId(p) && !ordered.length;
    const elsewhere = agentsElsewhere(noneHere && here ? { ...here, others: here.agents } : here, swarms);
    // With the host's Yoke away an invited person's list is the last one sent, which counts nothing now.
    const away = guest && !joinedIn(p.id)?.host_online;
    for (const g of groups) {
      const person = groups.length > 1 || ownRow || !!macsOf.get(g.key)?.length ? personHead(p, g) : null;
      if (person) ul.append(person);
      // Each person's group, and each of their Macs, folds from its caret. Folded, it keeps its
      // counts; a person's keeps the rows that need them too, except those on a folded Mac, which hides every
      // agent on it.
      const personShut = !!person && isFolded(p.id, `person:${g.key}`);
      // The Mac the project's agents run on heads them once anyone's Macs are listed.
      const hostsHere = hostLists && g.you;
      const onMacs = hostsHere || (g.key === hosts && !!here);
      const heads = g.agents.length > 0 || !!note;
      const alone = onMacs && !heads ? hereRow : [];
      const theirMacs = macsOf.get(g.key) ?? [];
      const mac = !onMacs || !heads ? null : hostsHere ? thisMacHead(p, here?.role) : sharedMacRow(here!, false);
      if (mac) mac.querySelector(":scope > .kind")?.after(foldCaret(p, "mac:this", hostsHere ? "the agents on this Mac" : `the agents on ${here!.name}`, person ? `person:${g.key}` : undefined));
      const macShut = !!mac && isFolded(p.id, "mac:this");
      const shown = macShut ? [] : personShut ? g.agents.filter((a) => needsPerson(p, a)) : g.agents;
      // A kept row nests only under a lead that is drawn.
      const hasLead = shown[0]?.role === "sous";
      // Folded, a note stays only when it needs the person, as another Mac's does.
      const noted = !!note && onMacs && (!(personShut || macShut) || !passing);
      if (mac && (!personShut || shown.length || noted)) ul.append(mac);
      if (noted) ul.append(h("li", { class: "mac-note" }, note));
      const rows = shown.map((a) => {
        const agent = row(p, a);
        if (hasLead && a.role !== "sous") agent.classList.add("agent-child");
        if (onMacs) agent.classList.add("on-mac");
        return withContext(agent, agentContext(p, a));
      });
      ul.append(...rows);
      // Each other Mac is counted once, for its own row and for the person's.
      const macCount = new Map((g.you && !only ? macs : []).map((r) => [r.id, macCounts(r, p.id)]));
      const others = g.you && !only ? macRows(p, (r, a) => remoteAgentRow(r, a, p.id), (r) => countsBadge(macCount.get(r.id) ?? macCounts(r, p.id)), macFold(p, personShut, `person:${g.key}`), macRole) : [];
      ul.append(...others);
      if (!personShut) ul.append(...[...alone, ...theirMacs].map((m) => sharedMacRow(m)));
      // Each Mac's row counts its own agents, whatever project they are in; the person's row counts
      // theirs across their Macs, and not another person's in this project.
      const theirs = away ? countMarks([]) : agentCounts(p, g.agents);
      const counts = onMacs && elsewhere ? addCounts(theirs, elsewhere) : theirs;
      const onIt = countsBadge(!here?.agents ? counts : elsewhere ? addCounts(project, elsewhere) : project);
      if (mac && onIt) mac.append(onIt);
      // With only one person's agents in the header's total, their row doesn't repeat it.
      const all = groups.length > 1 || (!only && listedOwnerAgents(p).some((a) => !a.waiting)) ? countsBadge([...macCount.values(), ...theirMacs.map(sharedCounts)].reduce(addCounts, counts)) : null;
      if (person && all) person.append(all);
    }
    return ul;
  };
  if (problem && !problem.connected) body = remoteProblemNote(p, problem);
  else if (st === undefined || st === "loading") body = h("p", { class: "note" }, "Checking…");
  else if (restartOf(st)) body = restartNote(p, restartOf(st)!);
  else if ("kind" in st) body = isUnreachable(st) || !st.details
    ? h("p", { class: "note" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message)
    : h("div", { class: "note restart-off" }, h("p", {}, "Yoke couldn't read this project's agents."), kitchenDetails(`panel:${p.id}`, st.details));
  else if (withoutAgents(p)) body = noAgentsYet(p);
  else if (peopleOnly(p, st) && !listedOwnerAgents(p).length) body = noAgentsForGuest(canAddAgents(p) ? () => addAgents(p) : null);
  else {
    readRowInputs(p, st.agents);
    const ordered = orderAgents(only ? st.agents.filter((a) => only.agents.includes(a.name)) : st.agents);
    const led = ordered[0]?.role === "sous";
    const leadsRow = (a: AgentState) => {
      const agent = row(p, a);
      if (led && a.role !== "sous") agent.classList.add("agent-child");
      return withContext(agent, agentContext(p, a));
    };
    const ul = only ? (ordered.length ? everyone(ordered) : h("p", { class: "note" }, "None of this channel's agents are in the project now.")) : leadsList(p, ordered, leadsRow, () => everyone(ordered), () => macRows(p, (r, a) => remoteAgentRow(r, a, p.id), (r) => countsBadge(macCounts(r, p.id)), macFold(p, false), macRole).concat(macsAlone())) ?? everyone(ordered);
    body = problem ? h("div", {}, remoteProblemNote(p, problem), ul) : ul;
    listed = true;
  }
  // While this project's own agents can't be listed, the person's Macs keep their places.
  // An invited person's note is about the project, not one of the Macs, so it goes above them all.
  if (!listed && (macs.length || members.length || (guest && everyMac.length))) body = guest ? h("div", {}, body, everyone([])) : everyone([], body);
  const { heading, head } = panelHead(`Agents in ${only ? `#${only.name}` : p.name}`);
  const add = canAddAgents(p) ? focusKeyed(iconButton(BotPlus, `Add agents to ${p.name}`, () => addAgents(p), "panel-add-agent"), "panel-add-agent") : null;
  if (add) withShortcut(add, "add-agent");
  // A channel's panel lists only its own agents; the pictures are every agent's.
  // The panel it opens takes this one's place, button and all, so focus goes on to that one's X.
  const pictures = only || !seesPictures(p.id) ? null : withContext(focusKeyed(iconButton(Images, "Latest pictures from the agents", () => openPictures(p), "panel-pictures"), "panel-pictures", "pictures-close"), controlContext("Show the latest picture from each agent", p));
  if (pictures) head.firstElementChild!.append(pictures);
  if (add) head.firstElementChild!.append(add);
  const total = agentsTotal(p);
  const counts = total ? countsBadge(total) : null;
  if (counts) head.append(counts);
  return withHelpAsk(h("aside", { class: "panel" }, head, makeRemoteAgent(p), only ? null : savedFrontDesk(p, st), only ? null : heldNote(p, "panel"), body, only ? null : ownerAgentsGroup(p), only ? null : nodeAgents(p), only ? null : sessionGroup(p, (name) => openSessionSetup(p.id, name)), only ? null : plowChatsGroup(p)), heading, "the agents list");
}

/** Add agents to `p`: to one without any, this Mac is set up to run them first. */
function addAgents(p: Project) {
  if (withoutAgents(p)) void startSetup();
  else openDialog("bots", p.id);
}

/** The agents panel's band: its fold button and heading on one line, which the panel's own buttons
 *  join; its total goes after them, on a line of its own when it doesn't fit beside them. */
function panelHead(named: string): { heading: HTMLElement; head: HTMLElement } {
  // The band shortens a long name: the title still says it whole.
  const heading = h("h2", { title: named }, h("span", { class: "panel-name" }, named));
  // Each of the two buttons goes with the press, so the keyboard goes on from the other.
  const collapse = focusKeyed(iconButton(PanelRightClose, "Collapse the agents panel", () => {
    setAgentsPanelCollapsed(true);
    render();
  }, "agents-collapse"), "agents-collapse", "agents-panel-open");
  return { heading, head: h("div", { class: "panel-head" }, h("div", { class: "panel-title" }, collapse, heading)) };
}

/** The agents the agents panel lists for `p`, counted by their marks: the swarm's on this Mac and the
 *  person's other Macs, and those each Owner added from their own. It is its header's total, and what
 *  the button that opens it again shows while it is folded away. Node agents and sessions have
 *  groups of their own. */
export function agentsTotal(p: Project): MarkCounts | null {
  if (onServer(p.id)) return null;
  const only = limitedChannel(p.id);
  // Another Mac's agents, and the Owners', are the project's, never a channel's.
  const theirs = only ? [] : listedOwnerAgents(p);
  const macs = [...(only ? [] : otherMacs(p)).map((r) => macCounts(r, p.id)), ...(theirs.length ? [ownerAgentCounts(theirs)] : [])];
  const st = state.status.get(p.id);
  const problem = remoteProblem(p, st);
  if (!(problem && !problem.connected) && st && st !== "loading" && !restartOf(st) && !("kind" in st)) {
    return macs.reduce(addCounts, agentCounts(p, only ? st.agents.filter((a) => only.agents.includes(a.name)) : st.agents));
  }
  return macs.length ? macs.reduce(addCounts) : null;
}

/** Read what this project's rows are drawn from: the tickets' brief and the bead ids they name,
 *  again as those change. The panel and its folded button both count from them. */
function readRowInputs(p: Project, list: AgentState[]) {
  if (isGuestIn(p.id)) {
    // The host's tickets stay the host's: the room's agents name each task by its bead,
    // and the Board the room shares has the bead's title.
    const last = beadsReadFor.get(p.id);
    if (!last || Date.now() - last.at >= BEADS_MS) {
      beadsReadFor.set(p.id, { key: "", at: Date.now() });
      void loadBeadIds(p.id);
    }
    return;
  }
  ensureBrief(p.id, list);
  ensureBeadIds(p.id);
  // New tickets may name a bead filed since the ids were read, and claims change: read
  // again when the tickets change or the last read is a minute old (a failed one too).
  const tickets = agents.briefs.get(p.id)?.tickets;
  const key = tickets ? JSON.stringify(tickets) : "";
  const last = beadsReadFor.get(p.id);
  if (tickets && (last?.key !== key || Date.now() - last.at >= BEADS_MS)) {
    beadsReadFor.set(p.id, { key, at: Date.now() });
    void loadBeadIds(p.id);
  }
}

/** The button in the chat's bar that opens the agents panel again, while it is folded away. It carries the
 *  panel's total, so an agent that needs the person still shows red, and says why the agents of
 *  this project or another of the person's Macs aren't listed. */
export function agentsPanelOpener(p: Project): HTMLElement {
  const macs = [p, ...(limitedChannel(p.id) ? [] : otherMacs(p))];
  // A row is red for its ticket's task only once the brief and the bead ids are read, which the
  // panel does as it draws its rows: folded, the button reads them for its count.
  const shown = state.status.get(p.id);
  if (shown && typeof shown === "object" && "agents" in shown) readRowInputs(p, shown.agents);
  if (!isGuestIn(p.id)) {
    for (const r of macs.slice(1)) {
      const st = state.status.get(r.id);
      if (st && typeof st === "object" && "agents" in st) {
        ensureBrief(r.id, st.agents);
        ensureBeadIds(r.id);
      }
    }
  }
  const total = agentsTotal(p);
  // Each Mac's agents that aren't listed, by why: starting again needs nothing from the person;
  // a failed restart, or agents that can't be read, do.
  const why = (r: Project): "starting" | "failed" | "off" | "unread" | null => {
    const st = state.status.get(r.id);
    // What an invited person is told in place of `not_running`.
    if (st && typeof st === "object" && "kind" in st && st.kind === "agents_closed") return "off";
    if (!st || typeof st !== "object" || !("kind" in st)) return null;
    const restart = restartOf(st);
    return !restart || restart.state === "version" ? "unread" : restart.state;
  };
  const own = why(p);
  const others = macs.slice(1).map(why);
  const ofOthers = (w: string) => others.filter((x) => x === w).length;
  const says = { starting: "starting again", failed: "couldn't start again", off: "aren't running", unread: "can't be read" } as const;
  // One whose status is an error is in `why` already.
  const exited = macs.filter((r) => !isGuestIn(r.id) && why(r) === null && conciergeOff(state.status.get(r.id)));
  const said = [
    total && countsLabel(total),
    own ? `this project's agents ${says[own]}` : null,
    ...(["unread", "failed", "off", "starting"] as const).map((w) => {
      const n = ofOthers(w);
      return n ? `${n === 1 ? "another Mac's agents" : `${n} other Macs' agents`} ${says[w]}` : null;
    }),
    ...exited.map((r) => `${conciergeName(r)}${r === p ? "" : ` on ${r.kitchen.host}`} isn't running`),
  ].filter(Boolean).join("; ");
  // An invited person can't start the owner's agents, so those being off isn't theirs to see to.
  const needs = [isGuestIn(p.id) && own === "off" ? null : own, ...others].some((w) => w === "unread" || w === "failed" || w === "off") || exited.length > 0;
  const b = focusKeyed(iconButton(PanelRightOpen, said ? `Open the agents panel: ${said}` : "Open the agents panel", () => {
    setAgentsPanelCollapsed(false);
    render();
  }, "agents-panel-open"), "agents-panel-open", "agents-collapse");
  const counts = total ? countsBadge(total) : null;
  if (counts) {
    // The button's own name says the counts.
    counts.removeAttribute("role");
    counts.removeAttribute("aria-label");
    counts.setAttribute("aria-hidden", "true");
    b.append(counts);
  }
  if (needs) b.append(h("span", { class: "agents-unread-mark", "aria-hidden": "true" }));
  return b;
}

/** The failed restarts the folded panel would show, so each is still read out. */
export function foldedRestarts(p: Project): HTMLElement[] {
  return [p, ...(limitedChannel(p.id) ? [] : otherMacs(p))].flatMap((r) => {
    const restart = restartOf(state.status.get(r.id));
    return restart?.state === "failed" ? [restartUnseen(r, restart, r === p ? undefined : macRestartSays(restart, r.kitchen.host))] : [];
  });
}

/** The agents of a project on the server: those that have written in its chat, and whose each is. The
 *  server keeps no roster and doesn't know what any of them is doing, so none is said here. */
function serverAgents(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
  return h("aside", { class: "panel" }, panelHead(`Agents in ${p.name}`).head,
    list.length
      ? h("ul", { class: "agents server-agents" }, ...list.map((a) => h("li", {}, h("span", { class: "name" }, a.name), a.owner?.name ? h("span", { class: "note" }, ` · ${spelled(a.owner.name)}'s`) : null)))
      : h("p", { class: "note" }, "An agent shows here once it has written in the chat."));
}

/** Whether this window may open Add agents for `p`. */
function canAddAgents(p: Project): boolean {
  return featuresIn(p.id).addAgents && !browserGuest;
}

/** The name of the person whose project this window joined, as their Yoke shares it. */
const hostsName = (p: Project): string => joinedIn(p.id)?.host?.name ?? "";

/** A person's header: their avatar and name. The viewer's own shows their sign-in's name and photo,
 *  whichever names their agents were recorded under. */
function personHead(p: Project, g: OwnerGroup<AgentState>): HTMLElement {
  const guest = isGuestIn(p.id);
  const me = g.you ? signedInPerson() : null;
  const signedIn = me ? shownName(me) : "";
  // A name recorded as an email shows as the email's local part, as a signed-in name does, unless
  // that would read as the viewer's own name on someone else's header.
  const recorded = g.owner?.name.trim() ?? "";
  const local = /^[^@\s]+@[^@\s]+$/.test(recorded) ? spelled(recorded.split("@")[0]) : spelled(recorded);
  const viewer = signedInPerson();
  const taken = !g.you && !!viewer && local.toLowerCase() === shownName(viewer).toLowerCase();
  const name = signedIn || (taken ? spelled(recorded) : local) || (g.you ? "You" : "Someone unknown");
  // This Mac's account often has the viewer's own name, also when they said its agents aren't theirs.
  const mac = taken && !guest && g.owner?.this_mac ? " · this Mac" : "";
  const title: Record<string, string> = me ? { title: signedIn ? `Your agents, signed in to Yoke as ${signedIn}` : "Your agents" } : g.owner ? { title: callOwner(ownerTitle(g.owner, guest)) } : {};
  return h("li", { class: "owner-head", ...title }, g.owner || g.you ? avatar(name, me ? ownPhoto() : null) : null, foldCaret(p, `person:${g.key}`, g.you ? "your agents" : `${name}'s agents${mac}`), h("span", { class: "owner-name" }, `${name}${mac}`));
}

/** Folds a group of the panel's rows, or shows it again; the choice is kept. Inside a folded `parent`
 *  (a Mac under its folded person) the group reads folded too, and showing it shows the parent. */
function foldCaret(p: Project, group: string, what: string, parent?: string): HTMLElement {
  const inShut = !!parent && isFolded(p.id, parent);
  const shown = !inShut && !isFolded(p.id, group);
  const b = button(icon(ChevronRight, 14), () => {
    if (inShut) setFolded(p.id, parent, false);
    setFolded(p.id, group, shown);
    render();
  }, "fold-caret");
  b.setAttribute("aria-expanded", String(shown));
  b.setAttribute("aria-label", `${shown ? "Fold" : "Show"} ${what}`);
  return b;
}

/** How the person's other Macs fold: each from its own caret, and all of them with the person's. */
function macFold(p: Project, personShut: boolean, person?: string): MacFold {
  return {
    caret: (r) => foldCaret(p, `mac:${r.id}`, `the agents on ${r.name}`, person),
    shut: (r) => personShut || isFolded(p.id, `mac:${r.id}`),
    keep: (r, a) => !isFolded(p.id, `mac:${r.id}`) && needsPerson(r, a, true, p.id),
    personShut,
  };
}

/** Whether an agent's row needs its person (a red mark: held, or its question or task waits on them) or is
 *  a Concierge that exited, so a folded person still shows it. `remote` and `panel` as for `row`. */
function needsPerson(p: Project, a: AgentState, remote = false, panel: string | null = null): boolean {
  return (exitedConcierge(a) && !isGuestIn(p.id)) || agentMark(p, a, rowTaskOf(p, a, remote, panel).task).color === "red";
}

/** A Front desk an earlier version saved still gets first the messages that name no agent and that
 *  instant replies don't take: say so, with the way back to the Concierge, since the panel no longer
 *  offers the choice. One no longer in the swarm takes none:
 *  the lead gets its messages. */
function savedFrontDesk(p: Project, st: ReturnType<typeof state.status.get>): HTMLElement | null {
  const desk = agents.frontDesks[p.id];
  if (!desk || isGuestIn(p.id)) return null;
  if (!st || typeof st !== "object" || !("agents" in st) || !st.agents.some((a) => a.name === desk && a.role !== "sous")) return null;
  const back = button("Send them to the Concierge", () => void clearFrontDesk(p.id), "front-desk-clear");
  if (agents.clearingFrontDesk.has(p.id)) back.setAttribute("disabled", "");
  return h("p", { class: "note front-desk-saved" }, `Some messages that name no agent still go to ${agentName(p, { name: desk }, agents.aliases[p.id])} first. `, back);
}

/** A row for an agent on another Mac, under that Mac: a local row, live screen and ⋯ actions included.
 *  Its screen is read over SSH only while the row is open, as on that Mac's own panel. */
export function remoteAgentRow(r: Project, a: AgentState, panel: string | null = state.selected): HTMLElement {
  return withContext(row(r, a, true, panel), agentContext(r, a));
}

/** The tickets an agent's row reads, the first of them, and the task it shows. `panel` as for `row`. */
function rowTaskOf(p: Project, a: AgentState, remote = false, panel: string | null = null) {
  const tickets = agents.briefs.get(p.id)?.tickets;
  const first = a.active ? tickets?.[a.active] : undefined;
  const own = taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), chat.beadClaims.get(p.id));
  // A blocked task the agent only claimed gives way to one it works on from the panel's board.
  const stuck = !!own && isBlockedBead(p.id, own) && !taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), undefined);
  const sure = stuck ? null : own;
  const board = remote ? panel : null;
  // `remote` also covers this Mac's agents in a project that isn't open: only another Mac's sign after their Mac.
  const claim = board && board !== p.id && !sure && isRemote(p.kitchen.host) ? claimOn(board, p, a) : null;
  const claimed = stuck && board && claim?.bead && isBlockedBead(board, claim.bead) ? null : claim?.bead;
  const task = rowTask(sure, first, p.id, board, chat.beadIds.get(board ?? "") ?? new Set(), claimed) ?? rowTask(own, first, p.id, null, new Set());
  return { tickets, first, task, unsure: !task && !!claim?.unsure };
}

/** The task `a`, on another Mac `r`, claimed on `panel`'s board. */
function claimOn(panel: string, r: Project, a: AgentState): ReturnType<typeof macClaim> {
  return macClaim(a.name, macOf(r), chat.beadClaims.get(panel), otherAgents(panel, r, a), (bead) => isBlockedBead(panel, bead));
}

const macOf = (p: Project) => ({ host: p.kitchen.host, name: p.name });

const agentNames = (p: Project): string[] | null => {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? st.agents.map((x) => x.name) : null;
};

/** The agents `panel`'s panel lists beside `a` on another Mac `r`, by Mac, and those beside it in `r`
 *  when the panel doesn't list `r` (its agents open in the side panel all the same).
 *  A project that shares `r`'s swarm lists `a` itself again. */
function otherAgents(panel: string, r: Project, a: AgentState): OtherAgents {
  const here = state.projects.find((x) => x.id === panel);
  if (!here) return [{ mac: null, agents: null }];
  const names = (x: Project) => {
    const same = x.kitchen.host === r.kitchen.host && x.kitchen.name === r.kitchen.name;
    return same ? (agentNames(x) ?? []).filter((n) => n !== a.name) : agentNames(x);
  };
  return [...new Set([here, ...otherMacs(here), r])].map((x) => ({ mac: x.id === panel && !isRemote(x.kitchen.host) ? null : macOf(x), agents: names(x) }));
}

/** The colour an agent's square is drawn in, and why, given the task its row shows: its row's mark
 *  and the counts over it both read it here, so they agree whichever rows a folded tree leaves out.
 *  A borrowed task's state comes from the panel's board, so another Mac's square can stay a calmer colour. */
function agentMark(p: Project, a: AgentState, task: ReturnType<typeof rowTaskOf>["task"]): { color: LightColor; why: string } {
  return markColor(p, a, task && task.project !== p.id ? task : undefined);
}

/** How many of `list`, agents of project `p`, are drawn in each colour, and how many gray ones are stopped. */
function agentCounts(p: Project, list: readonly AgentState[], remote = false, panel: string | null = null): MarkCounts {
  const colors = list.map((a) => agentMark(p, a, rowTaskOf(p, a, remote, panel).task).color);
  return countMarks(colors, list.filter((a, i) => a.state === "stopped" && colors[i] === "gray").length);
}

/** Another Mac's agents counted as `panel`'s panel draws them; none while they can't be read. */
function macCounts(r: Project, panel: string): MarkCounts {
  const st = state.status.get(r.id);
  return agentCounts(r, st && typeof st === "object" && "agents" in st ? st.agents : [], true, panel);
}

/** What `a` in `p` works on: its task's bead and the project that holds it, the ticket's first
 *  line, and the words for it. `remote` and `panel` as for `row`. */
export function agentWork(p: Project, a: AgentState, remote = false, panel: string | null = null) {
  const { tickets, first, task, unsure } = rowTaskOf(p, a, remote, panel);
  const bead = task?.bead ?? null;
  const beadProject = task?.project ?? p.id;
  // The ticket names the pill's bead: its line is the tooltip, and the row keeps its words after the id.
  const named = !!first && !!bead && leadingBead(first, new Set([bead])) === bead;
  const doing = isGuestIn(p.id) ? guestWorkingLine(a, bead ? beadTitle(beadProject, bead) : undefined) : named ? ticketWords(first!, bead!) : workingLine(a, tickets);
  return { task, bead, beadProject, first, named, doing, unsure };
}

/** `panel` is the project whose panel shows this row; a remote row's ticket may cite its tasks. */
function row(p: Project, a: AgentState, remote = false, panel: string | null = null): HTMLElement {
  const r = agentRow(a);
  const guest = isGuestIn(p.id);
  const kind = kindOf(a.backend);
  const model = modelText(a.model, a.effort);
  const shown = agentName(p, a, agents.aliases[p.id]);
  const sous = a.role === "sous";
  const { task, bead, beadProject, first, named, doing, unsure } = agentWork(p, a, remote, panel);
  // Closed, a row is its mark and the pill of its task in place of its name (the Concierge keeps its
  // name, as does an agent with no task); open, it shows its name and today's detail. A closed row's
  // screen isn't read.
  const opened = isOpen(p.id, a.name);
  // Another Mac's task opens over this chat (`openProjectTask`), as its live screen and dialogs do.
  const pill = bead ? taskPill(bead, beadProject, named ? first : undefined) : null;
  const closedPill = !opened && !sous ? pill : null;
  // The host sees the agent's screen live; the ticket's words show until it's read, and a
  // held agent's reason stays above it.
  const watchable = !guest;
  const preview = !watchable || !opened ? null : agentPreview(p.id, a.name);
  const previewing = !!preview && previewOf(p.id, a.name).length > 0;
  const tip = atTip(p, a.name);
  const held = heldLine(a, tip, leadAgents(p).includes(a.name));
  const line = held || (previewing ? "" : doing);
  const open = liveCook();
  const watching = open?.project === p.id && open.cook === a.name;
  const details = heldDetails(a, tip);
  const now = line ? h("span", { class: "now", ...(details ? { title: details } : {}) }, line) : null;
  // Nothing else to show: a quiet hint keeps the live view one click away.
  const hint = preview && !now && !previewing ? h("span", { class: "hint" }, previewFailing(p.id, a.name) ? "Can't read the screen" : "Show the live screen") : null;
  // The line and the preview open the live view; its Take control acts with the host's own sign-ins (D9).
  // Closed, only why the agent is held stays, still one click from the screen a person may have to act on.
  const live = (...parts: (Element | null)[]) => {
    const b = button(parts, () => openLive(p, a.name), "peek");
    b.setAttribute("aria-label", `Live view of ${shown}: ${line || stateWord(a)}`);
    b.setAttribute("title", "Open the live view");
    if (watching) b.setAttribute("aria-pressed", "true");
    return withContext(b, controlContext(`Show ${shown}'s live screen`, p));
  };
  // `openLive` closes a view already open for this agent; this item only opens.
  const watch = withContext(menuItem("Open live view", () => { if (!watching) openLive(p, a.name); }), controlContext(`Show ${shown}'s live screen`, p));
  watch.prepend(icon(Monitor, 14));
  const peek = !opened ? (held ? (watchable ? live(now) : now) : null) : !preview ? now : live(icon(Monitor, 12), now, hint, preview);
  const owned = rowOwnerLine(a.owner, p.kitchen.host, signedInPerson(), guest);
  const owner = opened && owned && a.owner ? h("span", { class: "owner", title: callOwner(ownerTitle(a.owner, guest), p.id) }, callOwner(owned, p.id)) : null;
  const box = sous ? resumeBox(p) : null;
  const paused = box ? h("span", { class: "now thread-paused" }, `Agents' thread paused. To resume it, write in ${box}.`) : null;
  const off = exitedConcierge(a) && !guest && connectionsRunning() ? h("span", { class: "not-running" }, "Not running") : null;
  const tone = heldTone(a, tip || leadAgents(p).includes(a.name));
  const roleLine = (opened ? [r.role, model] : closedPill ? [] : [r.role]).filter(Boolean).join(" · ");
  // A closed row on a task is its mark, arrow and pill alone: the mark's colour says its state.
  const status = !opened && !closedPill && tone === "ok"
    ? h("span", { class: "agent-state" }, stateWord(a), roleLine ? " ·" : null)
    : null;
  // Another Mac's row says so, on a line of its own, when it can't show its task as this Mac's rows do.
  const gap = remote && !sous
    ? taskGap({ busy: a.state === "busy", task: !!bead, listRead: chat.beadClaims.has(bead ? beadProject : panel ?? p.id), ticketRead: !a.active || first !== undefined, unsure })
    : null;
  // The Concierge answers people's messages a turn at a time: how long the oldest has waited.
  // One reading of the clock for the row: a second could be a millisecond on, and move the times below.
  const drawnAt = Date.now();
  const oldest = sous ? oldestWaiting(threadTurns(p.id), p.id, drawnAt) : null;
  const waited = oldest === null ? null : h("span", { class: "oldest-wait" }, "Oldest message waiting ", h("span", { "data-since": String(drawnAt - oldest) }, elapsed(oldest)));
  const restart = guest || !needsRestart(a) ? null
    : isRestarting(p.id, a.name) ? menuNote("Restarting…")
    : withContext(menuItem("Restart", () => void restartHeld(p, a.name, shown), "It keeps its conversation. If its last turn is still running, that turn ends."), controlContext(`Restart ${shown}`, p));
  // The Concierge has a menu only while it needs a restart: nothing else brings it back.
  const heldLead = sous && restart ? rowMenu(`${p.id}:${a.name}`, shown, [watch, restart, details ? detailsNote(details) : null], p) : null;
  // The mark takes the project square's colours, its task bead's state included; a borrowed task's
  // state comes from the panel's board, so another Mac's square can stay a calmer colour.
  const { color, why } = agentMark(p, a, task);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${kind ? `${kind.label}, ` : ""}${why}`);
  // Retiring is the host's (D9) and never the Concierge's. An idle agent goes at once; a working
  // agent's question says what it loses, on a line of its own.
  const host = !guest && !sous;
  const retire = !host ? null : hasWork(a) ? workingRetire(p, a, shown) : a.state === "idle" && isAsking(anywayKey(p, a.name)) ? retireAnyway(p, a.name, shown) : retireNow(p, a.name, shown);
  const asking = !!retire?.classList.contains("ask-del");
  // A redraw keeps focus on the question's buttons; answered, it goes back to ⋯.
  if (asking) retire!.querySelectorAll("button").forEach((b, i) => focusKeyed(b, `retire-ask:${p.id}:${a.name}:${i}`, `row-menu:${p.id}:${a.name}`));
  // Auto-retire: the time left, in the ⋯ menu only; hovering the row shows no countdown. A row
  // that shows work now shows none.
  const idle = host && a.state === "idle" && !hasWork(a) && !a.blocked;
  const left = idle ? retiresIn(autoRetire, p.id, a.name, drawnAt, !!p.improving) : null;
  const at = left !== null ? String(drawnAt + left) : "";
  const kept = host && autoRetire.kept.has(clockKey(p.id, a.name));
  // Staffing, or a later look at one found waiting, may retire an agent without a countdown on screen, so Keep is offered then too.
  const keepable = left !== null || (idle && !kept && (!!autoRetire.staffed?.has(clockKey(p.id, a.name)) || foundWaiting(autoRetire, p.id, a.name)));
  // Only Claude agents move to another account, so only they can be kept paused on a limit.
  const movesOnLimit = host && (a.backend ?? "claude") === "claude";
  const keptOnLimit = movesOnLimit && keptPaused(p.id, a.name);
  const keepOnLimit = (keep: boolean) => void setKeptPaused(p.id, a.name, keep).catch(() => showNotice(`Yoke couldn't save whether ${shown} stays paused on a limit. Try again.`));
  // The ⋯ menu holds the row's actions, so hovering leaves the name as it is: clicking the name
  // renames. The host's only, and the Concierge has none.
  const more = host
    ? rowMenu(
        `${p.id}:${a.name}`,
        shown,
        [
          watch,
          restart,
          details ? detailsNote(details) : null,
          left !== null ? menuNote(h("span", { "data-retires-at": at }, retireText(left))) : null,
          keepable ? withContext(menuItem("Keep", () => keepAgent(p.id, a.name, true)), controlContext(`Keep ${shown}: don't auto-retire it`, p)) : null,
          kept ? withContext(menuItem("Auto-retire", () => keepAgent(p.id, a.name, false)), controlContext(`Let ${shown} auto-retire again`, p)) : null,
          movesOnLimit && !keptOnLimit ? withContext(menuItem("Keep paused on its limit", () => keepOnLimit(true)), controlContext(`Keep ${shown} paused when it hits a usage limit: Yoke won't move it to another account`, p)) : null,
          keptOnLimit ? withContext(menuItem("Let Yoke move it on a limit", () => keepOnLimit(false)), controlContext(`Let Yoke move ${shown} to another account when it hits a usage limit`, p)) : null,
          menuItem("Instructions", () => openInstructions(p.id, a.name, shown, false)),
          menuItem("Reset instructions", () => openInstructions(p.id, a.name, shown, true)),
          withContext(menuItem("Autonomy", () => openAutonomy(p.id, a.name, shown)), controlContext(`Set how freely ${shown} takes other people's requests`, p)),
          retire?.classList.contains("retire") ? withContext(menuItem("Retire", () => retire.click()), controlContext(`Retire ${shown}`, p)) : null,
        ],
        p,
      )
    : null;
  // The mark, the arrow and the name are one pill. Closed, all of it opens the row; open, the
  // mark and arrow close it and the name renames. Closed on a task, the mark and arrow open the row
  // and the task's pill beside them opens its card.
  const head = opened
    ? h("span", { class: "agent-pill" }, caret(p.id, a.name, shown, true, mark), nameCell(p, a.name, shown, sous))
    : closedPill
      ? closedOnTask(caret(p.id, a.name, shown, false, mark), shown, r.role, stateWord(a))
      : caret(p.id, a.name, shown, false, mark, h("span", { class: "name", ...(shown === a.name ? {} : { title: `Agent name: ${a.name}` }) }, shown));
  return h(
    "li",
    { class: `agent ${r.busy ? "busy" : "idle"} ${tone} mark-${color}${remote ? " remote-cook" : ""}`, ...(remote ? { "data-cook": a.name } : {}) },
    h("span", { class: "who" }, head, closedPill, status, roleLine ? roleText(roleLine) : null),
    h("span", { class: "acts" }, (more ?? heldLead)?.button),
    waited,
    opened ? pill : null,
    gap ? h("span", { class: "now task-gap" }, gap) : null,
    (more ?? heldLead)?.menu,
    owner,
    peek,
    paused,
    off,
    // Retire's question takes a line of its own.
    asking ? retire : null,
  );
}

/** Opens or closes an agent's row; the choice is kept. Closed, it is the whole pill, `name` included. */
function caret(project: string, cook: string, shown: string, opened: boolean, mark: HTMLElement, name?: HTMLElement): HTMLElement {
  const b = button([mark, icon(ChevronRight, 14), name ?? null], () => {
    setOpen(project, cook, !opened);
    render();
  }, opened ? "caret" : "caret agent-pill");
  b.setAttribute("aria-expanded", String(opened));
  b.setAttribute("aria-label", `Details for ${shown}`);
  return b;
}

/** A closed row on a task shows no name: its caret says on hover whose row it is, its role and its state. */
function closedOnTask(caret: HTMLElement, shown: string, role: string, state: string): HTMLElement {
  caret.title = [shown, role, state].filter(Boolean).join(" · ");
  return caret;
}

/** The agent's task as a board pill: its status dot, and a click opens its card on the Board. */
export function taskPill(bead: string, project: string, ticket: string | undefined): HTMLElement {
  const pill = beadChip(bead, project);
  pill.classList.add("task-pill");
  if (ticket) pill.title = `${ticket}${pill.title ? `\n${pill.title}` : ""}`;
  return pill;
}

/** A ticket's first line without the bead id it starts with: "yoke-131: Build it" → "Build it". */
export function ticketWords(line: string, bead: string): string {
  const rest = line.trim().slice(bead.length).replace(/^[\s:.·—–-]+/, "");
  return rest || line;
}

/** Retires an idle agent at once: the row's Retire. */
function retireNow(p: Project, cook: string, shown: string): HTMLElement {
  const b = withContext(button("Retire", () => void clockOut(p, cook, shown, false), "retire"), controlContext(`Retire ${shown}`, p));
  b.setAttribute("aria-label", `Retire ${shown}`);
  return b;
}

function workingRetire(p: Project, a: AgentState, shown: string): HTMLElement {
  const question = retireQuestion(shown, a, agents.briefs.get(p.id)?.tickets);
  return trashButton(`retire:${p.id}:${a.name}`, `Retire ${shown}`, question, "Retire", () => clockOut(p, a.name, shown, true), "Retire");
}

async function clockOut(p: Project, cook: string, shown: string, warned: boolean) {
  const err = await retireAgent(p.id, cook, warned);
  if (!err) return;
  // Refused as not idle (`invalid`) for a turn it was released from: the person may cut that off.
  if (!warned && err.kind === "invalid" && (await releasedRuns(p.id, cook))) return askAnyway(p, cook);
  showNotice(`Couldn't retire ${shown}: ${err.message}`);
}

const anywayKey = (p: Project, cook: string) => `retire-anyway:${p.id}:${cook}`;

function retireAnyway(p: Project, cook: string, shown: string): HTMLElement {
  const question = `Retire ${shown} anyway? A turn it was released from is still running, so work it is doing may be cut off.`;
  return trashButton(anywayKey(p, cook), `Retire ${shown} anyway`, question, "Retire anyway", () => clockOut(p, cook, shown, true));
}

/** Asks on the row until answered, or until a look every 10 s no longer finds the turn running. */
async function askAnyway(p: Project, cook: string) {
  const key = anywayKey(p, cook);
  const from = `row-menu:${p.id}:${cook}`;
  // Focus still where Retire was pressed goes to Cancel.
  const move = (document.activeElement as HTMLElement | null)?.dataset.focusKey === from;
  ask(key);
  if (move) document.querySelector<HTMLElement>(`[data-focus-key="retire-ask:${p.id}:${cook}:1"]`)?.focus();
  while (isAsking(key)) {
    await new Promise((r) => setTimeout(r, 10_000));
    if (isAsking(key) && !(await releasedRuns(p.id, cook)) && isAsking(key)) ask(null);
  }
}

async function restartHeld(p: Project, cook: string, shown: string) {
  const end = await restartAgent(p.id, cook);
  const says = "state" in end ? restartSays(shown, end) : `Couldn't restart ${shown}: ${end.message}`;
  if (says) showNotice(says);
}

// The rename box survives re-renders (status refreshes) while it's open.
let editing: { project: string; cook: string; form: HTMLFormElement } | null = null;

/** The role beside an agent's name, and the model too when it's open; the whole text on hover
 *  when it's cut short. */
function roleText(text: string): HTMLElement {
  return h("span", { class: "role", title: text }, text);
}

/**
 * The name, a button that renames it: a name kept in Yoke (the Concierge's is
 * the project's, any other agent's its own); kitchen's name stays in the tooltip.
 */
function nameCell(p: Project, cook: string, shown: string, sous: boolean): HTMLElement {
  if (editing && editing.project === p.id && editing.cook === cook) return editing.form;
  const kitchen = shown === cook ? "" : `Agent name: ${cook}`;
  if (isGuestIn(p.id)) return h("span", kitchen ? { class: "name", title: kitchen } : { class: "name" }, shown);
  // The pencil shows on hover and keyboard focus, so a click to rename can be found.
  const pencil = icon(Pencil, 12);
  pencil.classList.add("pencil");
  const b = button(h("span", { class: "label" }, shown), () => startRename(p, cook, shown, sous), "name");
  b.append(pencil);
  b.setAttribute("title", kitchen ? `Rename (${kitchen})` : "Rename");
  return b;
}

function startRename(p: Project, cook: string, shown: string, sous: boolean) {
  const input = h("input", { value: shown, "aria-label": `Name for ${sous ? shown : cook}`, maxlength: "40" });
  const form = h("form", { class: "agent-rename" }, input);
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value !== shown) {
      const err = sous ? await renameConcierge(p.id, value) : await renameAgent(p.id, cook, value);
      if (err) showNotice(`Couldn't rename ${shown}: ${err.message}`);
    }
    editing = null;
    render();
  };
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void finish(true);
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      void finish(false);
    }
  });
  // A re-render moves the box and gives focus back; only a real leave saves.
  input.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== input) void finish(true);
    }),
  );
  editing = { project: p.id, cook, form };
  render();
  input.focus();
  input.select();
}
