// Clerk sign-in as the app shows it: the Sign in step that Create room, Invite and
// Join pass through, and the chip naming who is signed in and to which organization.
// Hosting projects on this Mac never asks for it.

import { call, render } from "./app";
import { button, h } from "./dom";
import type { UiError } from "./logic";
import { closeX } from "./components/closeX";
import { memoryIdentityChanged } from "./memoryIdentity";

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
  /** Managed-only account actions are offered only after the service is available. */
  memory_managed?: boolean;
}

/** Undefined until the first read; null when signed out. */
let person: Person | null | undefined;
/** The action waiting on sign-in, and what it is, for the step's heading. */
let pending: { what: string; then: () => void } | null = null;
let waiting = false;
let error: string | null = null;
let menuOpen = false;
let accountAction: "remove" | "delete" | null = null;
let accountOwner: string | null = null;
let accountBusy = false;
let accountError: string | null = null;
/** Whether this build can sign in at all: undefined until asked, and the one ask. */
let available: boolean | undefined;
let asking: Promise<void> | null = null;
/** The launch read of the saved session; `person` stays undefined until it settles. */
let loading: Promise<void> | null = null;

export const signedInPerson = () => person ?? null;
function adoptPerson(next: Person | null) {
  if (next?.user_id !== person?.user_id) memoryIdentityChanged();
  person = next;
}


/** The name the host sees: Clerk's, else the email's local part, else the account id. */
export function shownName(p: Person | null): string {
  if (!p) return "";
  return p.name.trim() || p.email.split("@")[0].trim() || p.user_id;
}

/** Read the saved session at launch; an unreadable one counts as signed out. */
export function loadPerson(): Promise<void> {
  void checkAvailable();
  return (loading = (async () => {
    adoptPerson(await call<Person | null>("auth_person").catch(() => null));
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
export function signedIn(what: string, then: () => void) {
  if (person === undefined && loading) return void loading.then(() => signedIn(what, then));
  if (person) return then();
  pending = { what, then };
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
    adoptPerson(await call<Person>("auth_sign_in"));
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
  if (accountAction) {
    const deleting = accountAction === "delete";
    const title = deleting ? "Delete your Yoke account?" : "Remove this device?";
    const cancel = () => { if (!accountBusy) { accountAction = null; accountError = null; render(); } };
    const go = button(accountBusy ? "Working…" : deleting ? "Delete account permanently" : "Remove device", () => void finishAccountAction(), "btn danger");
    go.disabled = accountBusy;
    return h("div", { class: "whats-new-scrim" }, h("div", { class: "whats-new dialog signin", role: "dialog", "aria-modal": "true", "aria-label": title },
      closeX(cancel), h("h2", {}, title),
      h("p", { class: "help" }, deleting
        ? "This permanently deletes your sign-in account, its sessions and team memberships, and your Sparkle Memory account. Sparkle revokes all your device keys and schedules your conversations and moments for permanent purge. This cannot be undone. Your local projects and chats stay on this Mac."
        : "This revokes only this device's Memory key, removes its cached Memory and signs you out. Your other devices keep their keys. Signing in again sets up a new key."),
      accountError ? h("p", { class: "error", role: "alert" }, accountError) : null,
      h("div", { class: "actions" }, button("Cancel", cancel, "btn"), go)));
  }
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
    h("p", { class: "help" }, "Your browser opens Yoke's sign-in page. Sign in there and pick your team, then come back here."),
    error ? h("p", { class: "error" }, error) : null,
    h("div", { class: "actions" }, button("Cancel", cancel, "btn"), go),
  );
}

async function finishAccountAction() {
  if (accountBusy || !accountAction) return;
  const action = accountAction;
  const owner = accountOwner;
  accountBusy = true; accountError = null; render();
  try {
    await call(action === "delete" ? "auth_delete_account" : "auth_remove_device", { expectedUser: owner });
    if (person?.user_id === owner) adoptPerson(null);
    accountAction = null; menuOpen = false;
  } catch (e) {
    accountError = (e as UiError).message || "Couldn't finish. Try again.";
  } finally { accountBusy = false; render(); }
}

async function signOut() {
  menuOpen = false;
  accountError = null;
  try {
    await call("auth_sign_out");
    adoptPerson(null);
  } catch (e) {
    // Revocation can fail after local sign-out, or Keychain access can fail before it.
    adoptPerson(await call<Person | null>("auth_person").catch(() => person ?? null));
    menuOpen = !!person;
    accountError = (e as UiError).message || "Couldn't sign out. Try again.";
  }
  render();
}

/** Who is signed in and their organization, with Manage team and Sign out; nothing when signed out. */
export function personChip(): HTMLElement | null {
  if (!person) return null;
  const p = person;
  const chip = button([h("b", {}, p.name), p.org_name ? h("span", { class: "sub" }, p.org_name) : null], () => ((menuOpen = !menuOpen), render()), "person-chip");
  chip.setAttribute("title", p.email);
  chip.setAttribute("aria-expanded", String(menuOpen));
  return h(
    "div",
    { class: "person" },
    menuOpen
      ? h(
          "div",
          { class: "person-menu", role: "menu" },
          p.org ? button("Manage team", () => void call("auth_manage_team").catch(() => {}), "link") : null,
          accountError ? h("p", { class: "error", role: "alert" }, accountError) : null,
          button("Sign out", () => void signOut(), "link"),
          p.memory_managed ? button("Remove this device", () => { menuOpen = false; accountAction = "remove"; accountOwner = p.user_id; render(); }, "link") : null,
          p.memory_managed ? button("Delete account", () => { menuOpen = false; accountAction = "delete"; accountOwner = p.user_id; render(); }, "link") : null,
        )
      : null,
    chip,
  );
}

/** For tests: forget the session and any step on screen. */
export function resetSignIn() {
  person = undefined;
  loading = null;
  pending = null;
  waiting = menuOpen = false;
  accountAction = null; accountOwner = null; accountBusy = false; accountError = null;
  error = null;
  available = undefined;
  asking = null;
}
