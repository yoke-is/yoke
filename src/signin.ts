// Clerk sign-in as the app shows it: the Sign in step that Create room, Invite and
// Join pass through, and the chip naming who is signed in and to which organization.
// Hosting projects on this Mac never asks for it.

import { call, render } from "./app";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { closeX } from "./components/closeX";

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
}

/** Undefined until the first read; null when signed out. */
let person: Person | null | undefined;
/** The action waiting on sign-in, and what it is, for the step's heading. */
let pending: { what: string; then: () => void; requireOrganization: boolean } | null = null;
let waiting = false;
let error: string | null = null;
let menuOpen = false;
let welcomeName: string | null = null;
/** Whether this build can sign in at all: undefined until asked, and the one ask. */
let available: boolean | undefined;
let asking: Promise<void> | null = null;
/** The launch read of the saved session; `person` stays undefined until it settles. */
let loading: Promise<void> | null = null;

export const signedInPerson = () => person ?? null;

/** The name the host sees: Clerk's, else the email's local part, else the account id. */
export function shownName(p: Person | null): string {
  if (!p) return "";
  return p.name.trim() || p.email.split("@")[0].trim() || p.user_id;
}

/** Read the saved session at launch; an unreadable one counts as signed out. */
export function loadPerson(): Promise<void> {
  void checkAvailable();
  return (loading = (async () => {
    person = await call<Person | null>("auth_person").catch(() => null);
    render();
  })());
}

/** Ask once whether this build can sign in; a failed ask counts as yes, and Sign in finds out. */
function checkAvailable() {
  asking ??= call<boolean>("auth_available")
    .then((ok) => void (available = ok !== false), () => void (available = true))
    .then(() => render());
}

/** Run `then` now if signed in, else once the Sign in step succeeds. `what` finishes "Sign in to …".
 *  Before the saved session is read, it waits for that rather than asking. */
export function signedIn(what: string, then: () => void, requireOrganization = false) {
  if (person === undefined && loading) return void loading.then(() => signedIn(what, then, requireOrganization));
  if (person && (!requireOrganization || person.org)) return then();
  pending = { what, then, requireOrganization };
  error = null;
  render();
  checkAvailable();
}

async function signIn() {
  if (waiting) return;
  waiting = true;
  error = null;
  render();
  try {
    person = await call<Person>("auth_sign_in");
    if (pending?.requireOrganization && !person.org) {
      error = "Project access is not ready yet. Try again in a moment.";
      return;
    }
    welcomeName = shownName(person).split(/\s+/)[0];
    const next = pending;
    pending = null;
    next?.then();
  } catch (e) {
    if ((e as UiError).kind === "not_configured") available = false;
    // After Cancel the step is gone, and so is anything to say.
    else if (pending) error = (e as UiError).message;
  } finally {
    waiting = false;
    render();
  }
}

function cancel() {
  if (waiting) void call("auth_cancel_sign_in").catch(() => {});
  pending = null;
  error = null;
  render();
}

/** The Sign in step, over whatever asked for it. */
export function signInOverlay(): HTMLElement | null {
  if (!pending) return null;
  const frame = (...body: (Node | null)[]) =>
    h(
      "div",
      { class: "whats-new-scrim" },
      h("div", { class: "whats-new dialog signin", role: "dialog", "aria-modal": "true", "aria-label": "Sign in" }, closeX(cancel), h("h2", {}, `Sign in to ${pending!.what}`), ...body),
    );
  // Nothing to offer but closing: a Sign in button here couldn't work.
  if (available === false) return frame(h("p", { class: "help" }, UNAVAILABLE));
  const go = button(waiting ? "Waiting for your browser…" : "Sign in", () => void signIn(), "btn primary");
  go.disabled = waiting;
  return frame(
    error ? h("p", { class: "error" }, error) : null,
    h("div", { class: "actions" }, button("Cancel", cancel, "btn"), go),
  );
}

async function signOut() {
  menuOpen = false;
  await call("auth_sign_out").catch(() => {});
  person = null;
  welcomeName = null;
  render();
}

/** Who is signed in and their organization, with Manage team and Sign out; nothing when signed out. */
export function personChip(): HTMLElement | null {
  if (!person) return null;
  const p = person;
  const chip = button([h("b", {}, shownName(p)), h("span", { class: "sub" }, "Signed in")], () => { welcomeName = null; menuOpen = !menuOpen; render(); }, "person-chip");
  chip.setAttribute("title", p.email);
  chip.setAttribute("aria-expanded", String(menuOpen));
  return h(
    "div",
    { class: "person" },
    welcomeName ? h("p", { class: "person-welcome", role: "status" }, `Welcome, ${welcomeName}`) : null,
    menuOpen
      ? h(
          "div",
          { class: "person-menu", role: "menu" },
          p.org ? button("Manage project access", () => void call("auth_manage_team").catch(() => {}), "link") : null,
          button("Sign out", () => void signOut(), "link"),
        )
      : null,
    chip,
  );
}

/** For tests: forget the session and any step on screen. */
export function resetSignIn() {
  person = undefined;
  welcomeName = null;
  loading = null;
  pending = null;
  waiting = menuOpen = false;
  error = null;
  available = undefined;
  asking = null;
}
