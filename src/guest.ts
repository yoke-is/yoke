// Guest mode (multiplayer): the first-launch fork, joining a room by its
// invite link, and what the window shows about the joined room. A joined
// project is the host's room; this Mac runs no tools for it.

import { forgetCardDrafts } from "./cardDrafts";
import { roleLabel } from "./room";
import { listen } from "@tauri-apps/api/event";
import logoUrl from "./assets/yoke-logo.svg";
import { call, loadProjects, render, select, setMode, state, type GuestView, type Pending } from "./app";
import { tellGuest } from "./arciTell";
import { forgetList } from "./beadLists";
import { tellOfAgentAsks } from "./components/agentAsks";
import { cancelMessage, chat, forgetThread, isCancelling, readJoined, replaceThread } from "./chat";
import { controlContext, withContext } from "./context";
import { button, focusKeyed, h, img } from "./dom";
import { plainWords, type KitchenStatus, type Project, type UiError } from "./logic";
import { HOST, type ChatEvent } from "./thread";
import { quotedContext } from "./components/chatReply";
import { channelGone, channelName, channelTurns } from "./components/channelsPanel";
import { dropScrollers, showInChat, time } from "./components/chatView";
import { ownSpeaker } from "./components/messageFace";
import { dropComposers, editAgain } from "./components/composer";
import { sendingBubble } from "./components/sendingTurns";
import { openJobs } from "./components/dialogs";
import { callOwner, admittedOwner, isGuestIn, joinedIn, onServer, shutOut, shutOutWhy, viewerIn, viewerOf } from "./role";
import { SETUP_PENDING, startSetup } from "./setup";
import { forgetProjectDrafts } from "./settingsDrafts";
import { mayCancel } from "./steerLogic";
import { AUTO_KEY } from "./voice/controller";
import { spelled } from "./spelledName";
import { accountFailure, canLogIn, personEdited, recordedName, shownName, signedIn, signInAgain, signedInPerson, startLogIn, startSignIn, type Person } from "./signin";
import { typingNow } from "./typing";
import { needsName, seenByOthers } from "./joinNameLogic";
import { ALREADY_IN, askJoinName, askingName } from "./components/joinName";
import { toast } from "./components/toast";
import { ownerLinks, ownerPeople } from "./guestOwner";
import { serverPeople } from "./components/serverPeople";
import { projectAccountableGuest } from "./components/projectAccountable";
import { browserGuest } from "./platform";
import { invitationWords, uncountedWords, type Invitation } from "./serverProjectLogic";
import { parseInviteLink } from "./invitePath";
import { closeControl, forgetBanner, isClosed } from "./components/bannerClose";
import { confirmDialog } from "./components/confirmDialog";
import { firstRun } from "./components/firstRun";
import { followDms } from "./components/dmPanel";
import { waitingRoom } from "./components/waitingRoom";
import { TOAST_MS } from "./components/toast";
import { icon } from "./components/icons";
import { LogOut } from "lucide";
import { everythingStopped } from "./stopSignal";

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

/** Take on a joined room, next to any others; the web app has one open at a time. A Mac that hosts
 *  stays a host, and is a guest only in the projects it joined (role.ts). Any other is a guest from now on: who "me" is, and voice that doesn't send on a
 *  pause (D10). */
export function becomeGuest(v: GuestView) {
  keepView(v);
  const viewer = v.access === "viewer";
  watched(v.room).wasViewer = viewer;
  void import("./canvas/live").then((m) => m.guestViewer(v.room, viewer));
  if (state.role === "host") return;
  state.role = "guest";
  chat.viewer = viewerOf(v);
  try {
    if (localStorage.getItem(AUTO_KEY) === null) localStorage.setItem(AUTO_KEY, "false");
  } catch {
    /* preferences just don't persist */
  }
}

/** Put `v` in the list, in its room's place there. */
function keepView(v: GuestView) {
  if (browserGuest) state.joined = [v];
  else if (joinedIn(v.room)) state.joined = state.joined.map((x) => (x.room === v.room ? v : x));
  else state.joined = [...state.joined, v];
}

let joinError: string | null = null;
let hostError: string | null = null;
let hosting = false;
let busy = false;
/** Yoke was opened with an invite: its Join form shows without waiting for the relay check, and
 *  first on a hosting Mac's Add project screen. */
let invited = false;
// Built once, so a render (an update check) keeps what was typed.
let fields: { link: HTMLTextAreaElement } | null = null;

function linkField(): HTMLTextAreaElement {
  fields ??= {
    link: h("textarea", { id: "invite-link", name: "link", rows: "3", placeholder: "https://…/join/…#…" }),
  };
  return fields.link;
}

/** An invite link Yoke was opened with goes in the Join form, where joining stays the person's click.
 *  In the web app that is one from a sign-in they left, that failed, or that they began without Join. */
export async function takeJoinLink() {
  const link = await call<string | null>("take_join_link").catch(() => null);
  if (!link) return;
  const parsed = parseInviteLink(link);
  const room = parsed?.room.toLowerCase();
  // Eight characters identify the room in logs without being redacted as a key.
  const prefix = room?.slice(0, 8) ?? "?";
  const log = (what: string) => void call("log_ui", { line: `invite link for room ${prefix}: ${what}` }).catch(() => {});
  const v = state.role === "fresh" ? undefined : state.joined.find((x) => x.room.toLowerCase() === room);
  if (v) {
    log("already joined, so opened the project");
    // Opening it alone looks like nothing happened to someone expecting a new project.
    select(v.room);
    const name = nameOf(v.room);
    // On a Mac an invite to a project that shut this guest out can let them back in at once.
    if (!browserGuest && !v.deleted && (shutOut(v) || v.other_account || v.not_let_in)) {
      confirmDialog({
        title: `Rejoin ${name}?`,
        detail: "It isn't letting you in right now. This invite asks to join it again.",
        yes: "Rejoin",
        from: null,
        act: () => void joinRoom(link, () => {}, (error) => toast(plainWords(call, error, { from: "Yoke", failed: "Couldn't join the project." }))),
      });
      return;
    }
    const gone = v.deleted || v.left_org;
    // The relay lets a removed person back in through a reusable link the host hasn't revoked;
    // a single-use invite is spent once used.
    if (v.removed && !gone && parsed?.kind === "reusable") {
      return toast(`${callOwner("The owner removed you from", v.room)} ${name}. ${callOwner("To come back, leave it from the top of its chat, then open this link again. If the owner has revoked the link, ask them for a new invite.", v.room)}`);
    }
    return toast(v.removed || gone
      ? `${name} no longer lets you in. ${callOwner("Leave it from the top of its chat, then ask the owner for a new invite.", v.room)}`
      : `You're already in ${name}. Yoke opened it.`);
  }
  log("put in the Join form");
  linkField().value = link;
  invited = true;
  joinError = null;
  if (browserGuest) {
    // The invite comes before a project they once left to sign up for.
    sessionStorage.removeItem(CREATE_AFTER_SIGN_IN);
    webStep = "join";
  }
  // The first launch's screen has the form; after that it is on the Add project screen.
  if (state.role === "fresh") render();
  else setMode({ kind: "add" });
}

/** A joined project by its name: "this project" may be another one. */
const nameOf = (room: string) => state.projects.find((p) => p.id === room)?.name ?? "the project you joined";

