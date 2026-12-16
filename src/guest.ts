// Guest mode (multiplayer): the first-launch fork, joining a room by its
// invite link, and what a guest's window shows about the room. A guest's
// project is the host's room; this Mac runs no tools.

import { listen } from "@tauri-apps/api/event";
import logoUrl from "./assets/yoke-logo.svg";
import { call, render, state, type GuestView, type Pending } from "./app";
import { chat, replaceThread, threadTurns } from "./chat";
import { controlContext, withContext } from "./context";
import { button, h, img } from "./dom";
import type { KitchenStatus, Project, UiError } from "./logic";
import { authorName, queuedBehind, type Author, type ChatEvent } from "./thread";
import { quotedContext } from "./components/chatReply";
import { showInChat } from "./components/chatView";
import { SETUP_PENDING, startSetup } from "./setup";
import { AUTO_KEY } from "./voice/controller";
import { shownName, signedIn, signInAgain, signedInPerson } from "./signin";
import { toast } from "./components/toast";
import { closeX } from "./components/closeX";
import { ownerLinks, ownerPeople } from "./guestOwner";

/** The invite link's fragment field `key`, if it matches `valid`. */
function fragmentField(link: string, key: string, valid: RegExp): string | null {
  const frag = link.trim().split("#")[1] ?? "";
  const v = frag.split("&").find((kv) => kv.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
  return valid.test(v) ? v : null;
}

/** The card an invite link opens on: its `b=`, if it reads as a task id. */
export const cardOf = (link: string) => fragmentField(link, "b", /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);

/** The canvas of that card an invite link opens on: its `c=`, if it reads as a canvas id. */
export const canvasOf = (link: string) => fragmentField(link, "c", /^[0-9a-z][0-9a-z-]{0,39}$/);

export function viewerOf(v: GuestView): Author {
  return { id: v.member, name: v.name, role: "guest" };
}

/** Take on a joined room: who "me" is, and voice that doesn't send on a pause (D10). */
export function becomeGuest(v: GuestView) {
  state.role = "guest";
  state.joined = v;
  chat.viewer = viewerOf(v);
  wasViewer = v.access === "viewer";
  void import("./canvas/live").then((m) => m.guestViewer(wasViewer));
  try {
    if (localStorage.getItem(AUTO_KEY) === null) localStorage.setItem(AUTO_KEY, "false");
  } catch {
    /* preferences just don't persist */
  }
}

let joinError: string | null = null;
let hostError: string | null = null;
let hosting = false;
let busy = false;
/** Yoke was opened with an invite: its Join form shows without waiting for the relay check. */
let invited = false;
// Built once, so a render (an update check) keeps what was typed.
let fields: { link: HTMLTextAreaElement } | null = null;

function linkField(): HTMLTextAreaElement {
  fields ??= {
    link: h("textarea", { name: "link", rows: "3", placeholder: "https://…/join/…#…" }),
  };
  return fields.link;
}

/** An invite link Yoke was opened with goes in the Join form. Joining stays the person's click. */
export async function takeJoinLink() {
  const link = await call<string | null>("take_join_link").catch(() => null);
  if (!link) return;
  // The room id's first 8 characters: enough to match a room, and the log's redaction keeps them,
  // where it hides the whole 32-character id as a key. The fragment, with the key, secret or token, never goes.
  const room = /\/join\/([0-9a-fA-F]{8})/.exec(link)?.[1] ?? "?";
  const log = (what: string) => void call("log_ui", { line: `invite link for room ${room}: ${what}` }).catch(() => {});
  if (state.role === "host") {
    log("refused, this Yoke hosts projects");
    // The name at once; the browser join once the relay answers, unless the notice was closed.
    const shown = (hostInvite = await call<HostInvite>("host_invite", { link, relay: false }).catch(() => ({ project: null, browser: null })));
    render();
    const full = await call<HostInvite>("host_invite", { link, relay: true }).catch(() => null);
    if (full?.browser && hostInvite === shown) {
      hostInvite = full;
      render();
    }
    return;
  }
  if (state.role === "guest") {
    log("refused, this Yoke is already a guest");
    return toast("Leave this project before joining another.");
  }
  log("put in the Join form");
  linkField().value = link;
  invited = true;
  joinError = null;
  render();
}

/** An invite this hosting Yoke can't take: the project's name from the link, and its browser
 *  join when the link's relay offers one. */
interface HostInvite {
  project: string | null;
  browser: string | null;
}
let hostInvite: HostInvite | null = null;

/** What a hosting Yoke says about an invite it was opened with, until the person closes it. */
export function hostInviteNotice(): HTMLElement | null {
  const invite = hostInvite;
  if (!invite) return null;
  const close = () => {
    hostInvite = null;
    render();
  };
  const browser = invite.browser;
  return h(
    "div",
    { class: "update-prompt invite-notice", role: "dialog", "aria-label": "Invite" },
    closeX(close),
    h("p", {}, h("strong", {}, `You're invited to ${invite.project ? `the ${invite.project} project` : "a Yoke project"}.`), " This Mac's Yoke hosts your projects, so it can't join someone else's here."),
    browser
      ? h("div", { class: "actions" }, button("Open in browser", () => void call("open_url", { url: browser }).then(close, () => toast("Yoke couldn't open your browser. Try again.")), "btn primary"))
      : h("p", {}, "Join from another Mac, or from another user account on this one."),
  );
}

/** Pick up the invite Yoke was opened with, and any that arrives while it runs. */
export async function watchJoinLinks() {
  // Listening first, so a link that lands between the two isn't missed.
  await listen("join-link", () => void takeJoinLink());
  await takeJoinLink();
}

/** First launch: host projects on this Mac, or join someone's room. */
export function welcome(start: () => void): HTMLElement {
  const link = linkField();
  const join = h("button", { type: "submit", class: "btn primary" }, busy ? "Joining…" : "Join");
  join.disabled = busy;
  const form = h(
    "form",
    { class: "add-form" },
    h("h2", {}, "Join with a link"),
    h("p", { class: "note" }, "Someone invited you to their project. Your messages go to their agents, which run on their Mac; nothing runs on yours."),
    h("label", {}, "Invite link", link),
    state.relayUp ? null : h("p", { class: "note", role: "status" }, "Yoke hasn't reached its relay yet. It keeps checking, and you can try Join now."),
    joinError ? h("p", { class: "error" }, joinError) : null,
    h("div", { class: "actions" }, join),
  );
  // The host sees the name from the guest's Clerk account; the guest doesn't type one.
  // `retried`: this is the attempt after signing in again, so a second refusal shows its error.
  const joinRoom = async (invite: string, retried = false) => {
    if (busy) return;
    busy = true;
    joinError = null;
    render();
    try {
      becomeGuest(await call<GuestView>("guest_join", { link: invite, name: shownName(signedInPerson()) }));
      const card = cardOf(invite);
      if (card) {
        (await import("./board")).landOn(card, true, canvasOf(invite));
        state.view = "board";
      }
      start();
    } catch (e) {
      if (retried || !signInAgain(e, "join this project", () => void joinRoom(invite, true))) joinError = (e as UiError).message;
    } finally {
      busy = false;
      render();
    }
  };
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    // The invite on screen at the click: one that opens Yoke during sign-in waits for its own click.
    const invite = link.value;
    signedIn("join this project", () => void joinRoom(invite));
  });
  const host = async () => {
    if (hosting) return;
    hosting = true;
    hostError = null;
    // Pending before anything slow, so quitting now still brings setup back.
    localStorage.setItem(SETUP_PENDING, "1");
    render();
    try {
      await call("choose_host");
    } catch (e) {
      hostError = (e as UiError).message;
      hosting = false;
      localStorage.removeItem(SETUP_PENDING);
      render();
      return;
    }
    // The setup checklist comes first, from the window's first render as host.
    state.role = "host";
    void startSetup();
    start();
  };
  return h(
    "main",
    { class: "form-view welcome" },
    img(logoUrl, "lockup", "Yoke"),
    h(
      "div",
      { class: "add-form" },
      h("h2", {}, state.relayUp ? "Host a project" : "Set up this Mac"),
      h("p", { class: "note" }, `Run your swarms on this Mac, with Claude Code and local tools${state.relayUp ? ", and invite others to your projects" : ""}.`),
      hostError ? h("p", { class: "error" }, hostError) : null,
      h("div", { class: "actions" }, Object.assign(button(hosting ? "Setting up…" : "Host on this Mac", () => void host(), "btn"), { disabled: hosting })),
    ),
    state.relayUp || invited ? form : null,
  );
}

