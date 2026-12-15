// The host's controls for a project's room: invite, admit, hold, approve.

import { listen } from "@tauri-apps/api/event";
import { call, render, state } from "./app";
import { replaceThread } from "./chat";
import { controlContext, withContext } from "./context";
import { button, h } from "./dom";
import type { Project, UiError } from "./logic";
import type { ChatEvent } from "./thread";
import { signedIn } from "./signin";
import { avatarRow, initials } from "./memberAvatarsLogic";

/** A guest's role in the room, set by the invite they opened. */
export type RoomRole = "owner" | "collaborator" | "viewer";
export const ROLES: readonly { role: RoomRole; label: string }[] = [
  { role: "owner", label: "Owner" },
  { role: "collaborator", label: "Collaborator" },
  { role: "viewer", label: "Viewer" },
];
const roleLabel = (r: RoomRole | undefined) => ROLES.find((x) => x.role === r)?.label ?? "Collaborator";

export interface Member {
  id: string;
  name: string;
  admitted: boolean;
  role?: RoomRole;
}
export interface Held {
  member: string;
  id: string;
  text: string;
  context?: string;
}
export interface RoomView {
  online: boolean;
  /** The host is no longer in the room's organization: it stays offline until Yoke starts again. */
  cut_off?: boolean;
  hold: boolean;
  members: Member[];
  held: Held[];
}

/** Each project's room; null when it has none. */
const rooms = new Map<string, RoomView | null>();
const notes = new Map<string, string>();
type RoomAction = () => Promise<RoomView | null | void>;
const retries = new Map<string, RoomAction>();
const loading = new Set<string>();
/** Projects whose "Close room" was clicked once and awaits the second click. */
const closing = new Set<string>();
/** Projects with a saved room that can't be read or reopened, so none can be made. */
const unreadable = new Set<string>();
const failedReads = new Set<string>();
/** A read succeeded: drop the error an earlier failed read left. */
function readRecovered(id: string) {
  if (failedReads.delete(id)) { notes.delete(id); unreadable.delete(id); }
}
function readFailed(id: string, error: unknown) {
  failedReads.add(id);
  notes.set(id, "Could not read this project's sharing state. Try again.");
  if ((error as UiError)?.kind === "unreadable_room") unreadable.add(id);
}

async function run(p: Project, f: RoomAction) {
  notes.delete(p.id);
  retries.delete(p.id);
  unreadable.delete(p.id);
  try {
    const v = await f();
    if (v !== undefined) rooms.set(p.id, v);
  } catch (e) {
    notes.set(p.id, (e as UiError).message);
    if ((e as UiError).kind === "sharing_throttled") retries.set(p.id, f);
    if ((e as UiError).kind === "unreadable_room") unreadable.add(p.id);
    // Part of it may have happened (an admit whose message failed): show the room as it is.
    rooms.set(p.id, await call<RoomView | null>("room_view", { id: p.id }).catch(() => rooms.get(p.id) ?? null));
  }
  // Only now that the room is known: earlier, a redraw would start a fresh read mid-action.
  failedReads.delete(p.id);
  render();
}

async function load(id: string) {
  if (loading.has(id)) return;
  loading.add(id);
  try {
    rooms.set(id, await call<RoomView | null>("room_view", { id }));
    readRecovered(id);
  } catch (e) {
    readFailed(id, e);
  } finally {
    loading.delete(id);
  }
  render();
}

/** A guest's message or a room change: show the thread and room as they are now. */
export function watchRooms() {
  // A guest's canvas edit: only the canvas code takes it in, loaded with the first.
  // A take that fails leaves the parts in Rust for the next one.
  void listen<string>("room-canvas", (e) => void import("./canvas/live").then((m) => m.hostTake(e.payload, call)).catch(() => {}));
  void listen<string>("room-changed", async (e) => {
    const id = e.payload;
    replaceThread(id, await call<ChatEvent[]>("chat_history", { id }));
    await load(id);
  });
}