/** Pick up the invite Yoke was opened with, and any that arrives while it runs. */
export async function watchJoinLinks() {
  // Listening first, so a link that lands between the two isn't missed.
  if (browserGuest) await listen<{ room: string; why?: string | null }>("guest-forgotten", ({ payload }) => forgetBrowserRoom(payload.room, payload.why));
  await listen("join-link", () => void takeJoinLink());
  await takeJoinLink();
}

const WEB_MAC = "Join or create a project here. To run agents, or keep a project on your Mac, use Yoke for Mac.";
let macBanner: HTMLElement | null = null;
/** One element for every draw: while a new one took its place, WebKit could lay the window below it
 *  out as tall as without it. */
export function browserMacBanner() {
  if (isClosed("web-mac", WEB_MAC)) return null;
  return macBanner ??= h("aside", { class: "web-mac-banner", "aria-label": "Yoke for Mac" },
    WEB_MAC,
    downloadMac(),
    closeControl("web-mac", WEB_MAC, "Close Yoke for Mac banner"));
}

const downloadMac = () => h("a", { href: "https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg", target: "_blank", rel: "noopener noreferrer" }, "Download Yoke for Mac");

/** The projects this person is invited to and hasn't joined, and whether the server couldn't be asked. */
let waitingInvites: Invitation[] = [];
/** Their own addresses that can't use an invite sent to them. */
let uncounted: string[] = [];
let listFailed = false;
/** What the web app says where projects would be, when none are listed. */
export const noneListed = () => (listFailed ? "Couldn't load your projects" : "No projects yet");
let accepting: string | null = null;
let acceptError: { project: string; message: string } | null = null;

export async function loadInvitations() {
  const got = await call<{ invites: Invitation[]; failed: boolean; uncounted?: string[] }>("web_invites").catch(() => null);
  const drawn = () => JSON.stringify([waitingInvites, listFailed, uncounted, state.projects.map((p) => [p.id, p.name, p.on_mac])]);
  const was = drawn();
  let failed = !got || got.failed;
  const onMac = state.projects.some((p) => p.id === state.selected && p.on_mac);
  // The projects come from the same answer. With none open nothing else reads them again, and the
  // read the window started with may have failed.
  if (!failed && browserGuest && state.role === "fresh") {
    const projects = await call<Project[]>("list_projects").catch(() => null);
    if (projects && state.role === "fresh") {
      state.projects = projects;
      if (!state.selected) landInBrowser();
    }
    failed = !projects;
  } else if (!failed && (listFailed || onMac)) await loadProjects();
  // The one on screen has moved to the server since: open it, as picking it now would,
  // but not from under someone who is making or joining another.
  const shown = state.projects.find((p) => p.id === state.selected);
  const adding = webStartShown() || state.mode.kind !== "view";
  if (browserGuest && !adding && shown && !shown.on_mac && !openingRoom && !joinedIn(shown.id)) void openBrowserRoom(shown.id);
  waitingInvites = got?.invites ?? [];
  listFailed = failed;
  uncounted = got?.uncounted ?? [];
  if (drawn() !== was) render();
}

/** Each invite waiting for this person, and which of their addresses can't use one, above whatever
 *  the window shows. */
export function invitations(start: () => void): HTMLElement | null {
  const words = uncountedWords(uncounted);
  const note = words && !isClosed("web-invites", words) ? h("div", {}, h("span", {}, words), closeControl("web-invites", words, "Close the note about invites")) : null;
  if (!waitingInvites.length && !note) return null;
  return h("aside", { class: "web-invites", "aria-label": "Invitations" }, ...waitingInvites.map((i) => {
    const join = button(accepting === i.project ? "Joining…" : "Join", () => void accept(i, start), "btn primary");
    join.disabled = accepting !== null;
    join.setAttribute("aria-label", `Join ${i.name ?? "the project"}`);
    return h("div", {}, h("span", {}, invitationWords(i)), join,
      acceptError?.project === i.project ? h("span", { class: "error", role: "alert" }, acceptError.message) : null);
  }), note);
}

async function accept(i: Invitation, start: () => void) {
  if (accepting || busy) return;
  accepting = i.project;
  acceptError = null;
  render();
  try {
    const room = await call<GuestView>("web_accept_invite", { project: i.project });
    // An earlier project open can finish late. This one owns the selection.
    ++browserOpen;
    openingRoom = null;
    leaving = null;
    webStep = "choose";
    becomeGuest(room);
    state.selected = room.room;
    state.mode = { kind: "view" };
    if (watching) void loadProjects();
    else start();
  } catch (error) {
    acceptError = { project: i.project, message: (error as UiError).message };
  } finally {
    accepting = null;
    render();
    await loadInvitations();
  }
}

let startWindow: () => void = () => {};
/** What starts the window once the web app has a project open. */
export function setBrowserStart(start: () => void) {
  startWindow = start;
}

/** With no project open here, land on one that is still on a Mac, unless one on the server could be picked instead. */
export function landInBrowser() {
  if (state.projects.every((p) => p.on_mac)) state.selected = state.projects[0]?.id ?? null;
}

/** Show a project that is still on a Mac: its name, and when it opens here. */
export function showLater(id: string) {
  // A project still opening would take the window back.
  ++browserOpen;
  openingRoom = null;
  webStep = "choose";
  state.selected = id;
  setMode({ kind: "view" });
}

export const laterView = (p: Project) => h("main", { class: "empty web-later" },
  h("p", {}, `This project is still on ${p.kitchen.host}. It opens fully here once it moves to Yoke's server.`),
  h("p", { class: "note" }, "Until then, use it in Yoke for Mac."),
  // Its key stays in the browser that joined it, and an app on an iPhone's home screen keeps its own.
  h("p", { class: "note" }, "Joined it with an invite link in another browser? That link opens it here too. If it was for one use, ask for a new one."),
  button("Open with an invite link", () => { webStep = "join"; setMode({ kind: "add" }); }, "btn"));

let browserOpen = 0;
let openingRoom: string | null = null;
export async function openBrowserRoom(id: string, start?: () => void) {
  if (busy) return;
  const opening = ++browserOpen;
  openingRoom = id;
  try {
    const room = await call<GuestView>("guest_open", { room: id });
    if (opening !== browserOpen) return;
    leaving = null;
    becomeGuest(room);
    webStep = "choose";
    select(id);
    if (start) start();
    else if (!watching) startWindow();
  } catch (error) {
    if (opening === browserOpen) toast(plainWords(call, error, { from: "Yoke", failed: "Couldn't open the project." }));
  } finally {
    if (opening === browserOpen) openingRoom = null;
  }
}

/** Join with `invite`. The relay can still find no name it would show (one changed since this Mac
 *  read it): then ask, and use the same link once more. Null when the person closes the dialog. */
async function redeemNamed(invite: string): Promise<GuestView | null> {
  const join = () => call<GuestView>("guest_join", { link: invite, name: recordedName(signedInPerson()) });
  try {
    return await join();
  } catch (e) {
    if ((e as UiError).kind !== "name_needed") throw e;
    if (!(await askJoinName(saveName))) return null;
    return await join();
  }
}

/** The open project, once this open of it has asked. */
let askedOn: string | null = null;
/** Another look, while a dialog or someone's typing is in the way: either can end without a redraw. */
let askAgain: ReturnType<typeof setTimeout> | undefined;

/** Whether the window shows the open project, not another page, or one it is about to go to instead. */
const projectShown = () => ["view", "rename"].includes(state.mode.kind) && !state.setup && !leftCreate();

/** Someone whose account has no name has a project open where others know them by it: ask for one,
 *  once each time they open it, and let them go on without it. Called after every draw, since what
 *  it depends on (the room, the joined project, the account) can arrive after the project opens. */