/** Keep the room's view, thread and snapshots current as frames arrive. */
export function watchGuest() {
  void listen("guest-changed", () => void refreshGuest());
  // Canvas parts come on their own event: the canvas code takes them in, not the whole view.
  // A take that fails leaves the parts in Rust for the next one.
  void listen("guest-canvas", () => void import("./canvas/live").then((m) => m.guestTake(call)).catch(() => {}));
}

/** Whether the host was online at the last refresh: a canvas edited while it was away syncs when it's back. */
let hostWasOnline = true;
/** Whether the guest was a Viewer at the last refresh. */
let wasViewer = false;

async function refreshGuest() {
  const v = await call<GuestView | null>("guest_view").catch(() => null);
  if (!v) return;
  state.joined = v;
  const viewer = v.access === "viewer";
  if (viewer !== wasViewer) {
    wasViewer = viewer;
    void import("./canvas/live").then((m) => m.guestViewer(viewer));
  }
  if (v.host_online !== hostWasOnline) {
    hostWasOnline = v.host_online;
    void import("./canvas/live").then((m) => m.guestHostOnline(v.host_online));
  }
  const [thread, status] = await Promise.allSettled([call<ChatEvent[]>("chat_history", { id: v.room }), call<KitchenStatus>("kitchen_status", { id: v.room })]);
  if (thread.status === "fulfilled") replaceThread(v.room, thread.value);
  if (status.status === "fulfilled") state.status.set(v.room, status.value);
  render();
}

