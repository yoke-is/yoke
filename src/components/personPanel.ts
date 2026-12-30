// A person's side panel, opened from their pill: what needs them, what only they can do, the
// messages they sent, what they added to the Library, and Message. People shows the same sections
// on their page.

import { UserRound } from "lucide";
import { render, setMode, state } from "../app";
import { ago } from "../agoLogic";
import { firstLine } from "../attention";
import { beadPriority, chat, threadTurns, writableAgents } from "../chat";
import { openDm } from "../dm";
import { hidePanels, onHide, putSettingsBehind, settingsInFront } from "../settingsFront";
import { button, h } from "../dom";
import type { InboxItem } from "../inboxLogic";
import type { Project } from "../logic";
import { ownName } from "../people";
import { ownPhoto } from "../profile";
import { initials } from "../memberAvatarsLogic";
import { rosterPhoto } from "../ownerRoster";
import { personFacts, type PersonFacts } from "../personLogic";
import { isPersonMention } from "../peopleMentionLogic";
import { addedBy, asksFor, sentBy } from "../personPanelLogic";
import { openAsksIn } from "../taskAsks";
import { memberAvatar, photoAt } from "../photos";
import { ownRing } from "../ownRing";
import { ringFor } from "../ringLogic";
import { callOwner, featuresIn, isGuestIn, joinedIn } from "../role";
import { roleName } from "../roleNames";
import { roomMembers } from "../room";
import { authorName, authorPlace, type Author, type ChatEvent } from "../thread";
import { beadChip } from "./beadChip";
import { knownMentions, showAnswerInChat, showInChat } from "./chatView";
import { handsIn, handsTaskIds } from "./hands";
import { libraryItemsIn, libraryTile } from "./libraryView";
import { needsYouTasks } from "./needsYouTasks";
import { messageTarget } from "./personPill";
import { sidePanel } from "./sidePanel";
import { hostOnlyMark } from "../imessageLogic";

/** Past this many, the newest are listed: neither list holds anything that waits on a person. */
const MESSAGES_SHOWN = 20;
const ITEMS_SHOWN = 12;

/** What this window knows of `who` in `p`: name, role, photo, and a note such as not being let in. */
export function factsIn(p: Project, who: Author): PersonFacts {
  const guest = isGuestIn(p.id);
  const room = guest ? joinedIn(p.id) : undefined;
  const known = personFacts(who, guest ? null : roomMembers(p), room?.host ? { ...room.host, id: room.host_id } : null);
  // An invited person's window has the others' colours, though not the rest of their profile.
  const facts = guest && known.id ? { ...known, ring: known.ring ?? room?.rings?.[known.id] } : known;
  // An invited Owner's list is from one moment, so it gives a photo, but not a role or whether
  // someone is still in the project: those may have changed since.
  if (!guest || who.role !== "guest" || !who.id) return facts;
  const own = who.id === joinedIn(p.id)?.member ? joinedIn(p.id)?.access : null;
  return { ...facts, role: own ? roleName(own) : null, photo: rosterPhoto(p.id, who.id) };
}

/** What stands before the time of what `who` wrote: their place in the project, when this window
 *  knows it, and a comma. */
export function placeBefore(p: Project, who: Author): string {
  const place = who.role === "guest" ? factsIn(p, who).role?.toLowerCase() : authorPlace(who);
  return place ? `${place}, ` : "";
}

/** Whether `who` is the person at this window. */
export function isViewer(p: Project, who: Author): boolean {
  return isGuestIn(p.id) ? who.role === "guest" && !!who.id && who.id === joinedIn(p.id)?.member : who.role === "host";
}

/** Whether each collapsible section is open, kept across redraws; Needs starts open, Only closed. */
const opened = { needs: true, only: false };

function section(kind: keyof typeof opened, title: string, count: number, rows: HTMLElement[], empty: string): HTMLElement {
  const summary = h("summary", {}, title, count ? h("span", { class: "person-count" }, String(count)) : null);
  const box = h("details", { class: `person-section person-${kind}` },
    summary,
    ...(rows.length ? rows : [h("p", { class: "muted" }, empty)])) as HTMLDetailsElement;
  box.open = opened[kind];
  // A press is kept at once, so a redraw before the toggle event lands doesn't undo it.
  summary.addEventListener("click", (e) => { if (!e.defaultPrevented) opened[kind] = !box.open; });
  box.addEventListener("toggle", () => { opened[kind] = box.open; });
  return box;
}