export async function askNameOnOpen(): Promise<void> {
  const id = state.selected;
  if (askedOn !== id) askedOn = null;
  const person = signedInPerson();
  if (!id || !projectShown() || askedOn || busy || askingName() || !person || !needsName(person)) return;
  if (!seenByOthers(joinedIn(id), id, person.user_id)) return;
  clearTimeout(askAgain);
  if (typingNow() || document.querySelector('[aria-modal="true"], dialog[open]:not([aria-modal="false"])')) {
    askAgain = setTimeout(() => void askNameOnOpen(), 500);
    return;
  }
  askedOn = id;
  await askJoinName(saveName, ALREADY_IN);
}

/** Keep `name` on the signed-in person's account; null once saved, else the words to show. */
async function saveName(name: string): Promise<string | null> {
  const owner = signedInPerson()?.user_id;
  if (!owner) return "You're signed out now. Sign in again, then try again.";
  try {
    const after = await call<Person>("auth_set_name", { expectedUser: owner, name });
    personEdited(after);
    return needsName(after) ? "Your name couldn't be saved. Try another." : null;
  } catch (e) {
    return accountFailure(e);
  }
}

/** `unnamed` runs when the person closes the question for their name, so they haven't joined. */
async function joinRoom(invite: string, joined: (room: string) => void, failed: (error: UiError) => void, unnamed?: () => void) {
  if (busy) return;
  // The host learns who joined from the account's name, so one without a name adds it first.
  if (needsName(signedInPerson())) {
    busy = true;
    const named = await askJoinName(saveName).finally(() => (busy = false));
    if (!named) return unnamed?.();
  }
  busy = true;
  joinError = null;
  render();
  try {
    const room = await redeemNamed(invite);
    if (!room) return unnamed?.();
    becomeGuest(room);
    if (browserGuest) {
      // An earlier project open can finish late. This successful join owns the selection.
      ++browserOpen;
      openingRoom = null;
      leaving = null;
      state.selected = room.room;
      state.mode = { kind: "view" };
      // The invite is used: the start page, if they come back to it, starts over.
      webStep = "choose";
      linkField().value = "";
    }
    const card = cardOf(invite);
    if (card) {
      (await import("./board")).landOn(card, true, canvasOf(invite));
      state.view = "board";
    } else if (!browserGuest && state.role !== "fresh") state.view = "chat";
    joined(room.room);
  } catch (error) {
    failed(error as UiError);
  } finally {
    busy = false;
    render();
  }
}

/** Join with the invite this tab was opened with, or was opening when it went to sign in. One that
 *  fails goes in the Join form with its reason, or over an open project stays here for a retry. */
export function resumeBrowserJoin(root: HTMLElement, invite: string, joined: () => void) {
  const status = h("p", { role: "status" }, "Opening your project…");
  const fallback = button("Open Yoke", () => void open(), "btn primary");
  const notice = h("aside", { class: "web-join-return" }, status, fallback);
  const stopped = (why: string) => {
    if (state.role !== "fresh") return void (status.textContent = why);
    notice.remove();
    linkField().value = invite;
    joinError = why;
    webStep = "join";
    render();
  };
  async function open() {
    if (busy || fallback.disabled) return;
    fallback.disabled = true;
    status.textContent = "Opening your project…";
    await joinRoom(invite, () => {
      notice.remove();
      joined();
    }, (error) => stopped(error.message), () => stopped("Add your name to join this project."));
    fallback.disabled = false;
  }
  root.before(notice);
  void open();
}

/** Join someone's room with their link; `joined` runs once the window is in it. `first`: on the
 *  first screen, where it is one line under the main button. */
function joinForm(joined: (room: string) => void, first = false): HTMLElement {
  const link = linkField();
  link.placeholder = first ? "Paste your invite link" : "https://…/join/…#…";
  const join = focusKeyed(h("button", { type: "submit", class: "btn primary" }, busy ? "Joining…" : "Join"), "join-project");
  // Not disabled, which would drop its focus to the page; the submit handler ignores a press meanwhile.
  if (busy) join.setAttribute("aria-disabled", "true");
  const waiting = state.relayUp ? null : h("p", { class: "note", role: "status" }, "Yoke hasn't reached its server yet. It keeps checking, and you can try Join now.");
  const failed = joinError ? h("p", { class: "error", id: "invite-link-error" }, joinError) : null;
  // Read out with the field when it gets focus.
  if (failed) link.setAttribute("aria-describedby", failed.id);
  else link.removeAttribute("aria-describedby");
  const form = first ? h(
    "form",
    { class: "first-run-join" },
    h("label", { for: link.id }, "Have an invite link?"),
    h("div", { class: "row" }, link, join),
    failed,
    h("p", { class: "note" }, "Your messages go to that project's agents, which run on their Mac; nothing runs on yours."),
    waiting,
  ) : h(
    "form",
    { class: "add-form" },
    h("h2", {}, "Join with a link"),
    h("p", { class: "note" }, state.role === "host"
      ? "Someone invited you to their project. It shows next to your own. What you write there goes to their agents, which run on their Mac."
      : "Someone invited you to their project. Your messages go to their agents, which run on their Mac; nothing runs on yours."),
    h("label", {}, "Invite link", link),
    waiting,
    failed,
    h("div", { class: "actions" }, join),
  );
  // One line to look at, so Return joins, as in any one-line field.
  if (first) form.addEventListener("keydown", (ev) => {
    if (ev.target !== link || ev.key !== "Enter" || ev.isComposing) return;
    ev.preventDefault();
    form.requestSubmit(join);
  });
  // The host sees the name from the guest's Clerk account; the guest types one only when it has none.
  // `retried`: this is the attempt after signing in again, so a second refusal shows its error.
  const submit = (invite: string, retried = false): Promise<void> => joinRoom(invite, joined, (error) => {
    if (retried || !signInAgain(error, "join this project", () => void submit(invite, true))) joinError = error.message;
  });
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (busy) return;
    // The invite on screen at the click: one that opens Yoke during sign-in waits for its own click.
    const invite = link.value;
    if (!invite.trim()) {
      joinError = "Paste the invite link you were sent.";
      render();
      link.focus();
      link.form?.querySelector(".error")?.scrollIntoView({ block: "nearest" });
      return;
    }
    joinError = null;
    if (browserGuest) {
      try { await call("web_prepare_invite", { link: invite }); }
      catch (error) { joinError = (error as UiError).message; render(); return; }
    }
    signedIn("join this project", () => void submit(invite));
  });
  return form;
}

/** On the first screen: Log in for someone who already has an account, or who is signed in. */
function firstLogIn(): HTMLElement | null {
  const person = signedInPerson();
  if (person) return h("p", { class: "first-run-account" }, `You're signed in as ${shownName(person)}.`);
  if (!canLogIn()) return null;
  return h("p", { class: "first-run-account" }, "Have an account? ",
    focusKeyed(button("Log in", startLogIn, "link"), "first-log-in", "setup-make"));
}

