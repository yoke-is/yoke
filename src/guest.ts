// Guest mode (multiplayer): the first-launch fork, joining a room by its
// invite link, and what the window shows about the joined room. A joined
// project is the host's room; this Mac runs no tools for it.

import { roleLabel } from "./room";
import { listen } from "@tauri-apps/api/event";
import logoUrl from "./assets/yoke-logo.svg";
import { call, loadProjects, render, select, setMode, state, type GuestView, type Pending } from "./app";
import { tellGuest } from "./arciTell";
import { forgetList } from "./beadLists";
import { tellOfAgentAsks } from "./components/agentAsks";
import { cancelMessage, chat, forgetThread, isCancelling, readJoined, replaceThread } from "./chat";
import { controlContext, withContext } from "./context";
import { button, h, img } from "./dom";
import { plainWords, type KitchenStatus, type Project, type UiError } from "./logic";
import { HOST, type ChatEvent } from "./thread";
import { quotedContext } from "./components/chatReply";
import { channelGone, channelName, channelTurns } from "./components/channelsPanel";
import { dropScrollers, showInChat, time } from "./components/chatView";
import { ownSpeaker } from "./components/messageFace";
import { dropComposers, editAgain } from "./components/composer";
import { openJobs } from "./components/dialogs";
import { callOwner, admittedOwner, isGuestIn, onServer, shutOut, viewerIn, viewerOf } from "./role";
import { SETUP_PENDING, startSetup } from "./setup";
import { mayCancel } from "./steerLogic";
import { AUTO_KEY } from "./voice/controller";
import { accountFailure, personEdited, shownName, signedIn, signInAgain, signedInPerson, startSignIn, type Person } from "./signin";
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
import { waitingRoom } from "./components/waitingRoom";
import { icon } from "./components/icons";
import { LogOut } from "lucide";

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

/** Take on a joined room. A Mac that hosts stays a host, and is a guest only in that project
 *  (role.ts). Any other is a guest from now on: who "me" is, and voice that doesn't send on a
 *  pause (D10). */
export function becomeGuest(v: GuestView) {
  state.joined = v;
  wasViewer = v.access === "viewer";
  void import("./canvas/live").then((m) => m.guestViewer(wasViewer));
  if (state.role === "host") return;
  state.role = "guest";
  chat.viewer = viewerOf(v);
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
/** Yoke was opened with an invite: its Join form shows without waiting for the relay check, and
 *  first on a hosting Mac's Add project screen. */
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
  const parsed = parseInviteLink(link);
  const room = parsed?.room.toLowerCase();
  // Eight characters identify the room in logs without being redacted as a key.
  const prefix = room?.slice(0, 8) ?? "?";
  const log = (what: string) => void call("log_ui", { line: `invite link for room ${prefix}: ${what}` }).catch(() => {});
  const joined = state.role === "fresh" ? undefined : state.joined?.room;
  if (joined && room === joined.toLowerCase()) {
    otherLink = null;
    log("already joined, so opened the project");
    // Opening it alone looks like nothing happened to someone expecting a new project.
    select(joined);
    const v = state.joined;
    // On a Mac an invite to a project that shut this guest out can let them back in at once.
    if (!browserGuest && v && !v.deleted && (shutOut(v) || v.other_account || v.not_let_in)) {
      confirmDialog({
        title: `Rejoin ${joinedName()}?`,
        detail: "It isn't letting you in right now. This invite asks to join it again.",
        yes: "Rejoin",
        from: null,
        act: () => void joinRoom(link, () => {}, (error) => toast(plainWords(call, error, { from: "Yoke", failed: "Couldn't join the project." }))),
      });
      return;
    }
    const gone = state.joined?.deleted || state.joined?.left_org;
    // The relay lets a removed person back in through a reusable link the host hasn't revoked;
    // a single-use invite is spent once used.
    if (state.joined?.removed && !gone && parsed?.kind === "reusable") {
      return toast(`${callOwner("The owner removed you from", v?.room)} ${joinedName()}. ${callOwner("To come back, leave it from the top of its chat, then open this link again. If the owner has revoked the link, ask them for a new invite.", v?.room)}`);
    }
    return toast(state.joined?.removed || gone
      ? `${joinedName()} no longer lets you in. ${callOwner("Leave it from the top of its chat, then ask the owner for a new invite.", v?.room)}`
      : `You're already in ${joinedName()}. Yoke opened it.`);
  }
  if (joined) {
    log("refused, this Yoke is already a guest");
    if (!parsed) {
      otherLink = null;
      leavingFor = false;
      render();
      return toast(`You're still in ${joinedName()}. Leave it to join another project.`);
    }
    // Kept for after the Leave, so the person doesn't have to find the link again. The name is the
    // link's own display hint, so it is kept short.
    const hint = parsed.project ?? "";
    otherLink = { link, name: hint ? (hint.length > 40 ? `${hint.slice(0, 40)}…` : hint) : "the new project" };
    leavingFor = false;
    if (state.role === "host") setMode({ kind: "add" });
    return toast(`You're still in ${joinedName()}. Leave it to join ${otherLink.name}.`);
  }
  otherLink = null;
  log("put in the Join form");
  linkField().value = link;
  invited = true;
  joinError = null;
  if (browserGuest) {
    // The invite comes before a project they once left to sign up for.
    sessionStorage.removeItem(CREATE_AFTER_SIGN_IN);
    webStep = "join";
  }
  // The first launch's screen has the form; on a Mac that hosts it is on the Add project screen.
  if (state.role === "host") setMode({ kind: "add" });
  else render();
}