/** The line above a guest's thread when something stands between them and the host. */
export function guestBanner(): HTMLElement | null {
  const v = state.joined;
  if (!v) return null;
  const why = v.deleted
    ? "The host stopped sharing this project. Leave it to join another."
    : v.left_org
    ? "This project no longer lets your Yoke account in. Ask the host for a new link, or leave it to join another."
    : v.removed
      ? "The host removed you from this project. Leave it to join another."
      : v.problem
      ? v.problem
      : !v.connected
        ? "Can't reach the project right now. Messages you send wait here and go when it's back."
        : // Until Admit the relay passes nothing from the host, its presence included.
          !v.admitted
          ? "Waiting for the host to let you in. Your messages wait until they do."
          : !v.host_online
            ? "Host offline. Messages you send wait and go when they're back."
            : null;
  return why ? h("div", { class: "banner" }, h("span", {}, why)) : null;
}

let leaving = false;

/** The facts block of a guest's thread: who they are here, an Owner's sharing and secret links, and leaving. */
export function guestFacts(p?: Project): HTMLElement {
  const v = state.joined!;
  const leave = leaving
    ? h(
        "span",
        {},
        "Leave for good? You'd need a new invite to come back. ",
        button("Leave project", () => void leaveRoom(), "link"),
        " · ",
        button("Stay", () => ((leaving = false), render()), "link"),
      )
    : withContext(
        button("Leave project…", () => ((leaving = true), render()), "link"),
        controlContext("Leave this project"),
      );
  const owner = v.access === "owner" && v.admitted && !v.removed;
  // The name they joined under, until they change it in their profile.
  const me = signedInPerson();
  // Keyed by the room joined, so one project's people and links never show in another's.
  const at = { room: v.room, name: p?.name ?? "" };
  return h(
    "dl",
    { class: "facts" },
    h("dt", {}, "You"),
    h("dd", {}, `${me?.user_id === v.member ? shownName(me) : v.name}${v.access ? ` · ${v.access[0].toUpperCase()}${v.access.slice(1)}` : ", invited to this project"}`),
    ...(owner ? [h("dt", {}, "People"), h("dd", {}, ownerPeople(at, v.member)), h("dt", {}, "Secret links"), h("dd", {}, ownerLinks(at))] : []),
    h("dt", {}, "Project"),
    h("dd", {}, leave),
  );
}

async function leaveRoom() {
  await call("guest_leave");
  location.reload();
}

function ackLine(p: Pending, v: GuestView): string {
  switch (p.ack?.status) {
    case "waiting":
      return "Waiting for the host to let you in";
    case "held":
      return "Waiting for the host's approval";
    case "refused":
      return `Not sent: ${p.ack.error ?? "the host refused it"}`;
    case "failed":
      return `May not have gone: ${p.ack.error ?? "it failed"}. Send it again if no answer comes.`;
    case "sent":
      return "Sent";
    default:
      if (!v.connected) return "Not sent yet: it goes when the project is reachable";
      if (!v.admitted) return "Waiting for the host to let you in";
      return v.host_online ? "Sending…" : "Not sent yet: it goes when the host is back";
  }
}

/** Messages still in the outbox, drawn as the guest's own with where each stands. */
export function pendingTurns(p: Project): HTMLElement[] {
  const v = state.joined;
  if (!v) return [];
  const all = threadTurns(p.id);
  return v.outbox.map((m) => {
    const ahead = m.ack?.status === "refused" || m.ack?.status === "failed" ? null : queuedBehind(all, { at: m.at }, chat.viewer, Date.now());
    const done = m.ack?.status === "refused" || m.ack?.status === "failed";
    return h(
      "div",
      { class: "msg me pending" },
      m.context
        ? quotedContext(m.context, { events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
        : null,
      h("div", { class: "bubble" }, m.text),
      h(
        "div",
        { class: "working note" },
        ackLine(m, v),
        ahead ? ` · Queued behind ${authorName(ahead.author)}'s message` : null,
        done ? " · " : null,
        done ? button("Dismiss", () => void call("guest_dismiss", { msg: m.id }).then(refreshGuest), "link") : null,
      ),
    );
  });
}