/** First launch: host projects on this Mac, or join someone's room. */
export function welcome(start: () => void): HTMLElement {
  if (browserGuest) {
    const person = signedInPerson();
    const enter = () => watching ? void loadProjects() : start();
    const adding = state.mode.kind === "add";
    return h("main", { class: "form-view welcome web-welcome" }, person ? null : img(logoUrl, "lockup", "Yoke"),
      person && !adding && state.projects.length ? h("section", { class: "add-form" },
        h("h2", {}, "Your projects"),
        h("ul", { class: "web-room-list" }, ...state.projects.map(p => h("li", {}, button(p.name, () => p.on_mac ? showLater(p.id) : void openBrowserRoom(p.id, enter), "btn"),
          p.on_mac ? h("span", { class: "note web-room-later" }, p.subtitle ?? "") : null)))) : null,
      person && !adding && !state.projects.length ? h("section", { class: "add-form web-no-projects" },
        h("h2", {}, noneListed()),
        h("p", { class: "note" }, listFailed
          ? "Yoke couldn't load them from the server just now. Reload in a minute to try again."
          : `You're signed in as ${shownName(person)}. Projects you make or join show here. Someone can invite you by the email address you signed in with.`),
        listFailed ? null : h("p", { class: "note" }, "Coming: see and use the projects on your Mac right here. For now, a project on your Mac shows here once you share it from Yoke there, and opens fully here once it moves to Yoke's server.")) : null,
      webStartView(enter, !!person),
      // Signed in, both are in the sidebar's account menu.
      person ? null : button("Sign up or log in", () => void signInKeepingLink(), "link"),
      person ? null : button("Forget this browser's projects", () => void call("web_forget"), "link"),
    );
  }
  const joins = state.relayUp || invited;
  return firstRun("welcome", [
    img(logoUrl, "lockup", "Yoke"),
    h("h1", {}, "Good to have you here."),
    h("p", { class: "first-run-say" }, `${joins ? "Make a project and invite people to it, or join one you were invited to" : "Make a project on this Mac"}. You don't need agents to make one.`),
    hostError ? h("p", { class: "error" }, hostError) : null,
    h("div", { class: "actions" }, hostButton(start, false, "btn first-run-main"),
      // Sign-in goes through Yoke's server, as joining does.
      joins ? firstLogIn() : null),
    joins ? joinForm(start, true) : null,
  ], "How people and agents swarm together", ["handbook", "docs"]);
}

/** Where the web app's start page is: its two choices, then each step down from them. The words are
 *  the Mac app's Add project's (On my Mac, or Hosted: on yoke.is or on my own Yoke server). */
type WebStart = "choose" | "create" | "mac" | "hosted" | "yoke" | "own" | "join";
let webStep: WebStart = "choose";
let makingProject = false;
/** The project name as typed, kept while the page is drawn again (a try that failed included). */
let makeName = "";
let makeError: string | null = null;
/** Kept through the sign-in page, so the person comes back to naming their project: when they
 *  left for it. A sign-in long after, or one they never finished, starts from the two choices. */
const CREATE_AFTER_SIGN_IN = "yoke.web.createAfterSignIn";
const SIGN_IN_WAIT = 30 * 60_000;

function toStep(step: WebStart) {
  webStep = step;
  makeError = null;
  render();
}

/** A big choice: what it is, and one line on what it means. */
const choice = (label: string, note: string, step: WebStart, cls: string) =>
  button([h("strong", {}, label), h("span", { class: "note" }, note)], () => toStep(step), `btn web-choice ${cls}`);
const back = (step: WebStart) => button("Back", () => toStep(step), "link web-back");

/** Sign in without joining. A link in the invite box is there again after the sign-in page. */
async function signInKeepingLink() {
  const link = linkField().value;
  try {
    await call("web_prepare_invite", { link, join: false });
  } catch (error) {
    // Say so while the box is on screen: signing in would lose the link without a word.
    if (webStep === "join" && link.trim()) {
      joinError = `${(error as UiError).message} To sign in without it, clear the box.`;
      return render();
    }
  }
  joinError = null;
  startSignIn();
}

function signUpForCreate() {
  sessionStorage.setItem(CREATE_AFTER_SIGN_IN, String(Date.now()));
  signedIn("make a project on yoke.is", () => toStep("yoke"));
}

/** Whether someone left Create to sign in, not too long ago to go on with it. */
const leftCreate = () => Date.now() - Number(sessionStorage.getItem(CREATE_AFTER_SIGN_IN)) < SIGN_IN_WAIT;

/** Goes on to naming the project someone left to sign in for, once someone is signed in: the page
 *  is drawn signed out on the way to sign-in and back. Whether there was one to go on to. */
function resumeCreate(): boolean {
  if (!signedInPerson()) return false;
  const left = leftCreate();
  sessionStorage.removeItem(CREATE_AFTER_SIGN_IN);
  if (!left) return false;
  webStep = "yoke";
  return true;
}

/** The window opened on one of their projects, and they had left to sign in for a new one: name that first. */
export function finishCreate() {
  if (state.role !== "fresh" && resumeCreate()) setMode({ kind: "add" });
}

let inAdd = false;
/** Whether the web app's window shows Create and Join: asked for from the sidebar, partway through
 *  one before any project is open, or with no project to show. */
export function webStartShown(): boolean {
  if (state.mode.kind === "add") return (inAdd = true);
  // Left partway, Add project starts over next time and holds nothing else back.
  if (inAdd) webStep = "choose";
  inAdd = false;
  if (state.role !== "fresh") return false;
  resumeCreate();
  return webStep !== "choose" || !state.projects.some((p) => p.id === state.selected);
}

function webStartView(enter: () => void, person: boolean): HTMLElement {
  resumeCreate();
  const section = (title: string, ...body: (Node | null)[]) => h("section", { class: `add-form web-start web-start-${webStep}` }, h("h2", {}, title), ...body);
  switch (webStep) {
    case "choose": return section("Start", h("div", { class: "web-choices" },
      choice("Create project", "A project of your own, for you and your agents.", "create", "web-create"),
      choice("Join project", "Someone invited you, with a link or by email.", "join", "web-join")));
    case "create": return section("Create project", h("div", { class: "web-choices" },
      choice("On my Mac", "Just you. You can move it to a server later to share it.", "mac", "web-on-mac"),
      choice("Hosted", "On a server, so you can share it.", "hosted", "web-hosted")), back("choose"));
    case "mac": return section("Create it on your Mac",
      h("p", { class: "note" }, "Yoke for Mac keeps the project and runs its agents on your Mac."), downloadMac(), back("create"));
    case "hosted": return section("Hosted", h("div", { class: "web-choices" },
      choice("On yoke.is", "The simplest: Yoke runs the server.", "yoke", "web-on-yoke"),
      choice("On my own Yoke server", "A Yoke server you run yourself.", "own", "web-on-own")), back("create"));
    case "own": return section("On your own Yoke server",
      h("p", { class: "note" }, "This web app makes projects on yoke.is only. Make one on your own Yoke server from Yoke for Mac, connected to that server."), downloadMac(), back("hosted"));
    case "yoke": {
      if (!person) return section("Create it on yoke.is",
        h("p", { class: "note" }, "Sign up or log in first: the project is made under your Yoke account."),
        h("div", { class: "actions" }, button("Sign up or log in", signUpForCreate, "btn primary web-sign-up")), back("hosted"));
      const name = h("input", { name: "project-name", "aria-label": "Project name", maxlength: "200", autocomplete: "off", required: "" }) as HTMLInputElement;
      name.value = makeName;
      name.addEventListener("input", () => { makeName = name.value; });
      const make = h("button", { type: "submit", class: "btn primary web-make" }, makingProject ? "Creating…" : "Create project") as HTMLButtonElement;
      make.disabled = name.disabled = makingProject;
      const form = h("form", { class: `add-form web-start web-start-yoke` }, h("h2", {}, "Create it on yoke.is"),
        h("label", {}, "Project name", name),
        makeError ? h("p", { class: "error", role: "alert" }, makeError) : null,
        h("div", { class: "actions" }, make), back("hosted"));
      form.addEventListener("submit", (ev) => { ev.preventDefault(); makeName = name.value; void makeProject(name.value, enter); });
      return form;
    }
    // The invite box is a card of its own, so this step has no card around it.
    case "join": return h("div", { class: "web-start web-start-join" }, joinForm(enter),
      h("section", { class: "add-form web-invited" }, h("h2", {}, "Invited by email"),
        person
          ? h("p", { class: "note" }, "Projects you're invited to by the address you signed in with show above, ready to join.")
          : h("p", { class: "note" }, "Sign up or log in with the address you were invited at to see the project."),
        person ? null : h("div", { class: "actions" }, button("Sign up or log in", () => void signInKeepingLink(), "btn web-sign-up"))),
      back("choose"));
  }
}

