// An Owner guest's sharing controls: invite with a role, admit or remove people, and the host's
// secret links. Each one asks the host's app, which checks the role and does it with the host's
// own sign-in.

import { call, render } from "./app";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { ROLES, type Member, type RoomRole } from "./room";
import { ROLE_CARDS, joinedText, linkFor, type LinkView } from "./shareLogic";

const label = (r: RoomRole | undefined) => ROLES.find((x) => x.role === r)?.label ?? "Collaborator";

let role: RoomRole = "collaborator";
/** The room's people as the host's app last answered; null until asked. */
let people: Member[] | null = null;
let note: string | null = null;
let busy = false;
/** The person whose Remove was clicked once and awaits the second click. */
let removing: string | null = null;
/** The host's secret links as its app last answered; null until asked. */
let links: LinkView[] | null = null;
let linkNote: string | null = null;

async function ask(f: () => Promise<void>, about: "people" | "links" = "people") {
  if (busy) return;
  busy = true;
  note = linkNote = null;
  removing = null;
  render();
  try {
    await f();
  } catch (e) {
    const why = (e as UiError).message ?? String(e);
    if (about === "links") linkNote = why;
    else note = why;
  } finally {
    busy = false;
    render();
  }
}

const invite = (project: string) =>
  ask(async () => {
    await navigator.clipboard.writeText(await call<string>("guest_invite", { name: project, role }));
    note = `Invite link copied. They join as ${label(role)}. Works once, within 7 days; you or the host admit whoever opens it.`;
  });

const members = (act: "list" | "admit" | "remove", member?: string) =>
  ask(async () => {
    people = await call<Member[]>("guest_members", member ? { act, member } : { act });
  });

/** The Owner's row in a guest's facts: a role, Copy invite link, and the people the host lists. */
export function ownerPeople(project: string, me: string): HTMLElement {
  const pick = h("select", { class: "room-role", "aria-label": "Invite as" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
  pick.value = role;
  pick.addEventListener("change", () => (role = pick.value as RoomRole));
  const copy = button("Copy invite link", () => void invite(project), "link");
  const show = button(people ? "Check again" : "See who's here", () => void members("list"), "link");
  copy.disabled = show.disabled = busy;
  return h(
    "div",
    { class: "room" },
    h("div", {}, pick, " ", copy, " · ", show, busy ? " · Asking the host's Yoke…" : null),
    ...(people ?? [])
      .filter((m) => m.id !== me)
      .map((m) =>
        h(
          "div",
          {},
          `${m.name} · ${label(m.role)}${m.admitted ? "" : " · waiting"} · `,
          m.admitted ? null : button(`Admit ${m.name}`, () => void members("admit", m.id), "link"),
          m.admitted ? null : " · ",
          removing === m.id
            ? h(
                "span",
                {},
                `Remove ${m.name}? They'd need a new invite to come back. `,
                button(`Remove ${m.name}`, () => ((removing = null), void members("remove", m.id)), "link"),
                " · ",
                button("Keep", () => ((removing = null), render()), "link"),
              )
            : button("Remove…", () => ((removing = m.id), render()), "link"),
        ),
      ),
    note ? h("div", { class: "room-note" }, note) : null,
  );
}

const linkAsk = (f: () => Promise<void>) => ask(f, "links");

const listLinks = (project: string) =>
  linkAsk(async () => {
    links = await call<LinkView[]>("guest_links", { name: project });
  });

const createLink = (project: string, r: RoomRole) =>
  linkAsk(async () => {
    links = await call<LinkView[]>("guest_link", { name: project, role: r });
    const l = linkFor(links, r);
    if (!l) throw new Error("The host's Yoke didn't make the link; try again.");
    await navigator.clipboard.writeText(l.url);
    linkNote = `${label(r)} link copied. Anyone who opens it joins as ${label(r)} at once, until it's revoked.`;
  });

const copyLink = (l: LinkView) =>
  linkAsk(async () => {
    await navigator.clipboard.writeText(l.url);
    linkNote = `${label(l.role)} link copied.`;
  });

const revokeLink = (project: string, l: LinkView) =>
  linkAsk(async () => {
    links = await call<LinkView[]>("guest_link_revoke", { name: project, link: l.id });
    linkNote = `${label(l.role)} link revoked. No one else can join with it.`;
  });

/** The Owner's row for the host's secret links: one per role, made, copied or revoked through
 *  the host's app. */
export function ownerLinks(project: string): HTMLElement {
  const show = button(links ? "Check again" : "See secret links", () => void listLinks(project), "link");
  show.disabled = busy;
  const row = (card: (typeof ROLE_CARDS)[number]) => {
    const l = linkFor(links ?? undefined, card.role);
    const acts = l
      ? [button(`Copy ${card.label} link`, () => void copyLink(l), "link"), " · ", button(`Revoke ${card.label} link`, () => void revokeLink(project, l), "link"), l.joined === null ? null : ` · ${joinedText(l.joined)}`]
      : [button(`Create ${card.label} link`, () => void createLink(project, card.role), "link")];
    for (const b of acts) if (b instanceof HTMLButtonElement) b.disabled = busy;
    return h("div", {}, `${card.label} · `, ...acts);
  };
  return h(
    "div",
    { class: "room" },
    h("div", {}, show, busy ? " · Asking the host's Yoke…" : null),
    ...(links ? ROLE_CARDS.map(row) : []),
    linkNote ? h("div", { class: "room-note" }, linkNote) : null,
  );
}
