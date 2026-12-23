import "../agents.css";
import { render, showNotice, state } from "../app";
import { remoteProblem } from "../remoteStatus";
import { remoteProblemNote } from "./remoteProblem";
import { restartNote } from "./kitchenRestart";
import { restartOf } from "../kitchenRestartLogic";
import { agents, autoRetire, clearFrontDesk, ensureBrief, keepAgent, renameAgent, renameConcierge, retireAgent } from "../agents";
import { clockKey, retireText, retiresIn } from "../autoRetire";
import { agentName, guestWorkingLine, hasWork, heldDetails, heldLine, heldTone, kindOf, leadingBead, retireQuestion, rowTask, stateWord, taskBead, workingLine } from "../agentLogic";
import { beadTitle, chat, ensureBeadIds, loadBeadIds, threadTurns } from "../chat";
import { agentsPaused, elapsed, oldestWaiting } from "../thread";
import { connectionsRunning } from "../stopSignal";
import { beadChip } from "./beadChip";
import { agentContext, controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { agentRow, isUnreachable, orderAgents, type AgentState, type Project } from "../logic";
import { ownerGroups, rowOwnerLine, ownerTitle, withViewerFirst, type OwnerGroup } from "../ownerLogic";
import { modelText } from "../addAgent";
import { shownName, signedInPerson } from "../signin";
import { featuresIn, isGuestIn, onServer } from "../role";
import { BotPlus, ChevronRight, Monitor, Pencil } from "lucide";
import { isFolded, isOpen, setFolded, setOpen } from "../agentOpen";
import { icon, iconButton } from "./icons";
import { kindIcon } from "./kindIcon";
import { macRows, makeRemoteAgent, otherMacs, thisMacHead, type MacFold } from "./remoteAgents";
import { addCounts, countMarks, type MarkCounts } from "../agentCountsLogic";
import { countsBadge } from "./agentCounts";
import { avatar } from "../photos";
import { ownPhoto } from "../profile";
import { sessionGroup } from "./sessionMembers";
import { plowChatsGroup } from "./plowChats";
import { nodeAgents } from "./nodeAgents";
import { ownerAgentsGroup } from "./ownerAgents";
import { liveCook, openLive } from "./liveView";
import { trashButton } from "./trash";
import { markColor } from "./agentColor";
import { questionsLink } from "./agentQuestions";
import { atTip } from "../agentPrompts";
import { macClaim, othersSign, taskGap, type LightColor, type OtherAgents } from "../agentLogic";
import { isRemote } from "../logic";
import { limitedChannel } from "./channelsPanel";
import { openAutonomy, openDialog, openInstructions, openSessionSetup } from "./dialogs";
import { browserGuest } from "../platform";
import { agentPreview, previewFailing, previewOf } from "./agentPreview";
import { AGENT_CHAT_LOG_TITLE, agentChatLogButton } from "./agentChatLogPanel";
import { leadsList } from "./leadsView";
import { unreadCount } from "./inboxView";
import { menuItem, menuNote, rowMenu } from "./rowMenu";
import { keptPaused, setKeptPaused } from "./limitBanner";
import { withHelpAsk } from "./helpAsk";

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
  const only = limitedChannel(p.id);
  const st = state.status.get(p.id);
  const problem = remoteProblem(p, st);
  let body: Node;
  /** Whether this project's agents are listed, with the person's other Macs among them. */
  let listed = false;
  if (problem && !problem.connected) body = remoteProblemNote(p, problem);
  else if (st === undefined || st === "loading") body = h("p", { class: "note" }, "Checking…");
  else if (restartOf(st)) body = restartNote(p, restartOf(st)!);
  else if ("kind" in st) body = h("p", { class: "note" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message);
  else {
    if (isGuestIn(p.id)) {
      // The host's tickets stay the host's: the room's agents name each task by its bead,
      // and the Board the room shares has the bead's title.
      const last = beadsReadFor.get(p.id);
      if (!last || Date.now() - last.at >= BEADS_MS) {
        beadsReadFor.set(p.id, { key: "", at: Date.now() });
        void loadBeadIds(p.id);
      }
    } else {
      ensureBrief(p.id, st.agents);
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
    const ordered = orderAgents(only ? st.agents.filter((a) => only.agents.includes(a.name)) : st.agents);
    const everyone = () => {
      const ul = h("ul", { class: "agents" });
      // With more than one person's agents here, or the person's other Macs, each person gets a header
      // with their agents under it. The person's own come first: each of their Macs, this one first,
      // with its lead and that lead's agents nested under it.
      const me = signedInPerson();
      // A channel's panel lists only that channel's agents, so it has no row for a viewer with none there.
      const owned = ownerGroups(ordered, me, isGuestIn(p.id));
      const groups = only ? owned : withViewerFirst(owned, !!me || isGuestIn(p.id));
      // Another Mac's agents, and the jobs below, are the project's, never a channel's.
      const macs = only ? [] : otherMacs(p);
      // An Owner who joined has a row of their own on top, to add agents from, before they have any.
      const ownRow = macs.length > 0 || (!only && isGuestIn(p.id) && canAddAgents(p));
      if (ownRow && !groups.some((g) => g.you)) groups.unshift({ key: "you", owner: null, you: true, agents: [] });
      for (const g of groups) {
        const person = groups.length > 1 || ownRow ? personHead(p, g) : null;
        if (person) ul.append(person);
        // Each person's group, and each of their Macs, folds from its caret. Folded, it keeps its
        // counts; a person's keeps the rows that need them too, except those on a folded Mac, which hides every
        // agent on it.
        const personShut = !!person && isFolded(p.id, `person:${g.key}`);
        const onMacs = g.you && macs.length > 0;
        const mac = onMacs && g.agents.length ? thisMacHead(p) : null;
        if (mac) mac.querySelector(":scope > .kind")?.after(foldCaret(p, "mac:this", "the agents on this Mac", person ? `person:${g.key}` : undefined));
        const macShut = !!mac && isFolded(p.id, "mac:this");
        const shown = macShut ? [] : personShut ? g.agents.filter((a) => needsPerson(p, a)) : g.agents;
        // A kept row nests only under a lead that is drawn.
        const hasLead = shown[0]?.role === "sous";
        if (mac && (!personShut || shown.length)) ul.append(mac);
        const rows = shown.map((a) => {
          const agent = row(p, a);
          if (hasLead && a.role !== "sous") agent.classList.add("agent-child");
          if (onMacs) agent.classList.add("on-mac");
          return withContext(agent, agentContext(p, a));
        });
        ul.append(...rows);
        // Each other Mac is counted once, for its own row and for the person's.
        const macCount = new Map((g.you && !only ? macs : []).map((r) => [r.id, macCounts(r, p.id)]));
        const others = g.you && !only ? macRows(p, (r, a) => remoteAgentRow(r, a, p.id), (r) => countsBadge(macCount.get(r.id) ?? macCounts(r, p.id)), macFold(p, personShut, `person:${g.key}`)) : [];
        ul.append(...others);
        // Each Mac's row counts its own agents; the person's row counts them all, across their Macs.
        const counts = agentCounts(p, g.agents);
        const here = countsBadge(counts);
        if (mac && here) mac.append(here);
        const all = countsBadge([...macCount.values()].reduce(addCounts, counts));
        if (person && all) person.append(all);
      }
      return ul;
    };
    const led = ordered[0]?.role === "sous";
    const leadsRow = (a: AgentState) => {
      const agent = row(p, a);
      if (led && a.role !== "sous") agent.classList.add("agent-child");
      return withContext(agent, agentContext(p, a));
    };
    const ul = only ? (ordered.length ? everyone() : h("p", { class: "note" }, "None of this channel's agents are in the project now.")) : leadsList(p, ordered, leadsRow, everyone, () => macRows(p, (r, a) => remoteAgentRow(r, a, p.id), (r) => countsBadge(macCounts(r, p.id)), macFold(p, false))) ?? everyone();
    body = problem ? h("div", {}, remoteProblemNote(p, problem), ul) : ul;
    listed = true;
  }
  // While this project's own agents can't be listed, the person's other Macs still are.
  const macsAlone = listed || only ? [] : macRows(p, (r, a) => remoteAgentRow(r, a, p.id), (r) => countsBadge(macCounts(r, p.id)), macFold(p, false));
  if (macsAlone.length) body = h("div", {}, body, h("ul", { class: "agents" }, ...macsAlone));
  // The room never carries what agents say to each other, so a guest's log would always be empty.
  const log = isGuestIn(p.id) ? null : agentChatLogButton(p, AGENT_CHAT_LOG_TITLE, unreadCount(p.id, "agents"));
  const heading = h("h2", {}, `Agents in ${only ? `#${only.name}` : p.name}`);
  return withHelpAsk(h("aside", { class: "panel" }, h("div", { class: "panel-head" }, heading, log), makeRemoteAgent(p), only ? null : savedFrontDesk(p, st), body, only ? null : ownerAgentsGroup(p), only ? null : nodeAgents(p), only ? null : sessionGroup(p, (name) => openSessionSetup(p.id, name)), only ? null : plowChatsGroup(p)), heading, "the agents list");
}

/** The agents of a project on the server: those that have written in its chat, and whose each is. The
 *  server keeps no roster and doesn't know what any of them is doing, so none is said here. */
function serverAgents(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
  return h("aside", { class: "panel" }, h("div", { class: "panel-head" }, h("h2", {}, `Agents in ${p.name}`)),
    list.length
      ? h("ul", { class: "agents server-agents" }, ...list.map((a) => h("li", {}, h("span", { class: "name" }, a.name), a.owner?.name ? h("span", { class: "note" }, ` · ${a.owner.name}'s`) : null)))
      : h("p", { class: "note" }, "An agent shows here once it has written in the chat."));
}

/** Whether this window may open Add agents for `p`: the toolbar's Add agents asks the same. */
function canAddAgents(p: Project): boolean {
  return featuresIn(p.id).addAgents && !browserGuest;
}

/** A person's header: their avatar and name. The viewer's own shows their sign-in's name and photo,
 *  whichever names their agents were recorded under, and, when they may add agents, a button to the
 *  right of the name that opens Add agents. */
function personHead(p: Project, g: OwnerGroup<AgentState>): HTMLElement {
  const guest = isGuestIn(p.id);
  const me = g.you ? signedInPerson() : null;
  const signedIn = me ? shownName(me) : "";
  // A name recorded as an email shows as the email's local part, as a signed-in name does, unless
  // that would read as the viewer's own name on someone else's header.
  const recorded = g.owner?.name.trim() ?? "";
  const local = /^[^@\s]+@[^@\s]+$/.test(recorded) ? recorded.split("@")[0] : recorded;
  const viewer = signedInPerson();
  const taken = !g.you && !!viewer && local.toLowerCase() === shownName(viewer).toLowerCase();
  const name = signedIn || (taken ? recorded : local) || (g.you ? "You" : "Owner unknown");
  const title: Record<string, string> = me ? { title: signedIn ? `Your agents, signed in to Yoke as ${signedIn}` : "Your agents" } : g.owner ? { title: ownerTitle(g.owner, guest) } : {};
  const add = g.you && canAddAgents(p) ? iconButton(BotPlus, `Add agents to ${p.name}`, () => openDialog("bots", p.id), "owner-add-agent") : null;
  return h("li", { class: "owner-head", ...title }, g.owner || g.you ? avatar(name, me ? ownPhoto() : null) : null, foldCaret(p, `person:${g.key}`, g.you ? "your agents" : `${name}'s agents`), h("span", { class: "owner-name" }, name), add);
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

/** Whether an agent's row needs its person (a red mark: held, or its question or task waits on them),
 *  so a folded person still shows it. `remote` and `panel` as for `row`. */
function needsPerson(p: Project, a: AgentState, remote = false, panel: string | null = null): boolean {
  return agentMark(p, a, rowTaskOf(p, a, remote, panel).task).color === "red";
}

/** A Front desk an earlier version saved still takes the project's chat first: say so, with the way back
 *  to the Concierge, since the panel no longer offers the choice. One no longer in the swarm takes none:
 *  the lead gets its messages. */
function savedFrontDesk(p: Project, st: ReturnType<typeof state.status.get>): HTMLElement | null {
  const desk = agents.frontDesks[p.id];
  if (!desk || isGuestIn(p.id)) return null;
  if (!st || typeof st !== "object" || !("agents" in st) || !st.agents.some((a) => a.name === desk && a.role !== "sous")) return null;
  const back = button("Send them to the Concierge", () => void clearFrontDesk(p.id), "front-desk-clear");
  if (agents.clearingFrontDesk.has(p.id)) back.setAttribute("disabled", "");
  return h("p", { class: "note front-desk-saved" }, `Messages that name no agent go to ${agentName(p, { name: desk }, agents.aliases[p.id])} first. `, back);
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
  const board = remote && panel !== p.id ? panel : null;
  const claims = chat.beadClaims.get(p.id);
  const mine = board ? ownClaim(board, p, a) : { bead: null, unsure: false };
  const own = taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), mine.unsure ? undefined : claims);
  const claim = board && !own ? claimOn(board, p, a) : null;
  const task = rowTask(own, first, p.id, board, chat.beadIds.get(board ?? "") ?? new Set(), claim?.bead) ?? (mine.bead ? { bead: mine.bead, project: p.id } : null);
  return { tickets, first, task, unsure: !task && (mine.unsure || !!claim?.unsure) };
}

/** Whether two projects' task lists are known to be separate boards: both hold tasks, and share none.
 *  Every row asks at each redraw, so the answer is kept until either list is read again (a new Set). */
function apart(x: string, y: string): boolean {
  const [xs, ys] = [chat.beadIds.get(x), chat.beadIds.get(y)];
  if (!xs?.size || !ys?.size) return false;
  const kept = apartOf.get(xs) ?? new WeakMap<Set<string>, boolean>();
  apartOf.set(xs, kept);
  let answer = kept.get(ys);
  if (answer === undefined) kept.set(ys, (answer = ![...ys].some((id) => xs.has(id))));
  return answer;
}
const apartOf = new WeakMap<Set<string>, WeakMap<Set<string>, boolean>>();

/** What the claims in another Mac `r`'s own list say of `a`: `unsure` when one is under its bare name
 *  and another agent may have signed it; else the task it claimed after its Mac's name, if any. On
 *  `panel`'s own board any Mac's agent may use a bare name. A list not known to be apart may be the same. */
function ownClaim(panel: string, r: Project, a: AgentState): ReturnType<typeof macClaim> {
  const claims = chat.beadClaims.get(r.id);
  const board = chat.beadIds.get(panel);
  const others = otherAgents(panel, r, a, (x) => !apart(x.id, r.id) && (x.id === panel || !!agentNames(x)));
  if (claims?.has(a.name)) {
    const same = !!board?.size && !apart(panel, r.id);
    return { bead: null, unsure: same || othersSign(a.name, a.name, others) };
  }
  return macClaim(a.name, macOf(r), claims, others);
}

/** The task `a`, on another Mac `r`, claimed on `panel`'s board. */
function claimOn(panel: string, r: Project, a: AgentState): ReturnType<typeof macClaim> {
  return macClaim(a.name, macOf(r), chat.beadClaims.get(panel), otherAgents(panel, r, a));
}

const macOf = (p: Project) => ({ host: p.kitchen.host, name: p.name });

const agentNames = (p: Project): string[] | null => {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? st.agents.map((x) => x.name) : null;
};

/** The agents `panel`'s panel lists beside `a` on another Mac `r`, by Mac, of the projects `counts` picks.
 *  A project that shares `r`'s swarm lists `a` itself again. */
function otherAgents(panel: string, r: Project, a: AgentState, counts: (x: Project) => boolean = () => true): OtherAgents {
  const here = state.projects.find((x) => x.id === panel);
  if (!here) return [{ mac: null, agents: null }];
  const names = (x: Project) => {
    const same = x.kitchen.host === r.kitchen.host && x.kitchen.name === r.kitchen.name;
    return same ? (agentNames(x) ?? []).filter((n) => n !== a.name) : agentNames(x);
  };
  return [here, ...otherMacs(here)].filter(counts).map((x) => ({ mac: x.id === panel && !isRemote(x.kitchen.host) ? null : macOf(x), agents: names(x) }));
}

/** The colour an agent's square is drawn in, and why, given the task its row shows: its row's mark
 *  and the counts over it both read it here, so they agree whichever rows a folded tree leaves out.
 *  A borrowed task's state comes from the panel's board, so another Mac's square can stay a calmer colour. */
function agentMark(p: Project, a: AgentState, task: ReturnType<typeof rowTaskOf>["task"]): { color: LightColor; why: string } {
  return markColor(p, a, task);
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
  const held = heldLine(a, tip);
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
  const peek = !opened ? (held ? (watchable ? live(now) : now) : null) : !preview ? now : live(icon(Monitor, 12), now, hint, preview);
  const owned = rowOwnerLine(a.owner, p.kitchen.host, signedInPerson(), guest);
  const owner = opened && owned && a.owner ? h("span", { class: "owner", title: ownerTitle(a.owner, guest) }, owned) : null;
  // Yoke holds the agents' thread until the host writes. While stopped, writing wouldn't resume it.
  const paused = sous && !guest && connectionsRunning() && agentsPaused(chat.threads.get(p.id) ?? [])
    ? h("span", { class: "now thread-paused" }, `Agents' thread paused. Write in ${remote ? `${p.name}'s` : "this"} chat to resume it.`)
    : null;
  const tone = heldTone(a, tip);
  const roleLine = (opened ? [r.role, model] : closedPill ? [] : [r.role]).filter(Boolean).join(" · ");
  // A closed row on a task is its mark, arrow and pill alone: the mark's colour says its state.
  const status = !opened && !closedPill && tone === "ok"
    ? h("span", { class: "agent-state" }, stateWord(a), roleLine ? " ·" : null)
    : null;
  // Another Mac's row says so, on a line of its own, when it can't show its task as this Mac's rows do.
  const gap = remote && !sous
    ? taskGap({ busy: a.state === "busy", task: !!bead, listRead: (bead ? [beadProject] : [panel ?? p.id, p.id]).every((id) => chat.beadClaims.has(id)), ticketRead: !a.active || first !== undefined, unsure })
    : null;
  // The Concierge answers people's messages a turn at a time: how long the oldest has waited.
  const oldest = sous ? oldestWaiting(threadTurns(p.id), p.id, Date.now()) : null;
  const waited = oldest === null ? null : h("span", { class: "oldest-wait" }, "Oldest message waiting ", h("span", { "data-since": String(Date.now() - oldest) }, elapsed(oldest)));
  // The mark takes the project square's colours, its task bead's state included; a borrowed task's
  // state comes from the panel's board, so another Mac's square can stay a calmer colour.
  const { color, why } = agentMark(p, a, task);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${kind ? `${kind.label}, ` : ""}${why}`);
  // Red for questions in the chat: the row says so, and opens the chat at the oldest one.
  const asks = color === "red" ? questionsLink(p, a, "agent-asks") : null;
  // Retiring is the host's (D9) and never the Concierge's. An idle agent goes at once; a working
  // agent's question says what it loses, on a line of its own.
  const host = !guest && !sous;
  const retire = !host ? null : hasWork(a) ? workingRetire(p, a, shown) : retireNow(p, a.name, shown);
  const asking = !!retire?.classList.contains("ask-del");
  // Auto-retire: the time left, in the ⋯ menu and, on hover, in place of the mark as its number
  // inside a ring that empties over the delay. A row that shows work now shows no countdown.
  const idle = host && a.state === "idle" && !hasWork(a) && !a.blocked;
  const left = idle ? retiresIn(autoRetire, p.id, a.name, Date.now(), !!p.improving) : null;
  const at = left !== null ? String(Date.now() + left) : "";
  const kept = host && autoRetire.kept.has(clockKey(p.id, a.name));
  // Staffing may retire an agent it added without a countdown on screen, so Keep is offered then too.
  const keepable = left !== null || (idle && !kept && !!autoRetire.staffed?.has(clockKey(p.id, a.name)));
  // Only Claude agents move to another account, so only they can be kept paused on a limit.
  const movesOnLimit = host && (a.backend ?? "claude") === "claude";
  const keptOnLimit = movesOnLimit && keptPaused(p.id, a.name);
  const keepOnLimit = (keep: boolean) => void setKeptPaused(p.id, a.name, keep).catch(() => showNotice(`Yoke couldn't save whether ${shown} stays paused on a limit. Try again.`));
  // Hovered or focused, the countdown in words, with Retire now beside it.
  const retireLine = left !== null ? h("span", { class: "retire-line" }, h("span", { "data-retires-at": at }, retireText(left, false)), " · ", retireNow(p, a.name, shown, true)) : null;
  // The ⋯ menu holds the row's actions, so hovering leaves the name as it is: clicking the name
  // renames. The host's only, and the Concierge has none.
  const more = host
    ? rowMenu(
        `${p.id}:${a.name}`,
        shown,
        [
          details ? detailsNote(details) : null,
          left !== null ? menuNote(h("span", { "data-retires-at": at }, retireText(left, false))) : null,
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
  const marked = left !== null
    ? h("span", { class: "mark" }, mark, h("span", { class: "count", "aria-hidden": "true" }, countdownRing(left / autoRetire.delayMs), h("span", { class: "n", "data-retires-at": at, "data-show": "ring" }, retireText(left, true))))
    : mark;
  // The mark, the arrow and the name are one pill. Closed, all of it opens the row; open, the
  // mark and arrow close it and the name renames. Closed on a task, the mark and arrow open the row
  // and the task's pill beside them opens its card.
  const head = opened
    ? h("span", { class: "agent-pill" }, caret(p.id, a.name, shown, true, marked), nameCell(p, a.name, shown, sous))
    : closedPill
      ? closedOnTask(caret(p.id, a.name, shown, false, marked), shown, r.role, stateWord(a))
      : caret(p.id, a.name, shown, false, marked, h("span", { class: "name", ...(shown === a.name ? {} : { title: `Agent name: ${a.name}` }) }, shown));
  return h(
    "li",
    { class: `agent ${r.busy ? "busy" : "idle"} ${tone} mark-${color}${remote ? " remote-cook" : ""}`, ...(remote ? { "data-cook": a.name } : {}) },
    h("span", { class: "who" }, head, closedPill, status, roleLine ? roleText(roleLine) : null),
    h("span", { class: "acts" }, more?.button),
    waited,
    opened ? pill : null,
    gap ? h("span", { class: "now task-gap" }, gap) : null,
    more?.menu,
    owner,
    peek,
    paused,
    asks,
    retireLine,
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

const RING_R = 10.25;
const RING_C = 2 * Math.PI * RING_R;

/** Below this share the arc stops shrinking, so the last stretch stays visible until zero. */
const RING_FLOOR = 0.08;

/** A thin gray arc for the share of the delay left, from the top clockwise; none at zero. */
export function countdownRing(share: number): HTMLElement {
  const left = Math.min(1, Math.max(0, share));
  const f = left && Math.max(left, RING_FLOOR);
  const ring = h("span", { class: "ring", "aria-hidden": "true" });
  if (f) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 22 22");
    const arc = document.createElementNS(svg.namespaceURI, "circle");
    arc.setAttribute("class", "arc");
    arc.setAttribute("cx", "11");
    arc.setAttribute("cy", "11");
    arc.setAttribute("r", String(RING_R));
    arc.setAttribute("stroke-dasharray", `${(f * RING_C).toFixed(2)} ${RING_C.toFixed(2)}`);
    arc.setAttribute("transform", "rotate(-90 11 11)");
    svg.append(arc);
    ring.append(svg);
  }
  return ring;
}

/** Retires an idle agent at once: the row's Retire, or the countdown line's Retire now (`link`). */
function retireNow(p: Project, cook: string, shown: string, link = false): HTMLElement {
  const b = withContext(button(link ? "Retire now" : "Retire", () => void clockOut(p, cook, shown, false), link ? "link" : "retire"), controlContext(`Retire ${shown}`, p));
  b.setAttribute("aria-label", link ? `Retire ${shown} now` : `Retire ${shown}`);
  return b;
}

function workingRetire(p: Project, a: AgentState, shown: string): HTMLElement {
  const question = retireQuestion(shown, a, agents.briefs.get(p.id)?.tickets);
  return trashButton(`retire:${p.id}:${a.name}`, `Retire ${shown}`, question, "Retire", () => clockOut(p, a.name, shown, true), "Retire");
}

async function clockOut(p: Project, cook: string, shown: string, warned: boolean) {
  const err = await retireAgent(p.id, cook, warned);
  if (err) showNotice(`Couldn't retire ${shown}: ${err.message}`);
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
