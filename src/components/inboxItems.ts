/** Each kind of Inbox item as dismissing sees it: what it is, and what it asks now. */
import { state } from "../app";
import { firstLine } from "../attention";
import type { DmInboxItem } from "../dmLogic";
import { fingerprint, itemKey, type DismissItem } from "../inboxDismissLogic";
import type { InboxItem } from "../inboxLogic";
import { projectLabel, type Project } from "../logic";
import type { KeptAsk } from "../mergeAskStore";
import type { AgentPrompt } from "../promptLogic";
import type { HeldRequest } from "../room";
import { isGuestIn } from "../role";
import { redFacts, unreadFacts } from "../statusLights";
import { readTaskNews } from "../taskNews";
import { stripMarkers } from "../thread";
import { unblockNote } from "./mergeApprovals";

const TITLE = 120;

const where = (project: string) => {
  const p = state.projects.find((x) => x.id === project);
  return p ? projectLabel(p, state.projects) : "";
};

/** A question waiting on the person. The same words from the same agent are the same question. */
export function questionItem(i: InboxItem): DismissItem {
  const said = stripMarkers(i.text);
  return { key: itemKey("ask", i.project, i.who, fingerprint(said)), ask: "", title: `${i.who}: ${firstLine(said, TITLE)}`, where: i.projectName, logged: `A question in ${i.projectName}` };
}

/** A mention of the person, or a reply in their thread. */
export const messageItem = (i: InboxItem): DismissItem => ({ key: itemKey("msg", i.project, i.key, i.at), ask: "", title: `${i.who}: ${firstLine(stripMarkers(i.text), TITLE)}`, where: i.projectName, logged: `A message in ${i.projectName}` });

/** A task waiting on the person, whichever section lists it: it asks what its latest Unblock note
 *  says, and being blocked again asks anew. */
export function taskItem(project: string, id: string, title: string): DismissItem {
  const note = unblockNote(project, id);
  const written = note?.created_at ? Date.parse(note.created_at) : NaN;
  return {
    key: itemKey("task", project, id),
    ask: note === undefined ? undefined : note ? fingerprint(note.text) : "",
    askAt: Number.isNaN(written) ? undefined : written,
    since: readTaskNews().find((n) => n.project === project && n.id === id && n.to === "blocked")?.at,
    title: firstLine(title, TITLE),
    where: where(project),
    logged: `Task ${id}`,
  };
}

/** A checklist item that stands for no task. */
export const checklistItem = (i: { id: string; project: string; need: { title: string; steps: string[] } }): DismissItem => ({ key: itemKey("hands", i.project, i.id), ask: fingerprint([i.need.title, ...i.need.steps].join("\n")), title: firstLine(i.need.title, TITLE), where: where(i.project), logged: `A checklist item in ${where(i.project)}` });

/** An agent's choice on its screen. */
export const promptItem = (p: Project, ask: AgentPrompt): DismissItem => ({ key: itemKey("prompt", p.id, ask.id), ask: "", title: firstLine(ask.question, TITLE), where: where(p.id), logged: `An on-screen choice in ${where(p.id)}` });

export const requestItem = (x: HeldRequest): DismissItem => ({ key: itemKey("request", x.project.id, x.held.member, x.held.id), ask: "", title: `${x.who}: ${firstLine(x.held.text, TITLE)}`, where: x.project.name, logged: `A request in ${x.project.name}` });

/** A conversation with unread messages: a newer message asks anew. */
export const dmItem = (i: DmInboxItem): DismissItem => ({ key: itemKey("dm", i.project, i.with), ask: String(i.at), title: `${i.who}: ${firstLine(i.text, TITLE)}`, where: i.projectName, logged: `A direct message in ${i.projectName}` });

/** A project's row: it asks each thing that makes it red, and one that cleared and came back is new. */
export function projectItem(i: { project: string; name: string; why: string }): DismissItem {
  const p = state.projects.find((x) => x.id === i.project);
  const facts = p ? redFacts(p, isGuestIn(p.id)) : [];
  const anew = facts.flatMap((f) => noted.get(i.project)?.since.get(f) ?? []);
  return { key: itemKey("project", i.project), ask: (facts.length ? facts : [i.why]).map(fingerprint).join(" "), since: anew.length ? Math.max(...anew) : undefined, whole: factsRead(i.project), title: i.why, where: i.name, logged: `${i.name} needs you` };
}

/** Whether all that could make project `id`'s row red has been read. */
export function factsRead(id: string): boolean {
  const p = state.projects.find((x) => x.id === id);
  return !!p && !unreadFacts(p, isGuestIn(p.id)).size;
}

/** What makes each project's row red, with when each thing appeared: null for one that the first read
 *  of its kind after a launch found, which has nothing to compare with. */
const noted = new Map<string, { read: Set<string>; since: Map<string, number | null> }>();

const factKind = (fact: string) => fact.split(" ", 1)[0];

/** Note when each thing that makes a project's row red appears. */
export function noteFacts(now = Date.now()) {
  for (const p of state.projects) {
    const whole = isGuestIn(p.id);
    const unread = unreadFacts(p, whole);
    const last = noted.get(p.id) ?? { read: new Set<string>(), since: new Map<string, number | null>() };
    // One that can't be read now may still hold, so it isn't new when it is read again.
    const since = new Map([...last.since].filter(([f]) => unread.has(factKind(f))));
    for (const f of redFacts(p, whole)) since.set(f, last.since.has(f) ? last.since.get(f)! : last.read.has(factKind(f)) ? now : null);
    const read = new Set([...last.read, ...FACT_KINDS.filter((k) => !unread.has(k))]);
    noted.set(p.id, { read, since });
  }
}
const FACT_KINDS = ["agent", "unreachable", "joining", "asking", "prompt", "task", "question"];

/** A merge approval whose project left Yoke. */
export const orphanItem = (a: KeptAsk): DismissItem => ({ key: itemKey("orphan", a.project, a.id), ask: fingerprint(JSON.stringify(a.prs)), title: firstLine(a.title, TITLE), where: "Project unavailable", logged: `Task ${a.id}` });
