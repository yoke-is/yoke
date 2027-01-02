import "../deploy.css";
import { call, inboxShown, render, selectedProject, setMode, state } from "../app";
import { agentName, taskBead } from "../agentLogic";
import { agents as agentsState } from "../agents";
import { beadTitle, chat } from "../chat";
import { isRemoteAgent } from "../logic";
import { checkIns } from "../checkIns";
import { checkedIn } from "../checkInsLogic";
import { signedInPerson } from "../signin";
import { availability } from "../availability";
import { button, h } from "../dom";
import { directory, type DirMember, type Person, type PersonAgent } from "../directoryLogic";
import { roleName } from "../roleNames";
import { initials } from "../memberAvatarsLogic";
import { askMembers } from "../ownerRoster";
import { memberAvatar, photoAt } from "../photos";
import { ownPhoto } from "../profile";
import { openAgent, openPerson, openPersonInbox } from "./directoryOpen";
import { inboxView } from "./inboxView";
import { waitingList } from "./waitingPeople";
import { admittedMembers } from "../room";
import { personDetails } from "./personPanel";
import { authorOf } from "../personPanelLogic";
import { shippingSection } from "./shippingStats";
import { callOwner, featuresIn, isGuestIn, joinedIn } from "../role";
import type { Project, UiError } from "../logic";

/** Each project's room members, read when the directory opens on it; a project without a room has none. */
const members = new Map<string, DirMember[]>();
/** Why the host's app couldn't list a joined project's people, by project. */
const failed = new Map<string, string>();
let hostName: string | null = null;
/** The project whose room was read last, so picking another reads that one's. */
let readFor: string | null = null;
/** Who had been let in when it was read: someone let in since is read too. */
let readWith = "";
let reading = false;

const letInNow = (p: Project | null) => (p ? JSON.stringify(admittedMembers(p).map((m) => [m.id, m.role])) : "");

async function readPeople() {
  if (reading) return;
  reading = true;
  const shown = shownProject();
  readFor = shown?.id ?? null;
  readWith = letInNow(shown);
  try {
    if (shown && isGuestIn(shown.id)) {
      // An Owner's Yoke asks the host's app for the room's people, as Share does.
      hostName = joinedIn(shown.id)?.host?.name.trim() ?? "";
      try {
        const list = await askMembers(shown.id, "list");
        members.set(shown.id, Array.isArray(list) ? list : []);
        failed.delete(shown.id);
      } catch (e) {
        members.delete(shown.id);
        failed.set(shown.id, (e as UiError).message ?? String(e));
      }
    } else {
      const [host, room] = await Promise.all([
        call<string>("host_name").catch(() => ""),
        shown ? call<{ members?: DirMember[] } | null>("room_view", { id: shown.id }).catch(() => null) : null,
      ]);
      hostName = typeof host === "string" ? host : "";
      if (shown) members.set(shown.id, Array.isArray(room?.members) ? room.members : []);
    }
  } finally {
    reading = false;
  }
  render();
}

/** The project People lists: the selected one, when the viewer's role there includes People. */
function shownProject(): Project | null {
  const p = selectedProject();
  return p && featuresIn(p.id).people ? p : null;
}

/** Who the directory lists now for the selected project, from its status and the room last read. */
export function currentDirectory(): Person[] {
  const shown = shownProject();
  const v = (shown && isGuestIn(shown.id) && joinedIn(shown.id)) || null;
  return directory(
    hostName ?? "",
    signedInPerson(),
    (shown ? [shown] : []).map((p) => {
      const st = state.status.get(p.id);
      const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
      const tickets = agentsState.briefs.get(p.id)?.tickets;
      const known = chat.beadIds.get(p.id) ?? new Set<string>();
      const agents = list.map((a) => {
        const bead = taskBead(a, tickets, known, chat.beadClaims.get(p.id));
        return { ...a, shown: agentName(p, a, agentsState.aliases[p.id]), on: bead ? beadTitle(p.id, bead) ?? null : null };
      });
      const local = p.kitchen.host === "local";
      return { id: p.id, name: p.name, members: members.get(p.id) ?? [], agents, remote: isRemoteAgent(p), mac: v ? "the project owner's Mac" : local ? "this Mac" : p.kitchen.host };
    }),
    v ? { member: v.member, hostId: v.host_id ?? null, hostPhoto: v.host?.photo ?? null } : undefined,
  );
}

/** States where the agent needs a person before it can go on. */
const NEEDS = new Set(["blocked", "not taking tickets"]);

/** "not taking tickets" → "Not taking tickets". */
const said = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);

