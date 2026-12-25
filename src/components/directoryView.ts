import "../deploy.css";
import { call, inboxShown, render, selectedProject, setMode, state } from "../app";
import { agentName, taskBead } from "../agentLogic";
import { agents as agentsState } from "../agents";
import { beadTitle, chat } from "../chat";
import { isRemoteAgent } from "../logic";
import { signedInPerson } from "../signin";
import { availability } from "../availability";
import { button, h } from "../dom";
import { directory, type DirMember, type Person, type PersonAgent } from "../directoryLogic";
import { roleName } from "../roleNames";
import { NO_NAME } from "../peopleMentionLogic";
import { initials } from "../memberAvatarsLogic";
import { askMembers } from "../ownerRoster";
import type { SharedOwnerAgent } from "../ownerAgentsLogic";
import { hostOwnerAgents, noRoom, roomMembers } from "../room";
import { memberAvatar, photoAt } from "../photos";
import { ownPhoto } from "../profile";
import { openAgent, openPerson, openPersonInbox } from "./directoryOpen";
import { inboxView } from "./inboxView";
import { personDetails } from "./personPanel";
import { authorOf } from "../personPanelLogic";
import { shippingSection } from "./shippingStats";
import { admittedOwner, callOwner, featuresIn, guestHere, isGuestIn, shutOut } from "../role";
import { waitsForAdmit } from "./waitingRoom";
import type { Project, UiError } from "../logic";

/** Each project's room members, read when the directory opens on it; a project without a room has none. */
const members = new Map<string, DirMember[]>();
/** Admins' own agents in each project on this Mac, from the same read as its members. */
const ownAgentsRead = new Map<string, SharedOwnerAgent[]>();
/** Why the host's app couldn't list a joined project's people, by project. */
const failed = new Map<string, string>();
let hostName: string | null = null;
/** What was read last (`readKey`), so picking another project, or becoming an Admin here, reads again. */
let readFor: string | null = null;
let reading = false;

/** The project whose people People shows, and whether they are the host's app's to ask for. */
const readKey = (p: Project | null): string | null => p && `${p.id}${admittedOwner(p.id) ? " asked" : ""}`;

async function readPeople() {
  if (reading) return;
  reading = true;
  const shown = shownProject();
  readFor = readKey(shown);
  try {
    if (shown && isGuestIn(shown.id)) {
      // Their name comes with the project (`currentDirectory`); this one is for projects on this Mac.
      hostName ??= "";
      // An Owner's Yoke asks the host's app for the room's people, as Share does. Anyone else's
      // already has their names and roles (`joinedPeople`), and the host's app refuses that ask.
      if (admittedOwner(shown.id)) try {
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
        shown ? call<{ members?: DirMember[]; owner_agents?: SharedOwnerAgent[] } | null>("room_view", { id: shown.id }).catch(() => null) : null,
      ]);
      hostName = typeof host === "string" ? host : "";
      if (shown) {
        members.set(shown.id, Array.isArray(room?.members) ? room.members : []);
        ownAgentsRead.set(shown.id, Array.isArray(room?.owner_agents) ? room.owner_agents : []);
      }
    }
  } finally {
    reading = false;
  }
  render();
}

/** The project People lists: the selected one, when the viewer's role there includes People and, in
 *  someone else's project, they are let in. */
function shownProject(): Project | null {
  const p = selectedProject();
  if (!p || !featuresIn(p.id).people) return null;
  const v = state.joined;
  return !isGuestIn(p.id) || (v && v.room === p.id && v.admitted && !shutOut(v) && !v.other_account && !v.not_let_in) ? p : null;
}

/** The people of a joined project: for an Owner, as the host's app last answered; for anyone else,
 *  the names and roles it sent, and always this person, under the role they have here. */
function joinedPeople(id: string): DirMember[] {
  const v = state.joined;
  if (!v || admittedOwner(id)) return members.get(id) ?? [];
  const listed = v.roster?.people ?? [];
  // They may have changed their name since they joined under `v.name`.
  const now = listed.find((m) => m.id === v.member)?.name;
  const self = { id: v.member, name: now && now !== NO_NAME ? now : v.name, admitted: true, role: v.access };
  return [...listed.filter((m) => m.id !== v.member).map((m) => ({ ...m, admitted: true })), self];
}

/** How many people of a joined project didn't fit in what the host's app sent. This person is listed
 *  whether or not they did. */
function unlisted(id: string): number {
  const v = state.joined;
  if (!v?.roster || !isGuestIn(id) || admittedOwner(id)) return 0;
  return Math.max(0, v.roster.more - (v.roster.people.some((m) => m.id === v.member) ? 0 : 1));
}

