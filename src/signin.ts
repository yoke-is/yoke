// Clerk sign-in as the app shows it: the Sign in step that Create room, Invite and
// Join pass through, and the account actions the sidebar's account menu offers.
// Hosting projects on this Mac never asks for it.

import { call, render, showNotice } from "./app";
import { button, focusAgain, focusKeyed, h, mount } from "./dom";
import type { UiError } from "./logic";
import { closeX } from "./components/closeX";
import { dismissible, leave } from "./components/dismiss";
import { modal } from "./components/modal";
import { lostProjects, lostWith, readLost, type Lost } from "./components/lostProjects";
import { agreement } from "./projectExportLogic";
import { browserGuest } from "./platform";
import { connectionsRunning } from "./stopSignal";
import { spelled } from "./spelledName";
import { plainWords } from "./logic";

/** Said for a sign-in that failed, or whose browser page was left until the wait ran out; the reason is in the log. */
export const NOT_FINISHED = "Sign-in didn't finish. Try again.";

/** What the Sign in step says when this build can't sign in; the reason is in the log. */
export const UNAVAILABLE = "Sign-in isn't available yet. We'll turn it on soon.";

export interface Person {
  user_id: string;
  name: string;
  email: string;
  /** The `org_…` id of the organization picked at Clerk's consent screen. Never shown. */
  org: string | null;
  /** That organization's name, when Clerk gave one. */
  org_name: string | null;
  /** Their username, which others see when the account has no name. */
  username?: string;
}

/** Undefined until the first read; null when signed out. */
let person: Person | null | undefined;
/** The action waiting on sign-in, and what it is, for the step's heading. */
let pending: { what: string; then: () => void } | null = null;
/** The Sign in step on screen, made once per asking so redraws keep it modal, and what had focus before it. */
let step: { scrim: HTMLElement; box: HTMLElement; alert: HTMLElement | null; shown: boolean; release: (refocus?: boolean) => void } | null = null;
let from: HTMLElement | null = null;
let waiting = false;
/** Whether the wait began from Log in, so its button gets focus back if the sign-in fails. */
let waitingLogIn = false;
/** The browser page waited on now; one opened before it, or cancelled, has an older number. */
let attempt = 0;
/** What the step says while it waits, kept so a redraw doesn't have it read out again. */
let doing: HTMLElement | null = null;
let error: string | null = null;
let welcomeName: string | null = null;
/** The account confirmation on screen, and whose account it was opened for. */
/** `paired`: this Mac's node keeps a pairing, null when that can't be read, undefined while it's read. */
let account: { action: "remove" | "delete" | "signout"; owner: string; agreed: boolean; busy: boolean; error: string | null; lost: Lost | null; paired?: boolean | null; unpaired?: boolean } | null = null;
/** Whether this build can sign in at all: undefined until asked, and the one ask. */
let available: boolean | undefined;
let asking: Promise<void> | null = null;
/** The launch read of the saved session; `person` stays undefined until it settles. */
let loading: Promise<void> | null = null;
/** True while the saved session couldn't be checked (offline, Clerk down, the Keychain refusing):
 *  nobody is shown signed in, but nor is the person told they are signed out. */
let unchecked = false;
let recheckTimer: ReturnType<typeof setTimeout> | null = null;
let recheckTries = 0;
/** Seconds between checks while the session can't be checked: soon at first, then each minute. */
const RECHECK_WAITS = [5, 15, 30, 60];

export const signInUnchecked = () => unchecked && !person;

export const signedInPerson = () => person ?? null;

/** Whether someone is signed in; undefined while that isn't known. */
export const signedInYet = (): boolean | undefined => (person ? true : person === undefined || unchecked ? undefined : false);

/** Clerk's name for `p`, else the email's local part, else the account id: what is sent and edited. */
export function recordedName(p: Person | null): string {
  if (!p) return "";
  return p.name.trim() || p.email.split("@")[0].trim() || p.user_id;
}

/** `recordedName` as people read it. */
export const shownName = (p: Person | null): string => spelled(recordedName(p));

/** Read the saved session at launch. One that couldn't be checked is asked about again, when
 *  the network comes back and on a timer, rather than shown as signed out. */