function agentLine(a: PersonAgent): HTMLElement {
  const row = button([
    h("span", { class: `dir-status${a.status === "working" ? " dir-working" : NEEDS.has(a.status) ? " dir-needs" : ""}`, title: said(a.status) }, said(a.status)),
    h("span", { class: "dir-agent-name" }, a.name),
    h("span", { class: "dir-does" }, [a.does, a.model].filter(Boolean).join(" · ")),
    h("span", { class: "dir-where muted" }, a.on ? `${a.projectName}: ${a.on}` : a.projectName),
  ], () => openAgent(a.project, a.key), "dir-agent");
  row.setAttribute("title", `Open ${a.name} in ${a.projectName}`);
  return h("li", {}, row);
}

/** When someone else in the project last checked in to it, or that it isn't known; null for you, for
 *  someone who isn't a member, and before the first answer. */
function checkInLine(p: Person): HTMLElement | null {
  const role = p.roles[0];
  if (p.you || !role) return null;
  const read = checkIns(role.project);
  const who = role.role === "host" ? "host" : p.key.startsWith("id:") ? { member: p.key.slice(3) } : null;
  if (read === undefined || !who) return null;
  const said = checkedIn(read, who, Date.now());
  const line = h("span", { class: `dir-checked-in${said.recent ? " recent" : ""}` }, said.words);
  line.title = `When ${p.name} last used Yoke with this project open on a Mac or the web, if that was in the last hour. It doesn't mean they read a message or are free.`;
  return line;
}

/** Their face, name and Here or Away; on People the name opens their page. */
function personHeading(p: Person, project: string | null): HTMLElement {
  const here = p.you && availability.value ? (availability.value.mode === "here" ? "Here" : "Away") : null;
  let name: HTMLElement | string = p.name;
  if (project) {
    name = button(p.name, () => openPerson(project, p.key), "dir-person-name");
    name.setAttribute("title", `About ${p.name}`);
  }
  return h("h2", {}, memberAvatar(initials(p.name), p.name, p.you ? ownPhoto() : photoAt(p.photo), null), name, p.you ? h("span", { class: "muted" }, " (you)") : p.mac ? h("span", { class: "muted" }, ` (account on ${callOwner(p.mac)})`) : null, here ? h("span", { class: `dir-here ${here.toLowerCase()}` }, here) : null);
}

/** `personHeading`, and when they checked in. */
function headingWithCheckIn(p: Person, project: string | null): HTMLElement {
  const el = personHeading(p, project);
  const line = checkInLine(p);
  if (line) el.append(line);
  return el;
}

/** What People says of a person: their roles, then their agents and what each is on. */
function personFacts(p: Person): HTMLElement[] {
  return [
    p.roles.length
      ? h("ul", { class: "dir-roles" }, ...p.roles.map((r) => h("li", {}, h("strong", {}, roleName(r.role)), ` in ${r.projectName}: `, r.can)))
      : h("p", { class: "muted" }, p.mac ? `Agents added on ${callOwner(p.mac)} before anyone signed in to Yoke on it.` : "Not a member of this project; their agents are in it."),
    p.agents.length
      ? h("ul", { class: "dir-agents", "aria-label": `${p.name}'s agents` }, ...p.agents.map(agentLine))
      : h("p", { class: "muted" }, "No agents."),
  ];
}

/** The way to a person's inbox; a Mac's account has none. */
function inboxLink(p: Person, project: string): HTMLButtonElement | null {
  if (p.mac) return null;
  const b = button("Inbox", () => openPersonInbox(project, p.key), "dir-inbox");
  b.title = p.you ? "Open your inbox" : `Open ${p.name}'s inbox`;
  return b;
}

/** On the list, only the person: their roles, their inbox, and their agents in a line. An agent that
 *  needs a person keeps its row there, so nothing to act on is folded away. */
function personCard(p: Person, project: string): HTMLElement {
  const needing = p.agents.filter((a) => NEEDS.has(a.status));
  const rest = p.agents.length - needing.length;
  const count = !p.agents.length
    ? h("span", { class: "muted dir-agent-count" }, "No agents")
    : rest
      ? button(`${rest} ${needing.length ? "more " : ""}agent${rest === 1 ? "" : "s"}`, () => openPerson(project, p.key), "link dir-agent-count")
      : null;
  if (count instanceof HTMLButtonElement) count.title = `See ${p.you ? "your" : `${p.name}'s`} agents`;
  return h(
    "section",
    { class: "dir-person", "aria-label": p.name },
    headingWithCheckIn(p, project),
    personFacts(p)[0],
    needing.length ? h("ul", { class: "dir-agents", "aria-label": `${p.name}'s agents that need a person` }, ...needing.map(agentLine)) : null,
    h("p", { class: "dir-links" }, inboxLink(p, project), count),
  );
}