const act = (p: Project, act: string, args: Record<string, unknown> = {}) =>
  run(p, async () => {
    const v = await call<RoomView | null>("room_act", { id: p.id, act, ...args });
    // Its canvases stop being shared; a room opened later starts again from the files.
    if (act === "close") void import("./canvas/live").then((m) => m.hostClosed(p.id));
    return v;
  });

/** The role the next invite for each project carries; Collaborator until the host picks another. */
const inviteRoles = new Map<string, RoomRole>();

async function invite(p: Project, bead?: string) {
  const role = inviteRoles.get(p.id) ?? "collaborator";
  await run(p, async () => {
    await navigator.clipboard.writeText(await call<string>("room_invite", bead ? { id: p.id, name: p.name, bead, role } : { id: p.id, name: p.name, role }));
    const opens = bead ? ` It opens on ${bead} and its canvases.` : "";
    notes.set(p.id, `Invite link copied. They join as ${roleLabel(role)}.${opens} Works once, within 7 days; you admit whoever opens it.`);
  });
}

/** What the host has typed in each address box (per project and card), so a redraw keeps it. */
const emailDrafts = new Map<string, string>();

/** An address box and Email invite: the invite opens as a new message in the host's own mail app. */
function emailInvite(p: Project, bead?: string): HTMLElement {
  const key = `${p.id}\n${bead ?? ""}`;
  const to = h("input", { type: "email", class: "room-email", placeholder: "Email address", "aria-label": "Email address to invite" }) as HTMLInputElement;
  to.dataset.draft = key;
  to.value = emailDrafts.get(key) ?? "";
  to.addEventListener("input", () => emailDrafts.set(key, to.value));
  // The box this one replaces is still on screen while a redraw builds it: take its focus.
  const old = document.activeElement;
  if (old instanceof HTMLInputElement && old.dataset.draft === key) {
    queueMicrotask(() => to.isConnected && to.focus());
  }
  const form = h("form", { class: "room-email-form" }, to, " ", h("button", { type: "submit", class: "link" }, "Email invite"));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const email = to.value.trim();
    if (!email) return to.focus();
    const role = inviteRoles.get(p.id) ?? "collaborator";
    signedIn(`share the ${p.name} project`, () =>
      void run(p, async () => {
        await call("room_invite_email", { id: p.id, name: p.name, email, role, ...(bead ? { bead } : {}) });
        emailDrafts.delete(key);
        notes.set(p.id, `Invite for ${email} is open in your mail app. They join as ${roleLabel(role)}. Whoever opens it first can join, so send it only to them.`);
      }),
    );
  });
  return form;
}

function rolePicker(p: Project): HTMLSelectElement {
  const pick = h(
    "select",
    { class: "room-role", "aria-label": "Invite as" },
    ...ROLES.map((r) => h("option", { value: r.role }, r.label)),
  ) as HTMLSelectElement;
  pick.value = inviteRoles.get(p.id) ?? "collaborator";
  pick.addEventListener("change", () => inviteRoles.set(p.id, pick.value as RoomRole));
  return pick;
}

/** Check the relay at launch and hourly, and redraw when that changes what shows. While it
 *  doesn't answer, check again after `retry`, doubling each time up to the hourly check. */
export function watchRelay(every = 60 * 60 * 1000, retry = 30_000) {
  let wait = Math.min(retry, every);
  const check = async () => {
    const up = await call<boolean>("relay_up").catch(() => false);
    if (up !== state.relayUp) {
      state.relayUp = up;
      render();
    }
    setTimeout(check, up ? every : wait);
    wait = up ? Math.min(retry, every) : Math.min(wait * 2, every);
  };
  void check();
}