/** Who asked a waiting question: the agent, bot or person whose line it is. */
function asker(p: Project, e: ChatEvent): string {
  switch (e.type) {
    case "agent_chat": return e.from.name;
    case "bot": return e.from || e.alias;
    case "sent": return e.author ? authorName(e.author) : "";
    case "reply": return threadTurns(p.id).find((t) => t.id === e.id)?.label ?? "";
    default: return "";
  }
}

/** The agents' questions waiting on `who`'s answer in the chat, and for the project's owner its tasks
 *  labelled needs-you (those not already a checklist item under Only you can do). */
function needs(p: Project, who: Author, you: boolean, name: string): HTMLElement {
  const handles = knownMentions(p).filter(isPersonMention).filter((m) => m.person.name.trim().toLowerCase() === name.trim().toLowerCase()).map((m) => m.handle);
  const events = chat.threads.get(p.id) ?? [];
  const still = new Set(openAsksIn(p.id, events, who, writableAgents(p)));
  const asks = asksFor(events, who, writableAgents(p), handles, you && who.role === "host").filter((e) => still.has(e));
  const rows = asks.map((e) => {
    const by = asker(p, e);
    const item = { project: p.id, projectName: p.name, key: e.id, at: e.at, who: by, text: e.text } as InboxItem;
    const row = button([by ? h("b", {}, by) : null, h("span", {}, firstLine(e.text, 120))], () => showAnswerInChat(item), "person-row");
    row.title = "Show it in the chat";
    return h("li", hostOnlyMark(chat.threads.get(p.id), e.id), row);
  });
  const listed = you ? handsTaskIds(p.id) : new Set<string>();
  const tasks = who.role === "host" ? needsYouTasks(p.id).filter((id) => !listed.has(id)) : [];
  const list = [...rows, ...tasks.map((id) => h("li", {}, beadChip(id, p.id)))];
  return section("needs", you ? "Needs you" : `Needs ${name}`, list.length, list.length ? [h("ul", { class: "person-list" }, ...list)] : [], you ? "Nothing needs you right now." : `Nothing needs ${name} right now.`);
}

/** The project owner's checklist and agents' on-screen choices: only the owner's own Yoke has them. */
function only(p: Project, who: Author, you: boolean, name: string): HTMLElement {
  const rows = you && who.role === "host" ? handsIn(p.id, (task) => (task ? beadPriority(p.id, task) : null)) : [];
  const count = rows.reduce((n, el) => n + el.querySelectorAll(":scope > li, .agent-prompt:not(.closed)").length, 0);
  const empty = you
    ? "Nothing only you can do right now."
    : who.role === "host" ? `Only ${name}'s own Yoke lists what only they can do.` : `Nothing only ${name} can do. ${callOwner("Yoke keeps that list for the project owner.", p.id)}`;
  return section("only", you ? "Only you can do" : `Only ${name} can do`, count, rows, empty);
}

function messages(p: Project, who: Author, name: string): HTMLElement {
  const sent = sentBy(threadTurns(p.id), who);
  const now = Date.now();
  const rows = sent.slice(0, MESSAGES_SHOWN).map((t) => {
    const row = button([h("span", { class: "muted person-when" }, ago(now - t.at)), h("span", {}, t.text.trim() ? firstLine(t.text, 120) : "A message with attachments")], () => showInChat(p.id, t.id), "person-row");
    row.title = "Show it in the chat";
    return h("li", hostOnlyMark(chat.threads.get(p.id), t.id), row);
  });
  return h("section", { class: "person-section person-messages", "aria-label": "Messages" },
    h("h4", {}, "Messages"),
    rows.length ? h("ul", { class: "person-list" }, ...rows) : h("p", { class: "muted" }, `${name} hasn't written in this project's chat.`),
    sent.length > MESSAGES_SHOWN ? h("p", { class: "muted" }, `The latest ${MESSAGES_SHOWN} of ${sent.length}.`) : null);
}

function library(p: Project, name: string, fresh: boolean): HTMLElement | null {
  if (!featuresIn(p.id).library) return null;
  const items = libraryItemsIn(p, fresh);
  const theirs = Array.isArray(items) ? addedBy(items, name) : [];
  const body = items === "unread" ? h("p", { class: "muted" }, `Open the Library to see what ${name} added.`)
    : items === "loading" ? h("p", { class: "muted" }, "Reading the Library…")
    : typeof items === "string" ? h("p", { class: "muted" }, `Couldn't read the Library: ${items}`)
    : theirs.length ? h("div", { class: "person-tiles" }, ...theirs.slice(0, ITEMS_SHOWN).map((i) => libraryTile(p, i)))
    : h("p", { class: "muted" }, `${name} hasn't added anything to the Library.`);
  return h("section", { class: "person-section person-library", "aria-label": "Library" },
    h("h4", {}, "Library"),
    body,
    // An invited person's Yoke reads the Library only while it is open.
    Array.isArray(items) && isGuestIn(p.id) ? h("p", { class: "muted" }, "As of when you last opened the Library.") : null,
    theirs.length > ITEMS_SHOWN ? h("p", { class: "muted" }, `The latest ${ITEMS_SHOWN} of ${theirs.length}.`) : null);
}