/** A person's inbox: the Inbox itself for the person at this window, and for anyone else what their
 *  side panel shows (what needs them, what only they can do, their messages and Library items). */
function inboxPage(project: Project, p: Person, people: readonly Person[]): HTMLElement {
  if (p.key === "you" && inboxShown()) return inboxView();
  const guest = isGuestIn(project.id);
  const who = authorOf(p, p === people[0], (guest && joinedIn(project.id)) || null);
  return h(
    "main",
    { class: "form-view directory person-inbox", "aria-label": `${p.you ? "Your" : `${p.name}'s`} inbox in ${project.name}` },
    h("section", { class: "dir-person", "aria-label": p.name }, headingWithCheckIn(p, null)),
    who
      ? h("section", { class: "person-details", "aria-label": `${p.name}'s inbox` }, ...personDetails(project, who))
      : h("p", { class: "muted" }, "A Mac's account has no inbox: nothing in the chat is its own."),
  );
}

/** One person's page: what they shipped in this project, then what People shows of them. Shipped
 *  work is counted by name, so a name two people share gets no graph rather than both of theirs. */
function personPage(project: Project, p: Person, people: readonly Person[]): HTMLElement {
  const shared = people.filter((x) => x.mac === null && x.name.toLowerCase() === p.name.toLowerCase()).length > 1;
  const who = authorOf(p, p === people[0], (isGuestIn(project.id) && joinedIn(project.id)) || null);
  // A Mac's account isn't a person anyone makes Accountable.
  const graph = p.mac ? null : shared
    ? h("p", { class: "muted dir-shared-name" }, `More than one person here is named ${p.name}, and shipped work is counted by name, so it isn't shown for either.`)
    : shippingSection(project, p.name);
  return h(
    "main",
    { class: "form-view directory person-page", "aria-label": `${p.name} in ${project.name}` },
    h("section", { class: "dir-person", "aria-label": p.name }, headingWithCheckIn(p, null), graph, ...personFacts(p), p.mac ? null : h("p", { class: "dir-links" }, inboxLink(p, project.id))),
    // What needs them, what only they can do, their messages and Library items, as their side panel shows.
    who ? h("section", { class: "person-details", "aria-label": `About ${p.name}` }, ...personDetails(project, who)) : null,
  );
}

/** Why the room's people couldn't be read for `project`, with Try again; null when they could. */
function unread(project: string): HTMLElement | null {
  const why = failed.get(project);
  if (why === undefined) return null;
  return h("p", { class: "note dir-failed" }, `${callOwner("Couldn't ask the project owner's Yoke who's here", project)}: ${why} `, button("Try again", () => {
    failed.delete(project);
    leaveDirectory();
    render();
  }, "link"));
}

/** Who to ask in the selected project and what they can do: each person, their role there, and
 *  their agents in it under them. */
export function directoryView(): HTMLElement {
  if (hostName === null || readFor !== (shownProject()?.id ?? null) || readWith !== letInNow(shownProject())) void readPeople();
  const p = selectedProject();
  if (!p) return h("main", { class: "form-view directory", "aria-label": "People" }, h("p", { class: "muted" }, "Add a project to see who's in it."));
  if (!shownProject())
    return h("main", { class: "form-view directory", "aria-label": `People in ${p.name}` }, h("p", { class: "muted" }, `You can't see who's in ${p.name} here.`));
  const people = currentDirectory();
  const key = state.mode.kind === "people" ? state.mode.person : undefined;
  if (key !== undefined) {
    const person = people.find((x) => x.key === key);
    if (person) return state.mode.kind === "people" && state.mode.inbox ? inboxPage(p, person, people) : personPage(p, person, people);
    // Still reading the room, couldn't read it, or they left it.
    return h("main", { class: "form-view directory person-page", "aria-label": `People in ${p.name}` },
      unread(p.id) ?? h("p", { class: "muted" }, members.has(p.id) ? `This person isn't in ${p.name} now.` : "Reading who's in this project…"),
      h("p", {}, button("All people", () => setMode({ kind: "people" }), "btn")));
  }
  return h(
    "main",
    { class: "form-view directory", "aria-label": `People in ${p.name}` },
    // Without the room's list only the host and their agents show: say so rather than look complete.
    unread(p.id),
    waitingList(p),
    ...people.map((x) => personCard(x, p.id)),
  );
}

/** The name of the person whose page People shows, for the breadcrumb; null on the list. */
export function shownPerson(): string | null {
  const key = state.mode.kind === "people" ? state.mode.person : undefined;
  if (key === undefined || !shownProject()) return null;
  return currentDirectory().find((x) => x.key === key)?.name ?? null;
}

/** Read the room again next time the directory opens: someone may have joined. */
export function leaveDirectory() {
  hostName = null;
  readFor = null;
}