const creating = new Set<string>();
/** The Invite people action resumes the same project after sign-in. */
export async function prepareInvite(p: Project) {
  try {
    if (!rooms.has(p.id)) {
      const view = await call<RoomView | null>("room_view", { id: p.id });
      if (!rooms.has(p.id)) rooms.set(p.id, view);
      readRecovered(p.id);
    }
  } catch (e) {
    readFailed(p.id, e);
    render();
    return;
  }
  if (rooms.get(p.id) || unreadable.has(p.id) || creating.has(p.id)) return;
  signedIn(`share the ${p.name} project`, () => {
    if (rooms.get(p.id) || unreadable.has(p.id) || creating.has(p.id)) return;
    creating.add(p.id);
    void run(p, () => call<RoomView>("room_create", { id: p.id })).finally(() => creating.delete(p.id));
  }, true);
}

/** A project's room: invite, members, Hold and held messages. Opened from `bead`'s canvas,
 *  the invite link opens on that card. */
export function roomFacts(p: Project, bead?: string): HTMLElement {
  const r = rooms.get(p.id);
  if (r === undefined && !failedReads.has(p.id)) void load(p.id);
  const note = notes.get(p.id);
  const tag = (el: HTMLElement, purpose: string) => withContext(el, controlContext(purpose, p));
  const retry = retries.get(p.id);
  const retryButton: HTMLButtonElement | null = retry ? button("Retry", () => signedIn("share this project", () => {
    if (!retry || retries.get(p.id) !== retry) return;
    retryButton!.disabled = true;
    void run(p, retry);
  }, true), "link") : null;
  const retryControl = retryButton ? tag(retryButton, "Retry sharing this project") : null;
  const noteAttrs: Record<string, string> = retry ? { class: "room-note", role: "alert" } : { class: "room-note" };
  if (!r) {
    const start = button("Invite someone to this project", () => void prepareInvite(p), "link");
    // A saved room that can't be read or reopened blocks a new one until it is forgotten.
    const forget = !unreadable.has(p.id)
      ? null
      : closing.has(p.id)
        ? h(
            "span",
            {},
            "Forget it? Its guests can't be removed from the relay without it. ",
            button("Forget", () => (closing.delete(p.id), unreadable.delete(p.id), act(p, "close")), "link"),
            " · ",
            button("Keep it", () => (closing.delete(p.id), render()), "link"),
          )
        : button("Forget saved sharing…", () => (closing.add(p.id), render()), "link");
    return h("div", { class: "room" }, r === undefined && !failedReads.has(p.id) ? "…" : tag(start, "Share this project so a guest can join it"), note ? h("div", noteAttrs, note, " ", retryControl, " ", forget) : null);
  }
  const hold = h("input", { type: "checkbox" });
  hold.checked = r.hold;
  hold.addEventListener("change", () => act(p, "hold", { on: hold.checked }));
  const nameOf = (id: string) => r.members.find((m) => m.id === id)?.name || "A guest";
  const admitted = (id: string) => !!r.members.find((m) => m.id === id)?.admitted;
  return h(
    "div",
    { class: "room" },
    h(
      "div",
      {},
      ...(r.cut_off
        ? ["You're no longer in this project's organization, so guests can't reach it. Rejoin it, then reopen Yoke. · "]
        : [
            r.online ? "Open · " : "Connecting… · ",
            rolePicker(p),
            " ",
            tag(button("Copy invite link", () => signedIn(`share the ${p.name} project`, () => void invite(p, bead)), "link"), "Copy a single-use invite link to this project"),
            " · ",
            button("Check for guests", () => act(p, "refresh"), "link"),
            " · ",
          ]),
      closing.has(p.id)
        ? h(
            "span",
            {},
            "Close it for good? Guests are removed and the link stops working. ",
            button("Stop sharing", () => (closing.delete(p.id), act(p, "close")), "link"),
            " · ",
            button("Keep it", () => (closing.delete(p.id), render()), "link"),
          )
        : tag(button("Stop sharing…", () => (closing.add(p.id), render()), "link"), "Stop sharing this project: remove its guests and forget its key"),
    ),
    r.cut_off ? null : emailInvite(p, bead),
    h("label", {}, hold, " Hold guest messages for my approval"),
    ...r.members.map((m) =>
      h(
        "div",
        {},
        m.admitted ? `${m.name} · ${roleLabel(m.role)}` : `${m.name} · ${roleLabel(m.role)} · waiting · `,
        m.admitted ? " · " : null,
        m.admitted ? null : tag(button(`Admit ${m.name}`, () => act(p, "admit", { member: m.id }), "link"), `Let ${m.name} send messages to the Concierge`),
        m.admitted ? null : " · ",
        button("Remove", () => act(p, "revoke", { member: m.id }), "link"),
      ),
    ),
    ...r.held.map((x) =>
      h(
        "div",
        { class: "room-held" },
        h("b", {}, `${nameOf(x.member)}: `),
        x.text,
        // What goes to the sous ahead of the text: the host approves all of it.
        x.context ? h("pre", { class: "room-context" }, x.context) : null,
        " ",
        admitted(x.member)
          ? button("Send", () => act(p, "approve", { member: x.member, msg: x.id }), "link")
          : r.members.some((m) => m.id === x.member)
            ? "waiting for Admit"
            : // Joined since the member list was last read.
              h("span", {}, "waiting for Admit · ", button("Check for guests", () => act(p, "refresh"), "link")),
        " · ",
        button("Discard", () => act(p, "discard", { member: x.member, msg: x.id }), "link"),
      ),
    ),
    note ? h("div", noteAttrs, note, " ", retryControl) : null,
  );
}