export function loadPerson(): Promise<void> {
  void checkAvailable();
  return (loading = (async () => {
    await readPerson();
    render();
  })());
}

async function readPerson() {
  try {
    person = await call<Person | null>("auth_person");
    unchecked = false;
    recheckTries = 0;
  } catch (e) {
    person = null;
    unchecked = (e as UiError)?.kind === "unchecked";
  }
  if (unchecked) scheduleRecheck();
}

function scheduleRecheck() {
  if (recheckTimer) return;
  const wait = RECHECK_WAITS[Math.min(recheckTries++, RECHECK_WAITS.length - 1)];
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    if (connectionsRunning()) void recheckSignIn();
    else {
      // While everything is stopped nothing reaches Clerk: look again soon, so Resume is followed
      // by a check within seconds rather than after the longest wait.
      recheckTries = 0;
      scheduleRecheck();
    }
  }, wait * 1000);
}

/** Ask again whether the saved session works: from the timer, the network coming back, or the row. */
export async function recheckSignIn() {
  if (!unchecked || person) return;
  await readPerson();
  render();
}

if (typeof window !== "undefined") window.addEventListener("online", () => {
  if (connectionsRunning()) void recheckSignIn();
});

/** Ask once whether this build can sign in; a failed ask counts as yes, and Sign in finds out. */
function checkAvailable() {
  asking ??= call<boolean>("auth_available")
    .then((ok) => void (available = ok !== false), () => void (available = true))
    .then(() => render());
}

/** What waits for a look at the saved session before it runs or the Sign in step comes up. */
const checking = new Set<{ what: string }>();
/** Runs `next` after `look`, unless `dropSignIn` forgot it meanwhile. */
function checked(what: string, look: Promise<void>, next: () => void) {
  const waits = { what };
  checking.add(waits);
  void look.then(() => void (checking.delete(waits) && next()));
}

/** Whether `what`, passed to `signedIn`, still waits on the saved session or the Sign in step. */
export const awaitsSignIn = (what: string) => [...checking].some((c) => c.what === what) || pending?.what === what;

/** Forget `what`, passed to `signedIn`: whatever asked for it is gone, so nothing is left to sign in for. */
export function dropSignIn(what: string) {
  for (const c of checking) if (c.what === what) checking.delete(c);
  if (pending?.what === what) cancel();
}

/** Run `then` now if signed in, else once the Sign in step succeeds. `what`, capitalized, titles it.
 *  Before the saved session is read, it waits for that rather than asking. */
export function signedIn(what: string, then: () => void) {
  if (person === undefined && loading) return checked(what, loading, () => signedIn(what, then));
  // Signed in is enough: sharing makes a person with no organization the owner of one.
  if (person) return then();
  // Still signed in, as far as this Mac knows: check again first, and offer Sign in (perhaps as
  // someone else) only if that still can't say.
  if (unchecked) return checked(what, recheckSignIn(), () => person ? then() : signInStep(what, then));
  signInStep(what, then);
}

function signInStep(what: string, then: () => void) {
  if (!pending) from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  pending = { what, then };
  error = null;
  render();
  checkAvailable();
}

/** When the backend says the saved session no longer works, forget the person and show the
 *  Sign in step; `then` retries the action once it succeeds. False for any other error. */
export function signInAgain(e: unknown, what: string, then: () => void): boolean {
  if ((e as UiError)?.kind !== "auth") return false;
  person = null;
  unchecked = false;
  signedIn(what, then);
  return true;
}

/** `logIn`: the browser page opens on Log in rather than Sign up. `again`: open another page while
 *  one is waited on; finishing either signs in. */
async function signIn(logIn = false, again = false) {
  if (waiting && !again) return;
  const mine = ++attempt;
  waiting = true;
  waitingLogIn = logIn;
  error = null;
  render();
  try {
    // Every sign-in goes through the relay's sign-in page, which sets up a first team and asks
    // which team when there are several; a sign-in that still has none is fine, since sharing
    // then makes the person one of their own.
    const who = await call<Person>("auth_sign_in", { logIn });
    // An earlier page finished while a later one was waited on: that wait is over too.
    if (mine !== attempt && waiting) stopWaiting();
    waiting = false;
    person = who;
    unchecked = false;
    welcomeName = shownName(person).split(/\s+/)[0];
    const next = pending;
    pending = null;
    next?.then();
  } catch (e) {
    if ((e as UiError).kind === "not_configured") available = false;
    // A page opened again replaced this one, or Cancel ended it: nothing to say.
    else if (mine === attempt && pending) error = signInFailure(e);
  } finally {
    if (mine === attempt) waiting = false;
    render();
  }
}