/** Who the directory lists now for the selected project, from its status and the room last read. */
export function currentDirectory(): Person[] {
  const shown = shownProject();
  const v = shown && isGuestIn(shown.id) ? state.joined : null;
  return directory(
    v ? v.host?.name.trim() ?? "" : hostName ?? "",
    signedInPerson(),
    (shown ? [shown] : []).map((p) => {
      const st = state.status.get(p.id);
      const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
      const whose = v && st && typeof st === "object" && "agents" in st ? st.whose : undefined;
      const tickets = agentsState.briefs.get(p.id)?.tickets;
      const known = chat.beadIds.get(p.id) ?? new Set<string>();
      const agents = list.map((a) => {
        const bead = taskBead(a, tickets, known, chat.beadClaims.get(p.id));
        return { ...a, whose: whose && (whose[a.name] ?? null), shown: agentName(p, a, agentsState.aliases[p.id]), on: bead ? beadTitle(p.id, bead) ?? null : null };
      });
      const local = p.kitchen.host === "local";
      // The room as this window keeps it up to date, once it has it. People and their agents come from
      // one copy of it, so an agent never shows without its person.
      const live = v ? null : roomMembers(p) ?? (noRoom(p) ? [] : null);
      // One still waiting for the host's Approve isn't in the project yet.
      const ownAgents = v ? (st && typeof st === "object" && "agents" in st ? st.owner_agents : undefined) : (live ? hostOwnerAgents(p) : ownAgentsRead.get(p.id) ?? []).filter((a) => !a.waiting);
      return { id: p.id, name: p.name, ownAgents, members: v ? joinedPeople(p.id) : live ?? members.get(p.id) ?? [], agents, remote: isRemoteAgent(p), mac: v ? "the project owner's Mac" : local ? "this Mac" : p.kitchen.host };
    }),
    v ? { member: v.member, hostId: v.host_id ?? null, hostPhoto: v.host?.photo ?? null } : undefined,
  );
}

/** States where the agent needs a person before it can go on. */
const NEEDS = new Set(["blocked", "not taking tickets"]);

/** "not taking tickets" → "Not taking tickets". */
const said = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);

function agentLine(a: PersonAgent): HTMLElement {
  if (a.own) return h("li", { class: "dir-own-agent" }, h("span", { class: "dir-agent-name" }, a.name), h("span", { class: "dir-does" }, a.does));
  const row = button([
    h("span", { class: `dir-status${a.status === "working" ? " dir-working" : NEEDS.has(a.status) ? " dir-needs" : ""}`, title: said(a.status) }, said(a.status)),
    h("span", { class: "dir-agent-name" }, a.name),
    h("span", { class: "dir-does" }, [a.does, a.model].filter(Boolean).join(" · ")),
    h("span", { class: "dir-where muted" }, a.on ? `${a.projectName}: ${a.on}` : a.projectName),
  ], () => openAgent(a.project, a.key), "dir-agent");
  row.setAttribute("title", `Open ${a.name} in ${a.projectName}`);
  return h("li", {}, row);
}

/** Their face, name and Here or Away; on People the name opens their page. */
function personHeading(p: Person, project: string | null): HTMLElement {
  const here = p.you && availability.value ? (availability.value.mode === "here" ? "Here" : "Away") : null;
  let name: HTMLElement | string = p.name;
  if (project) {
    name = button(p.name, () => openPerson(project, p.key), "dir-person-name");
    name.setAttribute("title", `About ${p.name}`);
  }
  return h("h2", {}, memberAvatar(initials(p.name), p.name, p.you ? ownPhoto() : photoAt(p.photo), null), name, p.you ? h("span", { class: "muted" }, " (you)") : p.mac ? h("span", { class: "muted" }, ` (account on ${p.mac})`) : null, here ? h("span", { class: `dir-here ${here.toLowerCase()}` }, here) : null);
}

/** What People says of a person: their roles, then their agents and what each is on. */
function personFacts(p: Person): HTMLElement[] {
  return [
    p.roles.length
      ? h("ul", { class: "dir-roles" }, ...p.roles.map((r) => h("li", {}, h("strong", {}, roleName(r.role)), ` in ${r.projectName}: `, r.can)))
      : h("p", { class: "muted" }, p.mac ? `Agents added on ${p.mac} before anyone signed in to Yoke on it.` : guestHere() ? "Their agents are in this project." : "Not a member of this project; their agents are in it."),
    p.agents.length
      ? h("ul", { class: "dir-agents", "aria-label": `${p.name}'s agents` }, ...p.agents.map(agentLine))
      : h("p", { class: "muted" }, "No agents."),
  ];
}