/** When each project's header last tried to read its room and failed. */
const peekFailed = new Map<string, number>();
/** How long the header waits before reading a room again after a failed read. */
export const PEEK_RETRY_MS = 30_000;

/** The header's read of a room: after a failure the header is
 *  drawn again, and so read again, PEEK_RETRY_MS later; the failure is never kept as the room's
 *  error, which is Invite people's to show. */
const peeking = new Set<string>();
async function peek(id: string) {
  if (peeking.has(id) || loading.has(id) || failedReads.has(id) || Date.now() - (peekFailed.get(id) ?? -Infinity) < PEEK_RETRY_MS) return;
  // Its own in-flight set, so it never holds off Invite people's read or a room change's.
  peeking.add(id);
  try {
    const view = await call<RoomView | null>("room_view", { id });
    // A read that finished meanwhile is as new or newer: keep it.
    if (!rooms.has(id)) rooms.set(id, view);
    peekFailed.delete(id);
  } catch (e) {
    // Refused before it was sent: the app redraws once the swarm is ready, and that reads again.
    if ((e as UiError)?.kind === "preparing") return;
    peekFailed.set(id, Date.now());
    setTimeout(render, PEEK_RETRY_MS);
    return;
  } finally {
    peeking.delete(id);
  }
  render();
}

/** The project's members as small round avatars for its header, names on hover; nothing
 *  when it has no room or no one has been admitted yet. */
export function memberAvatars(p: Project): HTMLElement | null {
  const r = rooms.get(p.id);
  // Rooms need the relay: until it answers there is no one to show, and nothing to read yet.
  if (r === undefined && state.relayUp) void peek(p.id);
  const { shown, more } = avatarRow(r?.members ?? []);
  if (!shown.length) return null;
  const circle = (text: string, name: string, label = name) => h("span", { class: "member-avatar", title: name, role: "img", "aria-label": label }, text);
  return h(
    "span",
    { class: "member-avatars", role: "group", "aria-label": "People in this project", title: [...shown.map((m) => m.name), ...more].join(", ") },
    ...shown.map((m) => circle(initials(m.name), m.name)),
    more.length ? circle(`+${more.length}`, more.join(", "), `${more.length} more: ${more.join(", ")}`) : null,
  );
}
