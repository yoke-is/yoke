// The first screen of a signed-in person's new Mac: the projects their account is already in, and how
// to open each one here. A joined project's key never reaches Yoke's server, so signing in alone can't
// open one: that takes an invite link.
import { call, render } from "../app";
import { button, h } from "../dom";
import "./joinedList.css";
import type { UiError } from "../logic";
import { spelled } from "../spelledName";
import { accountFailure, recordedName, signInAgain, type Person } from "../signin";

/** A project as the relay lists it for someone who made it, is in it, or waits to be let in. */
export interface JoinedProject { project: string; name: string | null; role: string; admitted: boolean; host: string; onServer?: false }

/** `projects` stays null until the first answer. `incomplete`: one of them may be missing. */
interface Listed { owner: string; projects: JoinedProject[] | null; incomplete: boolean; error: UiError | null }
let listed: Listed | null = null;

/** Why the read failed. Only an account failure's and Stop's own words are written to be shown. */
function said(e: unknown): string {
  const err = e as Partial<UiError> | null;
  if (err?.kind === "auth") return "Your sign-in no longer works.";
  return err?.kind === "stopped" && err.message ? err.message : accountFailure(e);
}

async function read(mine: Listed) {
  mine.error = null;
  try {
    const got = await call<{ projects: JoinedProject[]; incomplete: boolean }>("auth_joined", { expectedUser: mine.owner });
    if (!Array.isArray(got?.projects)) throw new Error("no list");
    mine.projects = got.projects;
    mine.incomplete = got.incomplete;
  } catch (e) {
    mine.error = { kind: (e as Partial<UiError> | null)?.kind ?? "failed", message: said(e) };
  }
  // Someone else may have signed in meanwhile: their own list is on screen then.
  if (listed === mine) render();
}

function reload(mine: Listed) {
  listed = { ...mine, projects: null };
  void read(listed);
  render();
}

/** Whether `person` may have made `p`. The relay lists an invited Owner's role as it does the creator's,
 *  so only a creator with another name rules it out. */
const maybeMade = (p: JoinedProject, person: Person) => p.role === "owner" && (!p.host.trim() || p.host.trim() === recordedName(person));

/** What `p` needs before it opens on this Mac. */
function how(p: JoinedProject, person: Person): string {
  const host = spelled(p.host);
  if (!p.admitted) return `Waiting for ${host || "its owner"} to let you in. Then ${p.onServer === false ? "paste an invite link to open it here" : "it opens in your browser, at app.yoke.is"}.`;
  if (p.onServer !== false) return "Open it in your browser, at app.yoke.is.";
  if (maybeMade(p, person)) return "If you made it, it's on the Mac you shared it from. If you were invited, paste its invite link.";
  return `${host ? `${host}'s project. ` : ""}Paste its invite link to open it here.`;
}

/** The projects `person`'s account is in, read once per sign-in; nothing when there are none. */
export function joinedList(person: Person | null): HTMLElement | null {
  if (!person) return listed = null;
  if (listed?.owner !== person.user_id) {
    listed = { owner: person.user_id, projects: null, incomplete: false, error: null };
    void read(listed);
  }
  const mine = listed;
  const section = (...body: (Node | null)[]) => h("section", { class: "joined-list", "aria-label": "Your projects" }, h("h2", {}, "Your projects"), ...body);
  const again = (label = "Try again") => button(label, () => reload(mine), "link");
  if (mine.error) {
    const error = mine.error;
    return section(h("p", { class: "error", role: "alert" }, `Yoke couldn't load your projects. ${error.message} `,
      error.kind === "auth" ? button("Log in again", () => void signInAgain(error, "see your projects", () => {}), "link") : again()));
  }
  if (!mine.projects) return section(h("p", { class: "note", role: "status" }, "Looking for projects you're in…"));
  const missing = mine.incomplete ? h("p", { class: "note" }, "One of your projects may be missing: Yoke couldn't check them all. ", again()) : null;
  if (!mine.projects.length) return missing && section(missing);
  const needsLink = mine.projects.some((p) => p.onServer === false && p.admitted && !maybeMade(p, person));
  return section(
    h("ul", {}, ...mine.projects.map((p) => h("li", {}, h("strong", {}, p.name?.trim() || "Untitled project"), h("span", { class: "note" }, how(p, person))))),
    needsLink ? h("p", { class: "note" }, "If a link no longer works, ask whoever invited you for a new one.") : null,
    mine.projects.some((p) => !p.admitted) ? h("p", { class: "note" }, "Been let in since? ", again("Check again")) : null,
    missing,
  );
}
