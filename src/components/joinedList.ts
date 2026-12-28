// The first screen of a signed-in person's new Mac: the projects their account is already in, and how
// to open each one here. A joined project's key never reaches Yoke's server, so signing in alone can't
// open one: that takes an invite link.
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import "./joinedList.css";
import type { UiError } from "../logic";
import { spelled } from "../spelledName";
import { accountFailure, recordedName, signInAgain, type Person } from "../signin";

/** A project as the relay lists it for someone who made it, is in it, or waits to be let in. */
export interface JoinedProject { project: string; name: string | null; role: string; admitted: boolean; host: string; onServer?: false }

/** `projects` stays null until the first answer, and is kept through a later read. `incomplete`: one of them may be missing. */
interface Listed { owner: string; projects: JoinedProject[] | null; incomplete: boolean; error: UiError | null; reading: boolean }
let listed: Listed | null = null;

/** Why the read failed. Only an account failure's and Stop's own words are written to be shown. */
function said(e: unknown): string {
  const err = e as Partial<UiError> | null;
  if (err?.kind === "auth") return "Your sign-in no longer works.";
  return err?.kind === "stopped" && err.message ? err.message : accountFailure(e);
}

async function read(mine: Listed) {
  if (mine.reading) return;
  mine.reading = true;
  try {
    const got = await call<{ projects: JoinedProject[]; incomplete: boolean }>("auth_joined", { expectedUser: mine.owner });
    if (!Array.isArray(got?.projects)) throw new Error("no list");
    mine.projects = got.projects;
    mine.incomplete = got.incomplete;
    mine.error = null;
  } catch (e) {
    mine.error = { kind: (e as Partial<UiError> | null)?.kind ?? "failed", message: said(e) };
  }
  mine.reading = false;
  // Someone else may have signed in meanwhile: their own list is on screen then.
  if (listed === mine) render();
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
    listed = { owner: person.user_id, projects: null, incomplete: false, error: null, reading: false };
    void read(listed);
  }
  const mine = listed;
  const section = (...body: (Node | null)[]) => h("section", { class: "joined-list", "aria-label": "Your projects" }, h("h2", {}, "Your projects"), ...body);
  const again = (label = "Try again") => {
    const b = focusKeyed(button(mine.reading ? "Checking…" : label, () => { void read(mine); render(); }, "link"), "check-projects", "setup-next");
    // Not disabled, which would drop its focus to the page; `read` ignores a press meanwhile.
    if (mine.reading) b.setAttribute("aria-disabled", "true");
    return b;
  };
  const { error, projects } = mine;
  const failed = error && h("p", { class: "error", role: "alert" }, `${projects?.length ? "Yoke couldn't check again, so this list may be out of date." : "Yoke couldn't load your projects."} ${error.message} `,
    error.kind === "auth" ? button("Log in again", () => void signInAgain(error, "see your projects", () => {}), "link") : again());
  if (!projects) return section(failed ?? h("p", { class: "note", role: "status" }, "Looking for projects you're in…"));
  // One way to read the list again is enough: beside the error, else beside why it may have changed.
  const missing = !failed && mine.incomplete ? h("p", { class: "note" }, "One of your projects may be missing: Yoke couldn't check them all. ", again()) : null;
  const waiting = !failed && !missing && projects.some((p) => !p.admitted) ? h("p", { class: "note" }, "Been let in since? ", again("Check again")) : null;
  if (!projects.length) return (failed || missing) && section(failed, missing);
  const needsLink = projects.some((p) => p.onServer === false && (!p.admitted || !maybeMade(p, person)));
  return section(
    h("ul", {}, ...projects.map((p) => h("li", {}, h("strong", {}, p.name?.trim() || "Untitled project"), h("span", { class: "note" }, how(p, person))))),
    needsLink ? h("p", { class: "note" }, "If a link no longer works, ask whoever invited you for a new one.") : null,
    missing, waiting, failed,
  );
}