/** The backend words only an account failure for people; the browser's own sign-in words them all. */
function signInFailure(e: unknown): string {
  const err = e as Partial<UiError> | null;
  return (browserGuest || err?.kind === "account") && err?.message ? err.message : NOT_FINISHED;
}

/** Give up on the browser page waited on; what it still answers is ignored unless it signs in. */
function stopWaiting() {
  attempt++;
  waiting = false;
  void call("auth_cancel_sign_in").catch(() => {});
}

function cancel() {
  if (waiting || browserGuest) stopWaiting();
  pending = null;
  error = null;
  render();
}

/** What a failed account action says: the backend's own words for an account failure, which
 *  are written to be shown, and fixed words for anything else, which might not be. */
export function accountFailure(e: unknown): string {
  const err = e as Partial<UiError> | null;
  return err?.kind === "account" && err.message ? err.message : "Couldn't finish. Check your connection, then try again.";
}

/** The confirmation for Sign out, Remove this Mac or Delete account, bound to the person it opened for. */
function accountDialog(a: NonNullable<typeof account>): HTMLElement {
  const deleting = a.action === "delete";
  const leaving = a.action === "signout" ? "sign out" : "remove";
  const title = deleting ? "Delete your Yoke account?" : a.action === "signout" ? "Sign out?" : "Remove this Mac?";
  const close = () => {
    if (a.busy) return;
    account = null;
    render();
  };
  // Nobody, or someone else, is signed in since this opened: nothing here may act for them.
  // Signed out by this action, its own result says why; signed out some other way, this does.
  const stale = person?.user_id !== a.owner;
  const other = !!person && person.user_id !== a.owner;
  const gone = !person && !a.busy && !a.error;
  const go = button(a.busy ? "Working…" : deleting ? "Delete account permanently" : a.action === "signout" ? "Sign out" : "Remove this Mac", () => void finishAccount(), a.action === "signout" ? "btn" : "btn danger");
  go.disabled = a.busy || stale || (deleting ? !a.agreed || !a.lost?.projects : a.paired === undefined);
  // Unpairing needs the sign-in this would end, so it is offered first, whenever it may be paired.
  const unpair = deleting || a.paired === false || a.paired === undefined ? null : button(`Unpair and ${leaving}`, () => void finishAccount(true), "btn primary");
  if (unpair) unpair.disabled = a.busy || stale;
  const agree = h("input", { type: "checkbox" }) as HTMLInputElement;
  agree.checked = a.agreed;
  // Only what is on screen can be agreed to.
  agree.disabled = a.busy || !a.lost?.projects;
  agree.addEventListener("change", () => {
    a.agreed = agree.checked;
    render();
  });
  return dismissible(h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new dialog signin account-confirm", role: "dialog", "aria-modal": "true", "aria-label": title },
      closeX(close),
      h("h2", {}, title),
      a.action === "signout"
        ? null
        : deleting
        ? h(
            "p",
            { class: "help" },
            "This permanently deletes your Yoke sign-in and its team memberships, has Sparkle delete everything it keeps for your Memory (except what it was sent with your own Sparkle key, which stays in your Sparkle account), takes down any preview sites you published, disconnects every Mac you paired with Yoke's server, and turns off links you shared to messages and tasks, except ones shared through Yoke's test server. Credits left on the account can't be used after this." +
              (browserGuest
                ? " It signs you out and deletes this browser's project history and any unsent messages."
                : " It also deletes what Memory kept for you on this Mac and signs you out. " +
                  (a.lost?.projects?.length ? "Projects that aren't on Yoke's server stay on this Mac." : "Your projects and chats stay on this Mac.")),
          )
        : h(
            "p",
            { class: "help" },
            "This deletes what Memory kept for you on this Mac and signs you out here. Your account, your credits and your Memory at Sparkle stay as they are, and other Macs you're signed in on stay signed in.",
          ),
      deleting ? null : pairingLine(a),
      a.lost && !stale ? lostProjects(a.lost, a.busy) : null,
      deleting ? h("label", { class: "confirm" }, agree, h("span", {}, agreement(a.lost?.projects ?? []))) : null,
      other ? h("p", { class: "error", role: "alert" }, "A different account is signed in now. Close this and try again.") : null,
      gone ? h("p", { class: "error", role: "alert" }, "You're signed out now, so there's nothing here to do. Close this.") : null,
      a.error ? h("p", { class: "error", role: "alert" }, a.error) : null,
      h("div", { class: "actions" }, button("Cancel", close, "btn"), go, unpair),
    ),
  ), { close });
}