async function makeProject(name: string, start: () => void) {
  if (makingProject || busy) return;
  makingProject = true;
  makeError = null;
  render();
  try {
    const room = await call<GuestView>("web_create_project", { name });
    ++browserOpen;
    openingRoom = null;
    leaving = null;
    webStep = "choose";
    makeName = "";
    becomeGuest(room);
    state.selected = room.room;
    state.mode = { kind: "view" };
    if (watching) void loadProjects();
    else start();
  } catch (error) {
    makeError = (error as UiError).message;
  } finally {
    makingProject = false;
    render();
  }
}

/** A guest's Add project screen on a Mac that hosts no projects yet: join another project, or set up
 *  this Mac for its own. An invite that opened the screen comes first. */
export function guestAddProject(start: () => void): HTMLElement[] {
  const own = hostSetup(start);
  if (!state.relayUp && !invited) return [own];
  const join = joinForm((room) => void showJoined(room));
  return invited ? [join, own] : [own, join];
}

/** Start a project: makes this Mac one that has its own, and opens setup. */
function hostButton(start: () => void, joined: boolean, cls: string): HTMLButtonElement {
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
    if (joined) {
      state.mode = { kind: "view" };
      chat.viewer = HOST;
    }
    void startSetup();
    start();
  };
  const b = focusKeyed(button(hosting ? "Starting…" : "Start a project", () => void host(), cls), "setup-make", "setup-next");
  b.disabled = hosting;
  return b;
}

/** Setting up a Mac that joined a project to run its own as well. */
function hostSetup(start: () => void): HTMLElement {
  return h("div", { class: "add-form" },
    h("h2", {}, "Start your own project"),
    h("p", { class: "note" }, `Make a project on this Mac${state.relayUp ? " and invite people to it" : ""}. You don't need agents to make one. The project you joined stays in Projects.`),
    hostError ? h("p", { class: "error" }, hostError) : null,
    h("div", { class: "actions" }, hostButton(start, true, "btn")));
}

/** A hosting Mac's Add project screen: its own form, and the one to join someone else's project,
 *  which comes first when an invite opened the screen. */
export function addOrJoin(own: HTMLElement): HTMLElement[] {
  if (!state.relayUp && !invited) return [own];
  const join = joinForm((room) => void showJoined(room));
  return invited ? [join, h("h2", { class: "add-own" }, "Or add a project of your own"), own] : [own, join];
}

/** Go to the project just joined, next to the others. */
async function showJoined(room: string) {
  invited = false;
  linkField().value = "";
  watchGuest();
  // In the list before it is opened, so the window goes straight to it.
  state.projects = await call<Project[]>("list_projects").catch(() => state.projects);
  // The setup checklist, if that was on screen, comes back at the next launch.
  state.setup = false;
  select(room);
  void loadProjects();
}

let watching = false;

/** Keep each joined room's view, thread and snapshots current as frames arrive. */
export function watchGuest(onRefresh?: (room: GuestView) => void) {
  // A hosting Mac can leave one room and join another without a new window.
  if (watching) return;
  watching = true;
  // A guest removed while Yoke was closed: the room no longer connects, so no change comes.
  for (const v of state.joined) if (leavesOnItsOwn(v)) void leaveShutOut(v);
  // The Mac app names the room that changed; the web app has one open. No name means any of them.
  const refresh = async (named?: unknown) => {
    const one = typeof named === "string" && named ? named : null;
    const rooms = one ? [one] : state.joined.map((v) => v.room);
    await Promise.all(rooms.map(async (id) => {
      const room = await refreshGuest(id);
      if (room) onRefresh?.(room);
    }));
  };
  const listening = listen("guest-changed", (e) => void refresh(e?.payload));
  if (onRefresh) void listening.then(() => refresh());
  // A browser tells nothing while the guest is at another tab, so look again when they're back.
  window.addEventListener("focus", () => void refresh());
  // Canvas parts come on their own event: the canvas code takes them in, not the whole view.
  // A take that fails leaves the parts in Rust for the next one.
  void listen("guest-canvas", () => {
    for (const { room } of state.joined) void import("./canvas/live").then((m) => {
      if (joinedIn(room)) return m.guestTake(room, call);
    }).catch(() => {});
  });
}

/** What this window last saw of a joined room. */
interface Watched {
  /** The host was online: a canvas edited while it was away syncs when it's back. */
  hostWasOnline: boolean;
  wasViewer: boolean;
  telling?: ReturnType<typeof setTimeout>;
  /** When the guest is told of tasks at the latest, while that is waiting; else 0. */
  tellBy: number;
  /** The newest chat and status reads shown, by their place in `reads`. */
  shown: { thread: number; status: number };
}
/** How many times this window has read a joined room's chat and status. */
let reads = 0;
const watchedRooms = new Map<string, Watched>();
function watched(room: string): Watched {
  let w = watchedRooms.get(room);
  if (!w) watchedRooms.set(room, (w = { hostWasOnline: true, wasViewer: false, tellBy: 0, shown: { thread: 0, status: 0 } }));
  return w;
}

/** Whether read number `read` may show: refreshes overlap, and an older read can be answered last. */
function showsRead(room: string, what: "thread" | "status", read: number): boolean {
  const { shown } = watched(room);
  if (read < shown[what]) return false;
  shown[what] = read;
  return true;
}

/** The joined rooms are not the ones this window knows: a host moved a project to a new room, whose
 *  id is the project's from then on. */
async function rereadRooms() {
  const m = await call<{ rooms?: GuestView[] } | null>("app_mode").catch(() => null);
  if (!m?.rooms || leavePending) return;
  const gone = state.joined.filter((v) => !m.rooms!.some((x) => x.room === v.room));
  const came = m.rooms.filter((v) => !joinedIn(v.room));
  if (!gone.length && !came.length) return;
  const from = gone.find((v) => v.room === state.selected)?.room;
  for (const { room } of gone) {
    // Only when it can't be another project's: direct messages are for one person there.
    const to = m.rooms.find((v) => v.moved_from?.includes(room)) ?? (gone.length === 1 && came.length === 1 ? came[0] : undefined);
    if (to) followDms(room, to.room);
  }
  for (const v of gone) forgetGuestRoom(v.room);
  for (const v of came) becomeGuest(v);
  // It moved to a room this Mac was already in, or to a new one.
  const to = from && (m.rooms.find((v) => v.moved_from?.includes(from)) ?? (came.length === 1 ? came[0] : undefined));
  if (to) {
    // The same project, still open: a name asked for in the old room isn't asked for again.
    if (askedOn === from) askedOn = to.room;
    state.selected = to.room;
  }
  await loadProjects();
  await Promise.all(came.map((v) => refreshGuest(v.room)));
}