/** The way to a person's inbox; none for a Mac's account, or for a name nothing in the chat can be matched to. */
function inboxLink(p: Person, project: string): HTMLButtonElement | null {
  const owner = p.roles.some((r) => r.role === "host");
  if (!p.you && !authorOf(p, owner, null)) return null;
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
    personHeading(p, project),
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
  const who = authorOf(p, p === people[0], guest && state.joined ? { member: state.joined.member } : null);
  return h(
    "main",
    { class: "form-view directory person-inbox", "aria-label": `${p.you ? "Your" : `${p.name}'s`} inbox in ${project.name}` },
    h("section", { class: "dir-person", "aria-label": p.name }, personHeading(p, null)),
    who
      ? h("section", { class: "person-details", "aria-label": `${p.name}'s inbox` }, ...personDetails(project, who))
      : h("p", { class: "muted" }, "A Mac's account has no inbox: nothing in the chat is its own."),
  );
}

/** One person's page: what People shows of them, then what they shipped in this project. Shipped
 *  work is counted by name, so a name two people share gets no graph rather than both of theirs. */
function personPage(project: Project, p: Person, people: readonly Person[]): HTMLElement {
  const shared = people.filter((x) => x.mac === null && x.name.toLowerCase() === p.name.toLowerCase()).length > 1;
  const who = authorOf(p, p === people[0], isGuestIn(project.id) && state.joined ? { member: state.joined.member } : null);
  return h(
    "main",
    { class: "form-view directory person-page", "aria-label": `${p.name} in ${project.name}` },
    h("section", { class: "dir-person", "aria-label": p.name }, personHeading(p, null), ...personFacts(p), p.mac ? null : h("p", { class: "dir-links" }, inboxLink(p, project.id))),
    // What needs them, what only they can do, their messages and Library items, as their side panel shows.
    who ? h("section", { class: "person-details", "aria-label": `About ${p.name}` }, ...personDetails(project, who)) : null,
    // A Mac's account isn't a person anyone makes Accountable.
    p.mac ? null : shared
      ? h("p", { class: "muted dir-shared-name" }, `More than one person here is named ${p.name}, and shipped work is counted by name, so it isn't shown for either.`)
      : shippingSection(project, p.name),
  );
}

/** Why the room's people couldn't be read for `project`, with Try again when asking again can help;
 *  null when they could. */
function unread(project: string): HTMLElement | null {
  if (isGuestIn(project) && !admittedOwner(project))
    return state.joined?.roster ? null : h("p", { class: "note dir-failed" }, callOwner("The project owner's Yoke hasn't sent who else is here yet. An older version of Yoke doesn't send it.", project));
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
  if (hostName === null || readFor !== readKey(shownProject())) void readPeople();
  const p = selectedProject();
  if (!p) return h("main", { class: "form-view directory", "aria-label": "People" }, h("p", { class: "muted" }, "Add a project to see who's in it."));
  if (!shownProject()) {
    const waits = isGuestIn(p.id) && state.joined?.room === p.id && featuresIn(p.id).people && waitsForAdmit(state.joined);
    return h("main", { class: "form-view directory", "aria-label": `People in ${p.name}` }, h("p", { class: "muted" }, waits
      ? `You'll see who's in ${p.name} once you're let in.`
      : isGuestIn(p.id) && state.joined?.room === p.id && shutOut(state.joined)
        ? `You can't see who's in ${p.name}: you're no longer in it.`
        : `You can't see who's in ${p.name} here.`));
  }
  const people = currentDirectory();
  const key = state.mode.kind === "people" ? state.mode.person : undefined;
  if (key !== undefined) {
    const person = people.find((x) => x.key === key);
    if (person) return state.mode.kind === "people" && state.mode.inbox ? inboxPage(p, person, people) : personPage(p, person, people);
    // Still reading the room, couldn't read it, or they left it.
    return h("main", { class: "form-view directory person-page", "aria-label": `People in ${p.name}` },
      unread(p.id) ?? h("p", { class: "muted" }, members.has(p.id) || (isGuestIn(p.id) && !admittedOwner(p.id)) ? `This person isn't in ${p.name} now.` : "Reading who's in this project…"),
      h("p", {}, button("All people", () => setMode({ kind: "people" }), "btn")));
  }
  const more = unlisted(p.id);
  return h(
    "main",
    { class: "form-view directory", "aria-label": `People in ${p.name}` },
    // Without the room's list only the host and their agents show: say so rather than look complete.
    unread(p.id),
    ...people.map((x) => personCard(x, p.id)),
    more ? h("p", { class: "muted dir-more" }, `${more} more ${more === 1 ? "person is" : "people are"} in ${p.name}, too many to list here.`) : null,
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