/** What Sign out and Remove this Mac say about this Mac's pairing with Yoke's server. */
function pairingLine(a: NonNullable<typeof account>): HTMLElement | null {
  if (a.unpaired) return h("p", { class: "help pairing" }, "This Mac is unpaired now.");
  if (a.paired === undefined) return h("p", { class: "help pairing" }, "Checking whether this Mac is paired with Yoke's server…");
  const after = a.action === "signout" ? "after you sign out" : "after you remove it";
  if (a.paired) return h("p", { class: "help pairing" }, `This Mac stays paired with Yoke's server ${after}: its node stays connected whenever it runs and keeps receiving the projects it follows. Unpairing it later needs you signed in, so unpair it now if you don't want that.`);
  if (a.paired === null) return h("p", { class: "help pairing" }, `Yoke couldn't tell whether this Mac is paired with Yoke's server. If it is, it stays paired and connected ${after}, and unpairing it later needs you signed in.`);
  return null;
}

/** Why an unpair failed, in the backend's words unless they hold the system's own text. */
function unpairFailure(a: NonNullable<typeof account>, e: unknown): string {
  const why = plainWords(call, e, { from: "This Mac's Yoke node", failed: "" }).trim();
  return `Couldn't unpair this Mac, so Yoke didn't ${a.action === "signout" ? "sign you out" : "remove it"}. ${why}`;
}

/** Whether this Mac's node keeps a pairing; null when that can't be read. */
async function thisMacPaired(): Promise<boolean | null> {
  return call<unknown>("node_paired").then((p) => (typeof p === "boolean" ? p : null), () => null);
}

/** `unpair`: unpair this Mac's node first, and stop there if that fails. */
async function finishAccount(unpair = false) {
  const a = account;
  if (!a || a.busy || person?.user_id !== a.owner || (a.action === "delete" && !a.agreed)) return;
  if (a.action === "delete" && !a.lost?.projects) return;
  a.busy = true;
  a.error = null;
  render();
  if (unpair) {
    try {
      await call("node_unpair");
      a.paired = false;
      a.unpaired = true;
    } catch (e) {
      a.error = unpairFailure(a, e);
      // It may have been unpaired on the server before the node failed, so which is true is unknown.
      a.paired = null;
    }
    // Whoever is signed in now: one who signed in meanwhile isn't signed out for this, and a
    // sign-in Clerk ended is gone here too.
    await rereadPerson();
    if (a.error || person?.user_id !== a.owner) {
      a.busy = false;
      render();
      return;
    }
  }
  try {
    if (a.action === "delete") await call("auth_delete_account", { expectedUser: a.owner, erases: a.lost!.projects!.map((p) => p.project) });
    else if (a.action === "signout") await call("auth_sign_out", { expectedUser: a.owner });
    else await call("auth_remove_mac", { expectedUser: a.owner });
    person = null;
    unchecked = false;
    account = null;
  } catch (e) {
    a.error = a.action === "signout" ? signOutFailure(e) : accountFailure(e);
    // What was agreed to may not be what would go now, so it is read and agreed to again.
    if (a.lost) {
      a.agreed = false;
      void readLost(a.lost);
    }
    // A deletion that got through can still fail at the last local step: show who is signed in now.
    await rereadPerson();
    // A sign-out that failed after the session was already gone is done.
    if (a.action === "signout" && !person) account = null;
  } finally {
    a.busy = false;
    render();
  }
}

