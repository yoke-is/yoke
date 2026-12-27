// The To at the head of a conversation Help's Send DM opened: Yoke's team, the people let in to the
// person's projects, and themselves; for someone invited to a project, only the people in it. Picking one
// opens that conversation in its place.
import { render, select, setMode, state } from "../app";
import { threadTurns } from "../chat";
import { closeDm, dmLists, dmName, openDm, UNNAMED } from "../dm";
import { h } from "../dom";
import type { Project } from "../logic";
import { isGuestIn, joinedIn } from "../role";
import { admittedMembers } from "../room";
import { choosesTo, FINDING, founderWords, onlyProject, sendDmAt, startSendDm, TO_SELF, toPerson, toTeam } from "../sendDm";
import { founderOf } from "../supportDmLogic";
import { openSupportTo, supportAccount, supportTeammates, writeToSelf } from "../supportDm";
import { HOST, type Author } from "../thread";
import { factsIn } from "./personPanel";
import { messageTarget } from "./personPill";

interface Choice {
  key: string;
  label: string;
  open: () => void;
}
interface Group {
  label: string;
  choices: Choice[];
}

/** Who this person may write to in `p`, by member id: whoever their Message button would write to.
 *  An invited person's Yoke knows the others by their messages and conversations; one it has no name
 *  for can't be told from another in a list, so they aren't in it. */
function peopleIn(p: Project): string[] {
  const j = joinedIn(p.id);
  if (isGuestIn(p.id) && (!j?.admitted || j.removed || j.not_let_in || j.other_account)) return [];
  const guest = (id: string): Author => ({ id, name: "", role: "guest" });
  const who: Author[] = isGuestIn(p.id)
    ? [
      HOST,
      ...(dmLists.get(p.id)?.conversations ?? []).map((c) => guest(c.with)),
      ...threadTurns(p.id).flatMap((t) => (t.author?.role === "guest" && t.author.id ? [t.author] : [])),
    ]
    : admittedMembers(p).map((m) => guest(m.id));
  return [...new Set(who.flatMap((w) => messageTarget(p, w, factsIn(p, w).note) ?? []))].filter((id) => dmName(p.id, id) !== UNNAMED);
}

function openPerson(p: Project, member: string): void {
  // A project's conversation shows beside that project.
  if (state.selected !== p.id) select(p.id);
  else if (state.mode.kind !== "view") setMode({ kind: "view" });
  openDm(p.id, member);
}

/** Send DM for someone invited to `p`: whoever runs it to start with, or the first person there they may
 *  write to. Null when there is no one, or they weren't invited to it. */
export function guestDm(p: Project): (() => void) | null {
  const first = isGuestIn(p.id) ? peopleIn(p)[0] : undefined;
  return first === undefined ? null : () => {
    startSendDm("", p.id);
    openPerson(p, first);
    sendDmAt(toPerson(p.id, first));
    render();
    document.querySelector<HTMLTextAreaElement>(".dm-panel textarea")?.focus();
  };
}

function groups(): Group[] {
  const only = onlyProject();
  const team = supportTeammates();
  const founder = founderOf(team);
  const people = state.projects.filter((p) => !only || p.id === only).flatMap((p) => peopleIn(p).map((id) => ({
    key: toPerson(p.id, id),
    label: `${dmName(p.id, id)} · ${p.name}`,
    open: () => openPerson(p, id),
  }))).sort((a, b) => a.label.localeCompare(b.label));
  if (only) return people.length ? [{ label: "People in this project", choices: people }] : [];
  return [
    { label: "Yoke team", choices: team.map((m) => ({ key: toTeam(m.handle), label: m.name, open: () => { closeDm(); openSupportTo(m, m === founder ? founderWords() : ""); } })) },
    { label: "People in your projects", choices: people },
    { label: "Only on this Mac", choices: supportAccount() ? [{ key: TO_SELF, label: "Yourself", open: () => { closeDm(); writeToSelf(); } }] : [] },
  ].filter((g) => g.choices.length);
}

function pick(key: string): void {
  const to = groups().flatMap((g) => g.choices).find((c) => c.key === key);
  // Gone since the list was drawn: the redraw puts the list right.
  if (to) {
    to.open();
    sendDmAt(key);
  }
  render();
  if (to) document.querySelector<HTMLTextAreaElement>(".dm-panel textarea")?.focus();
}

/** Show To at the head of `panel`, the conversation `key`, when Send DM opened it, and take it away
 *  when not. The same control stays across redraws, so an open list isn't closed by one. */
export function syncTo(panel: HTMLElement, key: string): void {
  const body = panel.querySelector(".side-panel-body");
  let row = panel.querySelector<HTMLElement>(".dm-to");
  if (!choosesTo(key)) {
    row?.remove();
    return;
  }
  if (!row) {
    const list = h("select", { class: "dm-to-list", "aria-label": "To" }) as HTMLSelectElement;
    list.addEventListener("change", () => pick(list.value));
    row = h("label", { class: "dm-to" }, h("span", { class: "muted" }, "To"), list);
    body?.prepend(row);
  }
  const list = row.querySelector("select")!;
  const all = groups();
  const of = JSON.stringify([key, all]);
  const known = all.some((g) => g.choices.some((c) => c.key === key));
  if (list.dataset.of !== of) {
    list.dataset.of = of;
    const nobody = h("option", { value: "", disabled: "" }, key === FINDING ? "Choose who to write to" : "Someone no longer listed");
    list.replaceChildren(...(known ? [] : [nobody]), ...all.map((g) => h("optgroup", { label: g.label }, ...g.choices.map((c) => h("option", { value: c.key }, c.label)))));
  }
  // At every draw: a panel kept while closed (the notes) still holds the pick that left it.
  const value = known ? key : "";
  if (list.value !== value) list.value = value;
}