async function refreshGuest(room: string): Promise<GuestView | undefined> {
  if (leavePending === room) return;
  const v = await call<GuestView | null>("guest_view", { id: room }).catch(() => undefined);
  if (v === undefined || leavePending === room) return;
  const was = joinedIn(room);
  if (browserGuest && was && v?.room === room) {
    if (!v.member) {
      // Still joining: the window says how that goes, whatever project is on screen.
      keepView(v);
      return void render();
    }
    if (!was.member) {
      // A join cut short has just finished: the list had no such project until now.
      becomeGuest(v);
      await loadProjects();
      // More may have come while the list was read.
      return refreshGuest(room);
    }
  }
  // The web app's open project stays open behind one still on a Mac. Only being shut out of it matters then.
  if (browserGuest && state.selected !== room && !(v && leavesOnItsOwn(v))) return;
  if (!browserGuest && (v?.room !== room || !joinedIn(room))) return void rereadRooms();
  if (v?.room !== room || !joinedIn(room)) return;
  keepView(v);
  const w = watched(room);
  if (leavesOnItsOwn(v)) {
    // Nothing more to tell someone who is out.
    clearTimeout(w.telling);
    w.tellBy = 0;
    void leaveShutOut(v);
    return;
  }
  const viewer = v.access === "viewer";
  if (viewer !== w.wasViewer) {
    w.wasViewer = viewer;
    void import("./canvas/live").then((m) => m.guestViewer(room, viewer));
  }
  if (v.host_online !== w.hostWasOnline) {
    w.hostWasOnline = v.host_online;
    void import("./canvas/live").then((m) => m.guestHostOnline(room, v.host_online));
  }
  const began = Date.now();
  const read = ++reads;
  const [thread, status] = await Promise.allSettled([call<ChatEvent[]>("chat_history", { id: room }), call<KitchenStatus | UiError>("kitchen_status", { id: room })]);
  await readJoined(room);
  if (!joinedIn(room) || (browserGuest && state.selected !== room)) return;
  tellOfAgentAsks(joinedIn(room)!);
  if (thread.status === "fulfilled" && showsRead(room, "thread", read)) replaceThread(room, thread.value);
  if (status.status === "fulfilled" && showsRead(room, "status", read)) {
    state.status.set(room, status.value);
    state.statusReadAt?.set(room, began);
  }
  render();
  // What was missed while away comes in frame by frame, and only the last says what still holds. A
  // busy room is never quiet, though, so this waits 10 s at most.
  clearTimeout(w.telling);
  // Their copy still has what changed before the host removed them.
  if (v.removed) {
    w.tellBy = 0;
    return v;
  }
  w.tellBy ||= Date.now() + 10_000;
  w.telling = setTimeout(() => {
    w.tellBy = 0;
    if (joinedIn(room)) void tellGuest(room, v.member);
  }, Math.min(2_000, w.tellBy - Date.now()));
  return v;
}

/** The line above a joined project's thread when something stands between this guest and the host. */
export function guestBanner(p: Project): HTMLElement | null {
  const v = joinedIn(p.id);
  if (!v || !isGuestIn(p.id)) return null;
  const ended = shutOutWhy(v);
  const why = ended
    ? `${ended}. ${v.server && v.deleted ? "Leave it to close it here." : v.left_org && !v.deleted ? "Ask the owner for a new link, or leave it." : "Leave it to take it off your projects."}`
      : v.other_account
      ? "You joined this project as another Yoke account. Log in as that account, ask the owner for a new invite, or leave it."
      : v.not_let_in
      ? "This project isn't letting your Yoke account in. Yoke keeps trying. Ask the owner for a new invite, or leave it."
      : v.problem
      ? v.problem
      : !v.connected
        ? "Can't reach the project right now. Messages you send wait here and go when it's back."
        : // Until Admit the relay passes nothing from the host, its presence included.
          !v.admitted
          // An empty chat says so itself, in full.
          ? waitingRoom(p, "chat") ? null : `Waiting for the owner to let you in.${v.access === "viewer" ? "" : " Your messages wait until they do."}`
          : !v.host_online
            ? "Owner offline. Messages you send wait and go when they're back."
            : null;
  const slot = `guest:${v.room}`;
  // All clear: the next notice in this room shows, even one closed before.
  if (!why) forgetBanner(slot);
  // A close saved by an older build that let it be closed doesn't hide the way out.
  if (!why || (!shutOut(v) && isClosed(slot, why))) return null;
  // Closing it is remembered by the words without the name, which can arrive after the notice shows.
  const name = spelled(v.host?.name ?? "");
  const named = name && why.startsWith("Owner offline.") ? why.replace("Owner offline.", () => `${name} is offline.`) : callOwner(why, p?.id);
  // Nothing is left to do in a project the guest is shut out of but leave it, so the notice does that in one press.
  const out = shutOut(v) ? button(leavePending === v.room ? "Leaving…" : "Leave project", () => void leaveRoom(v.room), "btn danger") : null;
  if (out) (out as HTMLButtonElement).disabled = leavePending !== null;
  // Shut out, the notice is the way out, so it stays until they leave.
  return h("div", { class: "banner" }, h("span", {}, named), h("span", { class: "spacer" }), out, out ? null : closeControl(slot, why, "Close this notice"));
}

/** The sidebar's Leave for the joined project: a press asks first, unless the guest is shut out already. */
export function guestLeaveButton(p: Project): HTMLElement | null {
  const v = joinedIn(p.id);
  if (!v || !isGuestIn(p.id) || v.server?.mine) return null;
  const label = `Leave ${p.name}`;
  const go = () => void leaveRoom(p.id);
  const b = withContext(
    button(icon(LogOut, 14), () => (shutOut(v) ? go() : confirmDialog({ title: `Leave ${p.name}?`, detail: callOwner(leaveDetail(p.id), p.id), yes: "Leave project", from: b, act: go })), "trash leave"),
    controlContext("Leave this project"),
  );
  (b as HTMLButtonElement).disabled = leavePending !== null;
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}

/** Leaving isn't for good: the relay lets them in again through a secret link the host hasn't
 *  revoked, as it does anyone who opens one, while a single-use invite works only once. */
export const COME_BACK = "To come back, you'd need a secret link the owner hasn't revoked, or a new invite.";

/** What leaving `room` does, before it is confirmed. */
const leaveDetail = (room: string) => joinedIn(room)?.folder ? `Any agents you started for it on this Mac stop; your folder stays. ${COME_BACK}` : COME_BACK;

/** The room whose Leave in its facts asks to confirm. */
let leaving: string | null = null;
/** The room being left now: one at a time. */
let leavePending: string | null = null;

