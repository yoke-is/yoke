// An Owner guest's sharing controls: invite with a role, admit or remove people, and the host's
// secret links. Each one asks the host's app, which checks the role and does it with the host's
// own sign-in.

import { call, render } from "./app";
import { clipboardSlot } from "./clipboardSlot";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { ROLES, type Member, type RoomRole } from "./room";
import { ROLE_CARDS, joinedText, linkFor, type LinkView } from "./shareLogic";

const label = (r: RoomRole | undefined) => ROLES.find((x) => x.role === r)?.label ?? "Collaborator";

/** The project a guest's sharing controls are for: its room, and its name for the join page. */
export interface At {
  room: string;
  name: string;
}

/** What one project's controls hold. Each project has its own: a link or list the host's app
 *  gave for one project is never shown, or copied, in another's. */
interface Sharing {
  role: RoomRole;
  /** The room's people as the host's app last answered; null until asked. */
  people: Member[] | null;
  note: string | null;
  busy: boolean;
  /** The person whose Remove was clicked once and awaits the second click. */
  removing: string | null;
  /** The host's secret links as its app last answered; null until asked. */
  links: LinkView[] | null;
  linkNote: string | null;
}

const rooms = new Map<string, Sharing>();

function sharing(room: string): Sharing {
  let s = rooms.get(room);
  if (!s) {
    s = { role: "collaborator", people: null, note: null, busy: false, removing: null, links: null, linkNote: null };
    rooms.set(room, s);
  }
  return s;
}

/** Runs one ask of the host's app for `room`; what it answers lands in that room's state, even
 *  when another project is showing by then. */
async function ask(room: string, f: (s: Sharing) => Promise<void>, about: "people" | "links" = "people") {
  const s = sharing(room);
  if (s.busy) return;
  s.busy = true;
  s.note = s.linkNote = null;
  s.removing = null;
  render();
  try {
    await f(s);
  } catch (e) {
    const why = (e as UiError).message ?? String(e);
    if (about === "links") s.linkNote = why;
    else s.note = why;
  } finally {
    s.busy = false;
    render();
  }
}

/** Runs `make` for a link the host's app answers with, copying it through a clipboard write that
 *  starts in the click; a failed ask drops the write, so nothing is copied. */
async function copied<T>(make: () => Promise<T>, url: (v: T) => string | undefined): Promise<{ value: T; copied: boolean }> {
  const slot = clipboardSlot();
  let value: T;
  try {
    value = await make();
  } catch (e) {
    slot.fail(e);
    throw e;
  }
  const u = url(value);
  if (!u) {
    slot.fail(new Error("no link"));
    return { value, copied: false };
  }
  return { value, copied: await slot.give(u) };
}

const invite = (at: At) =>
  ask(at.room, async (s) => {
    const role = s.role;
    const { value: link, copied: ok } = await copied(() => call<string>("guest_invite", { name: at.name, role }), (l) => l);
    s.note = ok
      ? `Invite link copied. They join as ${label(role)}. Works once, within 7 days; you or the host admit whoever opens it.`
      : `Couldn't copy the invite link. Select it and copy it: ${link}. They join as ${label(role)}. Works once, within 7 days.`;
  });

const members = (at: At, act: "list" | "admit" | "remove", member?: string) =>
  ask(at.room, async (s) => {
    s.people = await call<Member[]>("guest_members", member ? { act, member } : { act });
  });

/** The Owner's row in a guest's facts: a role, Copy invite link, and the people the host lists. */
export function ownerPeople(at: At, me: string): HTMLElement {
  const st = sharing(at.room);
  const { people, note, busy, removing } = st;
  const pick = h("select", { class: "room-role", "aria-label": "Invite as" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
  pick.value = st.role;
  pick.addEventListener("change", () => (st.role = pick.value as RoomRole));
  const copy = button("Copy invite link", () => void invite(at), "link");
  const show = button(people ? "Check again" : "See who's here", () => void members(at, "list"), "link");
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
          m.admitted ? null : button(`Admit ${m.name}`, () => void members(at, "admit", m.id), "link"),
          m.admitted ? null : " · ",
          removing === m.id
            ? h(
                "span",
                {},
                `Remove ${m.name}? They'd need a new invite to come back. `,
                button(`Remove ${m.name}`, () => ((st.removing = null), void members(at, "remove", m.id)), "link"),
                " · ",
                button("Keep", () => ((st.removing = null), render()), "link"),
              )
            : button("Remove…", () => ((st.removing = m.id), render()), "link"),
        ),
      ),
    note ? h("div", { class: "room-note" }, note) : null,
  );
}

const linkAsk = (at: At, f: (s: Sharing) => Promise<void>) => ask(at.room, f, "links");

const listLinks = (at: At) =>
  linkAsk(at, async (s) => {
    s.links = await call<LinkView[]>("guest_links", { name: at.name });
  });

const createLink = (at: At, r: RoomRole) =>
  linkAsk(at, async (s) => {
    const { value: links, copied: ok } = await copied(() => call<LinkView[]>("guest_link", { name: at.name, role: r }), (ls) => linkFor(ls, r)?.url);
    s.links = links;
    if (!linkFor(links, r)) throw new Error("The host's Yoke didn't make the link; try again.");
    s.linkNote = ok
      ? `${label(r)} link copied. Anyone who opens it joins as ${label(r)} at once, until it's revoked.`
      : `${label(r)} link made, but it couldn't be copied. Press Copy ${label(r)} link.`;
  });

const copyLink = (at: At, l: LinkView) =>
  linkAsk(at, async (s) => {
    // Straight from the click: the write starts before anything is awaited.
    const ok = await navigator.clipboard.writeText(l.url).then(() => true, () => false);
    s.linkNote = ok ? `${label(l.role)} link copied.` : `Couldn't copy the ${label(l.role)} link; try again.`;
  });

const revokeLink = (at: At, l: LinkView) =>
  linkAsk(at, async (s) => {
    s.links = await call<LinkView[]>("guest_link_revoke", { name: at.name, link: l.id });
    s.linkNote = `${label(l.role)} link revoked. No one else can join with it.`;
  });

/** The Owner's row for the host's secret links: one per role, made, copied or revoked through
 *  the host's app. */
export function ownerLinks(at: At): HTMLElement {
  const { links, linkNote, busy } = sharing(at.room);
  const show = button(links ? "Check again" : "See secret links", () => void listLinks(at), "link");
  show.disabled = busy;
  const row = (card: (typeof ROLE_CARDS)[number]) => {
    const l = linkFor(links ?? undefined, card.role);
    const acts = l
      ? [button(`Copy ${card.label} link`, () => void copyLink(at, l), "link"), " · ", button(`Revoke ${card.label} link`, () => void revokeLink(at, l), "link"), l.joined === null ? null : ` · ${joinedText(l.joined)}`]
      : [button(`Create ${card.label} link`, () => void createLink(at, card.role), "link")];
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