/** The joined project by its name: on a Mac that hosts, "this project" may be one of its own. */
const joinedName = () => state.projects.find((p) => p.id === state.joined?.room)?.name ?? "the project you joined";

/** Pick up the invite Yoke was opened with, and any that arrives while it runs. */
export async function watchJoinLinks() {
  // Listening first, so a link that lands between the two isn't missed.
  if (browserGuest) await listen<{ room: string }>("guest-forgotten", ({ payload }) => forgetBrowserRoom(payload.room));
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
  if (browserGuest && !adding && shown && !shown.on_mac && !openingRoom && state.joined?.room !== shown.id) void openBrowserRoom(shown.id);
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
    leaving = false;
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
  h("p", { class: "note" }, "Until then, use it in Yoke for Mac."));

let browserOpen = 0;
let openingRoom: string | null = null;
export async function openBrowserRoom(id: string, start?: () => void) {
  if (busy) return;
  const opening = ++browserOpen;
  openingRoom = id;
  try {
    const room = await call<GuestView>("guest_open", { room: id });
    if (opening !== browserOpen) return;
    leaving = false;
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
  const join = () => call<GuestView>("guest_join", { link: invite, name: shownName(signedInPerson()) });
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

/** Someone whose account has no name has a project open where others know them by it: ask for one,
 *  once each time they open it, and let them go on without it. Called after every draw, since what
 *  it depends on (the room, the joined project, the account) can arrive after the project opens. */
export async function askNameOnOpen(): Promise<void> {
  const id = state.selected;
  if (askedOn !== id) askedOn = null;
  const person = signedInPerson();
  if (!id || askedOn || busy || askingName() || !person || !needsName(person)) return;
  if (!seenByOthers(state.joined, id, person.user_id)) return;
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

async function joinRoom(invite: string, joined: () => void, failed: (error: UiError) => void) {
  if (busy) return;
  // The host learns who joined from the account's name, so one without a name adds it first.
  if (needsName(signedInPerson())) {
    busy = true;
    const named = await askJoinName(saveName).finally(() => (busy = false));
    if (!named) return;
  }
  busy = true;
  joinError = null;
  render();
  try {
    const room = await redeemNamed(invite);
    if (!room) return;
    becomeGuest(room);
    if (browserGuest) {
      // An earlier project open can finish late. This successful join owns the selection.
      ++browserOpen;
      openingRoom = null;
      leaving = false;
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
    } else if (state.role === "host") state.view = "chat";
    joined();
  } catch (error) {
    failed(error as UiError);
  } finally {
    busy = false;
    render();
  }
}

/** The sign-in callback hands this tab the invitation it was opening. Keep it through a retry. */
export function resumeBrowserJoin(root: HTMLElement, invite: string, joined: () => void) {
  const status = h("p", { role: "status" }, "Opening your project…");
  const fallback = button("Open Yoke", () => void open(), "btn primary");
  const notice = h("aside", { class: "web-join-return" }, status, fallback);
  async function open() {
    if (busy || fallback.disabled) return;
    fallback.disabled = true;
    status.textContent = "Opening your project…";
    await joinRoom(invite, () => {
      notice.remove();
      joined();
    }, (error) => {
      status.textContent = error.message;
    });
    fallback.disabled = false;
  }
  root.before(notice);
  void open();
}

/** Join someone's room with their link; `joined` runs once the window is in it. */
function joinForm(joined: () => void): HTMLElement {
  const link = linkField();
  const join = h("button", { type: "submit", class: "btn primary" }, busy ? "Joining…" : "Join");
  join.disabled = busy;
  const form = h(
    "form",
    { class: "add-form" },
    h("h2", {}, "Join with a link"),
    h("p", { class: "note" }, state.role === "host"
      ? "Someone invited you to their project. It shows next to your own. What you write there goes to their agents, which run on their Mac."
      : "Someone invited you to their project. Your messages go to their agents, which run on their Mac; nothing runs on yours."),
    h("label", {}, "Invite link", link),
    state.relayUp ? null : h("p", { class: "note", role: "status" }, "Yoke hasn't reached its server yet. It keeps checking, and you can try Join now."),
    joinError ? h("p", { class: "error" }, joinError) : null,
    h("div", { class: "actions" }, join),
  );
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
    if (browserGuest) {
      try { await call("web_prepare_invite", { link: invite }); joinError = null; }
      catch (error) { joinError = (error as UiError).message; render(); return; }
    }
    signedIn("join this project", () => void submit(invite));
  });
  return form;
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
  return h("main", { class: "form-view welcome" }, img(logoUrl, "lockup", "Yoke"),
    hostSetup(start), state.relayUp || invited ? joinForm(start) : null);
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

/** Goes on to naming the project someone left to sign in for, once someone is signed in: the page
 *  is drawn signed out on the way to sign-in and back. Whether there was one to go on to. */
function resumeCreate(): boolean {
  if (!signedInPerson()) return false;
  const left = Number(sessionStorage.getItem(CREATE_AFTER_SIGN_IN));
  if (!left) return false;
  sessionStorage.removeItem(CREATE_AFTER_SIGN_IN);
  if (Date.now() - left >= SIGN_IN_WAIT) return false;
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
    leaving = false;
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

/** Opened from the Owner's Add project button before this copy of Yoke hosts any projects. */
export function guestAddProject(start: () => void) {
  return hostSetup(start, true);
}

function hostSetup(start: () => void, joined = false): HTMLElement {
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
  return h("div", { class: "add-form" },
    h("h2", {}, state.relayUp ? "Start your own project" : "Set up this Mac"),
    h("p", { class: "note" }, joined ? "Set up this Mac to create projects of your own. The project you joined stays in Projects." : `Run your swarms on this Mac, with Claude Code and local tools${state.relayUp ? ", and invite others to your projects" : ""}.`),
    hostError ? h("p", { class: "error" }, hostError) : null,
    h("div", { class: "actions" }, Object.assign(button(hosting ? "Setting up…" : "Set up this Mac", () => void host(), "btn"), { disabled: hosting })));
}

/** A hosting Mac's Add project screen: its own form, and the one to join someone else's project,
 *  which comes first when an invite opened the screen. */
export function addOrJoin(own: HTMLElement): HTMLElement[] {
  if (state.joined && otherLink) {
    const room = state.joined.room;
    // The same check as Leave in the project's own chat.
    const off = (b: HTMLButtonElement) => ((b.disabled = leavePending), b);
    const leave = leavingFor
      ? h("p", { class: "note" }, `Leave? ${callOwner(COME_BACK, room)} `,
        off(button(leavePending ? "Leaving…" : "Leave project", () => void leaveRoom(room), "btn danger")), " ",
        off(button("Stay", () => ((leavingFor = false), render()), "link")))
      : off(button(`Leave ${joinedName()}…`, () => ((leavingFor = true), render()), "btn primary"));
    return [h("div", { class: "add-form" }, h("h2", {}, `Join ${otherLink.name}`), h("p", { class: "note" }, `You're still in ${joinedName()}. You can be in one shared project at a time: leave it to join ${otherLink.name}.`), leave), h("h2", { class: "add-own" }, "Or add a project of your own"), own];
  }
  if (state.joined) return [own, h("div", { class: "add-form" }, h("h2", {}, "Join with a link"), h("p", { class: "note" }, `You can be in one shared project at a time. Leave ${joinedName()} to join another.`))];
  if (!state.relayUp && !invited) return [own];
  const join = joinForm(() => void showJoined());
  return invited ? [join, h("h2", { class: "add-own" }, "Or add a project of your own"), own] : [own, join];
}

/** Go to the project a hosting Mac just joined, next to its own. */
async function showJoined() {
  invited = false;
  linkField().value = "";
  watchGuest();
  // In the list before it is opened, so the window goes straight to it.
  state.projects = await call<Project[]>("list_projects").catch(() => state.projects);
  // The setup checklist, if that was on screen, comes back at the next launch.
  state.setup = false;
  select(state.joined!.room);
  void loadProjects();
}

let watching = false;

/** Keep the room's view, thread and snapshots current as frames arrive. */
export function watchGuest(onRefresh?: (room: GuestView) => void) {
  // A hosting Mac can leave one room and join another without a new window.
  if (watching) return;
  watching = true;
  // A guest removed while Yoke was closed: the room no longer connects, so no change comes.
  if (state.joined && leavesOnItsOwn(state.joined)) void leaveShutOut(state.joined);
  const refresh = async () => {
    const room = await refreshGuest();
    if (room) onRefresh?.(room);
  };
  const listening = listen("guest-changed", () => void refresh());
  if (onRefresh) void listening.then(refresh);
  // A browser tells nothing while the guest is at another tab, so look again when they're back.
  window.addEventListener("focus", () => void refresh());
  // Canvas parts come on their own event: the canvas code takes them in, not the whole view.
  // A take that fails leaves the parts in Rust for the next one.
  void listen("guest-canvas", () => {
    const id = state.joined?.room;
    if (id) void import("./canvas/live").then((m) => {
      if (state.joined?.room === id) return m.guestTake(id, call);
    }).catch(() => {});
  });
}

/** Whether the host was online at the last refresh: a canvas edited while it was away syncs when it's back. */
let hostWasOnline = true;
/** Whether the guest was a Viewer at the last refresh. */
let wasViewer = false;
let telling: ReturnType<typeof setTimeout> | undefined;
/** When the guest is told of tasks at the latest, while that is waiting; else 0. */
let tellBy = 0;

async function refreshGuest() {
  const room = state.joined?.room;
  if (!room || leavePending) return;
  const v = await call<GuestView | null>("guest_view").catch(() => null);
  if (!v || v.room !== room || state.joined?.room !== room || leavePending || (browserGuest && state.selected !== room)) return;
  state.joined = v;
  if (leavesOnItsOwn(v)) {
    // Nothing more to tell someone who is out.
    clearTimeout(telling);
    tellBy = 0;
    void leaveShutOut(v);
    return;
  }
  const viewer = v.access === "viewer";
  if (viewer !== wasViewer) {
    wasViewer = viewer;
    void import("./canvas/live").then((m) => m.guestViewer(viewer));
  }
  if (v.host_online !== hostWasOnline) {
    hostWasOnline = v.host_online;
    void import("./canvas/live").then((m) => m.guestHostOnline(v.host_online));
  }
  const began = Date.now();
  const [thread, status] = await Promise.allSettled([call<ChatEvent[]>("chat_history", { id: v.room }), call<KitchenStatus>("kitchen_status", { id: v.room })]);
  await readJoined(room);
  if (state.joined?.room !== room || (browserGuest && state.selected !== room)) return;
  tellOfAgentAsks(state.joined);
  if (thread.status === "fulfilled") replaceThread(v.room, thread.value);
  if (status.status === "fulfilled") {
    state.status.set(v.room, status.value);
    state.statusReadAt?.set(v.room, began);
  }
  render();
  // What was missed while away comes in frame by frame, and only the last says what still holds. A
  // busy room is never quiet, though, so this waits 10 s at most.
  clearTimeout(telling);
  // Their copy still has what changed before the host removed them.
  if (v.removed) {
    tellBy = 0;
    return v;
  }
  tellBy ||= Date.now() + 10_000;
  telling = setTimeout(() => {
    tellBy = 0;
    if (state.joined?.room === v.room) void tellGuest(v.room, v.member);
  }, Math.min(2_000, tellBy - Date.now()));
  return v;
}

/** The line above a joined project's thread when something stands between this guest and the host. */
export function guestBanner(p?: Project): HTMLElement | null {
  const v = state.joined;
  if (!v || !isGuestIn(p?.id)) return null;
  const why = v.server && v.deleted
    ? "This project was deleted. Leave it to close it here."
    : v.deleted
    ? "The owner stopped sharing this project. Leave it to join another."
    : v.left_org
    ? "This project no longer lets your Yoke account in. Ask the owner for a new link, or leave it to join another."
    : v.removed
      ? "The owner removed you from this project. Leave it to join another."
      : v.other_account
      ? "You joined this project as another Yoke account. Log in as that account, ask the owner for a new invite, or leave it to join another."
      : v.not_let_in
      ? "This project isn't letting your Yoke account in. Yoke keeps trying. Ask the owner for a new invite, or leave it to join another."
      : v.problem
      ? v.problem
      : !v.connected
        ? "Can't reach the project right now. Messages you send wait here and go when it's back."
        : // Until Admit the relay passes nothing from the host, its presence included.
          !v.admitted
          // An empty chat says so itself, in full.
          ? p && waitingRoom(p, "chat") ? null : `Waiting for the owner to let you in.${v.access === "viewer" ? "" : " Your messages wait until they do."}`
          : !v.host_online
            ? "Owner offline. Messages you send wait and go when they're back."
            : null;
  const slot = `guest:${v.room}`;
  // All clear: the next notice in this room shows, even one closed before.
  if (!why) forgetBanner(slot);
  // A close saved by an older build that let it be closed doesn't hide the way out.
  if (!why || (!shutOut(v) && isClosed(slot, why))) return null;
  // Closing it is remembered by the words without the name, which can arrive after the notice shows.
  const name = v.host?.name?.trim();
  const named = name && why.startsWith("Owner offline.") ? why.replace("Owner offline.", () => `${name} is offline.`) : callOwner(why, p?.id);
  // Nothing is left to do in a project the guest is shut out of but leave it, so the notice does that in one press.
  const out = shutOut(v) ? button(leavePending ? "Leaving…" : "Leave project", () => void leaveRoom(p?.id ?? v.room), "btn danger") : null;
  if (out) (out as HTMLButtonElement).disabled = leavePending;
  // Shut out, the notice is the way out, so it stays until they leave.
  return h("div", { class: "banner" }, h("span", {}, named), h("span", { class: "spacer" }), out, out ? null : closeControl(slot, why, "Close this notice"));
}

/** The sidebar's Leave for the joined project: a press asks first, unless the guest is shut out already. */
export function guestLeaveButton(p: Project): HTMLElement | null {
  const v = state.joined;
  if (!v || !isGuestIn(p.id) || v.room !== p.id || v.server?.mine) return null;
  const label = `Leave ${p.name}`;
  const go = () => void leaveRoom(p.id);
  const b = withContext(
    button(icon(LogOut, 14), () => (shutOut(v) ? go() : confirmDialog({ title: `Leave ${p.name}?`, detail: callOwner(COME_BACK, p.id), yes: "Leave project", from: b, act: go })), "trash leave"),
    controlContext("Leave this project"),
  );
  (b as HTMLButtonElement).disabled = leavePending;
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}

/** Leaving isn't for good: the relay lets them in again through a secret link the host hasn't
 *  revoked, as it does anyone who opens one, while a single-use invite works only once. */
export const COME_BACK = "To come back, you'd need a secret link the owner hasn't revoked, or a new invite.";

let leaving = false;
let leavePending = false;
/** An invite to another project, opened while this Yoke was still in one. */
let otherLink: { link: string; name: string } | null = null;
/** The Add project screen's leave offer is asking to confirm. */
let leavingFor = false;

/** The facts block of a guest's thread: who they are here, an Owner's sharing and secret links, and leaving. */
export function guestFacts(p?: Project): HTMLElement {
  const v = state.joined!;
  const confirmLeave = button(leavePending ? "Leaving…" : "Leave project", () => void leaveRoom(p?.id ?? v.room), "link");
  const stay = button("Stay", () => ((leaving = false), render()), "link");
  confirmLeave.disabled = stay.disabled = leavePending;
  const leave = leaving
    ? h(
        "span",
        {},
        `Leave? ${callOwner(COME_BACK)} `,
        confirmLeave,
        " · ",
        stay,
      )
    : withContext(
        button("Leave project…", () => ((leaving = true), render()), "link"),
        controlContext("Leave this project"),
      );
  const owner = onServer(v.room) ? false : browserGuest
    ? v.access === "owner" && v.admitted && !v.removed && v.connected
    : !!admittedOwner(p?.id ?? v.room);
  // The name they joined under, until they change it in their profile.
  const me = signedInPerson();
  // Keyed by the room joined, so one project's people and links never show in another's.
  const at = { room: v.room, name: p?.name ?? "" };
  return h(
    "dl",
    { class: "facts" },
    h("dt", {}, "You"),
    h("dd", {}, `${me?.user_id === v.member ? shownName(me) : v.name}${v.access ? ` · ${roleLabel(v.access)}` : ", invited to this project"}`),
    ...(v.server && v.admitted ? [h("dt", {}, "People"), h("dd", {}, serverPeople(v.room, v.member, v.server.mine, v.server.people))] : []),
    ...(owner ? [h("dt", {}, "People"), h("dd", {}, ownerPeople(at, v.member, browserGuest))] : []),
    ...(owner && !browserGuest ? [h("dt", {}, "Secret links"), h("dd", {}, ownerLinks(at))] : []),
    ...(p && !v.server ? projectAccountableGuest(p) : []),
    ...(v.server ? [] : [h("dt", {}, "Jobs"),
    h("dd", {}, button(owner && !browserGuest ? "Edit jobs" : "See jobs", () => p && openJobs(p.id), "link"))]),
    // The person who made a project on the server can't leave it.
    ...(v.server?.mine ? [] : [h("dt", {}, "Project"), h("dd", {}, leave)]),
  );
}

/** The host removed this guest, or stopped sharing or deleted the project. Not a guest the relay
 *  only stopped letting in (4001, which a sign-in to another account also gets), nor one whose
 *  account left the host's organization (`left_org`): signing in to the right one fixes those. */
const leavesOnItsOwn = (v: GuestView) => v.removed && !v.left_org && (v.revoked === true || v.deleted === true);

/** What a guest is told once their Yoke has left a project the host shut them out of. Kept in
 *  storage until shown, since leaving reloads a guest's window. */
const SHUT_OUT_NOTE = "yoke.guest.shutOutNote";
/** The room this window is leaving on its own now, so refreshes meanwhile don't start another
 *  leave. A leave that fails is tried again at the next refresh (the window back in front, or a
 *  change from the room), and a room joined again can be left again. */
let autoLeaving: string | null = null;

/** The words of that note. */
export function shutOutNote(v: GuestView, project: string): string {
  const host = v.host?.name?.trim() || "The owner";
  if (v.server) return v.deleted ? `${project} was deleted.` : `You're no longer in ${project}.`;
  return v.deleted ? `${host} stopped sharing ${project}.` : `${host} removed you from ${project}.`;
}

/** Leave a project the host shut this guest out of, as Leave does, so the project goes from the
 *  sidebar and this Yoke can take a new invite. */
async function leaveShutOut(v: GuestView) {
  if (autoLeaving === v.room || leavePending) return;
  autoLeaving = v.room;
  try {
    // At the window's start the project list may not be in yet: its name goes in the note.
    if (!state.projects.some((p) => p.id === v.room)) await loadProjects().catch(() => {});
    const note = shutOutNote(v, state.projects.find((p) => p.id === v.room)?.name || "the project");
    try {
      localStorage.setItem(SHUT_OUT_NOTE, JSON.stringify({ room: v.room, note }));
    } catch {
      /* told now instead, unless leaving reloads */
    }
    const left = await leaveRoom(v.room);
    // A reloading window shows the kept note when it starts again.
    if (left === "left") tellShutOut(note);
    else if (left === "failed") forgetShutOutNote();
  } finally {
    autoLeaving = null;
  }
}

function forgetShutOutNote() {
  try {
    localStorage.removeItem(SHUT_OUT_NOTE);
  } catch {
    /* nothing kept */
  }
}

/** Show the note of a project left on its own, once; after a reload, at the window's start,
 *  unless that project is still joined (the window closed before the leave went through). */
export function tellShutOut(note?: string) {
  let kept: { room?: string; note?: string } | null = null;
  try {
    kept = JSON.parse(localStorage.getItem(SHUT_OUT_NOTE) ?? "null");
  } catch {
    /* only the note passed in */
  }
  forgetShutOutNote();
  const text = note ?? (kept?.room && kept.room !== state.joined?.room ? kept.note : undefined);
  if (text) toast(text);
}

/** Whether the guest left; a guest's own window reloads to start over. */
async function leaveRoom(room: string): Promise<"left" | "reloading" | "failed"> {
  if (state.joined?.room !== room || leavePending) return "failed";
  leavePending = true;
  render();
  try {
    await call("guest_leave", browserGuest ? { id: room } : {});
    if (browserGuest || state.role === "guest") {
      location.reload();
      return "reloading";
    }
    // The host's own drafts and terminals stay on screen.
    await Promise.allSettled([
      import("./canvas/live").then((m) => m.guestLeft()),
      import("./components/libraryView").then((m) => m.forgetLibrary(room)),
    ]);
    forgetGuestRoom(room);
    if (state.selected === room) state.selected = state.projects[0]?.id ?? null;
    await loadProjects();
    leavingFor = false;
    if (otherLink) {
      // The invite that came while this Yoke was still in the other project: its Join form, filled in.
      linkField().value = otherLink.link;
      otherLink = null;
      invited = true;
      joinError = null;
      setMode({ kind: "add" });
    }
    return "left";
  } catch (e) {
    toast(plainWords(call, e, { from: "Yoke", failed: "Couldn't leave the project." }));
    return "failed";
  } finally {
    leavePending = false;
    render();
  }
}

function forgetGuestRoom(room: string) {
  if (state.joined?.room === room) {
    clearTimeout(telling);
    tellBy = 0;
    hostWasOnline = true;
    leaving = false;
    state.joined = null;
  }
  const project = state.projects.find(p => p.id === room);
  if (project) forgetList(project);
  forgetThread(room);
  state.status.delete(room);
  state.beads.delete(room);
  state.projects = state.projects.filter(p => p.id !== room);
}

/** Another tab already removed the saved room. Forget this tab's view of that room. */
function forgetBrowserRoom(room: string) {
  if (openingRoom === room) {
    ++browserOpen;
    openingRoom = null;
  }
  const active = state.joined?.room === room;
  void import("./components/libraryView").then((m) => m.forgetLibrary(room));
  forgetGuestRoom(room);
  if (state.selected === room) state.selected = null;
  if (active) {
    state.role = "fresh";
    state.mode = { kind: "view" };
    state.notice = null;
    void import("./board").then(m => { if (!state.joined) m.stopBoard(); });
    void import("./canvas/live").then(m => { if (!state.joined) m.guestLeft(); });
  }
  const keep = new Set(state.projects.map(p => p.id));
  dropComposers(keep);
  dropScrollers(keep);
  render();
}

function ackLine(p: Pending, v: GuestView): string {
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
      if (!v.connected) return "Not sent yet: it goes when the project is reachable";
      if (!v.admitted) return callOwner("Waiting for the owner to let you in", v.room);
      return v.host_online ? "Sending…" : callOwner("Not sent yet: it goes when the owner is back", v.room);
  }
}

/** The host's app said this message didn't go: it stays until the person dismisses it. */
export const notSent = (m: Pending) => m.ack?.status === "refused" || m.ack?.status === "failed";

/** Messages still in the outbox, drawn as the guest's own with where each stands. */
export function pendingTurns(p: Project, here: (context: string | undefined) => boolean = () => true): HTMLElement[] {
  const v = state.joined;
  if (!v || !isGuestIn(p.id)) return [];
  // One that didn't go shows in its channel, which the Channels panel marks.
  return channelTurns(p.id, v.outbox).filter((m) => here(m.context)).map((m) => {
    const done = notSent(m);
    // Its channel is gone, so it shows in General: say it wasn't written, or sent, there.
    const was = m.channel && channelGone(p.id, m.channel) ? `Written for ${channelName(p.id, m.channel)}, not for this channel. ` : null;
    // Waiting for the host's Approve, it can still be taken back.
    const cancel = m.ack?.status === "held" && mayCancel("guest", v, browserGuest)
      ? withContext(button("Cancel this message", () => void cancelMessage(p, m).then(refreshGuest), "link"), controlContext("Cancel this message", p))
      : null;
    if (cancel && isCancelling(m.id)) (cancel as HTMLButtonElement).disabled = true;
    const dismiss = () => void call("guest_dismiss", { id: p.id, msg: m.id }).then(refreshGuest, (error: unknown) => toast(plainWords(call, error, { from: "Yoke", failed: "Couldn't dismiss that message." })));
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
      { class: "msg spoken me pending" },
      h("div", { class: "who mine" }, ...ownSpeaker(viewerIn(p.id)), h("span", { class: "who-at" }, time(m.at))),
      m.context
        ? quotedContext(m.context, { project: p.id, events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
        : null,
      h("div", { class: "bubble" }, m.text),
      h(
        "div",
        { class: "working note" },
        was,
        ackLine(m, v),
        done || cancel ? " · " : null,
        cancel,
        edit,
        edit ? " · " : null,
        done ? button("Dismiss", dismiss, "link") : null,
      ),
    );
  });
}