/** The facts block of a guest's thread: who they are here, an Owner's sharing and secret links, and leaving. */
export function guestFacts(p: Project): HTMLElement {
  const v = joinedIn(p.id);
  if (!v) return h("dl", { class: "facts" });
  const confirmLeave = button(leavePending === v.room ? "Leaving…" : "Leave project", () => void leaveRoom(v.room), "link");
  const stay = button("Stay", () => ((leaving = null), render()), "link");
  confirmLeave.disabled = stay.disabled = leavePending !== null;
  const leave = leaving === v.room
    ? h(
        "span",
        {},
        `Leave? ${callOwner(leaveDetail(v.room), v.room)} `,
        confirmLeave,
        " · ",
        stay,
      )
    : withContext(
        button("Leave project…", () => ((leaving = v.room), render()), "link"),
        controlContext("Leave this project"),
      );
  const owner = onServer(v.room) ? false : browserGuest
    ? v.access === "owner" && v.admitted && !v.removed && v.connected
    : !!admittedOwner(v.room);
  // The name they joined under, until they change it in their profile.
  const me = signedInPerson();
  // Keyed by the room joined, so one project's people and links never show in another's.
  const at = { room: v.room, name: p.name };
  return h(
    "dl",
    { class: "facts" },
    h("dt", {}, "You"),
    h("dd", {}, `${me?.user_id === v.member ? shownName(me) : spelled(v.name)}${v.access ? ` · ${roleLabel(v.access)}` : ", invited to this project"}`),
    ...(v.server && v.admitted ? [h("dt", {}, "People"), h("dd", {}, serverPeople(v.room, v.member, v.server.mine, v.server.people))] : []),
    ...(owner ? [h("dt", {}, "People"), h("dd", {}, ownerPeople(at, v.member, browserGuest))] : []),
    ...(owner && !browserGuest ? [h("dt", {}, "Secret links"), h("dd", {}, ownerLinks(at))] : []),
    ...(!v.server ? projectAccountableGuest(p) : []),
    ...(v.server ? [] : [h("dt", {}, "Jobs"),
    h("dd", {}, button(owner && !browserGuest ? "Edit jobs" : "See jobs", () => openJobs(p.id), "link"))]),
    // The person who made a project on the server can't leave it.
    ...(v.server?.mine ? [] : [h("dt", {}, "Project"), h("dd", {}, leave)]),
  );
}

/** The host removed this guest, or stopped sharing or deleted the project. Not a guest the relay
 *  only stopped letting in (4001, which a sign-in to another account also gets), nor one whose
 *  account left the host's organization (`left_org`): signing in to the right one fixes those. */
const leavesOnItsOwn = (v: GuestView) => v.removed && !v.left_org && (v.revoked === true || v.deleted === true);

/** What a guest is told once their Yoke has left the projects a host shut them out of. Kept in
 *  storage until their toast is over, since leaving the last one reloads a guest's window. */
const SHUT_OUT_NOTE = "yoke.guest.shutOutNote";
/** A browser's tabs share localStorage, where the first tab done telling would take the others' notes. */
const noteStorage = () => (browserGuest ? sessionStorage : localStorage);
type ShutOutNote = { room: string; note: string };
let untold: ShutOutNote[] = [];
/** Ends the keeping once the toast is over. */
let toldTimer: ReturnType<typeof setTimeout> | undefined;
/** Why leaves of that kind failed, told with the notes but not kept: each is tried again. */
let leaveFailures: { project: string; why: string }[] = [];
/** The rooms this window is leaving on its own now, so refreshes meanwhile don't start another
 *  leave. A leave that fails is tried again at the next refresh (the window back in front, or a
 *  change from the room), and a room joined again can be left again. */
const autoLeaving = new Set<string>();
/** Those leaves, one after another. Their notes are told together after the last, since a toast
 *  takes the place of the one before it. */
let autoLeaves: Promise<unknown> = Promise.resolve();

/** The words of that note. */
export function shutOutNote(v: GuestView, project: string): string {
  const host = spelled(v.host?.name ?? "") || "The owner";
  // The list can drop the project before its own connection says why.
  if (v.server?.project) project = v.server.project;
  if (v.server) return v.deleted ? `${project} was deleted.` : `You're no longer in ${project}.`;
  const agents = v.folder ? " Any agents you started for it on this Mac have stopped." : "";
  return (v.deleted ? `${host} stopped sharing ${project}.` : `${host} removed you from ${project}.`) + agents;
}

/** Leave a project the host shut this guest out of, as Leave does, so the project goes from the
 *  sidebar and this Yoke can take a new invite. */
function leaveShutOut(v: GuestView) {
  if (autoLeaving.has(v.room)) return;
  autoLeaving.add(v.room);
  autoLeaves = autoLeaves.then(() => leaveNow(v)).catch(() => {});
}

async function leaveNow(v: GuestView) {
  let left: Awaited<ReturnType<typeof leaveRoom>> | undefined;
  try {
    if (leavePending || !joinedIn(v.room)) return;
    // At the window's start the project list may not be in yet: its name goes in the note.
    if (!state.projects.some((p) => p.id === v.room)) await loadProjects().catch(() => {});
    const project = state.projects.find((p) => p.id === v.room)?.name || "the project";
    const note = shutOutNote(v, project);
    const others = () => untold.filter((n) => n.room !== v.room);
    keepNotes([...others(), { room: v.room, note }]);
    left = await leaveRoom(v.room, (why) => void leaveFailures.push({ project, why }));
    if (left === "failed") keepNotes(others());
  } finally {
    // A reloading window tells the kept notes when it starts again.
    if (left !== "reloading") {
      autoLeaving.delete(v.room);
      if (!autoLeaving.size) tellNotes();
    }
  }
}

function keepNotes(notes: ShutOutNote[]) {
  untold = notes;
  try {
    if (notes.length) noteStorage().setItem(SHUT_OUT_NOTE, JSON.stringify(notes));
    else noteStorage().removeItem(SHUT_OUT_NOTE);
  } catch {
    /* told from memory, unless leaving reloads */
  }
}

/** The notes stay kept while their toast is up: another project left meanwhile adds its line to
 *  them, and may reload the window. */
function tellNotes() {
  const told = untold;
  // Beside other lines, a failure's "this project" needs its name.
  const alone = !told.length && leaveFailures.length === 1;
  const failures = leaveFailures.map((f) => (alone ? f.why : `${f.project}: ${f.why}`));
  const text = [...told.map((n) => n.note), ...failures].join("\n");
  leaveFailures = [];
  if (!text) return;
  toast(text, { lines: true });
  // This toast took the place of the last one, and shows its lines again: they stay kept as long.
  clearTimeout(toldTimer);
  toldTimer = setTimeout(() => keepNotes(untold.filter((n) => !told.includes(n))), TOAST_MS);
}

/** At the window's start, show the notes kept from before it reloaded, once. A project still joined
 *  has none (the window closed before the leave went through). While another is about to be left,
 *  they wait for it: that leave may reload the window again. */
export function tellShutOut() {
  let kept: unknown = null;
  try {
    // A copied or restored tab has the notes of the one that started over.
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    if (!browserGuest || entry?.type === "reload") kept = JSON.parse(noteStorage().getItem(SHUT_OUT_NOTE) ?? "null");
  } catch {
    /* nothing kept */
  }
  keepNotes(Array.isArray(kept) ? (kept as ShutOutNote[]).filter((n) => !joinedIn(n.room)) : []);
  if (!state.joined.some(leavesOnItsOwn)) tellNotes();
}

