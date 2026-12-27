// Who is in a project on the server, and for the person who made it: inviting by email address,
// letting in, and removing. The server checks each of these; this only draws and asks.
import { removing } from "../waitingAsks";
import { call, render } from "../app";
import { button, h } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { photoAt, memberAvatar } from "../photos";
import type { UiError } from "../logic";
import { joinedIn } from "../role";
import { ROLES, type RoomRole } from "../room";
import type { ServerPerson } from "../serverProjectLogic";
import { REMOVED_BEFORE_NOTE } from "../shareLogic";
import { confirmDialog } from "./confirmDialog";

interface Waiting { id: string; email: string; role: RoomRole }
interface Panel { who: string; email: string; role: RoomRole; invites: Waiting[] | null; note: string | null; failed: boolean; busy: boolean; box?: HTMLInputElement; refocus?: boolean }
/** By project and by who is signed in, so one account's invites never show to the next. */
const panels = new Map<string, Panel>();
const roleName = (r: RoomRole) => ROLES.find((x) => x.role === r)?.label ?? r;

function panel(room: string): Panel {
  const key = `${room}/${joinedIn(room)?.member}`;
  let s = panels.get(key);
  if (!s) panels.set(key, (s = { who: "", email: "", role: "collaborator", invites: null, note: null, failed: false, busy: false }));
  return s;
}

async function act(room: string, run: (s: Panel) => Promise<string | null>) {
  const s = panel(room);
  if (s.busy) return;
  s.busy = true;
  render();
  try {
    s.note = await run(s);
    s.failed = false;
  } catch (e) {
    s.note = (e as UiError).message;
    s.failed = true;
  }
  try {
    s.invites = await call<Waiting[]>("server_invites", { id: room });
  } catch {
    // The list last read stands; what was asked has its own answer above.
    s.invites ??= [];
  }
  s.busy = false;
  render();
}

const invite = (room: string) => act(room, async (s) => {
  const email = s.email.trim();
  const { emailed } = await call<{ emailed?: boolean }>("server_invite", { id: room, email, role: s.role });
  s.email = "";
  return emailed
    ? `Invited ${email}, and emailed them.`
    : `Invited ${email}. No email was sent: tell them to sign up or log in at ${location.host} with that address.`;
});

export function serverPeople(room: string, me: string, mine: boolean, people: readonly ServerPerson[]): HTMLElement {
  const s = panel(room);
  // Someone who joins uses up their invite, so the list is read again whenever who is here changes.
  const who = people.map((p) => p.id).sort().join();
  if (mine && !s.busy && (s.invites === null || s.who !== who)) {
    s.who = who;
    queueMicrotask(() => void act(room, async () => s.note));
  }
  const off = (b: HTMLButtonElement) => ((b.disabled = s.busy), b);
  const row = (p: ServerPerson) => h("li", {},
    memberAvatar(initials(p.name), p.name, photoAt(p.photo), null),
    h("span", {}, `${p.name}${p.id === me ? " (you)" : ""} · ${roleName(p.role)}${p.admitted ? "" : ` · waiting to be let in${p.returning ? ` · ${REMOVED_BEFORE_NOTE}` : ""}`}`),
    mine && p.id !== me && !p.admitted ? off(button(`Let ${p.name} in`, () => void act(room, async () => (await call("server_admit", { id: room, member: p.id }), `${p.name} is in.`)), "link server-admit")) : null,
    mine && p.id !== me ? remove(p) : null);
  function remove(p: ServerPerson) {
    const b = off(button(`Remove ${p.name}`, () => confirmDialog({
      title: `Remove ${p.name}?`, detail: "They're out at once, and any invite waiting for them ends. To bring them back, invite them again and let them in.",
      yes: "Remove", from: b, act: () => void act(room, async () => (await removing(room, p.id, () => call("server_remove", { id: room, member: p.id })), `Removed ${p.name}.`)),
    }), "link server-remove"));
    return b;
  }
  return h("div", { class: "server-people" },
    h("ul", {}, ...[...people].sort((a, b) => Number(a.admitted) - Number(b.admitted)).map(row)),
    mine ? form(room, s) : null,
    mine && s.invites?.length ? h("ul", { class: "server-invites", "aria-label": "Invites waiting" }, ...s.invites.map((i) => h("li", {},
      h("span", {}, `${i.email} · ${roleName(i.role)} · invited`),
      off(button(`Withdraw the invite to ${i.email}`, () => void act(room, async () => (await call("server_withdraw", { id: room, invite: i.id }), `Withdrew the invite to ${i.email}.`)), "link server-withdraw"))))) : null,
    s.note ? h("p", { class: s.failed ? "error" : "note", role: s.failed ? "alert" : "status" }, s.note) : null);
}

function form(room: string, s: Panel): HTMLElement {
  // The same box goes into each new form, so a redraw (a chat message arriving) keeps its text
  // and caret; one being typed in is focused again once the new form is on the page.
  const email = s.box ??= emailBox(s);
  if (email.value !== s.email) email.value = s.email;
  if (document.activeElement === email && !s.refocus) {
    s.refocus = true;
    const again = (retry: boolean) => {
      if (!email.isConnected && retry) return void requestAnimationFrame(() => again(false));
      s.refocus = false;
      // Not if the person has moved on to another control meanwhile.
      const free = !document.activeElement || document.activeElement === document.body;
      if (email.isConnected && free) email.focus({ preventScroll: true });
    };
    queueMicrotask(() => again(true));
  }
  const role = h("select", { class: "server-invite-role", "aria-label": "Invite as" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
  role.value = s.role;
  role.addEventListener("change", () => (s.role = role.value as RoomRole));
  const send = h("button", { type: "submit", class: "btn server-invite" }, "Invite") as HTMLButtonElement;
  send.disabled = s.busy;
  const f = h("form", {}, email, role, send);
  f.addEventListener("submit", (e) => { e.preventDefault(); void invite(room); });
  return f;
}

function emailBox(s: Panel): HTMLInputElement {
  const email = h("input", { type: "email", name: "server-invite-email", required: "", placeholder: "name@example.com", "aria-label": "Email address to invite" }) as HTMLInputElement;
  email.addEventListener("input", () => (s.email = email.value));
  return email;
}