/** Who the backend says is signed in now; unchanged when it can't say. */
export async function rereadPerson() {
  person = await call<Person | null>("auth_person").catch(() => person ?? null);
}

/** The signed-in person after an edit to their own account; ignored once it is someone else. */
export function personEdited(p: Person) {
  if (person?.user_id === p.user_id) person = p;
}

export function openAccount(action: "remove" | "delete", owner: string) {
  const a: NonNullable<typeof account> = { action, owner, agreed: false, busy: false, error: null, lost: action === "delete" ? lostWith(owner) : null };
  account = a;
  if (action === "remove") {
    a.paired = undefined;
    void thisMacPaired().then((p) => {
      a.paired = p;
      if (account === a) render();
    });
  }
  render();
}

/** Sign out at once when this Mac's node keeps no pairing; otherwise ask first, offering Unpair. */
export async function askSignOut(owner: string) {
  const paired = await thisMacPaired();
  if (person?.user_id !== owner) return;
  if (paired === false) return signOut(owner);
  account = { action: "signout", owner, agreed: false, busy: false, error: null, lost: null, paired };
  render();
}

/** The step's title: what signing in is for, as a sentence ("Share the Site project"). */
function title(what: string): string {
  return what.charAt(0).toUpperCase() + what.slice(1);
}

/** Why the step is there, said before the browser opens. */
function reason(what: string): string {
  const needs = /^share /i.test(what) ? "Sharing needs a free Yoke account" : /^sign up/i.test(what) ? "A Yoke account is free" : "This needs a free Yoke account";
  return `${needs}: it's your own, and your agents don't need one.`;
}

/** What to do in the browser while the step waits for it. */
function inBrowser(): string {
  if (browserGuest) return "Opening the sign-in page…";
  return `${waitingLogIn ? "Log in" : "Sign up"} on the page Yoke opened in your browser. Yoke comes back here by itself when you're done.`;
}

/** A button that ignores the second half of a double click: it takes the place of the one first pressed. */
function calmButton(label: string, press: () => void, cls = "btn"): HTMLButtonElement {
  const b = button(label, () => {}, cls);
  b.addEventListener("click", (e) => e.detail < 2 && press());
  return b;
}

/** The Sign in step, over whatever asked for it, or an account confirmation. */
export function signInOverlay(): HTMLElement | null {
  if (account) return accountDialog(account);
  if (!pending) {
    if (step) closeStep(step);
    return null;
  }
  // Taken off the page meanwhile (the setup screen doesn't draw it), it may no longer be modal: make it anew.
  if (step?.shown && !step.box.isConnected) {
    step.release();
    step = null;
  }
  const s = (step ??= openStep());
  const close = focusKeyed(closeX(() => leave(s.scrim)), "sign-in:close");
  const heading = h("h2", {}, title(pending.what));
  // Nothing to offer but closing: a Sign in button here couldn't work.
  if (available === false) {
    s.box.replaceChildren(close, heading, h("p", { class: "help" }, UNAVAILABLE));
    return s.scrim;
  }
  if (waiting) {
    // It carries the key of the button pressed, so it takes focus from that button and gives it back
    // when the wait ends; on a button, the next Enter would cancel or open a second page.
    const pressed = waitingLogIn ? "sign-in:log-in" : "sign-in:go";
    if (doing?.textContent !== inBrowser()) doing = h("p", { class: "help", role: "status", tabindex: "-1" }, inBrowser());
    focusKeyed(doing, pressed, "sign-in:close");
    const stop = focusKeyed(calmButton("Cancel", cancel, "link"), "sign-in:cancel", pressed);
    const again = browserGuest ? null : focusKeyed(calmButton("Open it again", () => void signIn(waitingLogIn, true)), "sign-in:again", pressed);
    s.alert = null;
    mount(s.box, [close, heading, doing, h("div", { class: "actions" }, stop, again)]);
    return s.scrim;
  }
  doing = null;
  // One browser page serves both: it signs in a known email and signs up a new one. The button says which it opens on.
  const go = focusKeyed(button("Sign up", () => void signIn(), "btn primary"), "sign-in:go", "sign-in:close");
  const logIn = focusKeyed(button("Log in", () => void signIn(true), "link"), "sign-in:log-in", "sign-in:go");
  // The same element while it says the same: put in again on each redraw, it would be read out again each time.
  s.alert = !error ? null : s.alert?.textContent === error ? s.alert : h("p", { class: "error", role: "alert" }, error);
  mount(s.box, [close, heading, h("p", { class: "help" }, reason(pending.what)), s.alert, h("div", { class: "actions" }, logIn, go)]);
  return s.scrim;
}