/** Whether the guest left; a guest's own window reloads to start over once nothing is joined. */
async function leaveRoom(room: string, sayFailed: (why: string) => void = toast): Promise<"left" | "reloading" | "failed"> {
  if (!joinedIn(room) || leavePending) return "failed";
  leavePending = room;
  render();
  try {
    await call("guest_leave", { id: room });
    forgetCardDrafts(room);
    forgetProjectDrafts(room);
    const shown = state.projects.find((p) => p.id === state.selected);
    if (browserGuest && shown?.on_mac && shown.id !== room) {
      // Starting over would take the person away from the project they picked. Only one still on a
      // Mac shows without being opened: on any other, where reading the list can move them, the
      // window has to start over to open it.
      forgetBrowserRoom(room);
      return "left";
    }
    if (browserGuest || (state.role === "guest" && state.joined.length === 1)) {
      location.reload();
      return "reloading";
    }
    // The other projects' drafts and terminals stay on screen.
    await Promise.allSettled([
      import("./canvas/live").then((m) => m.guestLeft(room)),
      import("./components/libraryView").then((m) => m.forgetLibrary(room)),
    ]);
    forgetGuestRoom(room);
    if (state.selected === room) state.selected = state.projects[0]?.id ?? null;
    await loadProjects();
    return "left";
  } catch (e) {
    sayFailed(plainWords(call, e, { from: "Yoke", failed: "Couldn't leave the project." }));
    return "failed";
  } finally {
    leavePending = null;
    render();
  }
}

function forgetGuestRoom(room: string) {
  clearTimeout(watchedRooms.get(room)?.telling);
  watchedRooms.delete(room);
  if (leaving === room) leaving = null;
  state.joined = state.joined.filter((v) => v.room !== room);
  const project = state.projects.find(p => p.id === room);
  if (project) forgetList(project);
  forgetThread(room);
  state.status.delete(room);
  state.beads.delete(room);
  state.projects = state.projects.filter(p => p.id !== room);
}

/** The saved room is gone: it was left, here or in another tab, or the join it was finishing by
 *  itself was refused, and `why` then shows in the Join form. Forget this tab's view of it. */
function forgetBrowserRoom(room: string, why?: string | null) {
  if (openingRoom === room) {
    ++browserOpen;
    openingRoom = null;
  }
  const active = !!joinedIn(room);
  if (why && (active || !state.joined.length)) {
    joinError = why;
    webStep = "join";
    // Add project closes here, but not to start over: the Join form is next.
    inAdd = false;
  }
  void import("./components/libraryView").then((m) => m.forgetLibrary(room));
  forgetCardDrafts(room);
  forgetGuestRoom(room);
  forgetProjectDrafts(room);
  const onScreen = state.selected === room;
  if (onScreen) state.selected = null;
  if (active) {
    state.role = "fresh";
    // Behind another project, it leaves what is on screen alone: Settings, or a project being added.
    // A refused join still shows its Join form.
    if (onScreen || why) {
      state.mode = { kind: "view" };
      state.notice = null;
    }
    void import("./board").then(m => { if (!state.joined.length) m.stopBoard(); });
    void import("./canvas/live").then(m => { if (!joinedIn(room)) m.guestLeft(room); });
  }
  const keep = new Set(state.projects.map(p => p.id));
  dropComposers(keep);
  dropScrollers(keep);
  render();
}

/** Whether `m` waits here for the host's app or the project to be back, kept until it goes. A project on
 *  Yoke's server keeps what waits only while the page is open. */
const waitsHere = (m: Pending, v: GuestView) => !m.ack && !v.server && !shutOut(v) && !v.other_account && !v.not_let_in && (!v.connected || (v.admitted && !v.host_online));

/** Where `p` stands. `full`: a message waiting here also says what the person can do meanwhile. */
function ackLine(p: Pending, v: GuestView, full: boolean): string {
  switch (p.ack?.status) {
    case "waiting":
      return callOwner("Waiting for the owner to let you in", v.room);
    case "held":
      return callOwner(p.ack.error ? `Waiting: ${p.ack.error}` : "Waiting for the owner's approval", v.room);
    case "refused":
      // Sent in the words released apps look for; the Mac app rewords it before it gets here (`in_words`).
      return callOwner(`Not sent: ${p.ack.error?.replace(/^the host declined it/i, "the owner declined it") ?? "the owner refused it"}`, v.room);
    case "failed":
      return callOwner(`May not have gone: ${p.ack.error ?? "it failed"}. Send it again if no answer comes.`, v.room);
    case "sent":
      return "Sent";
    default:
      if (waitsHere(p, v)) {
        if (!full) return "Saved";
        // Nothing can be sent until then either.
        if (everythingStopped()) return `Saved ${browserGuest ? "in this browser" : "on this Mac"}. It goes after you press Resume.`;
        if (!v.connected) return `Saved ${browserGuest ? "in this browser" : "on this Mac"}. It goes once Yoke is open and can reach the project. You can keep sending.`;
        // The relay holds it for a day; after that it goes again from here.
        return callOwner(`Saved. It goes to the owner when they're back. You can keep sending, or close ${browserGuest ? "this tab" : "Yoke"}. If they're away more than a day, open Yoke again so it still goes.`, v.room);
      }
      if (shutOut(v)) return callOwner("The owner may not have got this", v.room);
      if (!v.connected) return "Not sent yet: it goes when the project is reachable";
      return v.admitted ? "Sending…" : callOwner("Waiting for the owner to let you in", v.room);
  }
}

/** The host's app said this message didn't go: it stays until the person dismisses it. */
export const notSent = (m: Pending) => m.ack?.status === "refused" || m.ack?.status === "failed";

/** Messages still in the outbox, drawn as the guest's own with where each stands. */
export function pendingTurns(p: Project, here: (context: string | undefined) => boolean = () => true): HTMLElement[] {
  const v = joinedIn(p.id);
  if (!v || !isGuestIn(p.id)) return [];
  // One that didn't go shows in its channel, which the Channels panel marks.
  const shown = channelTurns(p.id, v.outbox).filter((m) => here(m.context));
  // Said in full once, under the newest of them.
  const newest = shown.filter((m) => waitsHere(m, v)).at(-1);
  return shown.map((m) => {
    const done = notSent(m);
    // Its channel is gone, so it shows in General: say it wasn't written, or sent, there.
    const was = m.channel && channelGone(p.id, m.channel) ? `Written for ${channelName(p.id, m.channel)}, not for this channel. ` : null;
    // Waiting for the host's Approve, it can still be taken back.
    const cancel = m.ack?.status === "held" && mayCancel("guest", v, browserGuest)
      ? withContext(button("Cancel this message", () => void cancelMessage(p, m).then(() => refreshGuest(p.id)), "link"), controlContext("Cancel this message", p))
      : null;
    if (cancel && isCancelling(m.id)) (cancel as HTMLButtonElement).disabled = true;
    const dismiss = () => void call("guest_dismiss", { id: p.id, msg: m.id }).then(() => refreshGuest(p.id), (error: unknown) => toast(plainWords(call, error, { from: "Yoke", failed: "Couldn't dismiss that message." })));
    // An Owner's own agent takes words alone, so the box can hold all of what was sent.
    const edit = done && m.agent && v.access !== "viewer" && !shutOut(v)
      ? button("Edit", () => {
          const why = editAgain(p, m.text);
          if (why) toast(why);
          else dismiss();
        }, "link")
      : null;
    return h(
      "div",
      { class: `msg spoken me pending${waitsHere(m, v) ? " saved" : ""}` },
      h("div", { class: "who mine" }, ...ownSpeaker(viewerIn(p.id), p), h("span", { class: "who-at" }, time(m.at))),
      m.context
        ? quotedContext(m.context, { project: p.id, events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
        : null,
      sendingBubble(p, m, "guest"),
      h(
        "div",
        { class: "working note" },
        was,
        ackLine(m, v, m === newest),
        done || cancel ? " · " : null,
        cancel,
        edit,
        edit ? " · " : null,
        done ? button("Dismiss", dismiss, "link") : null,
      ),
    );
  });
}
