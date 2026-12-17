import { call, render, selectedProject, state } from "../app";
import { agentName, taskBead } from "../agentLogic";
import { agents as agentsState } from "../agents";
import { beadTitle, chat } from "../chat";
import { isRemoteAgent } from "../logic";
import { signedInPerson } from "../signin";
import { availability } from "../availability";
import { button, h } from "../dom";
import { directory, roleLabel, type DirMember, type Person, type PersonAgent } from "../directoryLogic";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar, photoAt } from "../photos";
import { ownPhoto } from "../profile";
import { openAgent } from "./directoryOpen";
import { isGuestIn, ownProjects } from "../role";
import type { Project } from "../logic";

/** Each project's room members, read when the directory opens; a project without a room has none. */
const members = new Map<string, DirMember[]>();
let hostName: string | null = null;
let reading = false;

async function readPeople() {
  if (reading) return;
  reading = true;
  const projects = ownProjects();
  try {
    const [host, ...rooms] = await Promise.all([
      call<string>("host_name").catch(() => ""),
      ...projects.map((p) => call<{ members?: DirMember[] } | null>("room_view", { id: p.id }).catch(() => null)),
    ]);
    hostName = typeof host === "string" ? host : "";
    projects.forEach((p, i) => members.set(p.id, Array.isArray(rooms[i]?.members) ? rooms[i]!.members! : []));
  } finally {
    reading = false;
  }
  render();
}

/** The project People lists: the selected one, unless this Mac only joined it. */
function shownProject(): Project | null {
  const p = selectedProject();
  return p && !isGuestIn(p.id) ? p : null;
}

/** Who the directory lists now for the selected project, from its status and the room last read. */
export function currentDirectory(): Person[] {
  const shown = shownProject();
  return directory(
    hostName ?? "",
    signedInPerson()?.user_id ?? null,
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
      return { id: p.id, name: p.name, members: members.get(p.id) ?? [], agents, local, remote: isRemoteAgent(p), mac: local ? "this Mac" : p.kitchen.host };
    }),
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

function personCard(p: Person): HTMLElement {
  const here = p.you && availability.value ? (availability.value.mode === "here" ? "Here" : "Away") : null;
  return h(
    "section",
    { class: "dir-person", "aria-label": p.name },
    h("h2", {}, memberAvatar(initials(p.name), p.name, p.you ? ownPhoto() : photoAt(p.photo), null), p.name, p.you ? h("span", { class: "muted" }, " (you)") : p.mac ? h("span", { class: "muted" }, ` (account on ${p.mac})`) : null, here ? h("span", { class: `dir-here ${here.toLowerCase()}` }, here) : null),
    p.roles.length
      ? h("ul", { class: "dir-roles" }, ...p.roles.map((r) => h("li", {}, h("strong", {}, roleLabel(r.role)), ` in ${r.projectName}: `, r.can)))
      : h("p", { class: "muted" }, p.mac ? `Agents added on ${p.mac} before anyone signed in to Yoke on it.` : "Not in this project's room; their agents are in it."),
    p.agents.length
      ? h("ul", { class: "dir-agents", "aria-label": `${p.name}'s agents` }, ...p.agents.map(agentLine))
      : h("p", { class: "muted" }, "No agents."),
  );
}

/** Who to ask in the selected project and what they can do: each person, their role there, and
 *  their agents in it under them. */
export function directoryView(): HTMLElement {
  if (hostName === null) void readPeople();
  const p = selectedProject();
  if (p && isGuestIn(p.id))
    return h("main", { class: "form-view directory" }, h("p", { class: "muted" }, `People lists the projects you run. ${p.name} is run from the project owner's Mac.`));
  return h(
    "main",
    { class: "form-view directory", "aria-label": p ? `People in ${p.name}` : "People" },
    ...currentDirectory().map(personCard),
  );
}

/** Read the rooms again next time the directory opens: someone may have joined. */
export function leaveDirectory() {
  hostName = null;
}