function openStep(): NonNullable<typeof step> {
  const box = h("div", { class: "whats-new dialog signin", "aria-label": "Sign up or log in" });
  const scrim = h("div", { class: "whats-new-scrim" }, box);
  let asked = pending;
  dismissible(scrim, {
    close: cancel,
    stillOpen: () => waiting && pending === asked,
    // Coming back from the browser with a click on the window mustn't end the sign-in there.
    unsaved: () => waiting,
    question: () => {
      asked = pending;
      return { title: "Stop signing in?", detail: "The page open in your browser won't sign you in to Yoke.", yes: "Stop signing in" };
    },
  });
  // An Enter held from the press that opened this must not go on to press Sign up.
  box.addEventListener("keydown", (e) => e.key === "Enter" && e.repeat && e.preventDefault());
  const s: NonNullable<typeof step> = { scrim, box, alert: null, shown: false, release: modal(box) };
  // Not on the page yet: focus it once the redraw has mounted it.
  queueMicrotask(() => {
    s.shown = box.isConnected;
    if (box.isConnected && !box.contains(document.activeElement)) (box.querySelector<HTMLElement>(".actions .primary") ?? box.querySelector("button"))?.focus();
  });
  return s;
}

/** Focus goes back to what had it, or to what carries its key once the redraw under way has replaced it. */
function closeStep(s: NonNullable<typeof step>) {
  const back = from;
  step = from = null;
  s.release();
  queueMicrotask(() => {
    const now = document.activeElement;
    if (back && (!now || now === document.body)) focusAgain(back);
  });
}

/** Only an account error is worded for people; anything else gets plain words. */
function signOutFailure(e: unknown): string {
  return (e as UiError)?.kind === "account" ? (e as UiError).message : "Couldn't sign out. Try again.";
}

/** `owner`: sign out only while they are the one signed in. */
export async function signOut(owner?: string) {
  try {
    await call("auth_sign_out", owner ? { expectedUser: owner } : undefined);
    person = null;
    unchecked = false;
  } catch (e) {
    // The saved session may still be there (a Keychain refusal): show whoever the Mac still has.
    await rereadPerson();
    if (person) showNotice(signOutFailure(e));
  }
  welcomeName = null;
  render();
}

/** "Welcome, Ana" after a sign-in, until the account row is first clicked. */
export function welcomeLine(): HTMLElement | null {
  return welcomeName ? h("p", { class: "person-welcome", role: "status" }, `Welcome, ${welcomeName}`) : null;
}

export function clearWelcome() {
  welcomeName = null;
}

/** The Sign in step on its own, from the account row. */
export function startSignIn() {
  signedIn("sign up or log in", () => {});
}

/** Whether to offer Log in: nobody is signed in, as far as this Mac knows, and this build can sign in. */
export const canLogIn = () => person === null && available !== false;

/** Log in for someone who has an account: the browser page opens at once, with the Sign in step over
 *  the window to cancel from. It doesn't look at a saved session that couldn't be checked: they asked. */
export function startLogIn() {
  signInStep("sign up or log in", () => {});
  void signIn(true);
}

/** For tests: forget the session and any step on screen. */
export function resetSignIn() {
  person = undefined;
  welcomeName = null;
  loading = null;
  pending = null;
  step?.release();
  step = from = null;
  checking.clear();
  waiting = false;
  attempt++;
  doing = null;
  account = null;
  error = null;
  available = undefined;
  asking = null;
  unchecked = false;
  recheckTries = 0;
  if (recheckTimer) clearTimeout(recheckTimer);
  recheckTimer = null;
}
