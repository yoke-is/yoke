// An Owner guest's sharing controls: invite with a role, admit or remove people, and the host's
// secret links. Each one asks the host's app, which checks the role and does it with the host's
// own sign-in.

import { callOwner } from "./role";
import { Link } from "lucide";
import { call, render } from "./app";
import { used } from "./called";
import { writeClipboard } from "./components/copyButton";
import { icon } from "./components/icons";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { initials } from "./memberAvatarsLogic";
import { askMembers } from "./ownerRoster";
import { memberAvatar, photoAt } from "./photos";
import { ringFor } from "./ringLogic";
import { joinedIn } from "./role";
import { ROLES, type Member, type RoomRole } from "./room";
import { spelled } from "./spelledName";
import { ASKED_AGAIN, LINK_LASTS, ROLE_CARDS, joinedText, lastsFrom, lastsValue, linkExpiry, linkFor, liveLinks, type LinkView } from "./shareLogic";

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

function sharing(key: string): Sharing {
  let s = rooms.get(key);
  if (!s) {
    s = { role: "collaborator", people: null, note: null, busy: false, removing: null, links: null, linkNote: null };
    rooms.set(key, s);
  }
  return s;
}

/** Keep an answer with the sharing state that asked for it, even if the person has moved on. */
async function ask(key: string, f: (s: Sharing) => Promise<void>, about: "people" | "links" = "people") {
  const s = sharing(key);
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

const REFUSED = "Couldn't copy the link. Try again.";

/** Copy a link, maybe one the host's app is still making. The app's webview refuses a clipboard
 *  write that starts after an await, so the write starts now, within the click, and fills in when
 *  the host answers. When the host fails, its reason is what's thrown, not the clipboard's; when
 *  the clipboard refuses or is missing, `refused` says so in plain words. */
async function copy(text: string | Promise<string>, refused: (text: string) => string = () => REFUSED) {
  let written: Promise<void>;
  try {
    written = writeClipboard(text);
  } catch (e) {
    written = Promise.reject(e);
  }
  written.catch(() => {});
  const t = await text;
  await written.catch(() => {
    throw new Error(refused(t));
  });
}

const invite = (at: At) =>
  ask(at.room, async (s) => {
    const role = s.role;
    // The invite works once, so a refused copy shows it rather than losing it.
    await copy(call<string>("guest_invite", { id: at.room, name: at.name, role }), (url) => `Couldn't copy the invite link. Select it here instead: ${url}`);
    s.note = `Invite link copied. They join as ${label(role)}. Works once, within 7 days; you or ${callOwner("the project owner", at.room)} admit whoever opens it.`;
  });

const members = (key: string, at: At, act: "list" | "admit" | "remove", member?: string) =>
  ask(key, async (s) => {
    s.people = await askMembers(at.room, act, member);
  });

/** People the host lists for an Owner. The Mac app also offers membership controls. */
export function ownerPeople(at: At, me: string, readOnly = false): HTMLElement {
  // Another person signed into this browser must ask for the roster themselves.
  const key = readOnly ? JSON.stringify([at.room, me]) : at.room;
  const st = sharing(key);
  const { people, note, busy, removing } = st;
  const host = joinedIn(at.room)?.host;
  const photo = (address: string | null | undefined) => readOnly ? null : photoAt(address);
  const show = button(people ? "Check again" : "See who's here", () => void members(key, at, "list"), "link");
  show.disabled = busy;
  const controls = h("div", {}, show, busy ? callOwner(" · Asking the project owner's Yoke…", at.room) : null);
  if (!readOnly) {
    const pick = h("select", { class: "room-role", "aria-label": "Invite as" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
    pick.value = st.role;
    pick.addEventListener("change", () => (st.role = pick.value as RoomRole));
    const copy = button([icon(Link, 14), "Copy invite link"], () => void invite(at), "link link-action");
    copy.disabled = busy;
    controls.prepend(pick, " ", copy, " · ");
  }
  return h(
    "div",
    { class: "room" },
    controls,
    people && host ? h("div", {}, memberAvatar(initials(host.name), host.name, photo(host.photo), null, ringFor({ id: joinedIn(at.room)?.host_id, name: host.name })), ` ${spelled(host.name)} · Owner · runs this project`) : null,
    ...(people ?? [])
      .filter((m) => m.id !== me)
      .map((m) => {
        const row = h(
          "div",
          {},
          memberAvatar(initials(m.name), m.name, photo(m.photo), null, ringFor(m)),
          ` ${spelled(m.name)} · ${label(m.role)}${m.admitted ? "" : m.asked_again ? ` · ${ASKED_AGAIN.toLowerCase()}` : " · waiting"}`,
        );
        if (readOnly) return row;
        row.append(" · ");
        if (!m.admitted) row.append(button(`Admit ${spelled(m.name)}`, () => void members(key, at, "admit", m.id), "link"), " · ");
        row.append(
          removing === m.id
            ? h(
                "span",
                {},
                `Remove ${spelled(m.name)}? A live secret link to this project would let them back in. `,
                button(`Remove ${spelled(m.name)}`, () => ((st.removing = null), void members(key, at, "remove", m.id)), "link"),
                " · ",
                button("Keep", () => ((st.removing = null), render()), "link"),
              )
            : button("Remove…", () => ((st.removing = m.id), render()), "link"),
        );
        return row;
      }),
    note ? h("div", { class: "room-note" }, note) : null,
  );
}

const linkAsk = (at: At, f: (s: Sharing) => Promise<void>) => ask(at.room, f, "links");

const listLinks = (at: At) =>
  linkAsk(at, async (s) => {
    s.links = await call<LinkView[]>("guest_links", { id: at.room, name: at.name });
  });

/** How long the links this Owner makes last, per room, as they last chose; Never until they do. */
const newLasts = new Map<string, number | null>();

/** A link made longer ago than this was there before the press that asked for it. */
const NEW_LINK_MS = 60_000;

const createLink = (at: At, r: RoomRole) =>
  linkAsk(at, async (s) => {
    const url = call<LinkView[]>("guest_link", { id: at.room, name: at.name, role: r, lasts: newLasts.get(at.room) ?? null }).then((links) => {
      s.links = links;
      const l = linkFor(links, r);
      if (!l) throw new Error(callOwner("The project owner's Yoke didn't make the link; try again.", at.room));
      // One someone else made since the links were listed is handed out as it is.
      if (Date.now() - l.created < NEW_LINK_MS) used("person_invited");
      return l.url;
    });
    await copy(url);
    s.linkNote = `${label(r)} link copied. Anyone who opens it joins as ${label(r)} at once, until it's revoked.`;
  });

const copyLink = (at: At, l: LinkView) =>
  linkAsk(at, async (s) => {
    await copy(l.url);
    s.linkNote = `${label(l.role)} link copied.`;
  });

const revokeLink = (at: At, l: LinkView) =>
  linkAsk(at, async (s) => {
    s.links = await call<LinkView[]>("guest_link_revoke", { id: at.room, name: at.name, link: l.id });
    s.linkNote = `${label(l.role)} link revoked. No one else can join with it.`;
  });

/** The Owner's row for the host's secret links: one per role, made, copied or revoked through
 *  the host's app. */
export function ownerLinks(at: At): HTMLElement {
  const { links, linkNote, busy } = sharing(at.room);
  const show = button(links ? "Check again" : "See secret links", () => void listLinks(at), "link");
  show.disabled = busy;
  const row = (card: (typeof ROLE_CARDS)[number]) => {
    const l = linkFor(liveLinks(links ?? undefined), card.role);
    const acts = l
      ? [button([icon(Link, 14), `Copy ${card.label} link`], () => void copyLink(at, l), "link link-action"), " · ", button(`Revoke ${card.label} link`, () => void revokeLink(at, l), "link"), ` · ${linkExpiry(l)}`, l.joined === null ? null : ` · ${joinedText(l.joined)}`]
      : [button([icon(Link, 14), `Create ${card.label} link`], () => void createLink(at, card.role), "link link-action")];
    for (const b of acts) if (b instanceof HTMLButtonElement) b.disabled = busy;
    return h("div", {}, `${card.label} · `, ...acts);
  };
  const lasts = h("select", { class: "share-lasts", "aria-label": "New links last" }, ...LINK_LASTS.map((l) => h("option", { value: lastsValue(l.ms) }, l.label))) as HTMLSelectElement;
  lasts.value = lastsValue(newLasts.get(at.room) ?? null);
  lasts.addEventListener("change", () => newLasts.set(at.room, lastsFrom(lasts.value)));
  return h(
    "div",
    { class: "room" },
    h("div", {}, show, busy ? callOwner(" · Asking the project owner's Yoke…", at.room) : null),
    links ? h("label", { class: "share-lasts-row" }, "New links last ", lasts) : null,
    ...(links ? ROLE_CARDS.map(row) : []),
    linkNote ? h("div", { class: "room-note" }, linkNote) : null,
  );
}
