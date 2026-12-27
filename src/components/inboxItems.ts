/** Each kind of Inbox item as dismissing sees it: what it is, and what it asks now. */
import { state } from "../app";
import { embeddedPicture } from "../attachLogic";
import { firstLine } from "../attention";
import { chat } from "../chat";
import type { DmInboxItem } from "../dmLogic";
import { fingerprint, itemKey, type Dismissed, type DismissItem } from "../inboxDismissLogic";
import { hostOnlyIds } from "../imessageLogic";
import type { InboxItem } from "../inboxLogic";
import { projectLabel, type Project } from "../logic";
import type { KeptAsk } from "../mergeAskStore";
import type { AgentPrompt } from "../promptLogic";
import type { HeldRequest } from "../room";
import type { SupportInboxItem } from "../supportDmLogic";
import type { AgentAsk } from "../ownerAgentsLogic";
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

/** Whether only the host sees the line `i` quotes. */
const hostOnly = (i: InboxItem) => hostOnlyIds(chat.threads.get(i.project) ?? []).has(i.key.split("#")[0]!);

/** A question waiting on the person. The same words from the same agent are the same question, whatever
 *  the agent is called now. Yoke's own notes can read the same for two messages, so theirs say which. */
export function questionItem(i: InboxItem): DismissItem {
  const said = stripMarkers(i.text);
  return { key: itemKey("ask", i.project, i.asker ?? "", fingerprint(said), ...(i.about ? [i.about] : [])), ask: "", title: `${i.who}: ${firstLine(said, TITLE)}`, hostOnly: hostOnly(i), where: i.projectName, logged: `A question in ${i.projectName}` };
}

/** A mention of the person, or a reply in their thread. */
export const messageItem = (i: InboxItem): DismissItem => ({ key: itemKey("msg", i.project, i.key, i.at), ask: "", title: `${i.who}: ${firstLine(stripMarkers(i.text), TITLE)}`, hostOnly: hostOnly(i), where: i.projectName, logged: `A message in ${i.projectName}` });

/** A task waiting on the person, whichever section lists it: it asks what its latest Unblock note
 *  says (`note`, when a card showed another), and being blocked again asks anew. */
export function taskItem(project: string, id: string, title: string, note = unblockNote(project, id)): DismissItem {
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

/** The first line of a message as its sender wrote it, in which a picture is a line of its data. */
const saidLine = (text: string) => firstLine(text.split("\n").filter((l) => !embeddedPicture(l)).join("\n"), TITLE) || (text.trim() ? "a picture" : "");

export const requestItem = (x: HeldRequest): DismissItem => ({ key: itemKey("request", x.project.id, x.held.member, x.held.id), ask: "", title: `${x.who}: ${saidLine(x.held.text)}`, where: x.project.name, logged: `A request in ${x.project.name}` });

/** A message from a project the person joined to their own agent. */
export const agentAskItem = ({ project, ask }: { project: Project; ask: AgentAsk }): DismissItem => ({ key: itemKey("agentask", project.id, ask.id), ask: "", title: saidLine(ask.text), where: project.name, logged: `A message to your agent in ${project.name}` });

/** A conversation with unread messages: a newer message asks anew. */
export const dmItem = (i: DmInboxItem): DismissItem => ({ key: itemKey("dm", i.project, i.with), ask: String(i.at), title: `${i.who}: ${firstLine(i.text, TITLE)}`, where: i.projectName, logged: `A direct message in ${i.projectName}` });

/** Unread messages from the Yoke team, or to it: a newer message asks anew. */
export const supportItem = (i: SupportInboxItem): DismissItem => ({ key: itemKey("support", i.conversation), ask: String(i.at), title: `${i.who}: ${firstLine(i.text, TITLE)}`, where: "Yoke team", logged: "A Yoke team message" });

/** A project's row: it asks each thing that makes it red. */
export function projectItem(i: { project: string; name: string; why: string }): DismissItem {
  const p = state.projects.find((x) => x.id === i.project);
  return { key: itemKey("project", i.project), ask: p ? factPrints(p).join(" ") : "", title: i.why, where: i.name, logged: `${i.name} needs you` };
}

const factKind = (fact: string) => fact.split(" ", 1)[0];

/** Each thing that makes `p`'s row red, as its kind and a fingerprint. */
const factPrints = (p: Project) => redFacts(p, isGuestIn(p.id)).map((f) => `${factKind(f)}:${fingerprint(f)}`);

/** What dismissal `d` of a project's row was made for that still holds, or isn't known to have
 *  stopped: right after a launch, and while its Mac can't be reached, not everything can be read. */
export function stillHolds(d: Dismissed): string {
  const p = state.projects.find((x) => itemKey("project", x.id) === d.key);
  if (!p || !d.ask) return d.ask ?? "";
  const unread = unreadFacts(p, isGuestIn(p.id));
  const now = new Set(factPrints(p));
  return d.ask.split(" ").filter((one) => now.has(one) || unread.has(one.split(":", 1)[0])).join(" ");
}

/** A merge approval whose project left Yoke. */
export const orphanItem = (a: KeptAsk): DismissItem => ({ key: itemKey("orphan", a.project, a.id), ask: fingerprint(JSON.stringify(a.prs)), title: firstLine(a.title, TITLE), where: "Project unavailable", logged: `Task ${a.id}` });