/** "Message Mark": a direct message to them, where this window may write to them. */
export function messageButton(p: Project, who: Author, facts: PersonFacts): HTMLElement | null {
  const to = messageTarget(p, who, facts.note);
  if (!to) return null;
  return button(`Message ${facts.name.split(/\s+/)[0]}`, () => {
    open = null;
    // The conversation opens beside a project's views, not over People.
    if (state.mode.kind !== "view") setMode({ kind: "view" });
    openDm(p.id, to);
  }, "btn primary person-message");
}

/** What the panel and People show of `who` in `p`, from the top: what needs them, what only they
 *  can do, their messages, their Library items, and Message. `fresh`: read the Library again, as
 *  when the panel opens. */
export function personDetails(p: Project, who: Author, fresh = false): HTMLElement[] {
  const facts = factsIn(p, who);
  const you = isViewer(p, who);
  return [
    needs(p, who, you, facts.name),
    only(p, who, you, facts.name),
    messages(p, who, facts.name),
    ...[library(p, facts.name, fresh)].filter((x): x is HTMLElement => x !== null),
    ...[you ? null : messageButton(p, who, facts)].filter((x): x is HTMLElement => x !== null),
  ];
}

/** The person whose panel is open, by project. */
let open: { project: string; who: Author; key: string } | null = null;
let drawn: { key: string; panel: HTMLElement; body: HTMLElement } | null = null;

const keyOf = (who: Author) => `${who.role}:${who.id ?? ""}`;

/** Open `who`'s panel beside the project's view, or close it when it already shows them. Under a
 *  channel's settings it isn't showing, so it comes forward. */
export function togglePersonPanel(p: Project, who: Author): void {
  const key = keyOf(who);
  open = personPanelOpen(p.id, who) ? null : { project: p.id, who, key };
  putSettingsBehind(p.id);
  if (open) hidePanels(p.id, "log");
  render();
}

export function personPanelOpen(project: string, who: Author): boolean {
  return open?.project === project && open.key === keyOf(who) && !settingsInFront(project);
}

/** Whether someone's panel is open beside project `project`. */
export function personPanelShown(project: string): boolean {
  return open?.project === project;
}

export function closePersonPanel(): void {
  open = null;
  render();
}

onHide("person", (project) => { if (open?.project === project) open = null; });

/** `who`, or for the viewer's own message that carries no name, the viewer by their name. */
export function named(p: Project, who: Author): Author {
  return who.role === "host" && isViewer(p, who) && !who.name.trim() ? { ...who, name: ownName() } : who;
}

/** The open person's panel in project `p`, if there is one and a channel's settings don't cover it. */
export function personPanel(p: Project): HTMLElement | null {
  if (settingsInFront(p.id)) return null;
  if (!open || open.project !== p.id) {
    drawn = null;
    return null;
  }
  const who = named(p, open.who);
  const facts = factsIn(p, who);
  const key = `${p.id}|${open.key}`;
  // Kept across redraws, so the panel's scroll and its edge's width stay where the person left them.
  const opening = drawn?.key !== key;
  if (!drawn || opening) {
    const body = h("div", { class: "person-details" });
    drawn = { key, body, panel: sidePanel({ name: "person", label: `About ${facts.name}`, kicker: "Person", icon: UserRound, title: facts.name, onClose: closePersonPanel }, body) };
    drawn.panel.classList.add("person-panel");
  }
  const title = drawn.panel.querySelector(".side-panel-head h3");
  if (title) title.textContent = facts.name;
  drawn.body.replaceChildren(
    h("div", { class: "person-head" }, memberAvatar(initials(facts.name), facts.name, isViewer(p, who) ? ownPhoto() : photoAt(facts.photo), null, isViewer(p, who) ? ownRing() : ringFor(facts)),
      h("div", {}, facts.role ? h("span", {}, facts.role) : null, facts.note ? h("span", { class: "muted" }, facts.note) : null)),
    ...personDetails(p, who, opening));
  return drawn.panel;
}
