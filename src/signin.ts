// Clerk sign-in as the app shows it: the Sign in step that Create room, Invite and
// Join pass through, and the chip naming who is signed in and to which organization.
// Hosting projects on this Mac never asks for it.

import { call, render } from "./app";
import { button, h } from "./dom";
import type { UiError } from "./logic";

export interface Person {
  user_id: string;
  name: string;
  email: string;
  /** The organization's name, when the person picked one at Clerk's consent screen. */
  org: string | null;
}

/** Undefined until the first read; null when signed out. */
let person: Person | null | undefined;
/** The action waiting on sign-in, and what it is, for the step's heading. */
let pending: { what: string; then: () => void } | null = null;
let waiting = false;
let error: string | null = null;
let menuOpen = false;

export const signedInPerson = () => person ?? null;

/** Read the saved session at launch; an unreadable one counts as signed out. */
export async function loadPerson() {
  person = await call<Person | null>("auth_person").catch(() => null);
  render();
}

/** Run `then` now if signed in, else once the Sign in step succeeds. `what` finishes "Sign in to …". */
export function signedIn(what: string, then: () => void) {
  if (person) return then();
  pending = { what, then };
  error = null;
  render();
}

async function signIn() {
  if (waiting) return;
  waiting = true;
  error = null;
  render();
  try {
    person = await call<Person>("auth_sign_in");
    const next = pending;
    pending = null;
    next?.then();
  } catch (e) {
    const err = e as UiError;
    // Cancel already closed the step.
    if (err.kind !== "cancelled") error = err.message;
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
  const go = button(waiting ? "Waiting for your browser…" : "Sign in", () => void signIn(), "btn primary");
  go.disabled = waiting;
  return h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new dialog signin", role: "dialog", "aria-modal": "true", "aria-label": "Sign in" },
      h("h2", {}, `Sign in to ${pending.what}`),
      h("p", { class: "help" }, "Your browser opens Yoke's sign-in page. Sign in there and pick your team, then come back here."),
      error ? h("p", { class: "error" }, error) : null,
      h("div", { class: "actions" }, button("Cancel", cancel, "btn"), go),
    ),
  );
}

async function signOut() {
  menuOpen = false;
  await call("auth_sign_out").catch(() => {});
  person = null;
  render();
}

/** Who is signed in and their organization, with Manage team and Sign out; nothing when signed out. */
export function personChip(): HTMLElement | null {
  if (!person) return null;
  const p = person;
  const chip = button([h("b", {}, p.name), p.org ? h("span", { class: "sub" }, p.org) : null], () => ((menuOpen = !menuOpen), render()), "person-chip");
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
          button("Sign out", () => void signOut(), "link"),
        )
      : null,
    chip,
  );
}

/** For tests: forget the session and any step on screen. */
export function resetSignIn() {
  person = undefined;
  pending = null;
  waiting = menuOpen = false;
  error = null;
}
